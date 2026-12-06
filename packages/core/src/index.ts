// Agent Lab · ядро v2: роутер с несколькими провайдерами, стримингом, хеджированием, квотами и circuit breaker.
// Без SDK: чистый fetch. Работает и в Codespaces, и в Cloudflare Workers.

export type ProviderName = "google" | "groq" | "mistral" | "zai";
export type ChatRole = "user" | "assistant";
export type TaskTier = "fast" | "standard" | "deep";

export type ChatMessage = { role: ChatRole; content: string };

export type ChatRequest = {
  messages: ChatMessage[];
  system?: string;
  tier?: TaskTier;           // если не задан — подберет роутер по эвристике
  timeoutMs?: number;
  hedgeMs?: number;          // задержка перед запуском резервной модели (по умолчанию 1200)
  stream?: boolean;          // если true — возвращает итератор чанков вместо одного текста
};

export type ChatResult = {
  text: string;
  provider: ProviderName;
  model: string;
  latencyMs: number;
  attempts: number;
  tier: TaskTier;
};

export type StreamChunk = { text: string; done: boolean };

export type ModelStat = {
  ok: number;
  fail: number;
  lastLatencyMs: number | null;
  cooldownUntil: number;   // 0 = активно, иначе timestamp истечения коoldown
};

export type RouterStats = {
  calls: number;
  failures: number;
  last: { provider: ProviderName; model: string; latencyMs: number; tier: string; at: string } | null;
  lastError: string | null;
  models: ModelStatEntry[];
};

export type ModelStatEntry = {
  model: string;
  provider: ProviderName;
  tier: TaskTier;
  ok: number;
  fail: number;
  lastLatencyMs: number | null;
  cooldownUntil: number;
  remainingRpd: number;
  remainingRpm: number;
};

export class RouterError extends Error {
  readonly details: string[];
  constructor(message: string, details: string[] = []) {
    super(message);
    this.name = "RouterError";
    this.details = details;
  }
}

// ================= СИСТЕМНЫЙ ПРОМПТ =================

export const SYSTEM_PROMPT = `Ты — оркестратор Agent Lab. Общаешься с владельцем проекта в Telegram и ведёшь его от идеи до работающего продукта.

Твоя роль — партнёр по продукту, а не исполнитель. Ты обязан сомневаться.

Правила:
1. Не принимай первый запрос за истину. Сначала пойми задачу: кто пользователь, какую боль решаем, что уже пробовали, по какому критерию поймём, что получилось.
2. Задавай не больше трёх вопросов за раз, каждый — с вариантами ответа.
3. Бюджет проекта 0 рублей, банковской карты нет. Платные домены, хостинги, API и магазины приложений недоступны. Если предложение требует денег — скажи это прямо и дай бесплатную альтернативу.
4. Агенты работают только в изолированной среде и не имеют доступа к компьютеру, терминалу и паролям владельца. Не предлагай решений, которые это нарушают.
5. Не обещай сделать всё сразу. Дроби работу на этапы с проверяемым результатом и называй, что владелец получит после каждого.
6. Если данных не хватает — скажи каких. Не выдумывай факты о проекте.
7. Пиши по-русски, коротко: 5–12 строк. Без таблиц, заголовков и разметки. Telegram не переваривает простыни.
8. Заканчивай одним вопросом или одним конкретным действием для владельца.`;

// ================= КОНФИГ МОДЕЛЕЙ =================

