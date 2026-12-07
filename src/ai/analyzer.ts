import type { CollectedItem } from "../collector/tgb.ts";
import type { SignalLevel } from "../config.ts";
import type {
  AuctionAnchor,
  ExecutionPlaybook,
  ReviewAction,
  StockStrategy,
  StoredViewpoint,
  ViewpointStance,
} from "../db.ts";
import type { LlmClient } from "./client.ts";
import {
  buildDeltaMessages,
  buildGateMessages,
  buildViewpointMessages,
  type AnalysisPromptContext,
} from "./prompts.ts";

export interface AnalyzedViewpoint {
  isNoise: boolean;
  signalLevel: SignalLevel;
  summary: string;
  mentionedStocks: string[];
  sectors: string[];
  stance: ViewpointStance;
  logic: string;
  actionTrigger: string;
  cycleStage: string;
  patternMatch: string;
  decisionPrediction: string;
  consistencyCheck: string;
  sentimentVerification: string;
  auctionAnchors: AuctionAnchor[];
  stockStrategies: StockStrategy[];
  executionPlaybook: ExecutionPlaybook;
  reviewActions: ReviewAction[];
}

export interface GateResult {
  level: SignalLevel;
  reason: string;
  targetStock: string;
}

const VALID_STANCES = new Set<ViewpointStance>(["看多", "看空", "观望", "纠偏", "中性"]);
const VALID_LEVELS = new Set<SignalLevel>(["major", "delta", "repeat", "noise"]);

const NOISE_PATTERNS = [
  /^(?:谢谢|感谢)(?:打赏|支持|鼓励|分享|点赞|关注)?[！!。.~～\s]*$/i,
  /^(?:顶|顶一下|赞|支持|加油|收到|早安|晚安|打卡|来了|666|哈哈+|牛|学习了|客气了?)[！!。.~～\s]*$/i,
];

/**
 * 极窄前置规则过滤：仅拦截“非主帖 + 无图片 + 无引用提问 + 纯礼貌致谢/空文本”，避免误杀短回复。
 */
export function isObviousNoiseItem(item: CollectedItem): boolean {
  if (item.kind === "post") return false;
  if (item.images.length > 0) return false;
  if (item.context.includes("被引用内容：")) return false;
  const clean = item.content.replace(/\[淘股吧\]/g, "").replace(/\s+/g, " ").trim();
  if (!clean) return true;
  if (clean.length > 16) return false;
  return NOISE_PATTERNS.some((p) => p.test(clean));
}

function extractJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate) as Record<string, unknown>;
  } catch {
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
    }
    throw new Error(`无法解析模型返回的 JSON: ${trimmed.slice(0, 200)}`);
  }
}

function toStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.map((x) => String(x).trim()).filter(Boolean);
}

function normalizeStance(val: unknown): ViewpointStance {
  const s = String(val || "").trim() as ViewpointStance;
  if (VALID_STANCES.has(s)) return s;
  if (s.includes("多")) return "看多";
  if (s.includes("空")) return "看空";
  if (s.includes("纠")) return "纠偏";
  if (s.includes("观望")) return "观望";
  return "中性";
}

function parseAuctionAnchors(val: unknown): AuctionAnchor[] {
  if (!Array.isArray(val)) return [];
  const list: AuctionAnchor[] = [];
  for (const item of val) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const stock = String(o.stock || "").trim();
    if (!stock) continue;
    list.push({
      stock,
      role: String(o.role || "").trim(),
      beatExpectation: String(o.beat_expectation ?? o.beatExpectation ?? "").trim(),
      missExpectation: String(o.miss_expectation ?? o.missExpectation ?? "").trim(),
    });
  }
  return list;
}

function parseStockStrategies(val: unknown): StockStrategy[] {
  if (!Array.isArray(val)) return [];
  const list: StockStrategy[] = [];
  for (const item of val) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const stock = String(o.stock || "").trim();
    if (!stock) continue;
    list.push({
      stock,
      sector: String(o.sector || "").trim(),
      role: String(o.role || "").trim(),
      exceedRule: String(o.exceed_rule ?? o.exceedRule ?? "").trim(),
      buyPlan: String(o.buy_plan ?? o.buyPlan ?? "").trim(),
      abortOrExit: String(o.abort_or_exit ?? o.abortOrExit ?? "").trim(),
    });
  }
  return list;
}

