// Agent Lab · ядро v3: роутер с 8+ провайдерами, стримингом, хеджированием, квотами по шлюзу и circuit breaker.
// Без SDK: чистый fetch. Работает и в Codespaces, и в Cloudflare Workers.

export type ProviderName =
  | "google"
  | "groq"
  | "deepseek"
  | "cloudflare"
  | "modelscope"
  | "requesty"
  | "inferx"
  | "liquid"
  | "unknown";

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

export type GatewayStat = {
  ok: number;
  fail: number;
  lastLatencyMs: number | null;
  cooldownUntil: number;   // 0 = активно, иначе timestamp истечения коoldown
  rpmTokens: { count: number; windowStart: number };
  rpdUsed: { count: number; dayStart: number };
};

export type RouterStats = {
  calls: number;
  failures: number;
  last: { provider: ProviderName; model: string; latencyMs: number; tier: string; at: string } | null;
  lastError: string | null;
  models: ModelStatEntry[];
  gateways: GatewayStatEntry[];
};

export type ModelStatEntry = {
  model: string;
  provider: ProviderName;
  gateway: string;
  tier: TaskTier;
  ok: number;
  fail: number;
  lastLatencyMs: number | null;
  cooldownUntil: number;
  remainingRpd: number;
  remainingRpm: number;
};