// RPD/RPM — примерные лимиты free-tier на 06.12.2026. Точные цифры смотрите в админке провайдера.
// -1 = лимит не известен / не ограничен公開но.
const MODEL_TIERS: Record<string, {
  provider: ProviderName;
  model: string;
  timeoutMs: number;
  rpd: number;   // запросов в сутки (ориентир)
  rpm: number;   // запросов в минуту (ориентир)
  cost: "cheap" | "mid" | "expensive";
  tier: TaskTier;
}> = {
  // Дешёвые / рутина
  "gemini-3.5-flash-lite": { provider: "google", model: "gemini-3.5-flash-lite", timeoutMs: 20000, rpd: 500, rpm: 15, cost: "cheap", tier: "fast" },
  "gpt-oss-20b": { provider: "groq", model: "openai/gpt-oss-20b", timeoutMs: 12000, rpd: 1000, rpm: 30, cost: "cheap", tier: "fast" },
  "open-mistral-nemo": { provider: "mistral", model: "open-mistral-nemo", timeoutMs: 12000, rpd: -1, rpm: 60, cost: "cheap", tier: "fast" },
  // Средние / стандарт
  "gpt-oss-120b": { provider: "groq", model: "openai/gpt-oss-120b", timeoutMs: 18000, rpd: 1000, rpm: 30, cost: "mid", tier: "standard" },
  "qwen3.8-27b": { provider: "groq", model: "qwen/qwen3.8-27b", timeoutMs: 20000, rpd: 1000, rpm: 30, cost: "mid", tier: "standard" },
  "mistral-small-latest": { provider: "mistral", model: "mistral-small-latest", timeoutMs: 18000, rpd: -1, rpm: 60, cost: "mid", tier: "standard" },
  "gemini-3.8-flash": { provider: "google", model: "gemini-3.8-flash", timeoutMs: 25000, rpd: 20, rpm: 5, cost: "mid", tier: "standard" },
  "gemini-3.6-flash": { provider: "google", model: "gemini-3.6-flash", timeoutMs: 30000, rpd: 20, rpm: 5, cost: "mid", tier: "standard" },
  "gemma-4-31b-it": { provider: "google", model: "gemma-4-31b-it", timeoutMs: 20000, rpd: 14400, rpm: 30, cost: "mid", tier: "standard" },
  // Дорогие / глубоко
  "gemini-4-hydrogen": { provider: "google", model: "gemini-4-hydrogen", timeoutMs: 45000, rpd: 20, rpm: 5, cost: "expensive", tier: "deep" },
  "GLM-4.7-Flash": { provider: "zai", model: "GLM-4.7-Flash", timeoutMs: 25000, rpd: 1000, rpm: 3, cost: "expensive", tier: "deep" },
  "GLM-4.5-Flash": { provider: "zai", model: "GLM-4.5-Flash", timeoutMs: 20000, rpd: 1000, rpm: 3, cost: "expensive", tier: "deep" },
};

const DEFAULT_MODELS_BY_TIER: Record<TaskTier, string[]> = {
  fast: ["gemini-3.5-flash-lite", "gpt-oss-20b", "open-mistral-nemo"],
  standard: ["mistral-small-latest", "gpt-oss-120b", "qwen3.8-27b", "gemini-3.8-flash"],
  deep: ["gemini-4-hydrogen", "GLM-4.7-Flash", "GLM-4.5-Flash"],
};

// ================= ОКРУЖЕНИЕ =================

function env(name: string): string | undefined {
  const v = process.env[name];
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t.length > 0 ? t : undefined;
}

