// scripts/probe.ts — проверка ключей LLM-провайдеров
// Запуск: npx tsx scripts/probe.ts  (в Codespace, после npm install)
// Читает .env.local, не печатает ключи — только отпечатки.

import * as fs from "node:fs";
import * as path from "node:path";

const root = process.cwd();
const envPath = path.join(root, ".env.local");

// --- загрузка .env.local вручную (чтобы не зависеть от dotenv) ---
function loadEnv(file: string): Record<string, string> {
  const env: Record<string, string> = {};
  try {
    const text = fs.readFileSync(file, "utf8");
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq < 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1");
      env[key] = val;
    }
  } catch {
    // файла нет — ок, ключи всё равно могут быть в process.env
  }
  return env;
}

const envVars = loadEnv(envPath);
for (const [k, v] of Object.entries(envVars)) {
  if (!(k in process.env)) process.env[k] = v;
}

function env(name: string): string | undefined {
  const v = process.env[name];
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t.length > 0 ? t : undefined;
}

function fp(key?: string | null): string {
  if (!key) return "no-key";
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = (hash << 5) - hash + key.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash).toString(16).padStart(8, "0");
}

// --- шлюзы и тестовые модели ---
type ProbeResult = {
  gateway: string;
  provider: string;
  keyFp: string;
  hasKey: boolean;
  modelsList: string[] | null;
  modelsError: string | null;
  testFast: TestOutcome | null;
  testJson: TestOutcome | null;
};

type TestOutcome = {
  model: string;
  ok: boolean;
  latencyMs: number;
  status?: number;
  error?: string;
  ttftMs?: number;
  chars?: number;
};

const GATEWAYS: Record<string, { baseUrl: string; keyEnv: string | null; modelsUrl?: string }> = {
  google: { baseUrl: "https://generativelanguage.googleapis.com/v1beta", keyEnv: "GEMINI_API_KEY", modelsUrl: "https://generativelanguage.googleapis.com/v1beta/models" },
  groq: { baseUrl: "https://api.groq.com/openai/v1", keyEnv: "GROQ_API_KEY", modelsUrl: "https://api.groq.com/openai/v1/models" },
  deepseek: { baseUrl: "https://api.deepseek.com/v1", keyEnv: "DEEPSEEK_API_KEY", modelsUrl: "https://api.deepseek.com/v1/models" },
  cloudflare: { baseUrl: "https://api.cloudflare.com/client/v4/accounts", keyEnv: "CLOUDFLARE_API_TOKEN", modelsUrl: undefined },
  modelscope: { baseUrl: "https://api-inference.modelscope.cn/v1", keyEnv: "MODELSCOPE_API_KEY", modelsUrl: "https://api-inference.modelscope.cn/v1/models" },
  requesty: { baseUrl: "https://router.requesty.ai/v1", keyEnv: "REQUESTY_API_KEY", modelsUrl: "https://router.requesty.ai/v1/models" },
  inferx: { baseUrl: "https://model.inferx.net/endpoints/v1", keyEnv: "INFERX_API_KEY", modelsUrl: "https://model.inferx.net/endpoints/v1/models" },
  liquid: { baseUrl: "https://api.liquid.ai/v1", keyEnv: "LIQUID_API_KEY", modelsUrl: "https://api.liquid.ai/v1/models" },
};
// Временно отключён: api.liquid.ai/v1/models отдаёт HTML, а не JSON.
delete GATEWAYS.liquid;
delete TEST_MODELS.liquid;

// Тестовые модели для каждого шлюза (попробуем их, если есть в списке)
const TEST_MODELS: Record<string, string[]> = {
  google: ["gemini-3.5-flash-lite", "gemini-4-hydrogen"],
  groq: ["gpt-oss-20b", "gpt-oss-120b", "qwen/qwen3.8-27b"],
  deepseek: ["deepseek-chat", "deepseek-reasoner"],
  cloudflare: ["@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/meta/llama-3.1-8b-instruct"],
  modelscope: ["Qwen/Qwen3.8-27B", "deepseek-ai/DeepSeek-V4-Pro"],
  requesty: ["nvidia/nemotron-3-ultra-550b-a55b", "nvidia/nemotron-3.5-lightning-30b-a3b"],
  inferx: ["deepseek-v4-flash-0731", "glm-5.3-flash"],
  liquid: ["lfm3-1.7b", "lfm2.5-24b-a2b"],
};

