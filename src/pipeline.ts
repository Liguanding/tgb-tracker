import { existsSync, readFileSync } from "node:fs";
import {
  analyzeItem,
  classifyItemGate,
  isObviousNoiseItem,
  type AnalyzedViewpoint,
} from "./ai/analyzer.ts";
import { type LlmClient } from "./ai/client.ts";
import { createLlmPool } from "./ai/pool.ts";
import { buildDailyDigestMessages, buildPredictionMessages } from "./ai/prompts.ts";
import { appendViewpointMarkdown, writeDailyDigestMarkdown, writePredictionMarkdown } from "./archive/markdown.ts";
import {
  collectBloggerItems,
  createDefaultTaogubaClient,
  type CollectedItem,
  type TaogubaClient,
} from "./collector/tgb.ts";
import {
  formatBeijingTimestamp,
  getTodayDateString,
  loadBloggers,
  parseBeijingTimestampMs,
  type AppConfig,
  type BloggerConfig,
} from "./config.ts";
import { TrackerDB, type StoredPrediction, type StoredViewpoint } from "./db.ts";
import { loadMarketContext } from "./market/review.ts";
import {
  formatScreenerForPrompt,
  screenClosingMarket,
  type ClosingScreenResult,
} from "./market/screener.ts";
import { createWebhookNotifier, type Notifier } from "./notify/index.ts";

const COOKIE_ALERT_COOLDOWN_MS = 2 * 60 * 60 * 1000;

export interface RunOnceOptions {
  seed?: boolean;
  seedFirst?: boolean;
  latest?: number;
  mockAi?: boolean;
  noPush?: boolean;
  llmSelector?: string;
  now?: Date;
}

/**
 * 判断一条内容是否已超过本地数据保留期（避免清理 seen_items 后历史旧帖被重新当作新帖分析推送）。
 */
export function isItemOlderThanRetention(
  publishedAt: string,
  retentionDays: number,
  now: Date = new Date(),
): boolean {
  if (retentionDays <= 0) return false;
  const ts = parseBeijingTimestampMs(publishedAt);
  if (ts === null) return false;
  return ts < now.getTime() - retentionDays * 86_400_000;
}

export interface PipelineDeps {
  config: AppConfig;
  bloggers: BloggerConfig[];
  db: TrackerDB;
  client?: TaogubaClient;
  llmClient?: LlmClient | null;
  notifier?: Notifier;
  marketContextText?: string;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
}

export interface BloggerRunStats {
  bloggerId: string;
  bloggerName: string;
  fetchedCount: number;
  unseenCount: number;
  seededCount: number;
  preFilteredCount: number;
  processedCount: number;
  repeatCount: number;
  deltaCount: number;
  majorCount: number;
  noiseCount: number;
  pushedCount: number;
  archivedFiles: string[];
  cookieExpired: boolean;
  warnings: string[];
}

export interface RunOnceSummary {
  totalFetched: number;
  totalPreFiltered: number;
  totalProcessed: number;
  totalRepeat: number;
  totalDelta: number;
  totalMajor: number;
  totalNoise: number;
  totalPushed: number;
  cookieExpired: boolean;
  bloggers: BloggerRunStats[];
}