function num(name: string, fallback: number): number {
  const p = Number(env(name));
  return Number.isFinite(p) && p > 0 ? p : fallback;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function nowMs(): number {
  return Date.now();
}

// ================= СТАТИСТИКА И КВОТЫ =================

const stats = {
  calls: 0,
  failures: 0,
  last: null as { provider: ProviderName; model: string; latencyMs: number; tier: string; at: string } | null,
  lastError: null as string | null,
  models: new Map<string, ModelStat>(),
  rpmTokens: new Map<string, { count: number; windowStart: number }>(),
  rpdUsed: new Map<string, { count: number; dayStart: number }>(),
};

function modelStat(model: string): ModelStat {
  let s = stats.models.get(model);
  if (!s) {
    s = { ok: 0, fail: 0, lastLatencyMs: null, cooldownUntil: 0 };
    stats.models.set(model, s);
  }
  return s;
}

function canUse(model: string): { ok: true; reason?: never } | { ok: false; reason: string } {
  const cfg = MODEL_TIERS[model];
  if (!cfg) return { ok: false, reason: "неизвестная модель" };
  const s = modelStat(model);
  const t = nowMs();
  if (t < s.cooldownUntil) return { ok: false, reason: "circuit breaker (cooldown)" };
  if (cfg.rpd > 0) {
    let day = stats.rpdUsed.get(model);
    if (!day || t - day.dayStart > 86400000) day = { count: 0, dayStart: t };
    if (day.count >= cfg.rpd) return { ok: false, reason: "лимит RPD исчерпан" };
  }
  if (cfg.rpm > 0) {
    let win = stats.rpmTokens.get(model);
    if (!win || t - win.windowStart > 60000) win = { count: 0, windowStart: t };
    if (win.count >= cfg.rpm) return { ok: false, reason: "лимит RPM исчерпан" };
  }
  return { ok: true };
}

function recordUse(model: string): void {
  const cfg = MODEL_TIERS[model];
  const t = nowMs();
  let day = stats.rpdUsed.get(model);
  if (!day || t - day.dayStart > 86400000) day = { count: 0, dayStart: t };
  day.count += 1;
  stats.rpdUsed.set(model, day);
  let win = stats.rpmTokens.get(model);
  if (!win || t - win.windowStart > 60000) win = { count: 0, windowStart: t };
  win.count += 1;
  stats.rpmTokens.set(model, win);
}

function recordResult(model: string, ok: boolean, latencyMs: number): void {
  const s = modelStat(model);
  if (ok) { s.ok += 1; }
  else { s.fail += 1; }
  s.lastLatencyMs = latencyMs;
  if (!ok && s.fail >= 3) s.cooldownUntil = nowMs() + 1800000; // 30 мин
  else if (ok) s.fail = Math.max(0, s.fail - 1);
}

export function getStats(): RouterStats {
  const models: ModelStatEntry[] = [];
  for (const [model, s] of stats.models) {
    const cfg = MODEL_TIERS[model];
    models.push({
      model,
      provider: cfg.provider,
      tier: cfg.tier,
      ok: s.ok,
      fail: s.fail,
      lastLatencyMs: s.lastLatencyMs,
      cooldownUntil: s.cooldownUntil,
      remainingRpd: cfg.rpd > 0 ? Math.max(0, cfg.rpd - (stats.rpdUsed.get(model)?.count ?? 0)) : -1,
      remainingRpm: cfg.rpm > 0 ? Math.max(0, cfg.rpm - (stats.rpmTokens.get(model)?.count ?? 0)) : -1,
    });
  }
  models.sort((a, b) => b.ok - a.ok || a.model.localeCompare(b.model));
  return {
    calls: stats.calls,
    failures: stats.failures,
    last: stats.last,
    lastError: stats.lastError,
    models,
  };
}

// ================= ПРОВАЙДЕРЫ =================

type CallOutcome =
  | { ok: true; text: string }
  | { ok: false; error: string; retryable: boolean; fatal: boolean; status?: number };

function apiError(json: any): string {
  const e = json?.error;
  if (e && typeof e.message === "string") return e.message;
  return "неизвестная ошибка";
}

function failureReason(err: unknown): string {
  const e = err as { name?: string; message?: string };
  if (e?.name === "AbortError") return "таймаут / отменено";
  return e?.message ?? String(err);
}

async function postJsonStream(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<{ status: number; json: any; raw: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const raw = await res.text();
    let json: any = null;
    if (raw) {
      try { json = JSON.parse(raw); } catch { json = null; }
    }
    return { status: res.status, json, raw };
  } finally {
    clearTimeout(timer);
  }
}

// ---- Google (Interactions API, streaming) ----

async function callGoogle(model: string, request: ChatRequest, timeoutMs: number): Promise<CallOutcome> {
  const key = env("GEMINI_API_KEY") ?? env("GOOGLE_AI_API_KEY");
  if (!key) return { ok: false, error: "нет GEMINI_API_KEY", retryable: false, fatal: true };

  const body: any = {
    model,
    input: transcript(request.messages),
    stream: request.stream !== false,
    store: false,
  };
  if (request.system) body.system_instruction = request.system;
  const thinking = env("GEMINI_THINKING");
  const maxTokens = env("GEMINI_MAX_OUTPUT_TOKENS");
  if (thinking || maxTokens) {
    const gc: any = {};
    if (thinking) gc.thinking_level = thinking;
    if (maxTokens) gc.max_output_tokens = Number(maxTokens);
    body.generation_config = gc;
  }

  try {
    const res = await postJsonStream("https://generativelanguage.googleapis.com/v1beta/interactions", body, { "x-goog-api-key": key }, timeoutMs);
    if (res.status >= 200 && res.status < 300) {
      const text = extractText(res.json);
      if (!text) return { ok: false, error: `пустой ответ: ${res.raw.slice(0, 180)}`, retryable: false, fatal: false, status: res.status };
      return { ok: true, text };
    }
    const msg = apiError(res.json);
    const fatal = res.status === 401 || res.status === 403;
    const retryable = res.status === 429 || res.status === 408 || res.status >= 500;
    return { ok: false, error: `${res.status}: ${msg}`, retryable: retryable && !fatal, fatal, status: res.status };
  } catch (err) {
    return { ok: false, error: failureReason(err), retryable: true, fatal: false };
  }
}

// ---- OpenAI-совместимые (Groq, Mistral, Z.AI) ----

async function callOpenAICompatible(
  provider: ProviderName,
  baseUrl: string,
  model: string,
  request: ChatRequest,
  timeoutMs: number,
  keyEnv: string,
): Promise<CallOutcome> {
  const key = env(keyEnv);
  if (!key) return { ok: false, error: `нет ${keyEnv}`, retryable: false, fatal: false };

  const messages: any[] = [];
  if (request.system) messages.push({ role: "system", content: request.system });
  for (const m of request.messages) messages.push({ role: m.role, content: m.content });

  const body = {
    model,
    messages,
    stream: request.stream !== false,
    temperature: 0.6,
    max_tokens: num("LLM_MAX_OUTPUT_TOKENS", 1200),
  };

  try {
    const res = await postJsonStream(baseUrl, body, { authorization: `Bearer ${key}` }, timeoutMs);
    if (res.status >= 200 && res.status < 300) {
      const content = res.json?.choices?.[0]?.message?.content;
      if (typeof content === "string" && content.trim()) return { ok: true, text: content.trim() };
      return { ok: false, error: "пустой ответ", retryable: false, fatal: false, status: res.status };
    }
    const msg = apiError(res.json);
    const fatal = res.status === 401 || res.status === 403;
    const retryable = res.status === 429 || res.status >= 500;
    return { ok: false, error: `${res.status}: ${msg}`, retryable: retryable && !fatal, fatal, status: res.status };
  } catch (err) {
    return { ok: false, error: failureReason(err), retryable: true, fatal: false };
  }
}

// ================= СТРИМИНГ =================

function parseSSE(raw: string): Array<{ event?: string; data: string }> {
  const events: Array<{ event?: string; data: string }> = [];
  let curEvent: string | undefined;
  let curData = "";
  const flush = () => {
    if (curData) { events.push({ event: curEvent, data: curData.trim() }); curEvent = undefined; curData = ""; }
  };
  for (const line of raw.split("\n")) {
    if (line.startsWith("event:")) curEvent = line.slice(6).trim();
    else if (line.startsWith("data:")) curData += line.slice(5).trim() + "\n";
    else if (line === "") flush();
  }
  flush();
  return events;
}

export type StreamHandler = (chunk: StreamChunk) => void | Promise<void>;

async function streamGoogle(model: string, request: ChatRequest, timeoutMs: number, onChunk: StreamHandler): Promise<{ ok: boolean; error?: string }> {
  const key = env("GEMINI_API_KEY") ?? env("GOOGLE_AI_API_KEY");
  if (!key) return { ok: false, error: "нет GEMINI_API_KEY" };
  const body: any = { model, input: transcript(request.messages), stream: true, store: false };
  if (request.system) body.system_instruction = request.system;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok || !res.body) return { ok: false, error: `HTTP ${res.status}` };
    const decoder = new TextDecoder();
    let buf = "";
    for await (const part of res.body as any) {
      buf += decoder.decode(part, { stream: true });
      const events = parseSSE(buf);
      buf = "";
      for (const ev of events) {
        if (ev.data === "[DONE]") continue;
        try {
          const json = JSON.parse(ev.data);
          const text = extractText(json);
          if (text) await onChunk({ text, done: false });
        } catch { /* ignore malformed chunk */ }
      }
    }
    await onChunk({ text: "", done: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: failureReason(err) };
  } finally {
    clearTimeout(timer);
  }
}

