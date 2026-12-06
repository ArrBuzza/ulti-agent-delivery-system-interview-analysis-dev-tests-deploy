import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "dotenv";
import { Bot } from "grammy";

const here = path.dirname(fileURLToPath(import.meta.url));
config({ path: path.resolve(here, "../../../.env.local") });

const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
if (!token) {
  console.error("Нет TELEGRAM_BOT_TOKEN в .env.local");
  process.exit(1);
}

const bot = new Bot(token);

bot.command("start", (ctx) =>
  ctx.reply(`Agent Lab на связи.\nВаш chat_id: ${ctx.chat.id}`),
);

bot.command("id", (ctx) => ctx.reply(`Ваш chat_id: ${ctx.chat.id}`));

bot.on("message:text", (ctx) =>
  ctx.reply("Принято. Интервью-агент появится на следующем шаге."),
);

bot.catch((e) => console.error("[bot]", e.error));

process.once("SIGINT", () => bot.stop());
process.once("SIGTERM", () => bot.stop());

await bot.start({
  onStart: (me) => console.log(`Бот @${me.username} запущен`),
});