function readPlaybookText(playbookFile?: string, warn?: (msg: string) => void): string | undefined {
  if (!playbookFile) return undefined;
  if (!existsSync(playbookFile)) {
    warn?.(`未找到战法画像文件: ${playbookFile}`);
    return undefined;
  }
  try {
    return readFileSync(playbookFile, "utf8");
  } catch (err) {
    warn?.(`读取战法画像失败 (${playbookFile}): ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

export async function runOnce(deps: PipelineDeps, options: RunOnceOptions = {}): Promise<RunOnceSummary> {
  const client = deps.client ?? createDefaultTaogubaClient();
  const notifier = deps.notifier ?? createWebhookNotifier(deps.config.webhooks);
  const log = deps.log ?? console.log;
  const warn = deps.warn ?? console.warn;
  const llmClient =
    deps.llmClient !== undefined
      ? deps.llmClient
      : options.mockAi || options.seed
        ? null
        : createLlmPool(deps.config.llmPool, {
            onFailover: (msg) => warn(msg),
            onUsage: (entry) => deps.db.recordLlmUsage(entry),
          });

  let marketContextText = deps.marketContextText ?? "";
  if (deps.marketContextText === undefined && !options.seed && deps.config.market.enabled) {
    try {
      const marketInfo = await loadMarketContext(deps.config.market);
      marketContextText = marketInfo.text;
      if (marketInfo.warning) warn(`[盘面数据] ${marketInfo.warning}`);
    } catch (err) {
      warn(`[盘面数据] 加载失败，将仅基于帖子内容分析: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const summary: RunOnceSummary = {
    totalFetched: 0,
    totalPreFiltered: 0,
    totalProcessed: 0,
    totalRepeat: 0,
    totalDelta: 0,
    totalMajor: 0,
    totalNoise: 0,
    totalPushed: 0,
    cookieExpired: false,
    bloggers: [],
  };

  for (const blogger of deps.bloggers) {
    const stats: BloggerRunStats = {
      bloggerId: blogger.id,
      bloggerName: blogger.alias || blogger.id,
      fetchedCount: 0,
      unseenCount: 0,
      seededCount: 0,
      preFilteredCount: 0,
      processedCount: 0,
      repeatCount: 0,
      deltaCount: 0,
      majorCount: 0,
      noiseCount: 0,
      pushedCount: 0,
      archivedFiles: [],
      cookieExpired: false,
      warnings: [],
    };

    const collected = await collectBloggerItems(blogger, client, {
      requestDelayMs: deps.config.polling.requestDelayMs,
    });

    stats.bloggerId = collected.bloggerId;
    stats.bloggerName = collected.bloggerName;
    stats.fetchedCount = collected.items.length;
    stats.cookieExpired = collected.cookieExpired;
    stats.warnings = collected.warnings;

    const isNewBlogger = !deps.db.hasBlogger(collected.bloggerId);
    const shouldSeedBlogger =
      Boolean(options.seed) ||
      (Boolean(options.seedFirst) && (isNewBlogger || deps.db.countSeenItems() === 0));

    deps.db.upsertBlogger({
      userId: collected.bloggerId,
      userName: collected.bloggerName,
      alias: blogger.alias,
      url: collected.profileUrl,
    });

    for (const w of collected.warnings) {
      warn(`[${collected.bloggerName}] ${w}`);
    }

    if (collected.cookieExpired) {
      summary.cookieExpired = true;
      await maybeSendCookieAlert(deps.db, notifier, options.noPush, log, warn);
    }

    const unseenItems: CollectedItem[] = [];
    const now = options.now ?? new Date();
    for (const item of collected.items) {
      if (
        !shouldSeedBlogger &&
        !options.latest &&
        isItemOlderThanRetention(item.publishedAt, deps.config.retentionDays, now)
      ) {
        continue;
      }
      const check = deps.db.hasSeen(item.itemKey, item.contentHash);
      if (!check.seen || check.changed) {
        unseenItems.push(item);
      }
    }
    stats.unseenCount = unseenItems.length;

    if (shouldSeedBlogger) {
      for (const item of unseenItems) {
        deps.db.markSeen({
          itemKey: item.itemKey,
          bloggerId: item.bloggerId,
          kind: item.kind,
          topicId: item.topicId,
          replyId: item.replyId,
          contentHash: item.contentHash,
          publishedAt: item.publishedAt,
        });
        stats.seededCount += 1;
      }
      log(`[${collected.bloggerName}] 首次接入/基线 --seed 完成：共标记 ${stats.seededCount} 条基线内容`);
      summary.totalFetched += stats.fetchedCount;
      summary.bloggers.push(stats);
      continue;
    }

    let toProcess = unseenItems;
    if (options.latest && options.latest > 0 && unseenItems.length > options.latest) {
      const splitIdx = unseenItems.length - options.latest;
      const skipped = unseenItems.slice(0, splitIdx);
      toProcess = unseenItems.slice(splitIdx);
      for (const item of skipped) {
        deps.db.markSeen({
          itemKey: item.itemKey,
          bloggerId: item.bloggerId,
          kind: item.kind,
          topicId: item.topicId,
          replyId: item.replyId,
          contentHash: item.contentHash,
          publishedAt: item.publishedAt,
        });
        stats.seededCount += 1;
      }
    }

    const playbookText = readPlaybookText(blogger.playbookFile, warn);

    for (const item of toProcess) {
      // 0. 极窄前置规则：零 Token 拦截无引用纯水贴
      if (isObviousNoiseItem(item)) {
        deps.db.markSeen({
          itemKey: item.itemKey,
          bloggerId: item.bloggerId,
          kind: item.kind,
          topicId: item.topicId,
          replyId: item.replyId,
          contentHash: item.contentHash,
          publishedAt: item.publishedAt,
        });
        stats.preFilteredCount += 1;
        stats.noiseCount += 1;
        log(`[${collected.bloggerName}] 前置过滤纯水贴(0 Token): ${item.itemKey}`);
        continue;
      }

      // 1. 拉取近期有效历史观点，执行 Stage 1 门控分类
      const recentHistory = deps.db.getRecentViewpoints(5, collected.bloggerId).reverse();
      const gate = await classifyItemGate(item, llmClient, recentHistory, {
        mock: options.mockAi,
        selector: options.llmSelector,
      });

      if (gate.level === "noise") {
        deps.db.markSeen({
          itemKey: item.itemKey,
          bloggerId: item.bloggerId,
          kind: item.kind,
          topicId: item.topicId,
          replyId: item.replyId,
          contentHash: item.contentHash,
          publishedAt: item.publishedAt,
        });
        deps.db.saveViewpoint({
          itemKey: item.itemKey,
          bloggerId: item.bloggerId,
          bloggerName: item.bloggerName,
          kind: item.kind,
          topicId: item.topicId,
          topicTitle: item.topicTitle,
          url: item.url,
          publishedAt: item.publishedAt,
          rawContent: item.content,
          contextText: item.context,
          summary: gate.reason || "无实质观点",
          mentionedStocks: [],
          sectors: [],
          stance: "中性",
          logic: "",
          actionTrigger: "",
          signalLevel: "noise",
          isNoise: true,
        });
        stats.processedCount += 1;
        stats.noiseCount += 1;
        log(`[${collected.bloggerName}] 门控过滤水贴(noise): ${item.itemKey}`);
        continue;
      }

      if (gate.level === "repeat") {
        deps.db.markSeen({
          itemKey: item.itemKey,
          bloggerId: item.bloggerId,
          kind: item.kind,
          topicId: item.topicId,
          replyId: item.replyId,
          contentHash: item.contentHash,
          publishedAt: item.publishedAt,
        });
        deps.db.saveViewpoint({
          itemKey: item.itemKey,
          bloggerId: item.bloggerId,
          bloggerName: item.bloggerName,
          kind: item.kind,
          topicId: item.topicId,
          topicTitle: item.topicTitle,
          url: item.url,
          publishedAt: item.publishedAt,
          rawContent: item.content,
          contextText: item.context,
          summary: gate.reason || "重复已有观点",
          mentionedStocks: gate.targetStock ? [gate.targetStock] : [],
          sectors: [],
          stance: "中性",
          logic: gate.reason || "",
          actionTrigger: "",
          signalLevel: "repeat",
          isNoise: false,
        });
        stats.processedCount += 1;
        stats.repeatCount += 1;
        log(`[${collected.bloggerName}] 静默去重(repeat): ${gate.reason || item.itemKey}`);
        continue;
      }

      // 2. Stage 2 分级策略生成（major 完整策略单 / delta 单票快讯）
      const targetLevel = gate.level === "major" ? "major" : "delta";
      let analysis: AnalyzedViewpoint;
      try {
        analysis = await analyzeItem(item, llmClient, {
          mock: options.mockAi,
          selector: options.llmSelector,
          level: targetLevel,
          promptContext: {
            playbook: playbookText,
            recentHistory,
            marketContext: targetLevel === "major" ? marketContextText : undefined,
          },
        });
      } catch (err) {
        warn(
          `[${collected.bloggerName}] AI 分析失败 (${item.itemKey}): ${err instanceof Error ? err.message : String(err)}`,
        );
        // 不标记 seen，方便下次重试
        continue;
      }

      deps.db.markSeen({
        itemKey: item.itemKey,
        bloggerId: item.bloggerId,
        kind: item.kind,
        topicId: item.topicId,
        replyId: item.replyId,
        contentHash: item.contentHash,
        publishedAt: item.publishedAt,
      });

      deps.db.saveViewpoint({
        itemKey: item.itemKey,
        bloggerId: item.bloggerId,
        bloggerName: item.bloggerName,
        kind: item.kind,
        topicId: item.topicId,
        topicTitle: item.topicTitle,
        url: item.url,
        publishedAt: item.publishedAt,
        rawContent: item.content,
        contextText: item.context,
        summary: analysis.summary,
        mentionedStocks: analysis.mentionedStocks,
        sectors: analysis.sectors,
        stance: analysis.stance,
        logic: analysis.logic,
        actionTrigger: analysis.actionTrigger,
        cycleStage: analysis.cycleStage,
        patternMatch: analysis.patternMatch,
        decisionPrediction: analysis.decisionPrediction,
        consistencyCheck: analysis.consistencyCheck,
        sentimentVerification: analysis.sentimentVerification,
        auctionAnchors: analysis.auctionAnchors,
        stockStrategies: analysis.stockStrategies,
        executionPlaybook: analysis.executionPlaybook,
        reviewActions: analysis.reviewActions,
        signalLevel: analysis.signalLevel,
        isNoise: analysis.isNoise,
      });

      stats.processedCount += 1;

      if (analysis.isNoise || analysis.signalLevel === "noise") {
        stats.noiseCount += 1;
        log(`[${collected.bloggerName}] 过滤水贴/无实质回复: ${item.itemKey}`);
        continue;
      }

      if (analysis.signalLevel === "major") stats.majorCount += 1;
      else stats.deltaCount += 1;

      const notePath = appendViewpointMarkdown(deps.config.paths.notesDir, item, analysis);
      if (!stats.archivedFiles.includes(notePath)) {
        stats.archivedFiles.push(notePath);
      }

      log(`[${collected.bloggerName}] [${analysis.signalLevel}] 【${analysis.stance}】${analysis.summary}`);

      const shouldPush =
        !options.noPush &&
        notifier.hasChannels() &&
        (analysis.signalLevel === "major" ||
          (analysis.signalLevel === "delta" && deps.config.pushMinLevel === "delta"));

      if (shouldPush) {
        const results = await notifier.send({
          type: "viewpoint",
          viewpoint: {
            bloggerName: item.bloggerName,
            bloggerId: item.bloggerId,
            kind: item.kind,
            signalLevel: analysis.signalLevel,
            topicTitle: item.topicTitle,
            publishedAt: item.publishedAt,
            url: item.url,
            summary: analysis.summary,
            mentionedStocks: analysis.mentionedStocks,
            sectors: analysis.sectors,
            stance: analysis.stance,
            logic: analysis.logic,
            actionTrigger: analysis.actionTrigger,
            cycleStage: analysis.cycleStage,
            patternMatch: analysis.patternMatch,
            decisionPrediction: analysis.decisionPrediction,
            consistencyCheck: analysis.consistencyCheck,
            sentimentVerification: analysis.sentimentVerification,
            auctionAnchors: analysis.auctionAnchors,
            stockStrategies: analysis.stockStrategies,
            executionPlaybook: analysis.executionPlaybook,
            reviewActions: analysis.reviewActions,
            rawContent: item.content,
          },
        });
        const anyOk = results.some((r) => r.ok);
        for (const r of results) {
          if (!r.ok) warn(`[推送失败:${r.channel}] ${r.error}`);
        }
        if (anyOk) {
          deps.db.markPushed(item.itemKey);
          stats.pushedCount += 1;
        }
      }
    }

    summary.totalFetched += stats.fetchedCount;
    summary.totalPreFiltered += stats.preFilteredCount;
    summary.totalProcessed += stats.processedCount;
    summary.totalRepeat += stats.repeatCount;
    summary.totalDelta += stats.deltaCount;
    summary.totalMajor += stats.majorCount;
    summary.totalNoise += stats.noiseCount;
    summary.totalPushed += stats.pushedCount;
    summary.bloggers.push(stats);
  }

  return summary;
}

async function maybeSendCookieAlert(
  db: TrackerDB,
  notifier: Notifier,
  noPush: boolean | undefined,
  log: (msg: string) => void,
  warn: (msg: string) => void,
): Promise<void> {
  const alertKey = "tgb_cookie_expired";
  if (!db.canSendAlert(alertKey, COOKIE_ALERT_COOLDOWN_MS)) return;
  db.recordAlert(alertKey);
  if (noPush || !notifier.hasChannels()) {
    warn("⚠️ 检测到淘股吧 Cookie 已失效，请更新 .env 中的 TGB_COOKIE（当前未配置或跳过推送）");
    return;
  }
  const res = await notifier.send({
    type: "alert",
    title: "淘股吧 Cookie 已失效提醒",
    message:
      "轮询采集时检测到 TGB_COOKIE 已过期或失效，跨帖回复与完整只看楼主翻页暂不可用。请重新登录 https://www.tgb.cn/ 并更新 .env 中的 TGB_COOKIE。",
  });
  log(`已发送 Cookie 失效告警 (${res.map((r) => `${r.channel}:${r.ok ? "ok" : "fail"}`).join(", ")})`);
}

export interface DigestResult {
  bloggerId: string;
  bloggerName: string;
  dateStr: string;
  count: number;
  filePath: string;
  pushed: boolean;
}

export async function generateDailyDigests(
  deps: {
    config: AppConfig;
    db: TrackerDB;
    llmClient?: LlmClient | null;
    notifier?: Notifier;
  },
  options: {
    dateStr?: string;
    bloggerId?: string;
    morning?: boolean;
    sinceHours?: number;
    now?: Date;
    mockAi?: boolean;
    push?: boolean;
    llmSelector?: string;
    onFailover?: (msg: string) => void;
  } = {},
): Promise<DigestResult[]> {
  const now = options.now ?? new Date();
  const dateStr = options.dateStr || getTodayDateString(now);
  let viewpoints: StoredViewpoint[];

  if (options.morning || (options.sinceHours && options.sinceHours > 0)) {
    const weekday = new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Shanghai",
      weekday: "short",
    }).format(now);
    const lookbackHours =
      options.sinceHours && options.sinceHours > 0
        ? options.sinceHours
        : weekday === "Mon"
          ? 64
          : 24;
    const cutoff = new Date(now.getTime() - lookbackHours * 3_600_000);
    viewpoints = deps.db.getViewpointsSince(
      cutoff.toISOString(),
      formatBeijingTimestamp(cutoff),
      options.bloggerId,
    );
  } else {
    viewpoints = deps.db.getViewpointsByDate(dateStr, options.bloggerId);
  }
  if (viewpoints.length === 0) return [];

  const grouped = new Map<string, StoredViewpoint[]>();
  for (const vp of viewpoints) {
    const list = grouped.get(vp.bloggerId) || [];
    list.push(vp);
    grouped.set(vp.bloggerId, list);
  }

  let configuredBloggers: BloggerConfig[] = [];
  try {
    configuredBloggers = loadBloggers(deps.config.paths.bloggersFile);
  } catch {
    configuredBloggers = [];
  }

  let marketContext = "";
  if (deps.config.market.enabled && !options.mockAi) {
    try {
      const m = await loadMarketContext(deps.config.market);
      marketContext = m.text;
    } catch {
      marketContext = "";
    }
  }

  const llm =
    deps.llmClient !== undefined
      ? deps.llmClient
      : options.mockAi
        ? null
        : createLlmPool(deps.config.llmPool, {
            onFailover: options.onFailover,
            onUsage: (entry) => deps.db.recordLlmUsage(entry),
          });
  const notifier = deps.notifier ?? createWebhookNotifier(deps.config.webhooks);
  const latestPrediction: StoredPrediction | null = deps.db.getLatestPrediction(dateStr);

  const results: DigestResult[] = [];
  for (const [bloggerId, list] of grouped.entries()) {
    const bloggerName = list[0].bloggerName;
    const matchedCfg = configuredBloggers.find((b) => b.id === bloggerId);
    const playbook = readPlaybookText(matchedCfg?.playbookFile);
    let markdown = "";

    if (options.mockAi || !llm) {
      const crossLine = latestPrediction
        ? `\n\n- 交叉对照基线(${latestPrediction.dateStr})：客观通过池 [${
            latestPrediction.candidates
              .filter((c) => c.passed)
              .slice(0, 6)
              .map((c) => `${c.name}(${c.lbc}板)`)
              .join("、") || "无"
          }]`
        : "";
      markdown = [
        `### 当日要点汇总（Mock 模式，共 ${list.length} 条有效观点）`,
        "",
        ...list.map(
          (v, i) =>
            `${i + 1}. **[${v.publishedAt || "-"}] 【${v.stance}】** ${v.summary}（[原文](${v.url})）`,
        ),
      ].join("\n") + crossLine;
    } else {
      const messages = buildDailyDigestMessages({
        bloggerName,
        dateStr,
        viewpoints: list,
        playbook,
        marketContext,
        morning: Boolean(options.morning),
        latestPrediction,
      });
      markdown = await llm.complete(messages, {
        maxTokens: 2400,
        temperature: 0.3,
        task: "digest",
        selector: options.llmSelector,
      });
    }

    const filePath = writeDailyDigestMarkdown({
      notesDir: deps.config.paths.notesDir,
      bloggerName,
      bloggerId,
      dateStr,
      markdown,
      morning: Boolean(options.morning),
    });

    let pushed = false;
    if (options.push && notifier.hasChannels()) {
      const delivery = await notifier.send({
        type: "digest",
        bloggerName,
        dateStr,
        markdown,
        title: options.morning ? `《今日早盘执行策略》${bloggerName} (${dateStr})` : undefined,
      });
      pushed = delivery.some((d) => d.ok);
    }

    results.push({
      bloggerId,
      bloggerName,
      dateStr,
      count: list.length,
      filePath,
      pushed,
    });
  }

  return results;
}