export type GatewayStatEntry = {
  gateway: string;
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

// ================= РЕЕСТР ШЛЮЗОВ =================

export type GatewayConfig = {
  name: string;
  baseUrl: string;
  keyEnv: string | null;
  rpd: number;
  rpm: number;
};

export const GATEWAYS: Record<string, GatewayConfig> = {
  google: {
    name: "Google AI Studio",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    keyEnv: "GEMINI_API_KEY",
    rpd: 1000,
    rpm: 60,
  },
  groq: {
    name: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    keyEnv: "GROQ_API_KEY",
    rpd: 1000,
    rpm: 30,
  },
  deepseek: {
    name: "DeepSeek Platform",
    baseUrl: "https://api.deepseek.com/v1",
    keyEnv: "DEEPSEEK_API_KEY",
    rpd: 1000,
    rpm: 60,
  },
  cloudflare: {
    name: "Cloudflare Workers AI",
    baseUrl: "https://api.cloudflare.com/client/v4/accounts",
    keyEnv: "CLOUDFLARE_API_TOKEN",
    rpd: 10000,
    rpm: 300,
  },
  modelscope: {
    name: "ModelScope",
    baseUrl: "https://api-inference.modelscope.cn/v1",
    keyEnv: "MODELSCOPE_API_KEY",
    rpd: 1000,
    rpm: 30,
  },
  requesty: {
    name: "Requesty",
    baseUrl: "https://router.requesty.ai/v1",
    keyEnv: "REQUESTY_API_KEY",
    rpd: 200,
    rpm: 20,
  },
  inferx: {
    name: "InferX",
    baseUrl: "https://model.inferx.net/endpoints/v1",
    keyEnv: "INFERX_API_KEY",
    rpd: 1000,
    rpm: 60,
  },
  liquid: {
    name: "Liquid AI",
    baseUrl: "https://api.liquid.ai/v1",
    keyEnv: "LIQUID_API_KEY",
    rpd: 1000,
    rpm: 60,
  },
};

// ================= КОНФИГ МОДЕЛЕЙ =================

type ModelConfig = {
  provider: ProviderName;
  model: string;
  gateway: string;
  timeoutMs: number;
  rpd: number;
  rpm: number;
  cost: "cheap" | "mid" | "expensive";
  tier: TaskTier;
  family: string;
};

const MODEL_TIERS: Record<string, ModelConfig> = {
  // ---------- Google ----------
  "gemini-3.5-flash-lite": {
    provider: "google", model: "gemini-3.5-flash-lite", gateway: "google",
    timeoutMs: 20000, rpd: 500, rpm: 15, cost: "cheap", tier: "fast", family: "gemini",
  },
  "gemini-3.1-flash-lite": {
    provider: "google", model: "gemini-3.1-flash-lite", gateway: "google",
    timeoutMs: 20000, rpd: 500, rpm: 15, cost: "cheap", tier: "fast", family: "gemini",
  },
  "gemini-4-hydrogen": {
    provider: "google", model: "gemini-4-hydrogen", gateway: "google",
    timeoutMs: 45000, rpd: 20, rpm: 5, cost: "expensive", tier: "deep", family: "gemini",
  },
  "gemini-3.8-flash": {
    provider: "google", model: "gemini-3.8-flash", gateway: "google",
    timeoutMs: 25000, rpd: 20, rpm: 5, cost: "mid", tier: "standard", family: "gemini",
  },
  "gemini-3.6-flash": {
    provider: "google", model: "gemini-3.6-flash", gateway: "google",
    timeoutMs: 30000, rpd: 20, rpm: 5, cost: "mid", tier: "standard", family: "gemini",
  },
  "gemma-4-31b-it": {
    provider: "google", model: "gemma-4-31b-it", gateway: "google",
    timeoutMs: 20000, rpd: 14400, rpm: 30, cost: "mid", tier: "standard", family: "gemma",
  },
  "gemma-4-26b-a4b-it": {
    provider: "google", model: "gemma-4-26b-a4b-it", gateway: "google",
    timeoutMs: 20000, rpd: 14400, rpm: 30, cost: "mid", tier: "standard", family: "gemma",
  },

  // ---------- Groq ----------
  "gpt-oss-20b": {
    provider: "groq", model: "openai/gpt-oss-20b", gateway: "groq",
    timeoutMs: 12000, rpd: 1000, rpm: 30, cost: "cheap", tier: "fast", family: "gpt-oss",
  },
  "gpt-oss-120b": {
    provider: "groq", model: "openai/gpt-oss-120b", gateway: "groq",
    timeoutMs: 18000, rpd: 1000, rpm: 30, cost: "mid", tier: "standard", family: "gpt-oss",
  },
  "qwen3.8-27b": {
    provider: "groq", model: "qwen/qwen3.8-27b", gateway: "groq",
    timeoutMs: 20000, rpd: 1000, rpm: 30, cost: "mid", tier: "standard", family: "qwen",
  },
  "llama-3.1-8b-instant": {
    provider: "groq", model: "llama-3.1-8b-instant", gateway: "groq",
    timeoutMs: 12000, rpd: 14400, rpm: 30, cost: "cheap", tier: "fast", family: "llama",
  },

  // ---------- DeepSeek ----------
  "deepseek-chat": {
    provider: "deepseek", model: "deepseek-chat", gateway: "deepseek",
    timeoutMs: 20000, rpd: 1000, rpm: 60, cost: "mid", tier: "standard", family: "deepseek",
  },
  "deepseek-reasoner": {
    provider: "deepseek", model: "deepseek-reasoner", gateway: "deepseek",
    timeoutMs: 30000, rpd: 1000, rpm: 60, cost: "mid", tier: "deep", family: "deepseek",
  },
  "deepseek-v4-flash": {
    provider: "deepseek", model: "deepseek-v4-flash", gateway: "deepseek",
    timeoutMs: 20000, rpd: 1000, rpm: 60, cost: "mid", tier: "standard", family: "deepseek",
  },

  // ---------- Cloudflare Workers AI ----------
  "llama-3.3-70b": {
    provider: "cloudflare", model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", gateway: "cloudflare",
    timeoutMs: 20000, rpd: 10000, rpm: 300, cost: "mid", tier: "standard", family: "llama",
  },
  "deepseek-r1-32b": {
    provider: "cloudflare", model: "@cf/deepseek-ai/deepseek-r1-distill-qwen-32b", gateway: "cloudflare",
    timeoutMs: 25000, rpd: 10000, rpm: 300, cost: "mid", tier: "deep", family: "deepseek",
  },
  "qwen2.5-72b": {
    provider: "cloudflare", model: "@cf/qwen/qwen2.5-72b-instruct", gateway: "cloudflare",
    timeoutMs: 20000, rpd: 10000, rpm: 300, cost: "mid", tier: "standard", family: "qwen",
  },
  "llama-3.1-8b-cf": {
    provider: "cloudflare", model: "@cf/meta/llama-3.1-8b-instruct", gateway: "cloudflare",
    timeoutMs: 12000, rpd: 10000, rpm: 300, cost: "cheap", tier: "fast", family: "llama",
  },

  // ---------- ModelScope ----------
  "deepseek-v4-pro-ms": {
    provider: "modelscope", model: "deepseek-ai/DeepSeek-V4-Pro", gateway: "modelscope",
    timeoutMs: 25000, rpd: 1000, rpm: 30, cost: "mid", tier: "deep", family: "deepseek",
  },
  "qwen3.8-27b-ms": {
    provider: "modelscope", model: "Qwen/Qwen3.8-27B", gateway: "modelscope",
    timeoutMs: 20000, rpd: 1000, rpm: 30, cost: "mid", tier: "standard", family: "qwen",
  },
  "kimi-k3.1-ms": {
    provider: "modelscope", model: "moonshotai/Kimi-K3.1-Pro", gateway: "modelscope",
    timeoutMs: 25000, rpd: 1000, rpm: 30, cost: "mid", tier: "deep", family: "kimi",
  },
  "glm-5.2-ms": {
    provider: "modelscope", model: "ZhipuAI/GLM-5.2", gateway: "modelscope",
    timeoutMs: 20000, rpd: 1000, rpm: 30, cost: "mid", tier: "standard", family: "glm",
  },

  // ---------- Requesty ----------
  "nemotron-3-ultra": {
    provider: "requesty", model: "nvidia/nemotron-3-ultra-550b-a55b", gateway: "requesty",
    timeoutMs: 25000, rpd: 200, rpm: 20, cost: "expensive", tier: "deep", family: "nemotron",
  },
  "nemotron-3.5-lightning": {
    provider: "requesty", model: "nvidia/nemotron-3.5-lightning-30b-a3b", gateway: "requesty",
    timeoutMs: 15000, rpd: 200, rpm: 20, cost: "cheap", tier: "fast", family: "nemotron",
  },
  "gemma-4-31b-rq": {
    provider: "requesty", model: "google/gemma-4-31b-it", gateway: "requesty",
    timeoutMs: 20000, rpd: 200, rpm: 20, cost: "mid", tier: "standard", family: "gemma",
  },
  "nemotron-3-nano-omni": {
    provider: "requesty", model: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", gateway: "requesty",
    timeoutMs: 20000, rpd: 200, rpm: 20, cost: "mid", tier: "standard", family: "nemotron",
  },

  // ---------- InferX ----------
  "deepseek-v4-flash-0731": {
    provider: "inferx", model: "deepseek-v4-flash-0731", gateway: "inferx",
    timeoutMs: 20000, rpd: 1000, rpm: 60, cost: "mid", tier: "standard", family: "deepseek",
  },
  "glm-5.3-flash-ix": {
    provider: "inferx", model: "glm-5.3-flash", gateway: "inferx",
    timeoutMs: 15000, rpd: 1000, rpm: 60, cost: "cheap", tier: "fast", family: "glm",
  },
  "gpt-oss-20b-ix": {
    provider: "inferx", model: "gpt-oss-20b", gateway: "inferx",
    timeoutMs: 15000, rpd: 1000, rpm: 60, cost: "cheap", tier: "fast", family: "gpt-oss",
  },
  "qwen3.8-27b-ix": {
    provider: "inferx", model: "Qwen3.8-27B-FP8", gateway: "inferx",
    timeoutMs: 20000, rpd: 1000, rpm: 60, cost: "mid", tier: "standard", family: "qwen",
  },

  // ---------- Liquid AI ----------
  "lfm3-1.7b": {
    provider: "liquid", model: "lfm3-1.7b", gateway: "liquid",
    timeoutMs: 15000, rpd: 1000, rpm: 60, cost: "cheap", tier: "fast", family: "lfm",
  },
  "lfm2.5-24b-a2b": {
    provider: "liquid", model: "lfm2.5-24b-a2b", gateway: "liquid",
    timeoutMs: 20000, rpd: 1000, rpm: 60, cost: "mid", tier: "standard", family: "lfm",
  },
};

// Дефолтные модели по тиру. Порядок важен: первая — основная, остальные — резервы.
const DEFAULT_MODELS_BY_TIER: Record<TaskTier, string[]> = {
  fast: [
    "gemini-3.5-flash-lite",
    "gpt-oss-20b",
    "llama-3.1-8b-instant",
    "nemotron-3.5-lightning",
    "lfm3-1.7b",
    "glm-5.3-flash-ix",
    "qwen3.8-27b-ms",
  ],
  standard: [
    "gpt-oss-120b",
    "gemma-4-31b-rq",
    "deepseek-chat",
    "qwen3.8-27b-ix",
    "llama-3.3-70b",
    "mistral-small-latest",
  ],
  deep: [
    "deepseek-reasoner",
    "nemotron-3-ultra",
    "deepseek-v4-pro-ms",
    "kimi-k3.1-ms",
    "gemini-4-hydrogen",
    "deepseek-r1-32b",
  ],
};

// Модели, которые реально есть у пользователя по ключам (переопределяется probe-результатом).
function availableModels(): string[] {
  return Object.keys(MODEL_TIERS).filter((m) => {
    const cfg = MODEL_TIERS[m];
    const gw = GATEWAYS[cfg.gateway];
    if (!gw.keyEnv) return true;
    return Boolean(env(gw.keyEnv));
  });
}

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

function keyFingerprint(key?: string | null): string {
  if (!key) return "no-key";
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    const chr = key.charCodeAt(i);
    hash = (hash << 5) - hash + chr;
    hash |= 0;
  }
  return Math.abs(hash).toString(16).padStart(8, "0");
}