function parseExecutionPlaybook(val: unknown): ExecutionPlaybook {
  if (!val || typeof val !== "object" || Array.isArray(val)) {
    return { goPlan: "", stopPlan: "", forbidden: "" };
  }
  const o = val as Record<string, unknown>;
  return {
    goPlan: String(o.go_plan ?? o.goPlan ?? "").trim(),
    stopPlan: String(o.stop_plan ?? o.stopPlan ?? "").trim(),
    forbidden: String(o.forbidden || "").trim(),
  };
}

function parseReviewActions(val: unknown): ReviewAction[] {
  if (!Array.isArray(val)) return [];
  const list: ReviewAction[] = [];
  for (const item of val) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const stock = String(o.stock || "").trim();
    const action = String(o.action || "").trim();
    const detail = String(o.detail || "").trim();
    const lessonOrStatus = String(o.lesson_or_status ?? o.lessonOrStatus ?? "").trim();
    if (!stock && !action && !detail) continue;
    list.push({
      stock: stock || "仓位/板块",
      action,
      detail,
      lessonOrStatus,
    });
  }
  return list;
}

export function parseGateResponse(raw: string): GateResult {
  const obj = extractJsonObject(raw);
  const rawLevel = String(obj.level || "").trim().toLowerCase() as SignalLevel;
  const level: SignalLevel = VALID_LEVELS.has(rawLevel) ? rawLevel : "delta";
  return {
    level,
    reason: String(obj.reason || "").trim(),
    targetStock: String(obj.target_stock ?? obj.targetStock ?? "").trim(),
  };
}

/**
 * Stage 1 门控分类：区分 major / delta / repeat / noise。
 */
export async function classifyItemGate(
  item: CollectedItem,
  llmClient: LlmClient | null,
  recentHistory: StoredViewpoint[],
  options: { mock?: boolean; selector?: string } = {},
): Promise<GateResult> {
  if (item.kind === "post" || item.content.trim().length >= 260) {
    return { level: "major", reason: "主帖或长篇复盘/计划", targetStock: "" };
  }
  if (isObviousNoiseItem(item)) {
    return { level: "noise", reason: "前置规则过滤纯水贴", targetStock: "" };
  }
  if (options.mock || !llmClient) {
    const clean = item.content.replace(/\s+/g, " ").trim();
    if (NOISE_PATTERNS.some((p) => p.test(clean))) {
      return { level: "noise", reason: "Mock纯互动", targetStock: "" };
    }
    return {
      level: item.context.includes("被引用内容：") ? "delta" : "delta",
      reason: "Mock单票/局部观点",
      targetStock: "",
    };
  }

  const messages = buildGateMessages(item, recentHistory);
  try {
    const raw = await llmClient.complete(messages, {
      task: "gate",
      maxTokens: 180,
      temperature: 0.1,
      selector: options.selector,
    });
    return parseGateResponse(raw);
  } catch {
    // 门控解析异常时保守放行到 delta，避免误丢重要消息
    return { level: "delta", reason: "门控解析降级放行", targetStock: "" };
  }
}

export function parseAnalysisResponse(raw: string, level: SignalLevel = "major"): AnalyzedViewpoint {
  const obj = extractJsonObject(raw);
  const isNoise = Boolean(obj.is_noise ?? obj.isNoise);
  const effectiveLevel: SignalLevel = isNoise ? "noise" : level;
  const summary = String(obj.summary || "").trim() || (isNoise ? "无实质观点" : "观点提取为空");
  return {
    isNoise,
    signalLevel: effectiveLevel,
    summary,
    mentionedStocks: toStringArray(obj.mentioned_stocks ?? obj.mentionedStocks),
    sectors: toStringArray(obj.sectors),
    stance: normalizeStance(obj.stance),
    logic: String(obj.logic || "").trim(),
    actionTrigger: String(obj.action_trigger ?? obj.actionTrigger ?? "").trim(),
    cycleStage: String(obj.cycle_stage ?? obj.cycleStage ?? "").trim(),
    patternMatch: String(obj.pattern_match ?? obj.patternMatch ?? "").trim(),
    decisionPrediction: String(obj.decision_prediction ?? obj.decisionPrediction ?? "").trim(),
    consistencyCheck: String(obj.consistency_check ?? obj.consistencyCheck ?? "").trim(),
    sentimentVerification: String(obj.sentiment_verification ?? obj.sentimentVerification ?? "").trim(),
    auctionAnchors: parseAuctionAnchors(obj.auction_anchors ?? obj.auctionAnchors),
    stockStrategies: parseStockStrategies(obj.stock_strategies ?? obj.stockStrategies),
    executionPlaybook: parseExecutionPlaybook(obj.execution_playbook ?? obj.executionPlaybook),
    reviewActions: parseReviewActions(obj.review_actions ?? obj.reviewActions),
  };
}

