import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export type LlmProtocol = "openai" | "openai-responses" | "anthropic";
export type LlmPoolStrategy = "priority" | "round-robin" | "random-weighted";
export type LlmTaskType = "gate" | "viewpoint" | "digest" | "ping";
export type SignalLevel = "major" | "delta" | "repeat" | "noise";
export type PushMinLevel = "delta" | "major";

export interface LlmConfig {
  protocol: LlmProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  headers?: Record<string, string>;
}

export interface LlmNodeConfig {
  id: string;
  name: string;
  protocol: LlmProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  priority: number;
  weight: number;
  timeoutMs: number;
  enabled: boolean;
  tags: string[];
  headers?: Record<string, string>;
}

export interface LlmPoolConfig {
  source: "file" | "env";
  filePath?: string;
  strategy: LlmPoolStrategy;
  cooldownSeconds: number;
  maxRetriesPerNode: number;
  default: Partial<Record<"gate" | "viewpoint" | "digest", string[]>>;
  nodes: LlmNodeConfig[];
}

export interface WebhookConfig {
  feishu?: {
    url: string;
    secret?: string;
  };
  dingtalk?: {
    url: string;
    secret?: string;
  };
  wecom?: {
    url: string;
  };
}

export interface PollingConfig {
  peakSeconds: number;
  offpeakSeconds: number;
  requestDelayMs: number;
}

export interface PathConfig {
  dataDir: string;
  dbPath: string;
  notesDir: string;
  bloggersFile: string;
  llmPoolFile: string;
}

export interface BloggerConfig {
  id: string;
  alias?: string;
  playbookFile?: string;
  trackPosts: boolean;
  trackAuthorReplies: boolean;
  trackCrossReplies: boolean;
  maxActiveTopics: number;
  maxReplyTopics: number;
}

export interface MarketConfig {
  enabled: boolean;
  historyDir?: string;
  localCacheDir: string;
  autoFetch: boolean;
  windowDays: number;
}

export interface AppConfig {
  tgbCookie?: string;
  llm: LlmConfig;
  llmPool: LlmPoolConfig;
  market: MarketConfig;
  pushMinLevel: PushMinLevel;
  retentionDays: number;
  webhooks: WebhookConfig;
  polling: PollingConfig;
  paths: PathConfig;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === null || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parseBooleanEnv(raw: string | undefined, fallback: boolean): boolean {
  if (!raw) return fallback;
  const v = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  return fallback;
}

function normalizeProtocol(raw: string | undefined): LlmProtocol {
  const value = (raw || "openai").trim().toLowerCase();
  if (value === "anthropic" || value === "claude") return "anthropic";
  if (value === "openai-responses" || value === "responses") return "openai-responses";
  return "openai";
}

function optionalEnv(name: string): string | undefined {
  const val = process.env[name]?.trim();
  return val ? val : undefined;
}

/**
 * 解析 .env 文本（支持注释、空行、export 前缀、单双引号以及值中包含 '=' 如 Cookie）。
 */
export function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) {
      line = line.slice("export ".length).trim();
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    if (!key) continue;
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

/**
 * 从磁盘重新加载 .env 并更新 process.env（用于 watch 模式热更新配置）。
 */
export function reloadDotEnv(envFilePath?: string): void {
  const target = resolve(envFilePath || ".env");
  if (!existsSync(target)) return;
  const parsed = parseDotEnv(readFileSync(target, "utf8"));
  for (const [key, val] of Object.entries(parsed)) {
    process.env[key] = val;
  }
}

/**
 * 展开配置字符串中的 ${VAR_NAME} 环境变量占位符。
 */
export function expandEnvPlaceholders(value: string, env: Record<string, string | undefined> = process.env): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, varName: string) => {
    return env[varName]?.trim() ?? "";
  });
}

function expandHeaders(
  raw: unknown,
  env: Record<string, string | undefined> = process.env,
): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key || v === undefined || v === null) continue;
    headers[key] = expandEnvPlaceholders(String(v).trim(), env);
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

function normalizeStrategy(raw: unknown): LlmPoolStrategy {
  const val = String(raw || "priority").trim().toLowerCase();
  if (val === "round-robin" || val === "round_robin" || val === "rr") return "round-robin";
  if (val === "random-weighted" || val === "random_weighted" || val === "weighted") return "random-weighted";
  return "priority";
}