const TEST_PROMPTS = {
  short: "Отзовись одним словом: ок.",
  json: 'Верни строго JSON без пояснений: {"ok": true, "lang": "ru"}.',
};

async function fetchWithTimeout(url: string, opts: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function listModels(gateway: string, cfg: { baseUrl: string; keyEnv: string | null; modelsUrl?: string }): Promise<{ list: string[] | null; error: string | null }> {
  if (!cfg.modelsUrl) return { list: null, error: "нет эндпоинта /models" };
  const key = cfg.keyEnv ? env(cfg.keyEnv) : null;
  if (!key) return { list: null, error: "нет ключа" };
  try {
    const res = await fetchWithTimeout(cfg.modelsUrl, { headers: { authorization: `Bearer ${key}` } }, 15000);
    if (!res.ok) return { list: null, error: `HTTP ${res.status}` };
    const json = await res.json();
    const list: string[] = [];
    if (Array.isArray(json?.data)) {
      for (const item of json.data) list.push(item.id ?? item.name ?? String(item));
    } else if (Array.isArray(json)) {
      for (const item of json) list.push(item.id ?? item.name ?? String(item));
    }
    return { list, error: null };
  } catch (e) {
    return { list: null, error: String(e).slice(0, 120) };
  }
}

async function chatTest(
  gateway: string,
  model: string,
  prompt: string,
  timeoutMs: number,
): Promise<TestOutcome> {
  const cfg = GATEWAYS[gateway];
  if (!cfg) return { model, ok: false, latencyMs: 0, error: "неизвестный шлюз" };
  const key = cfg.keyEnv ? env(cfg.keyEnv) : null;

  let url: string;
  let headers: Record<string, string> = { "content-type": "application/json" };
  let body: any;

  if (gateway === "google") {
    url = `${cfg.baseUrl}/interactions`;
    headers = { "content-type": "application/json", "x-goog-api-key": key! };
    body = { model, input: prompt, stream: false, store: false };
  } else if (gateway === "cloudflare") {
    const accountId = env("CLOUDFLARE_ACCOUNT_ID");
    if (!key || !accountId) return { model, ok: false, latencyMs: 0, error: "нет ключа или account_id" };
    url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`;
    headers = { "content-type": "application/json", authorization: `Bearer ${key}` };
    body = { model, messages: [{ role: "user", content: prompt }], stream: false, temperature: 0.6, max_tokens: 200 };
  } else {
    url = `${cfg.baseUrl}/chat/completions`;
    if (key) headers.authorization = `Bearer ${key}`;
    body = { model, messages: [{ role: "user", content: prompt }], stream: false, temperature: 0.6, max_tokens: 200 };
  }

  const started = Date.now();
  let ttftMs: number | undefined;
  try {
    const res = await fetchWithTimeout(url, { method: "POST", headers, body: JSON.stringify(body) }, timeoutMs);
    const raw = await res.text();
    let json: any = null;
    try { json = JSON.parse(raw); } catch { json = null; }

    let text = "";
    if (gateway === "google") {
      const steps = Array.isArray(json?.steps) ? json.steps : [];
      for (const step of steps) {
        if (step.type === "model_output" && Array.isArray(step.content)) {
          for (const block of step.content) {
            if (block.type === "text" && typeof block.text === "string") text += block.text;
          }
        }
      }
    } else if (gateway === "cloudflare") {
      text = json?.choices?.[0]?.message?.content ?? json?.result?.response ?? json?.result?.text ?? "";
    } else {
      text = json?.choices?.[0]?.message?.content ?? "";
    }

    const ok = res.ok && text.trim().length > 0;
    return {
      model,
      ok,
      latencyMs: Date.now() - started,
      status: res.status,
      error: ok ? undefined : `HTTP ${res.status}: ${raw.slice(0, 120)}`,
      chars: text.length,
    };
  } catch (e) {
    return { model, ok: false, latencyMs: Date.now() - started, error: String(e).slice(0, 120) };
  }
}

async function probeGateway(gateway: string, cfg: { baseUrl: string; keyEnv: string | null; modelsUrl?: string }): Promise<ProbeResult> {
  const key = cfg.keyEnv ? env(cfg.keyEnv) : null;
  const hasKey = Boolean(key);

  const { list, error: modelsError } = await listModels(gateway, cfg);

  // Тестируем первые 2 модели из списка тестовых, которые есть в доступных (или просто первые 2 из тестовых)
  const candidates = TEST_MODELS[gateway] ?? [];
  const available = list ?? candidates;
  const toTest = available.slice(0, 2);

  const testFast = toTest.length > 0 ? await chatTest(gateway, toTest[0], TEST_PROMPTS.short, 15000) : null;
  const testJson = toTest.length > 1 ? await chatTest(gateway, toTest[1], TEST_PROMPTS.json, 15000) : null;

  return {
    gateway,
    provider: cfg.keyEnv ? "openai-compatible" : "native",
    keyFp: fp(key),
    hasKey,
    modelsList: list,
    modelsError,
    testFast,
    testJson,
  };
}

async function main(): Promise<void> {
  const gateways = Object.entries(GATEWAYS);
  const results: ProbeResult[] = [];

  console.log("🔍 Probe LLM-шлюзов\n");

  for (const [gateway, cfg] of gateways) {
    process.stdout.write(`  ${gateway}… `);
    const r = await probeGateway(gateway, cfg);
    results.push(r);
    console.log(r.hasKey ? "ключ есть" : "ключа нет");
  }

  // Отчёт
  console.log("\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log("Шлюз          Ключ    Модели (/models)   Быстрый тест    JSON-тест");
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");

  for (const r of results) {
    const gwName = r.gateway.padEnd(13);
    const keyCol = r.hasKey ? `✅ ${r.keyFp}` : "❌   —";
    const modelsCol = r.modelsList ? `${r.modelsList.length} шт.` : (r.modelsError ?? "—").padEnd(16);
    const fastCol = r.testFast
      ? `${r.testFast.ok ? "✅" : "❌"} ${r.testFast.latencyMs}мс${r.testFast.chars ? ` (${r.testFast.chars}ч)` : ""}`
      : "—";
    const jsonCol = r.testJson
      ? `${r.testJson.ok ? "✅" : "❌"} ${r.testJson.latencyMs}мс${r.testJson.chars ? ` (${r.testJson.chars}ч)` : ""}`
      : "—";
    console.log(`${gwName} ${keyCol.padEnd(10)} ${modelsCol} ${fastCol.padEnd(18)} ${jsonCol}`);
  }

  // Сохранение
  const dir = path.join(root, "data", "health");
  fs.mkdirSync(dir, { recursive: true });
  const report = {
    generatedAt: new Date().toISOString(),
    gateways: results.map((r) => ({
      gateway: r.gateway,
      keyFp: r.keyFp,
      hasKey: r.hasKey,
      modelsCount: r.modelsList?.length ?? 0,
      modelsError: r.modelsError,
      testFast: r.testFast,
      testJson: r.testJson,
    })),
  };
  fs.writeFileSync(path.join(dir, "latest.json"), JSON.stringify(report, null, 2));
  console.log(`\n💾 Отчёт сохранён: data/health/latest.json`);

  // Вывод рекомендаций
  console.log("\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log("Рекомендации по роутингу:");
  const alive = results.filter((r) => r.hasKey && r.testFast?.ok);
  if (alive.length === 0) {
    console.log("  ⚠️  Ни один шлюз не прошёл тест. Проверьте ключи и балансы.");
  } else {
    for (const r of alive.slice(0, 3)) {
      console.log(`  • ${r.gateway} (${r.keyFp}) — отвечает за ${r.testFast.latencyMs}мс, можно использовать.`);
    }
  }
  const dead = results.filter((r) => r.hasKey && !r.testFast?.ok);
  for (const r of dead) {
    console.log(`  • ${r.gateway} (${r.keyFp}) — не отвечает (${r.testFast?.error ?? r.modelsError}). Резерв только.`);
  }
}

main().catch((e) => {
  console.error("Fatal:", e);
  process.exit(1);
});