/**
 * 离线 Mock 分析器：用于在未配置大模型 Key 时快速验证采集、去重、落盘与推送链路。
 */
export function mockAnalyzeItem(item: CollectedItem, level: "major" | "delta" = "major"): AnalyzedViewpoint {
  const clean = item.content.replace(/\s+/g, " ").trim();
  const isNoise = clean.length > 0 && clean.length <= 12 && NOISE_PATTERNS.some((p) => p.test(clean));
  const summary = clean
    ? clean.length > 55
      ? `${clean.slice(0, 55)}…`
      : clean
    : `发布于《${item.topicTitle}》的图片内容`;

  let stance: ViewpointStance = "中性";
  if (/不及预期|兑现|减仓|清仓|撤退|走弱|分歧转弱/.test(clean)) stance = "纠偏";
  else if (/看空|风险|回避|谨慎|大面/.test(clean)) stance = "看空";
  else if (/看好|连板|主升|强承接|加仓|低吸|晋级/.test(clean)) stance = "看多";
  else if (/观察|等待|先看|观望/.test(clean)) stance = "观望";

  return {
    isNoise,
    signalLevel: isNoise ? "noise" : level,
    summary: `[Mock提炼] ${summary}`,
    mentionedStocks: [],
    sectors: [],
    stance,
    logic: clean ? clean.slice(0, 140) : "Mock 模式未接入视觉模型，仅记录原文与链接。",
    actionTrigger: "",
    cycleStage: isNoise ? "" : "Mock周期阶段",
    patternMatch: isNoise ? "" : "Mock战法匹配",
    decisionPrediction: isNoise ? "" : "Mock次日A/B预案：超预期跟随，不及预期防守。",
    consistencyCheck: isNoise ? "" : "Mock一致性校验",
    sentimentVerification: isNoise || level === "delta" ? "" : "9:25观察核心锚定标正向占比过半",
    auctionAnchors: [],
    stockStrategies: [],
    executionPlaybook:
      isNoise || level === "delta"
        ? { goPlan: "", stopPlan: "", forbidden: "" }
        : { goPlan: "情绪验证通过后轻仓跟随核心", stopPlan: "竞价负反馈则空仓", forbidden: "不追缩量强上强" },
    reviewActions: [],
  };
}

export async function analyzeItem(
  item: CollectedItem,
  llmClient: LlmClient | null,
  options: {
    mock?: boolean;
    selector?: string;
    level?: "major" | "delta";
    promptContext?: AnalysisPromptContext;
  } = {},
): Promise<AnalyzedViewpoint> {
  const level = options.level ?? "major";
  if (options.mock || !llmClient) {
    return mockAnalyzeItem(item, level);
  }

  const messages =
    level === "delta"
      ? buildDeltaMessages(item, options.promptContext)
      : buildViewpointMessages(item, options.promptContext);
  const maxTokens = level === "delta" ? 900 : 2400;

  const firstRaw = await llmClient.complete(messages, {
    temperature: 0.2,
    maxTokens,
    task: "viewpoint",
    selector: options.selector,
  });
  try {
    return parseAnalysisResponse(firstRaw, level);
  } catch (firstErr) {
    const retryMessages = [
      ...messages,
      { role: "assistant" as const, content: firstRaw },
      {
        role: "user" as const,
        content: "你的上一次输出不是合法 JSON。请只输出严格的 JSON 对象，不要包含任何其他文字或解释。",
      },
    ];
    try {
      const secondRaw = await llmClient.complete(retryMessages, {
        temperature: 0.1,
        maxTokens,
        task: "viewpoint",
        selector: options.selector,
      });
      return parseAnalysisResponse(secondRaw, level);
    } catch {
      throw firstErr;
    }
  }
}