/**
 * 加载大模型号池配置；若 poolFile 不存在，则自动将 .env 单模型配置包装为单节点号池。
 */
export function loadLlmPool(
  poolFile: string,
  fallbackLlm: LlmConfig,
  env: Record<string, string | undefined> = process.env,
): LlmPoolConfig {
  if (!existsSync(poolFile)) {
    return {
      source: "env",
      strategy: "priority",
      cooldownSeconds: 180,
      maxRetriesPerNode: 1,
      default: {},
      nodes: [
        {
          id: "env-default",
          name: "环境变量默认模型",
          protocol: fallbackLlm.protocol,
          baseUrl: fallbackLlm.baseUrl,
          apiKey: fallbackLlm.apiKey,
          model: fallbackLlm.model,
          priority: 1,
          weight: 1,
          timeoutMs: fallbackLlm.timeoutMs,
          enabled: Boolean(fallbackLlm.apiKey),
          tags: ["default"],
          headers: fallbackLlm.headers,
        },
      ],
    };
  }

  const rawText = readFileSync(poolFile, "utf8");
  const parsed = JSON.parse(rawText) as {
    strategy?: unknown;
    cooldownSeconds?: unknown;
    maxRetriesPerNode?: unknown;
    default?: { gate?: unknown; viewpoint?: unknown; digest?: unknown };
    nodes?: Array<Record<string, unknown>>;
  };

  if (!parsed || !Array.isArray(parsed.nodes) || parsed.nodes.length === 0) {
    throw new Error(`号池配置文件 ${poolFile} 必须包含非空的 nodes 数组`);
  }

  const seenIds = new Set<string>();
  const nodes: LlmNodeConfig[] = parsed.nodes.map((raw, index) => {
    const id = String(raw.id || "").trim();
    if (!id) {
      throw new Error(`号池配置文件 ${poolFile} 中第 ${index + 1} 个节点缺少 id`);
    }
    if (seenIds.has(id)) {
      throw new Error(`号池配置文件 ${poolFile} 中存在重复节点 id: ${id}`);
    }
    seenIds.add(id);

    const priorityRaw = Number(raw.priority);
    const weightRaw = Number(raw.weight);
    const timeoutRaw = Number(raw.timeoutMs);

    return {
      id,
      name: String(raw.name || id).trim(),
      protocol: normalizeProtocol(raw.protocol ? String(raw.protocol) : fallbackLlm.protocol),
      baseUrl: expandEnvPlaceholders(String(raw.baseUrl || fallbackLlm.baseUrl).trim(), env),
      apiKey: expandEnvPlaceholders(String(raw.apiKey || "").trim(), env),
      model: String(raw.model || fallbackLlm.model).trim(),
      priority: Number.isFinite(priorityRaw) && priorityRaw > 0 ? priorityRaw : index + 1,
      weight: Number.isFinite(weightRaw) && weightRaw > 0 ? weightRaw : 1,
      timeoutMs: Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : fallbackLlm.timeoutMs,
      enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
      tags: Array.isArray(raw.tags) ? raw.tags.map((t) => String(t).trim()).filter(Boolean) : [],
      headers: expandHeaders(raw.headers, env),
    };
  });

  const cooldownNum = Number(parsed.cooldownSeconds);
  const retriesNum = Number(parsed.maxRetriesPerNode);
  const defaultRouting: Partial<Record<"gate" | "viewpoint" | "digest", string[]>> = {};
  if (Array.isArray(parsed.default?.gate)) {
    defaultRouting.gate = parsed.default.gate.map((x) => String(x).trim()).filter(Boolean);
  }
  if (Array.isArray(parsed.default?.viewpoint)) {
    defaultRouting.viewpoint = parsed.default.viewpoint.map((x) => String(x).trim()).filter(Boolean);
  }
  if (Array.isArray(parsed.default?.digest)) {
    defaultRouting.digest = parsed.default.digest.map((x) => String(x).trim()).filter(Boolean);
  }

  return {
    source: "file",
    filePath: poolFile,
    strategy: normalizeStrategy(parsed.strategy),
    cooldownSeconds: Number.isFinite(cooldownNum) && cooldownNum > 0 ? cooldownNum : 180,
    maxRetriesPerNode: Number.isFinite(retriesNum) && retriesNum >= 0 ? Math.floor(retriesNum) : 1,
    default: defaultRouting,
    nodes,
  };
}

