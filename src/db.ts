import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { LlmUsageEvent } from "./ai/pool.ts";
import { formatBeijingTimestamp, getTodayDateString, type SignalLevel } from "./config.ts";

export type ItemKind = "post" | "author_reply" | "cross_reply";
export type ViewpointStance = "看多" | "看空" | "观望" | "纠偏" | "中性";

export interface SeenCheckResult {
  seen: boolean;
  changed: boolean;
}

export interface AuctionAnchor {
  stock: string;
  role: string;
  beatExpectation: string;
  missExpectation: string;
}

export interface StockStrategy {
  stock: string;
  sector: string;
  role: string;
  exceedRule: string;
  buyPlan: string;
  abortOrExit: string;
}

export interface ExecutionPlaybook {
  goPlan: string;
  stopPlan: string;
  forbidden: string;
}

export interface ReviewAction {
  stock: string;
  action: string;
  detail: string;
  lessonOrStatus: string;
}

export interface SaveViewpointInput {
  itemKey: string;
  bloggerId: string;
  bloggerName: string;
  kind: ItemKind;
  topicId: string;
  topicTitle: string;
  url: string;
  publishedAt: string;
  rawContent: string;
  contextText: string;
  summary: string;
  mentionedStocks: string[];
  sectors: string[];
  stance: ViewpointStance;
  logic: string;
  actionTrigger: string;
  cycleStage?: string;
  patternMatch?: string;
  decisionPrediction?: string;
  consistencyCheck?: string;
  sentimentVerification?: string;
  auctionAnchors?: AuctionAnchor[];
  stockStrategies?: StockStrategy[];
  executionPlaybook?: ExecutionPlaybook;
  reviewActions?: ReviewAction[];
  signalLevel?: SignalLevel;
  isNoise: boolean;
}

export interface StoredViewpoint {
  id: number;
  itemKey: string;
  bloggerId: string;
  bloggerName: string;
  kind: ItemKind;
  topicId: string;
  topicTitle: string;
  url: string;
  publishedAt: string;
  rawContent: string;
  contextText: string;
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
  signalLevel: SignalLevel;
  isNoise: boolean;
  pushedAt: string | null;
  createdAt: string;
}

export interface UsageStatRow {
  task: string;
  nodeId: string;
  model: string;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  avgLatencyMs: number;
}

export interface UsageStatsSummary {
  byTaskAndModel: UsageStatRow[];
  signals: Record<SignalLevel, number>;
  pushedCount: number;
}

export interface ScreenedCandidate {
  code: string;
  name: string;
  lbc: number;
  price: number;
  floatCapYi: number;
  amountYi: number;
  turnoverPct: number;
  theme: string;
  boardType: string;
  firstTime: string;
  lastTime: string;
  zbc: number;
  sixMonthMaxBoard: number;
  sixMonthHad5Plus: boolean;
  dev10Pct: number | null;
  dev30Pct: number | null;
  passed: boolean;
  rejectReasons: string[];
  bucket: "high_board" | "low_board" | "other";
  notes?: string[];
}

export interface StoredPrediction {
  dateStr: string;
  cycleStage: string;
  marketSummary: string;
  candidates: ScreenedCandidate[];
  markdown: string;
  pushedAt: string | null;
  createdAt: string;
}

export interface PruneResult {
  cutoffIso: string;
  cutoffBeijing: string;
  deletedViewpoints: number;
  deletedSeenItems: number;
  deletedLlmUsage: number;
  deletedAlerts: number;
  deletedPredictions: number;
  vacuumed: boolean;
}

interface RawViewpointRow {
  id: number;
  item_key: string;
  blogger_id: string;
  blogger_name: string;
  kind: string;
  topic_id: string;
  topic_title: string;
  url: string;
  published_at: string;
  raw_content: string;
  context_text: string;
  summary: string;
  mentioned_stocks: string;
  sectors: string;
  stance: string;
  logic: string;
  action_trigger: string;
  cycle_stage?: string;
  pattern_match?: string;
  decision_prediction?: string;
  consistency_check?: string;
  sentiment_verification?: string;
  auction_anchors?: string;
  stock_strategies?: string;
  execution_playbook?: string;
  review_actions?: string;
  signal_level?: string;
  is_noise: number;
  pushed_at: string | null;
  created_at: string;
}

function safeJsonArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function safeJsonTypedArray<T>(raw: string | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function safeExecutionPlaybook(raw: string | undefined): ExecutionPlaybook {
  if (!raw) return { goPlan: "", stopPlan: "", forbidden: "" };
  try {
    const parsed = JSON.parse(raw) as Partial<ExecutionPlaybook>;
    return {
      goPlan: String(parsed?.goPlan || ""),
      stopPlan: String(parsed?.stopPlan || ""),
      forbidden: String(parsed?.forbidden || ""),
    };
  } catch {
    return { goPlan: "", stopPlan: "", forbidden: "" };
  }
}

function mapRow(row: RawViewpointRow): StoredViewpoint {
  return {
    id: row.id,
    itemKey: row.item_key,
    bloggerId: row.blogger_id,
    bloggerName: row.blogger_name,
    kind: row.kind as ItemKind,
    topicId: row.topic_id,
    topicTitle: row.topic_title,
    url: row.url,
    publishedAt: row.published_at,
    rawContent: row.raw_content,
    contextText: row.context_text,
    summary: row.summary,
    mentionedStocks: safeJsonArray(row.mentioned_stocks),
    sectors: safeJsonArray(row.sectors),
    stance: row.stance as ViewpointStance,
    logic: row.logic,
    actionTrigger: row.action_trigger,
    cycleStage: row.cycle_stage || "",
    patternMatch: row.pattern_match || "",
    decisionPrediction: row.decision_prediction || "",
    consistencyCheck: row.consistency_check || "",
    sentimentVerification: row.sentiment_verification || "",
    auctionAnchors: safeJsonTypedArray<AuctionAnchor>(row.auction_anchors),
    stockStrategies: safeJsonTypedArray<StockStrategy>(row.stock_strategies),
    executionPlaybook: safeExecutionPlaybook(row.execution_playbook),
    reviewActions: safeJsonTypedArray<ReviewAction>(row.review_actions),
    signalLevel: (row.signal_level as SignalLevel) || (row.is_noise === 1 ? "noise" : "major"),
    isNoise: row.is_noise === 1,
    pushedAt: row.pushed_at,
    createdAt: row.created_at,
  };
}

/**
 * 基于 bun:sqlite 的本地去重与观点沉淀存储。
 */
export class TrackerDB {
  private readonly db: Database;
  private readonly isMemory: boolean;

  constructor(dbPath: string) {
    this.isMemory = dbPath === ":memory:";
    if (!this.isMemory) {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bloggers (
        user_id TEXT PRIMARY KEY,
        user_name TEXT NOT NULL,
        alias TEXT,
        url TEXT NOT NULL,
        last_checked_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS seen_items (
        item_key TEXT PRIMARY KEY,
        blogger_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        topic_id TEXT NOT NULL,
        reply_id TEXT,
        content_hash TEXT NOT NULL,
        published_at TEXT NOT NULL,
        first_seen_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_seen_blogger ON seen_items(blogger_id);

      CREATE TABLE IF NOT EXISTS viewpoints (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_key TEXT UNIQUE NOT NULL,
        blogger_id TEXT NOT NULL,
        blogger_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        topic_id TEXT NOT NULL,
        topic_title TEXT NOT NULL,
        url TEXT NOT NULL,
        published_at TEXT NOT NULL,
        raw_content TEXT NOT NULL,
        context_text TEXT NOT NULL,
        summary TEXT NOT NULL,
        mentioned_stocks TEXT NOT NULL,
        sectors TEXT NOT NULL,
        stance TEXT NOT NULL,
        logic TEXT NOT NULL,
        action_trigger TEXT NOT NULL,
        cycle_stage TEXT NOT NULL DEFAULT '',
        pattern_match TEXT NOT NULL DEFAULT '',
        decision_prediction TEXT NOT NULL DEFAULT '',
        consistency_check TEXT NOT NULL DEFAULT '',
        sentiment_verification TEXT NOT NULL DEFAULT '',
        auction_anchors TEXT NOT NULL DEFAULT '[]',
        stock_strategies TEXT NOT NULL DEFAULT '[]',
        execution_playbook TEXT NOT NULL DEFAULT '{}',
        review_actions TEXT NOT NULL DEFAULT '[]',
        signal_level TEXT NOT NULL DEFAULT 'major',
        is_noise INTEGER NOT NULL DEFAULT 0,
        pushed_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_viewpoints_blogger_date
        ON viewpoints(blogger_id, published_at, created_at);

      CREATE TABLE IF NOT EXISTS alerts (
        alert_key TEXT PRIMARY KEY,
        last_sent_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS llm_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task TEXT NOT NULL,
        node_id TEXT NOT NULL,
        model TEXT NOT NULL,
        protocol TEXT NOT NULL,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_llm_usage_created_at
        ON llm_usage(created_at);

      CREATE TABLE IF NOT EXISTS predictions (
        date_str TEXT PRIMARY KEY,
        cycle_stage TEXT NOT NULL DEFAULT '',
        market_summary TEXT NOT NULL DEFAULT '',
        candidates TEXT NOT NULL DEFAULT '[]',
        markdown TEXT NOT NULL DEFAULT '',
        pushed_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_predictions_created_at
        ON predictions(created_at);
    `);

    const cols = this.db.query("PRAGMA table_info(viewpoints)").all() as Array<{ name: string }>;
    const existing = new Set(cols.map((c) => c.name));
    const migrations: Array<[string, string]> = [
      ["cycle_stage", "TEXT NOT NULL DEFAULT ''"],
      ["pattern_match", "TEXT NOT NULL DEFAULT ''"],
      ["decision_prediction", "TEXT NOT NULL DEFAULT ''"],
      ["consistency_check", "TEXT NOT NULL DEFAULT ''"],
      ["sentiment_verification", "TEXT NOT NULL DEFAULT ''"],
      ["auction_anchors", "TEXT NOT NULL DEFAULT '[]'"],
      ["stock_strategies", "TEXT NOT NULL DEFAULT '[]'"],
      ["execution_playbook", "TEXT NOT NULL DEFAULT '{}'"],
      ["review_actions", "TEXT NOT NULL DEFAULT '[]'"],
      ["signal_level", "TEXT NOT NULL DEFAULT 'major'"],
    ];
    for (const [col, def] of migrations) {
      if (!existing.has(col)) {
        this.db.exec(`ALTER TABLE viewpoints ADD COLUMN ${col} ${def}`);
      }
    }
  }

  close(): void {
    if (!this.isMemory) {
      try {
        this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } catch {
        // ignore if already closed or read-only
      }
    }
    this.db.close();
  }

  /**
   * 清理超过 retentionDays 天的数据并截断 WAL / 按需 VACUUM，控制 SQLite 体积。
   */
  pruneOldData(
    retentionDays: number,
    now: Date = new Date(),
    options: { forceVacuum?: boolean } = {},
  ): PruneResult {
    const cutoffDate = new Date(now.getTime() - Math.max(0, retentionDays) * 86_400_000);
    const cutoffIso = cutoffDate.toISOString();
    const cutoffBeijing = formatBeijingTimestamp(cutoffDate);
    const cutoffDateStr = getTodayDateString(cutoffDate);

    if (retentionDays <= 0) {
      return {
        cutoffIso,
        cutoffBeijing,
        deletedViewpoints: 0,
        deletedSeenItems: 0,
        deletedLlmUsage: 0,
        deletedAlerts: 0,
        deletedPredictions: 0,
        vacuumed: false,
      };
    }

    const delViewpoints = this.db.query(
      "DELETE FROM viewpoints WHERE created_at < ?1 OR (published_at != '' AND published_at < ?2)",
    );
    const delSeen = this.db.query(
      "DELETE FROM seen_items WHERE first_seen_at < ?1 OR (published_at != '' AND published_at < ?2)",
    );
    const delUsage = this.db.query("DELETE FROM llm_usage WHERE created_at < ?1");
    const delAlerts = this.db.query("DELETE FROM alerts WHERE last_sent_at < ?1");
    const delPredictions = this.db.query(
      "DELETE FROM predictions WHERE created_at < ?1 OR (date_str != '' AND date_str < ?2)",
    );

    const counts = this.db.transaction(() => {
      const r1 = delViewpoints.run(cutoffIso, cutoffBeijing);
      const r2 = delSeen.run(cutoffIso, cutoffBeijing);
      const r3 = delUsage.run(cutoffIso);
      const r4 = delAlerts.run(cutoffIso);
      const r5 = delPredictions.run(cutoffIso, cutoffDateStr);
      return {
        deletedViewpoints: r1.changes,
        deletedSeenItems: r2.changes,
        deletedLlmUsage: r3.changes,
        deletedAlerts: r4.changes,
        deletedPredictions: r5.changes,
      };
    })();

    let vacuumed = false;
    const totalDeleted =
      counts.deletedViewpoints +
      counts.deletedSeenItems +
      counts.deletedLlmUsage +
      counts.deletedAlerts +
      counts.deletedPredictions;

    if (!this.isMemory) {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      if (totalDeleted > 0 || options.forceVacuum) {
        this.db.exec("VACUUM;");
        this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        vacuumed = true;
      }
    }

    return {
      cutoffIso,
      cutoffBeijing,
      ...counts,
      vacuumed,
    };
  }

  upsertBlogger(input: {
    userId: string;
    userName: string;
    alias?: string;
    url: string;
    lastCheckedAt?: string;
  }): void {
    const now = input.lastCheckedAt || new Date().toISOString();
    this.db
      .query(
        `INSERT INTO bloggers (user_id, user_name, alias, url, last_checked_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(user_id) DO UPDATE SET
           user_name = excluded.user_name,
           alias = COALESCE(excluded.alias, bloggers.alias),
           url = excluded.url,
           last_checked_at = excluded.last_checked_at`,
      )
      .run(input.userId, input.userName, input.alias ?? null, input.url, now);
  }

  hasBlogger(userId: string): boolean {
    const row = this.db
      .query("SELECT 1 FROM bloggers WHERE user_id = ?1 LIMIT 1")
      .get(userId);
    return row !== null;
  }

  countSeenItems(): number {
    const row = this.db.query("SELECT COUNT(*) AS cnt FROM seen_items").get() as { cnt: number };
    return row.cnt;
  }

  hasSeen(itemKey: string, contentHash: string): SeenCheckResult {
    const row = this.db
      .query("SELECT content_hash FROM seen_items WHERE item_key = ?1")
      .get(itemKey) as { content_hash: string } | null;
    if (!row) return { seen: false, changed: false };
    return { seen: true, changed: row.content_hash !== contentHash };
  }

  markSeen(input: {
    itemKey: string;
    bloggerId: string;
    kind: ItemKind;
    topicId: string;
    replyId?: string;
    contentHash: string;
    publishedAt: string;
  }): void {
    const now = new Date().toISOString();
    this.db
      .query(
        `INSERT INTO seen_items (item_key, blogger_id, kind, topic_id, reply_id, content_hash, published_at, first_seen_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(item_key) DO UPDATE SET
           content_hash = excluded.content_hash,
           published_at = excluded.published_at`,
      )
      .run(
        input.itemKey,
        input.bloggerId,
        input.kind,
        input.topicId,
        input.replyId ?? null,
        input.contentHash,
        input.publishedAt,
        now,
      );
  }

  saveViewpoint(input: SaveViewpointInput): void {
    const now = new Date().toISOString();
    this.db
      .query(
        `INSERT INTO viewpoints (
           item_key, blogger_id, blogger_name, kind, topic_id, topic_title, url,
           published_at, raw_content, context_text, summary, mentioned_stocks, sectors,
           stance, logic, action_trigger, cycle_stage, pattern_match,
           decision_prediction, consistency_check, sentiment_verification,
           auction_anchors, stock_strategies, execution_playbook, review_actions, signal_level, is_noise, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28)
         ON CONFLICT(item_key) DO UPDATE SET
           blogger_name = excluded.blogger_name,
           topic_title = excluded.topic_title,
           published_at = excluded.published_at,
           raw_content = excluded.raw_content,
           context_text = excluded.context_text,
           summary = excluded.summary,
           mentioned_stocks = excluded.mentioned_stocks,
           sectors = excluded.sectors,
           stance = excluded.stance,
           logic = excluded.logic,
           action_trigger = excluded.action_trigger,
           cycle_stage = excluded.cycle_stage,
           pattern_match = excluded.pattern_match,
           decision_prediction = excluded.decision_prediction,
           consistency_check = excluded.consistency_check,
           sentiment_verification = excluded.sentiment_verification,
           auction_anchors = excluded.auction_anchors,
           stock_strategies = excluded.stock_strategies,
           execution_playbook = excluded.execution_playbook,
           review_actions = excluded.review_actions,
           signal_level = excluded.signal_level,
           is_noise = excluded.is_noise`,
      )
      .run(
        input.itemKey,
        input.bloggerId,
        input.bloggerName,
        input.kind,
        input.topicId,
        input.topicTitle,
        input.url,
        input.publishedAt,
        input.rawContent,
        input.contextText,
        input.summary,
        JSON.stringify(input.mentionedStocks),
        JSON.stringify(input.sectors),
        input.stance,
        input.logic,
        input.actionTrigger,
        input.cycleStage || "",
        input.patternMatch || "",
        input.decisionPrediction || "",
        input.consistencyCheck || "",
        input.sentimentVerification || "",
        JSON.stringify(input.auctionAnchors || []),
        JSON.stringify(input.stockStrategies || []),
        JSON.stringify(input.executionPlaybook || { goPlan: "", stopPlan: "", forbidden: "" }),
        JSON.stringify(input.reviewActions || []),
        input.signalLevel || (input.isNoise ? "noise" : "major"),
        input.isNoise ? 1 : 0,
        now,
      );
  }

  markPushed(itemKey: string, pushedAt: string = new Date().toISOString()): void {
    this.db.query("UPDATE viewpoints SET pushed_at = ?1 WHERE item_key = ?2").run(pushedAt, itemKey);
  }

  getViewpointByKey(itemKey: string): StoredViewpoint | null {
    const row = this.db
      .query("SELECT * FROM viewpoints WHERE item_key = ?1")
      .get(itemKey) as RawViewpointRow | null;
    return row ? mapRow(row) : null;
  }

  /**
   * 按日期（YYYY-MM-DD，匹配 published_at 前缀或当天创建）查询有效观点。
   */
  getViewpointsByDate(dateStr: string, bloggerId?: string): StoredViewpoint[] {
    const likePattern = `${dateStr}%`;
    const rows = bloggerId
      ? (this.db
          .query(
            `SELECT * FROM viewpoints
             WHERE is_noise = 0 AND signal_level != 'repeat'
               AND blogger_id = ?1
               AND (published_at LIKE ?2 OR (published_at = '' AND created_at LIKE ?2))
             ORDER BY published_at ASC, id ASC`,
          )
          .all(bloggerId, likePattern) as RawViewpointRow[])
      : (this.db
          .query(
            `SELECT * FROM viewpoints
             WHERE is_noise = 0 AND signal_level != 'repeat'
               AND (published_at LIKE ?1 OR (published_at = '' AND created_at LIKE ?1))
             ORDER BY published_at ASC, id ASC`,
          )
          .all(likePattern) as RawViewpointRow[]);
    return rows.map(mapRow);
  }

  /**
   * 按起始时间窗口查询有效观点（用于早上9点早盘策略回看前一晚/周末及今晨全部观点）。
   */
  getViewpointsSince(cutoffIso: string, cutoffBeijing: string, bloggerId?: string): StoredViewpoint[] {
    const rows = bloggerId
      ? (this.db
          .query(
            `SELECT * FROM viewpoints
             WHERE is_noise = 0 AND signal_level != 'repeat'
               AND blogger_id = ?1
               AND ((published_at != '' AND published_at >= ?2) OR (published_at = '' AND created_at >= ?3))
             ORDER BY published_at ASC, id ASC`,
          )
          .all(bloggerId, cutoffBeijing, cutoffIso) as RawViewpointRow[])
      : (this.db
          .query(
            `SELECT * FROM viewpoints
             WHERE is_noise = 0 AND signal_level != 'repeat'
               AND ((published_at != '' AND published_at >= ?1) OR (published_at = '' AND created_at >= ?2))
             ORDER BY published_at ASC, id ASC`,
          )
          .all(cutoffBeijing, cutoffIso) as RawViewpointRow[]);
    return rows.map(mapRow);
  }

  getRecentViewpoints(limit = 20, bloggerId?: string): StoredViewpoint[] {
    const rows = bloggerId
      ? (this.db
          .query(
            `SELECT * FROM viewpoints
             WHERE is_noise = 0 AND signal_level != 'repeat' AND blogger_id = ?1
             ORDER BY id DESC LIMIT ?2`,
          )
          .all(bloggerId, limit) as RawViewpointRow[])
      : (this.db
          .query(
            `SELECT * FROM viewpoints
             WHERE is_noise = 0 AND signal_level != 'repeat'
             ORDER BY id DESC LIMIT ?1`,
          )
          .all(limit) as RawViewpointRow[]);
    return rows.map(mapRow);
  }

  recordLlmUsage(entry: LlmUsageEvent, now: Date = new Date()): void {
    this.db
      .query(
        `INSERT INTO llm_usage (
           task, node_id, model, protocol, prompt_tokens, completion_tokens, total_tokens, latency_ms, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
      )
      .run(
        entry.task,
        entry.nodeId,
        entry.model,
        entry.protocol,
        entry.usage?.promptTokens ?? 0,
        entry.usage?.completionTokens ?? 0,
        entry.usage?.totalTokens ?? 0,
        entry.latencyMs,
        now.toISOString(),
      );
  }

  getUsageStats(datePrefix?: string): UsageStatsSummary {
    const likePattern = datePrefix ? `${datePrefix}%` : "%";
    const usageRows = this.db
      .query(
        `SELECT
           task,
           node_id AS nodeId,
           model,
           COUNT(*) AS calls,
           SUM(prompt_tokens) AS promptTokens,
           SUM(completion_tokens) AS completionTokens,
           SUM(total_tokens) AS totalTokens,
           ROUND(AVG(latency_ms)) AS avgLatencyMs
         FROM llm_usage
         WHERE created_at LIKE ?1
         GROUP BY task, node_id, model
         ORDER BY totalTokens DESC, calls DESC`,
      )
      .all(likePattern) as UsageStatRow[];

    const signalRows = this.db
      .query(
        `SELECT signal_level AS level, COUNT(*) AS cnt
         FROM viewpoints
         WHERE created_at LIKE ?1 OR published_at LIKE ?1
         GROUP BY signal_level`,
      )
      .all(likePattern) as Array<{ level: string; cnt: number }>;

    const signals: Record<SignalLevel, number> = { major: 0, delta: 0, repeat: 0, noise: 0 };
    for (const r of signalRows) {
      if (r.level in signals) {
        signals[r.level as SignalLevel] = r.cnt;
      }
    }

    const pushedRow = this.db
      .query(
        `SELECT COUNT(*) AS cnt
         FROM viewpoints
         WHERE pushed_at IS NOT NULL AND (created_at LIKE ?1 OR published_at LIKE ?1)`,
      )
      .get(likePattern) as { cnt: number };

    return {
      byTaskAndModel: usageRows,
      signals,
      pushedCount: pushedRow.cnt,
    };
  }

  canSendAlert(alertKey: string, cooldownMs: number, now: Date = new Date()): boolean {
    const row = this.db
      .query("SELECT last_sent_at FROM alerts WHERE alert_key = ?1")
      .get(alertKey) as { last_sent_at: string } | null;
    if (!row) return true;
    const last = Date.parse(row.last_sent_at);
    if (!Number.isFinite(last)) return true;
    return now.getTime() - last >= cooldownMs;
  }

  recordAlert(alertKey: string, now: Date = new Date()): void {
    this.db
      .query(
        `INSERT INTO alerts (alert_key, last_sent_at)
         VALUES (?1, ?2)
         ON CONFLICT(alert_key) DO UPDATE SET last_sent_at = excluded.last_sent_at`,
      )
      .run(alertKey, now.toISOString());
  }

  savePrediction(
    input: {
      dateStr: string;
      cycleStage: string;
      marketSummary: string;
      candidates: ScreenedCandidate[];
      markdown: string;
      pushedAt?: string | null;
    },
    now: Date = new Date(),
  ): void {
    this.db
      .query(
        `INSERT INTO predictions (
           date_str, cycle_stage, market_summary, candidates, markdown, pushed_at, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(date_str) DO UPDATE SET
           cycle_stage = excluded.cycle_stage,
           market_summary = excluded.market_summary,
           candidates = excluded.candidates,
           markdown = excluded.markdown,
           pushed_at = COALESCE(excluded.pushed_at, predictions.pushed_at),
           created_at = excluded.created_at`,
      )
      .run(
        input.dateStr,
        input.cycleStage,
        input.marketSummary,
        JSON.stringify(input.candidates),
        input.markdown,
        input.pushedAt ?? null,
        now.toISOString(),
      );
  }

  markPredictionPushed(dateStr: string, now: Date = new Date()): void {
    this.db
      .query("UPDATE predictions SET pushed_at = ?2 WHERE date_str = ?1")
      .run(dateStr, now.toISOString());
  }

  getPredictionByDate(dateStr: string): StoredPrediction | null {
    const row = this.db
      .query("SELECT * FROM predictions WHERE date_str = ?1")
      .get(dateStr) as Record<string, unknown> | null;
    return row ? this.mapPredictionRow(row) : null;
  }

  getLatestPrediction(beforeDateStr?: string): StoredPrediction | null {
    const row = beforeDateStr
      ? (this.db
          .query("SELECT * FROM predictions WHERE date_str <= ?1 ORDER BY date_str DESC LIMIT 1")
          .get(beforeDateStr) as Record<string, unknown> | null)
      : (this.db
          .query("SELECT * FROM predictions ORDER BY date_str DESC LIMIT 1")
          .get() as Record<string, unknown> | null);
    return row ? this.mapPredictionRow(row) : null;
  }

  private mapPredictionRow(row: Record<string, unknown>): StoredPrediction {
    return {
      dateStr: String(row.date_str ?? ""),
      cycleStage: String(row.cycle_stage ?? ""),
      marketSummary: String(row.market_summary ?? ""),
      candidates: safeJsonTypedArray<ScreenedCandidate>(
        typeof row.candidates === "string" ? row.candidates : undefined,
      ),
      markdown: String(row.markdown ?? ""),
      pushedAt: row.pushed_at ? String(row.pushed_at) : null,
      createdAt: String(row.created_at ?? ""),
    };
  }
}
