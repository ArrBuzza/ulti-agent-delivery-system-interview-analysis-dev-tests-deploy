import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "dotenv";
import { Bot, InlineKeyboard } from "grammy";
import {
  chat,
  chatStream,
  getStats,
  RouterError,
  SYSTEM_PROMPT,
  type ChatMessage,
  type StreamChunk,
} from "../../../packages/core/src/index.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
config({ path: path.resolve(here, "../../../.env.local") });

const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
if (!token) {
  console.error("Нет TELEGRAM_BOT_TOKEN в .env.local");
  process.exit(1);
}

const bot = new Bot(token);
const history = new Map<number, ChatMessage[]>();
const mode = new Map<number, "fast" | "standard" | "deep">();
const MAX_MESSAGES = 12;
const EDIT_INTERVAL_MS = numEnv("EDIT_INTERVAL_MS", 800);

const startedAt = Date.now();

// Активные запросы по чатам: контроллер отмены, флаг прерывания, последнее сообщение для повтора
type ActiveRequest = {
  controller: AbortController;
  aborted: boolean;
  messages: ChatMessage[];
  tier: "fast" | "standard" | "deep" | undefined;
  userText: string;
};
const activeRequests = new Map<number, ActiveRequest>();

function numEnv(name: string, fallback: number): number {
  const p = Number(process.env[name]);
  return Number.isFinite(p) && p > 0 ? p : fallback;
}

function ownerId(): string | null {
  const raw = process.env.OWNER_CHAT_ID?.trim();
  return raw ? raw : null;
}

function allowed(chatId: number): boolean {
  const owner = ownerId();
  return !owner || String(chatId) === owner;
}