/**
 * 从环境变量加载应用配置（Bun 会自动加载当前目录 .env）。
 */
export function loadAppConfig(options: { bloggersFile?: string; llmPoolFile?: string } = {}): AppConfig {
  const dataDir = resolve(optionalEnv("DATA_DIR") || "./data");
  const bloggersFile = resolve(options.bloggersFile || optionalEnv("BLOGGERS_FILE") || "./bloggers.json");
  const llmPoolFile = resolve(options.llmPoolFile || optionalEnv("LLM_POOL_FILE") || "./llm-pool.json");

  const feishuUrl = optionalEnv("FEISHU_WEBHOOK_URL");
  const dingtalkUrl = optionalEnv("DINGTALK_WEBHOOK_URL");
  const wecomUrl = optionalEnv("WECOM_WEBHOOK_URL");

  let llmHeaders: Record<string, string> | undefined;
  const rawHeadersJson = optionalEnv("LLM_HEADERS_JSON");
  if (rawHeadersJson) {
    try {
      llmHeaders = expandHeaders(JSON.parse(rawHeadersJson));
    } catch {
      throw new Error("环境变量 LLM_HEADERS_JSON 不是合法 JSON 对象");
    }
  }

  const llm: LlmConfig = {
    protocol: normalizeProtocol(process.env.LLM_PROTOCOL),
    baseUrl: optionalEnv("LLM_BASE_URL") || "https://api.openai.com/v1",
    apiKey: optionalEnv("LLM_API_KEY") || "",
    model: optionalEnv("LLM_MODEL") || "gpt-4o-mini",
    timeoutMs: parsePositiveInt(process.env.LLM_TIMEOUT_MS, 60_000),
    headers: llmHeaders,
  };

  const rawMarketHistoryDir = optionalEnv("MARKET_HISTORY_DIR");
  const rawPushMin = (optionalEnv("PUSH_MIN_LEVEL") || "delta").toLowerCase();
  const pushMinLevel: PushMinLevel = rawPushMin === "major" ? "major" : "delta";
  const retentionDays = parseNonNegativeInt(process.env.DATA_RETENTION_DAYS, 3);

  return {
    tgbCookie: optionalEnv("TGB_COOKIE"),
    llm,
    llmPool: loadLlmPool(llmPoolFile, llm),
    pushMinLevel,
    retentionDays,
    market: {
      enabled: parseBooleanEnv(process.env.MARKET_CONTEXT_ENABLED, true),
      historyDir: rawMarketHistoryDir ? resolve(rawMarketHistoryDir) : undefined,
      localCacheDir: resolve(dataDir, "market/history"),
      autoFetch: parseBooleanEnv(process.env.MARKET_AUTO_FETCH, true),
      windowDays: parsePositiveInt(process.env.MARKET_WINDOW_DAYS, 5),
    },
    webhooks: {
      feishu: feishuUrl
        ? { url: feishuUrl, secret: optionalEnv("FEISHU_WEBHOOK_SECRET") }
        : undefined,
      dingtalk: dingtalkUrl
        ? { url: dingtalkUrl, secret: optionalEnv("DINGTALK_WEBHOOK_SECRET") }
        : undefined,
      wecom: wecomUrl ? { url: wecomUrl } : undefined,
    },
    polling: {
      peakSeconds: parsePositiveInt(process.env.POLL_PEAK_SECONDS, 120),
      offpeakSeconds: parsePositiveInt(process.env.POLL_OFFPEAK_SECONDS, 600),
      requestDelayMs: parsePositiveInt(process.env.REQUEST_DELAY_MS, 1200),
    },
    paths: {
      dataDir,
      dbPath: resolve(dataDir, "tracker.db"),
      notesDir: resolve(dataDir, "notes"),
      bloggersFile,
      llmPoolFile,
    },
  };
}

export function normalizeBloggerEntry(raw: Partial<BloggerConfig> & { id: string }): BloggerConfig {
  const id = String(raw.id).trim();
  if (!id) throw new Error("博主配置中存在空的 id");
  return {
    id,
    alias: raw.alias?.trim() || undefined,
    playbookFile: raw.playbookFile?.trim() ? resolve(raw.playbookFile.trim()) : undefined,
    trackPosts: raw.trackPosts ?? true,
    trackAuthorReplies: raw.trackAuthorReplies ?? true,
    trackCrossReplies: raw.trackCrossReplies ?? true,
    maxActiveTopics: raw.maxActiveTopics && raw.maxActiveTopics > 0 ? raw.maxActiveTopics : 5,
    maxReplyTopics: raw.maxReplyTopics && raw.maxReplyTopics > 0 ? raw.maxReplyTopics : 5,
  };
}