export interface PredictionResult {
  dateStr: string;
  isTradingDay: boolean;
  skippedReason?: string;
  cycleStage: string;
  passedCount: number;
  rejectedCount: number;
  filePath: string;
  pushed: boolean;
  markdown: string;
}

/**
 * 盘后（约 17:30）独立运行：拉取收盘市场池 + 130日K线硬条件筛股 -> 推理次日候选与排雷 -> 落库并推送。
 */
export async function runEveningPrediction(
  deps: {
    config: AppConfig;
    db: TrackerDB;
    llmClient?: LlmClient | null;
    notifier?: Notifier;
  },
  options: {
    dateStr?: string;
    now?: Date;
    mockAi?: boolean;
    push?: boolean;
    llmSelector?: string;
    onFailover?: (msg: string) => void;
    screenResult?: ClosingScreenResult;
  } = {},
): Promise<PredictionResult> {
  const now = options.now ?? new Date();
  const dateStr = options.dateStr || getTodayDateString(now);

  const screen =
    options.screenResult ??
    (await screenClosingMarket({
      dateStr,
      now,
      marketConfig: deps.config.market,
    }));

  if (!screen.isTradingDay) {
    return {
      dateStr: screen.dateStr,
      isTradingDay: false,
      skippedReason: screen.reason || "非交易日，跳过盘后预测",
      cycleStage: "",
      passedCount: 0,
      rejectedCount: 0,
      filePath: "",
      pushed: false,
      markdown: "",
    };
  }

  let playbook = "";
  try {
    const bloggers = loadBloggers(deps.config.paths.bloggersFile);
    const pbPath = bloggers.find((b) => b.playbookFile)?.playbookFile;
    playbook = readPlaybookText(pbPath) ?? "";
  } catch {
    playbook = "";
  }

  const screenerPromptText = formatScreenerForPrompt(screen);

  const llm =
    deps.llmClient !== undefined
      ? deps.llmClient
      : options.mockAi
        ? null
        : createLlmPool(deps.config.llmPool, {
            onFailover: options.onFailover,
            onUsage: (entry) => deps.db.recordLlmUsage(entry),
          });
  const notifier = deps.notifier ?? createWebhookNotifier(deps.config.webhooks);

  let markdown = "";
  if (options.mockAi || !llm) {
    const highList = screen.passedHighBoard
      .slice(0, 4)
      .map(
        (c) =>
          `- **${c.name}(${c.code})** ${c.lbc}板 | ${c.theme} | 流通${c.floatCapYi}亿 现价${c.price}元 换手${c.turnoverPct}%`,
      );
    const lowList = screen.passedLowBoard
      .slice(0, 3)
      .map(
        (c) =>
          `- **${c.name}(${c.code})** 首板 | ${c.theme} | 流通${c.floatCapYi}亿 现价${c.price}元 换手${c.turnoverPct}%`,
      );
    const rejList = screen.rejected
      .slice(0, 4)
      .map((c) => `- ${c.name}(${c.code}) ${c.lbc}板 -> ${c.rejectReasons.join("；")}`);
    markdown = [
      `### 📊 ${screen.dateStr} 收盘节点（Mock 模式）`,
      `- ${screen.cycleHint}`,
      "",
      "### 🎯 明日 9:25 主选目标池（连板通过）",
      ...(highList.length > 0 ? highList : ["- 无符合硬条件连板标的，控仓防守"]),
      "",
      "### 🧩 换手首板备选",
      ...(lowList.length > 0 ? lowList : ["- 无"]),
      "",
      "### 🚫 量化排雷",
      ...(rejList.length > 0 ? rejList : ["- 无"]),
    ].join("\n");
  } else {
    const messages = buildPredictionMessages({
      dateStr: screen.dateStr,
      screenerPromptText,
      playbook,
    });
    markdown = await llm.complete(messages, {
      maxTokens: 4096,
      temperature: 0.2,
      task: "digest",
      selector: options.llmSelector,
      disableThinking: true,
    });
  }

  deps.db.savePrediction(
    {
      dateStr: screen.dateStr,
      cycleStage: screen.cycleHint,
      marketSummary: screenerPromptText.slice(0, 1800),
      candidates: screen.candidates,
      markdown,
    },
    now,
  );

  const filePath = writePredictionMarkdown({
    notesDir: deps.config.paths.notesDir,
    dateStr: screen.dateStr,
    cycleStage: screen.cycleHint,
    markdown,
  });

  let pushed = false;
  if (options.push && notifier.hasChannels()) {
    const delivery = await notifier.send({
      type: "digest",
      bloggerName: "量化客观预测",
      dateStr: screen.dateStr,
      markdown,
      title: `《客观盘后筛股与次日预测》(${screen.dateStr})`,
    });
    pushed = delivery.some((d) => d.ok);
    if (pushed) {
      deps.db.markPredictionPushed(screen.dateStr, now);
    }
  }

  return {
    dateStr: screen.dateStr,
    isTradingDay: true,
    cycleStage: screen.cycleHint,
    passedCount: screen.passedHighBoard.length + screen.passedLowBoard.length,
    rejectedCount: screen.rejected.length,
    filePath,
    pushed,
    markdown,
  };
}