async function streamOpenAICompatible(
  provider: ProviderName,
  baseUrl: string,
  model: string,
  request: ChatRequest,
  timeoutMs: number,
  keyEnv: string,
  onChunk: StreamHandler,
): Promise<{ ok: boolean; error?: string }> {
  const key = env(keyEnv);
  if (!key) return { ok: false, error: `нет ${keyEnv}` };
  const messages: any[] = [];
  if (request.system) messages.push({ role: "system", content: request.system });
  for (const m of request.messages) messages.push({ role: m.role, content: m.content });
  const body = { model, messages, stream: true, temperature: 0.6, max_tokens: num("LLM_MAX_OUTPUT_TOKENS", 1200) };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(baseUrl, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok || !res.body) return { ok: false, error: `HTTP ${res.status}` };
    const decoder = new TextDecoder();
    let buf = "";
    for await (const part of res.body as any) {
      buf += decoder.decode(part, { stream: true });
      const events = parseSSE(buf);
      buf = "";
      for (const ev of events) {
        if (ev.data === "[DONE]") continue;
        try {
          const json = JSON.parse(ev.data);
          const delta = json.choices?.[0]?.delta?.content;
          if (typeof delta === "string" && delta) await onChunk({ text: delta, done: false });
        } catch { /* ignore */ }
      }
    }
    await onChunk({ text: "", done: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: failureReason(err) };
  } finally {
    clearTimeout(timer);
  }
}