// ================= СТАТИСТИКА И КВОТЫ =================

const stats = {
  calls: 0,
  failures: 0,
  last: null as { provider: ProviderName; model: string; latencyMs: number; tier: string; at: string } | null,
  lastError: null as string | null,
  models: new Map<string, ModelStat>(),
  gateways: new Map<string, GatewayStat>(),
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

function gatewayStat(gateway: string): GatewayStat {
  let s = stats.gateways.get(gateway);
  if (!s) {
    const gw = GATEWAYS[gateway];
    s = {
      ok: 0,
      fail: 0,
      lastLatencyMs: null,
      cooldownUntil: 0,
      rpmTokens: { count: 0, windowStart: nowMs() },
      rpdUsed: { count: 0, dayStart: nowMs() },
    };
    stats.gateways.set(gateway, s);
  }
  return s;
}

function canUse(model: string): { ok: true; reason?: never } | { ok: false; reason: string } {
  const cfg = MODEL_TIERS[model];
  if (!cfg) return { ok: false, reason: "неизвестная модель" };

  const gw = GATEWAYS[cfg.gateway];
  const t = nowMs();

  const ms = modelStat(model);
  if (t < ms.cooldownUntil) return { ok: false, reason: "модель в коoldown (circuit breaker)" };

  const gs = gatewayStat(cfg.gateway);
  if (t < gs.cooldownUntil) return { ok: false, reason: "шлюз в коoldown (circuit breaker)" };

  if (cfg.rpd > 0) {
    let day = stats.rpdUsed.get(model);
    if (!day || t - day.dayStart > 86400000) day = { count: 0, dayStart: t };
    if (day.count >= cfg.rpd) return { ok: false, reason: `модель: лимит RPD (${cfg.rpd}/день) исчерпан` };
  }
  if (cfg.rpm > 0) {
    let win = stats.rpmTokens.get(model);
    if (!win || t - win.windowStart > 60000) win = { count: 0, windowStart: t };
    if (win.count >= cfg.rpm) return { ok: false, reason: `модель: лимит RPM (${cfg.rpm}/мин) исчерпан` };
  }

  if (gw.rpd > 0) {
    let day = stats.rpdUsed.get(`gw:${cfg.gateway}`);
    if (!day || t - day.dayStart > 86400000) day = { count: 0, dayStart: t };
    if (day.count >= gw.rpd) return { ok: false, reason: `шлюз ${gw.name}: лимит RPD (${gw.rpd}/день) исчерпан` };
  }
  if (gw.rpm > 0) {
    let win = stats.rpmTokens.get(`gw:${cfg.gateway}`);
    if (!win || t - win.windowStart > 60000) win = { count: 0, windowStart: t };
    if (win.count >= gw.rpm) return { ok: false, reason: `шлюз ${gw.name}: лимит RPM (${gw.rpm}/мин) исчерпан` };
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

  let gday = stats.rpdUsed.get(`gw:${cfg.gateway}`);
  if (!gday || t - gday.dayStart > 86400000) gday = { count: 0, dayStart: t };
  gday.count += 1;
  stats.rpdUsed.set(`gw:${cfg.gateway}`, gday);
  let gwin = stats.rpmTokens.get(`gw:${cfg.gateway}`);
  if (!gwin || t - gwin.windowStart > 60000) gwin = { count: 0, windowStart: t };
  gwin.count += 1;
  stats.rpmTokens.set(`gw:${cfg.gateway}`, gwin);
}

function recordResult(model: string, ok: boolean, latencyMs: number): void {
  const cfg = MODEL_TIERS[model];
  const ms = modelStat(model);
  if (ok) { ms.ok += 1; } else { ms.fail += 1; }
  ms.lastLatencyMs = latencyMs;
  if (!ok && ms.fail >= 3) ms.cooldownUntil = nowMs() + 1800000;
  else if (ok) ms.fail = Math.max(0, ms.fail - 1);

  const gs = gatewayStat(cfg.gateway);
  if (ok) { gs.ok += 1; } else { gs.fail += 1; }
  gs.lastLatencyMs = latencyMs;
  if (!ok && gs.fail >= 3) gs.cooldownUntil = nowMs() + 1800000;
  else if (ok) gs.fail = Math.max(0, gs.fail - 1);
}

export function getStats(): RouterStats {
  const models: ModelStatEntry[] = [];
  for (const [model, s] of stats.models) {
    const cfg = MODEL_TIERS[model];
    const gw = GATEWAYS[cfg.gateway];
    models.push({
      model,
      provider: cfg.provider,
      gateway: cfg.gateway,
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

  const gateways: GatewayStatEntry[] = [];
  for (const [gateway, s] of stats.gateways) {
    const gw = GATEWAYS[gateway];
    gateways.push({
      gateway,
      ok: s.ok,
      fail: s.fail,
      lastLatencyMs: s.lastLatencyMs,
      cooldownUntil: s.cooldownUntil,
      remainingRpd: gw.rpd > 0 ? Math.max(0, gw.rpd - (stats.rpdUsed.get(`gw:${gateway}`)?.count ?? 0)) : -1,
      remainingRpm: gw.rpm > 0 ? Math.max(0, gw.rpm - (stats.rpmTokens.get(`gw:${gateway}`)?.count ?? 0)) : -1,
    });
  }
  gateways.sort((a, b) => b.ok - a.ok || a.gateway.localeCompare(b.gateway));

  return {
    calls: stats.calls,
    failures: stats.failures,
    last: stats.last,
    lastError: stats.lastError,
    models,
    gateways,
  };
}

// ================= ПРОВАЙДЕРЫ =================

type CallOutcome =
  | { ok: true; text: string }
  | { ok: false; error: string; retryable: boolean; fatal: boolean; status?: number };

function apiError(json: any): string {
  const e = json?.error;
  if (e && typeof e.message === "string") return e.message;
  if (e && typeof e.message === "object" && e.message?.message) return e.message.message;
  return "неизвестная ошибка";
}

function failureReason(err: unknown): string {
  const e = err as { name?: string; message?: string };
  if (e?.name === "AbortError") return "таймаут / отменено";
  return e?.message ?? String(err);
}

async function postJson(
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

async function callGoogle(model: string, request: ChatRequest, timeoutMs: number): Promise<CallOutcome> {
  const key = env("GEMINI_API_KEY") ?? env("GOOGLE_AI_API_KEY");
  if (!key) return { ok: false, error: "нет GEMINI_API_KEY", retryable: false, fatal: true };

  const body: any = {
    model,
    input: transcript(request.messages),
    stream: false,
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
    const res = await postJson(
      "https://generativelanguage.googleapis.com/v1beta/interactions",
      body,
      { "x-goog-api-key": key },
      timeoutMs,
    );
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
    stream: false,
    temperature: 0.6,
    max_tokens: num("LLM_MAX_OUTPUT_TOKENS", 1200),
  };

  try {
    const res = await postJson(`${baseUrl}/chat/completions`, body, { authorization: `Bearer ${key}` }, timeoutMs);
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

async function callCloudflare(model: string, request: ChatRequest, timeoutMs: number): Promise<CallOutcome> {
  const key = env("CLOUDFLARE_API_TOKEN");
  const accountId = env("CLOUDFLARE_ACCOUNT_ID");
  if (!key) return { ok: false, error: "нет CLOUDFLARE_API_TOKEN", retryable: false, fatal: false };
  if (!accountId) return { ok: false, error: "нет CLOUDFLARE_ACCOUNT_ID", retryable: false, fatal: false };

  const messages: any[] = [];
  if (request.system) messages.push({ role: "system", content: request.system });
  for (const m of request.messages) messages.push({ role: m.role, content: m.content });

  const body = {
    messages,
    stream: false,
    temperature: 0.6,
    max_tokens: num("LLM_MAX_OUTPUT_TOKENS", 1200),
  };

  try {
    const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`;
    const res = await postJson(url, body, { authorization: `Bearer ${key}` }, timeoutMs);
    if (res.status >= 200 && res.status < 300) {
      const content =
        res.json?.choices?.[0]?.message?.content ??
        res.json?.result?.response ??
        res.json?.result?.text;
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
    const res = await fetch(`${baseUrl}/chat/completions`, {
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

async function streamCloudflare(model: string, request: ChatRequest, timeoutMs: number, onChunk: StreamHandler): Promise<{ ok: boolean; error?: string }> {
  const key = env("CLOUDFLARE_API_TOKEN");
  const accountId = env("CLOUDFLARE_ACCOUNT_ID");
  if (!key || !accountId) return { ok: false, error: "нет CLOUDFLARE_API_TOKEN или CLOUDFLARE_ACCOUNT_ID" };
  const messages: any[] = [];
  if (request.system) messages.push({ role: "system", content: request.system });
  for (const m of request.messages) messages.push({ role: m.role, content: m.content });
  const body = { model, messages, stream: true, temperature: 0.6, max_tokens: num("LLM_MAX_OUTPUT_TOKENS", 1200) };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`;
    const res = await fetch(url, {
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
  const all = [...DEFAULT_MODELS_BY_TIER[tier]];
  return all.filter((m) => {
    const cfg = MODEL_TIERS[m];
    if (!cfg) return false;
    const gw = GATEWAYS[cfg.gateway];
    if (!gw.keyEnv) return true;
    return Boolean(env(gw.keyEnv));
  });
}

// ================= ОСНОВНОЙ ЧАТ =================

const HEDGE_DEFAULT_MS = num("LLM_HEDGE_MS", 1200);

export async function chat(request: ChatRequest): Promise<ChatResult> {
  if (!Array.isArray(request.messages) || request.messages.length === 0) throw new RouterError("Пустой запрос: нет сообщений");
  const tier = classifyTier(request.messages, request.tier);
  const timeoutMs = request.timeoutMs ?? num("LLM_TIMEOUT_MS", 45000);
  const hedgeMs = request.hedgeMs ?? HEDGE_DEFAULT_MS;
  const models = modelsForTier(tier);
  if (models.length === 0) throw new RouterError("Нет доступных моделей для данного тира — проверьте ключи в .env.local");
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
        case "cloudflare": outcome = await callCloudflare(model, request, timeoutMs); break;
        case "groq":
        case "deepseek":
        case "modelscope":
        case "requesty":
        case "inferx":
        case "liquid": {
          const gw = GATEWAYS[cfg.gateway];
          outcome = await callOpenAICompatible(cfg.provider, gw.baseUrl, model, request, timeoutMs, gw.keyEnv!);
          break;
        }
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
      console.log(`[llm] ${cfg.provider}/${model} ok ${latency}ms tier=${tier} gw=${cfg.gateway}`);
      return { text: outcome.text, provider: cfg.provider, model, latencyMs: latency, attempts, tier };
    }
    stats.failures += 1;
    stats.lastError = `${model}: ${outcome.error}`;
    errors.push(`${model}: ${outcome.error}`);
    console.warn(`[llm] ${cfg.provider}/${model} ошибка ${latency}ms — ${outcome.error}`);
    if (outcome.fatal) throw new RouterError(`Провайдер ${cfg.provider} отказал в доступе`, errors);
    return null;
  };

  const primary = models[0];
  const backups = models.slice(1);
  const hedgeDelay = hedgeMs > 0 ? hedgeMs : 0;

  const primaryResult = await runModel(primary);
  if (primaryResult) return primaryResult;

  if (backups.length > 0 && hedgeDelay >= 0) {
    const backup = backups[0];
    const backupPromise = (async () => {
      await sleep(hedgeDelay);
      return runModel(backup);
    })();
    const backupResult = await backupPromise;
    if (backupResult) return backupResult;
  }

  for (const model of backups) {
    const result = await runModel(model);
    if (result) return result;
  }

  throw new RouterError("Все модели недоступны", errors);
}

// ================= СТРИМИНГ ЧАТ =================

export async function chatStream(request: ChatRequest, onChunk: StreamHandler): Promise<{ provider: ProviderName; model: string; tier: TaskTier; attempts: number }> {
  if (!Array.isArray(request.messages) || request.messages.length === 0) throw new RouterError("Пустой запрос: нет сообщений");
  const tier = classifyTier(request.messages, request.tier);
  const timeoutMs = request.timeoutMs ?? num("LLM_TIMEOUT_MS", 45000);
  const hedgeMs = request.hedgeMs ?? HEDGE_DEFAULT_MS;
  const models = modelsForTier(tier);
  if (models.length === 0) throw new RouterError("Нет доступных моделей для данного тира — проверьте ключи в .env.local");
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
      if (cfg.provider === "google") {
        result = await streamGoogle(model, request, timeoutMs, onChunk);
      } else if (cfg.provider === "cloudflare") {
        result = await streamCloudflare(model, request, timeoutMs, onChunk);
      } else {
        const gw = GATEWAYS[cfg.gateway];
        result = await streamOpenAICompatible(cfg.provider, gw.baseUrl, model, request, timeoutMs, gw.keyEnv!, onChunk);
      }
    } catch (err) {
      result = { ok: false, error: failureReason(err) };
    }
    const latency = nowMs() - started;
    recordResult(model, result.ok, latency);
    if (result.ok) {
      stats.last = { provider: cfg.provider, model, latencyMs: latency, tier, at: new Date().toISOString() };
      console.log(`[llm stream] ${cfg.provider}/${model} ok ${latency}ms tier=${tier} gw=${cfg.gateway}`);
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

  const r1 = await streamModel(primary);
  if (r1.ok) return { provider: MODEL_TIERS[primary].provider, model: primary, tier, attempts };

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