/**
 * 加载博主列表：优先使用 CLI `--blogger` 单博主覆盖，否则读取 bloggers.json。
 */
export function loadBloggers(bloggersFile: string, inlineBlogger?: string): BloggerConfig[] {
  if (inlineBlogger?.trim()) {
    return [normalizeBloggerEntry({ id: inlineBlogger.trim() })];
  }
  if (!existsSync(bloggersFile)) {
    throw new Error(
      `未找到博主配置文件: ${bloggersFile}\n请先运行 bun run src/index.ts init，或使用 --blogger <博主ID> 直接指定。`,
    );
  }
  const content = readFileSync(bloggersFile, "utf8");
  const parsed = JSON.parse(content) as Array<Partial<BloggerConfig> & { id?: string }>;
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`博主配置文件 ${bloggersFile} 必须是非空 JSON 数组`);
  }
  return parsed.map((entry) => {
    if (!entry || !entry.id) {
      throw new Error(`博主配置文件 ${bloggersFile} 中存在缺少 id 的记录`);
    }
    return normalizeBloggerEntry(entry as Partial<BloggerConfig> & { id: string });
  });
}

/**
 * 判断当前是否处于淘股吧观点高峰时段（北京时间 UTC+8）：
 * - 周一至周五 09:15 - 15:05（盘中）
 * - 每日 19:00 - 23:59（晚间复盘与 23:30 前后早盘操作计划发布高峰）
 */
export function isPeakHour(now: Date = new Date()): boolean {
  // 使用 Asia/Shanghai 时区获取星期与时分
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);

  const get = (type: string) => parts.find((p) => p.type === type)?.value || "";
  const weekday = get("weekday");
  const hour = Number.parseInt(get("hour"), 10) % 24;
  const minute = Number.parseInt(get("minute"), 10);
  const totalMinutes = hour * 60 + minute;

  const isWeekday = !["Sat", "Sun"].includes(weekday);
  const inTradingSession = isWeekday && totalMinutes >= 9 * 60 + 15 && totalMinutes <= 15 * 60 + 5;
  const inEveningPeak = totalMinutes >= 19 * 60 && totalMinutes <= 23 * 60 + 59;
  return inTradingSession || inEveningPeak;
}

/**
 * 计算下一次轮询等待毫秒数（基础间隔 + 0~15% 随机抖动）。
 */
export function nextPollDelayMs(
  polling: PollingConfig,
  overrideSeconds?: number,
  now: Date = new Date(),
  randomFn: () => number = Math.random,
): number {
  const baseSeconds =
    overrideSeconds && overrideSeconds > 0
      ? overrideSeconds
      : isPeakHour(now)
        ? polling.peakSeconds
        : polling.offpeakSeconds;
  const jitterRatio = Math.max(0, Math.min(1, randomFn())) * 0.15;
  return Math.round(baseSeconds * 1000 * (1 + jitterRatio));
}

export function getTodayDateString(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value || "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function formatBeijingTimestamp(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value || "";
  const hour = String(Number.parseInt(get("hour"), 10) % 24).padStart(2, "0");
  return `${get("year")}-${get("month")}-${get("day")} ${hour}:${get("minute")}`;
}

export function parseBeijingTimestampMs(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  const fullMatch = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?$/);
  if (fullMatch) {
    const sec = fullMatch[3] || "00";
    const ms = Date.parse(`${fullMatch[1]}T${fullMatch[2]}:${sec}+08:00`);
    return Number.isFinite(ms) ? ms : null;
  }
  const dateMatch = s.match(/^(\d{4}-\d{2}-\d{2})$/);
  if (dateMatch) {
    const ms = Date.parse(`${dateMatch[1]}T00:00:00+08:00`);
    return Number.isFinite(ms) ? ms : null;
  }
  const fallbackMs = Date.parse(s);
  return Number.isFinite(fallbackMs) ? fallbackMs : null;
}