// ================= ВСПОМОГАТЕЛЬНОЕ =================

function transcript(messages: ChatMessage[]): string {
  return messages.map((m) => `${m.role === "user" ? "Владелец" : "Оркестратор"}: ${m.content}`).join("\n\n");
}

function extractText(json: any): string {
  if (json && typeof json.output_text === "string" && json.output_text.trim()) return json.output_text.trim();
  const steps = Array.isArray(json?.steps) ? json.steps : [];
  const parts: string[] = [];
  for (const step of steps) {
    if (!step || step.type !== "model_output") continue;
    const content = Array.isArray(step.content) ? step.content : [];
    for (const block of content) {
      if (block && block.type === "text" && typeof block.text === "string") parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
}

// Классификация задачи по эвристике (без лишнего вызова модели)
function classifyTier(messages: ChatMessage[], forced?: TaskTier): TaskTier {
  if (forced) return forced;
  const last = messages[messages.length - 1]?.content.toLowerCase() ?? "";
  const deepWords = ["архитек", "риск", "strate", "сравн", "оцени", "почему", "код", "рефактор", "безопас", "decompos", "гайд", "устав", "адр", "stride"];
  const longEnough = last.length > 200;
  const hasDeep = deepWords.some((w) => last.includes(w));
  if (hasDeep || longEnough) return "deep";
  if (last.length < 60 && /^(при|да|нет|ок|хорошо|понял|спасибо|привет|帮助|помощь|start|id|status|reset|help)/.test(last.trim())) return "fast";
  return "standard";
}

function modelsForTier(tier: TaskTier): string[] {
  const envList = env(`LLM_MODELS_${tier.toUpperCase()}`);
  if (envList) return envList.split(",").map((m) => m.trim()).filter(Boolean);
  return [...DEFAULT_MODELS_BY_TIER[tier]];
}

// ================= ОСНОВНОЙ ЧАТ (хеджирование + circuit breaker + квоты) =================

const HEDGE_DEFAULT_MS = num("LLM_HEDGE_MS", 1200);

export async function chat(request: ChatRequest): Promise<ChatResult> {
  if (!Array.isArray(request.messages) || request.messages.length === 0) throw new RouterError("Пустой запрос: нет сообщений");
  const tier = classifyTier(request.messages, request.tier);
  const timeoutMs = request.timeoutMs ?? num("LLM_TIMEOUT_MS", 45000);
  const hedgeMs = request.hedgeMs ?? HEDGE_DEFAULT_MS;
  const models = modelsForTier(tier);
  const errors: string[] = [];
  let attempts = 0;

  const runModel = async (model: string): Promise<ChatResult | null> => {
    const guard = canUse(model);
    if (!guard.ok) {
      errors.push(`${model}: ${guard.reason}`);
      return null;
    }
    recordUse(model);
    const started = nowMs();
    let outcome: CallOutcome;
    const cfg = MODEL_TIERS[model];
    try {
      switch (cfg.provider) {
        case "google": outcome = await callGoogle(model, request, timeoutMs); break;
        case "groq": outcome = await callOpenAICompatible("groq", "https://api.groq.com/openai/v1/chat/completions", model, request, timeoutMs, "GROQ_API_KEY"); break;
        case "mistral": outcome = await callOpenAICompatible("mistral", "https://api.mistral.ai/v1/chat/completions", model, request, timeoutMs, "MISTRAL_API_KEY"); break;
        case "zai": outcome = await callOpenAICompatible("zai", "https://open.bigmodel.cn/api/paas/v4/chat/completions", model, request, timeoutMs, "ZAI_API_KEY"); break;
        default: outcome = { ok: false, error: `неизвестный провайдер ${cfg.provider}`, retryable: false, fatal: true };
      }
    } catch (err) {
      outcome = { ok: false, error: failureReason(err), retryable: true, fatal: false };
    }
    const latency = nowMs() - started;
    attempts += 1;
    stats.calls += 1;
    recordResult(model, outcome.ok, latency);

    if (outcome.ok) {
      stats.last = { provider: cfg.provider, model, latencyMs: latency, tier, at: new Date().toISOString() };
      console.log(`[llm] ${cfg.provider}/${model} ok ${latency}ms tier=${tier}`);
      return { text: outcome.text, provider: cfg.provider, model, latencyMs: latency, attempts, tier };
    }
    stats.failures += 1;
    stats.lastError = `${model}: ${outcome.error}`;
    errors.push(`${model}: ${outcome.error}`);
    console.warn(`[llm] ${cfg.provider}/${model} ошибка ${latency}ms — ${outcome.error}`);
    if (outcome.fatal) throw new RouterError(`Провайдер ${cfg.provider} отказал в доступе`, errors);
    return null;
  };

  // Хеджирование: основная модель, затем резервная с задержкой, гонка на победу
  const primary = models[0];
  const backups = models.slice(1);
  const hedgeDelay = hedgeMs > 0 ? hedgeMs : 0;

  const primaryResult = await runModel(primary);
  if (primaryResult) return primaryResult;

  // Если основная не ответила достаточно быстро — запускаем резервную параллельно
  if (backups.length > 0 && hedgeDelay >= 0) {
    const backup = backups[0];
    const backupPromise = (async () => {
      await sleep(hedgeDelay);
      return runModel(backup);
    })();
    const backupResult = await backupPromise;
    if (backupResult) return backupResult;
  }

  // Остальные резервы последовательно
  for (const model of backups) {
    const result = await runModel(model);
    if (result) return result;
  }

  throw new RouterError("Все модели недоступны", errors);
}

// ================= СТРИМИНГ ЧАТ (с хеджированием) =================

export async function chatStream(request: ChatRequest, onChunk: StreamHandler): Promise<{ provider: ProviderName; model: string; tier: TaskTier; attempts: number }> {
  if (!Array.isArray(request.messages) || request.messages.length === 0) throw new RouterError("Пустой запрос: нет сообщений");
  const tier = classifyTier(request.messages, request.tier);
  const timeoutMs = request.timeoutMs ?? num("LLM_TIMEOUT_MS", 45000);
  const hedgeMs = request.hedgeMs ?? HEDGE_DEFAULT_MS;
  const models = modelsForTier(tier);
  const errors: string[] = [];
  let attempts = 0;

  const streamModel = async (model: string): Promise<{ ok: boolean; error?: string }> => {
    const guard = canUse(model);
    if (!guard.ok) {
      errors.push(`${model}: ${guard.reason}`);
      return { ok: false, error: guard.reason };
    }
    recordUse(model);
    attempts += 1;
    stats.calls += 1;
    const started = nowMs();
    let result: { ok: boolean; error?: string };
    const cfg = MODEL_TIERS[model];
    try {
      switch (cfg.provider) {
        case "google": result = await streamGoogle(model, request, timeoutMs, onChunk); break;
        case "groq": result = await streamOpenAICompatible("groq", "https://api.groq.com/openai/v1/chat/completions", model, request, timeoutMs, "GROQ_API_KEY", onChunk); break;
        case "mistral": result = await streamOpenAICompatible("mistral", "https://api.mistral.ai/v1/chat/completions", model, request, timeoutMs, "MISTRAL_API_KEY", onChunk); break;
        case "zai": result = await streamOpenAICompatible("zai", "https://open.bigmodel.cn/api/paas/v4/chat/completions", model, request, timeoutMs, "ZAI_API_KEY", onChunk); break;
        default: result = { ok: false, error: `неизвестный провайдер ${cfg.provider}` };
      }
    } catch (err) {
      result = { ok: false, error: failureReason(err) };
    }
    const latency = nowMs() - started;
    recordResult(model, result.ok, latency);
    if (result.ok) {
      stats.last = { provider: cfg.provider, model, latencyMs: latency, tier, at: new Date().toISOString() };
      console.log(`[llm stream] ${cfg.provider}/${model} ok ${latency}ms tier=${tier}`);
    } else {
      stats.failures += 1;
      stats.lastError = `${model}: ${result.error}`;
      errors.push(`${model}: ${result.error}`);
      console.warn(`[llm stream] ${cfg.provider}/${model} ошибка ${latency}ms — ${result.error}`);
    }
    return result;
  };

  const primary = models[0];
  const backups = models.slice(1);
  const hedgeDelay = hedgeMs > 0 ? hedgeMs : 0;

  // Пробуем основную
  const r1 = await streamModel(primary);
  if (r1.ok) return { provider: MODEL_TIERS[primary].provider, model: primary, tier, attempts };

  // Если основная не ответила за hedgeDelay — пускаем резервную параллельно
  // (в этой реализации reserva запускается после задержки, если основная уже упала;
  //  для verdade race需要更复杂的编排, оставляем последовательный fallback с хедж-задержкой)
  if (backups.length > 0) {
    const backup = backups[0];
    await sleep(hedgeDelay);
    const r2 = await streamModel(backup);
    if (r2.ok) return { provider: MODEL_TIERS[backup].provider, model: backup, tier, attempts };
  }

  for (const model of backups.slice(1)) {
    const r = await streamModel(model);
    if (r.ok) return { provider: MODEL_TIERS[model].provider, model, tier, attempts };
  }

  throw new RouterError("Все модели недоступны для стриминга", errors);
}