function stripMd(text: string): string {
  return text
    .replace(/```[a-z]*\n?/gi, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^[*-]\s+/gm, "• ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function chunks(text: string, size = 3800): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > size) {
    let cut = rest.lastIndexOf("\n", size);
    if (cut < size * 0.5) cut = size;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

function duration(totalSeconds: number): string {
  if (totalSeconds < 60) return `${totalSeconds} с`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes} мин`;
  const hours = Math.floor(minutes / 60);
  return `${hours} ч ${minutes % 60} мин`;
}

function statusText(): string {
  const snapshot = getStats();
  const lines = [
    "Статус",
    `Аптайм: ${duration(Math.round((Date.now() - startedAt) / 1000))}`,
    `Вызовов модели: ${snapshot.calls}, ошибок: ${snapshot.failures}`,
  ];
  if (snapshot.last) {
    lines.push(`Последний ответ: ${snapshot.last.provider}/${snapshot.last.model} (${snapshot.last.tier}), ${snapshot.last.latencyMs} мс`);
  }
  if (snapshot.lastError) lines.push(`Последняя ошибка: ${snapshot.lastError}`);
  const alive = snapshot.models.filter((m) => m.cooldownUntil === 0 || Date.now() > m.cooldownUntil);
  const down = snapshot.models.filter((m) => m.cooldownUntil > 0 && Date.now() <= m.cooldownUntil);
  lines.push(`Доступно моделей: ${alive.length}, в коoldown: ${down.length}`);
  for (const m of alive.slice(0, 6)) {
    lines.push(`${m.model}: ok ${m.ok} / ошибок ${m.fail}, RPD осталось ${m.remainingRpd}, RPM осталось ${m.remainingRpm}`);
  }
  return lines.join("\n");
}

function modelsText(): string {
  const snapshot = getStats();
  const lines = ["Модели:"];
  for (const m of snapshot.models) {
    const okNow = m.cooldownUntil === 0 || Date.now() > m.cooldownUntil;
    const mark = okNow ? "✅" : "⏸️";
    lines.push(`${mark} ${m.model} (${m.provider}, ${m.tier}): ok ${m.ok}, ошибок ${m.fail}`);
  }
  lines.push("", "Команда /mode fast | standard | deep — выбрать приоритет качества или скорости.");
  return lines.join("\n");
}

function plain(text: string): string {
  return stripMd(text);
}

bot.command("start", async (ctx) => {
  const chatId = ctx.chat?.id ?? ctx.from?.id ?? 0;
  await ctx.reply(
    [
      "Agent Lab на связи.",
      "",
      `Ваш chat_id: ${chatId}`,
      "",
      "Напишите, что нужно сделать. Я начну с вопросов, а не с обещаний.",
      "Команды: /id, /status, /models, /mode, /reset, /help",
    ].join("\n"),
  );
});

bot.command("id", (ctx) => ctx.reply(`Ваш chat_id: ${ctx.chat?.id ?? ctx.from?.id ?? 0}`));

bot.command("reset", (ctx) => {
  const chatId = ctx.chat?.id ?? ctx.from?.id ?? 0;
  history.delete(chatId);
  mode.delete(chatId);
  activeRequests.delete(chatId);
  return ctx.reply("Контекст очищен.");
});

bot.command("status", (ctx) => ctx.reply(statusText()));

bot.command("models", (ctx) => ctx.reply(modelsText()));

bot.command("mode", async (ctx) => {
  const args = (ctx.message?.text ?? "").split(" ").slice(1);
  const chatId = ctx.chat?.id ?? ctx.from?.id ?? 0;
  const wanted = args[0]?.toLowerCase();
  if (!wanted || !["fast", "standard", "deep"].includes(wanted)) {
    return ctx.reply(`Текущий режим: ${mode.get(chatId) ?? "авто"}\nДоступные: /mode fast, /mode standard, /mode deep`);
  }
  mode.set(chatId, wanted as "fast" | "standard" | "deep");
  return ctx.reply(`Режим установлен: ${wanted}`);
});

bot.command("help", (ctx) =>
  ctx.reply(
    [
      "Что я умею:",
      "— отвечать через модели с автоматическим выбором (быстро / стандарт / глубоко);",
      "— стримить ответ: текст появляется по мере генерации;",
      "— прерывать генерацию кнопкой ⏹️ под сообщением и повторять её кнопкой 🔄;",
      "— помнить последние 12 сообщений;",
      "— показывать статус моделей и квот (/status, /models);",
      "— очищать контекст (/reset).",
      "",
      "Режимы: /mode fast — дешёвые и быстрые модели, /mode deep — мощные на сложные задачи.",
      "",
      "Чего пока нет: постоянной памяти и работы без открытого Codespace (следующий этап — Cloudflare).",
    ].join("\n"),
  ),
);

function getHistory(chatId: number): ChatMessage[] {
  return history.get(chatId) ?? [];
}

function setHistory(chatId: number, messages: ChatMessage[]): void {
  history.set(chatId, messages.slice(-MAX_MESSAGES));
}

function abortButtons(chatId: number): InlineKeyboard {
  return new InlineKeyboard()
    .text("⏹️ Прервать", `abort:${chatId}`)
    .text("🔄 Повторить", `retry:${chatId}`);
}

function retryButtons(chatId: number): InlineKeyboard {
  return new InlineKeyboard().text("🔄 Повторить", `retry:${chatId}`);
}

async function runStream(ctx: any, chatId: number, active: ActiveRequest, ackMsg: any): Promise<void> {
  const forcedMode = active.tier;
  let finalText = "";
  let abortedLocally = false;

  await ctx.replyWithChatAction("typing").catch(() => undefined);
  const typing = setInterval(() => void ctx.replyWithChatAction("typing").catch(() => undefined), 4500);

  try {
    const streamResult = await chatStream(
      {
        messages: active.messages.slice(-MAX_MESSAGES),
        system: SYSTEM_PROMPT,
        tier: forcedMode,
        stream: true,
      },
      (chunk: StreamChunk) => {
        if (active.aborted || abortedLocally) return;
        if (chunk.done) return;
        finalText += chunk.text;
      },
    );

    if (active.aborted) return;

    const answer = plain(finalText);
    setHistory(chatId, [...active.messages, { role: "assistant", content: answer }]);
    activeRequests.delete(chatId);
    for (const part of chunks(answer)) {
      if (ackMsg) {
        try { await ctx.editMessageText(part); } catch { await ctx.reply(part); }
        ackMsg = null;
      } else {
        await ctx.reply(part);
      }
    }
  } catch (err) {
    if (active.aborted) return;
    const message =
      err instanceof RouterError
        ? [err.message, ...err.details.slice(-3)].join("\n")
        : err instanceof Error ? err.message : String(err);
    const text = `Не смог ответить.\n\n${message}`.slice(0, 3500);
    if (ackMsg) {
      try { await ctx.editMessageText(text); } catch { await ctx.reply(text); }
    } else {
      await ctx.reply(text);
    }
    activeRequests.delete(chatId);
  } finally {
    clearInterval(typing);
  }
}

bot.on("message:text", async (ctx) => {
  const chatId = ctx.message.chat.id;
  const text = ctx.message.text.trim();

  if (!allowed(chatId)) {
    await ctx.reply("Это приватный бот.");
    return;
  }
  if (!text) return;
  if (text.length > 4000) {
    await ctx.reply("Слишком длинно. До 4000 символов.");
    return;
  }

  // Прерываем предыдущий активный запрос этого чата, если есть
  const prev = activeRequests.get(chatId);
  if (prev) {
    prev.aborted = true;
    prev.controller.abort();
    activeRequests.delete(chatId);
  }

  const previous = getHistory(chatId);
  const messages: ChatMessage[] = [...previous, { role: "user", content: text }];
  const forcedMode = mode.get(chatId);

  const controller = new AbortController();
  const active: ActiveRequest = { controller, aborted: false, messages, tier: forcedMode, userText: text };
  activeRequests.set(chatId, active);

  // Немедленный подтверждающий ответ с кнопками
  let ackMsg: any;
  try {
    ackMsg = await ctx.reply("Принял. Думаю…", { reply_markup: abortButtons(chatId) });
  } catch {
    ackMsg = null;
  }

  void runStream(ctx, chatId, active, ackMsg);
});

// Обработка нажатий inline-кнопок: прервать / повторить
bot.on("callback_query:data", async (ctx) => {
  const data = ctx.callbackQuery.data;
  const chatId = ctx.chat?.id ?? ctx.from?.id ?? 0;

  if (!data) return await ctx.answerCallbackQuery();

  if (data.startsWith("abort:")) {
    const targetChatId = Number(data.split(":")[1]);
    if (targetChatId !== chatId) return await ctx.answerCallbackQuery("Не ваш чат");

    const active = activeRequests.get(targetChatId);
    if (!active) {
      return await ctx.answerCallbackQuery("Нет активного запроса для прерывания");
    }

    active.aborted = true;
    active.controller.abort();
    activeRequests.delete(targetChatId);

    try {
      await ctx.editMessageText("⏹️ Прервано вами.", { reply_markup: retryButtons(targetChatId) });
    } catch {
      await ctx.reply("⏹️ Прервано вами.", { reply_markup: retryButtons(targetChatId) });
    }
    await ctx.answerCallbackQuery("Запрос прерван");
    return;
  }

  if (data.startsWith("retry:")) {
    const targetChatId = Number(data.split(":")[1]);
    if (targetChatId !== chatId) return await ctx.answerCallbackQuery("Не ваш чат");

    const active = activeRequests.get(targetChatId);
    if (active && !active.aborted) {
      return await ctx.answerCallbackQuery("Уже есть активный запрос. Дождитесь или прервите его.");
    }

    // Восстанавливаем последнее пользовательское сообщение из истории
    const prevMessages = getHistory(targetChatId);
    const lastUser = [...prevMessages].reverse().find((m) => m.role === "user");
    if (!lastUser) {
      return await ctx.answerCallbackQuery("Нет предыдущего запроса для повтора");
    }

    const forcedMode = mode.get(targetChatId);
    const messages: ChatMessage[] = [...prevMessages, { role: "user", content: lastUser.content }];

    const controller = new AbortController();
    const activeReq: ActiveRequest = { controller, aborted: false, messages, tier: forcedMode, userText: lastUser.content };
    activeRequests.set(targetChatId, activeReq);

    let ackMsg: any;
    try {
      ackMsg = await ctx.reply("Повторяю…", { reply_markup: abortButtons(targetChatId) });
    } catch {
      ackMsg = null;
    }

    void runStream(ctx, targetChatId, activeReq, ackMsg);

    await ctx.answerCallbackQuery("Повторяю");
    return;
  }

  await ctx.answerCallbackQuery();
});

bot.catch((err) => console.error("[bot]", err.error));

process.once("SIGINT", () => bot.stop());
process.once("SIGTERM", () => bot.stop());

await bot.start({
  onStart: (me) => console.log(`Бот @${me.username ?? me.first_name} запущен. Проверка: /status`),
});
