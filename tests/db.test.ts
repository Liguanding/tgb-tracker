import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneOldNoteFiles } from "../src/archive/markdown.ts";
import { TrackerDB } from "../src/db.ts";
import { pruneOldMarketFiles } from "../src/market/review.ts";

describe("TrackerDB", () => {
  test("deduplicates by item_key and detects content hash changes", () => {
    const db = new TrackerDB(":memory:");
    expect(db.countSeenItems()).toBe(0);
    expect(db.hasSeen("post:abc", "h1")).toEqual({ seen: false, changed: false });

    db.markSeen({
      itemKey: "post:abc",
      bloggerId: "1001",
      kind: "post",
      topicId: "abc",
      contentHash: "h1",
      publishedAt: "2026-12-07 10:00",
    });

    expect(db.countSeenItems()).toBe(1);
    expect(db.hasSeen("post:abc", "h1")).toEqual({ seen: true, changed: false });
    expect(db.hasSeen("post:abc", "h2")).toEqual({ seen: true, changed: true });
    db.close();
  });

  test("saves viewpoints, queries by date, and tracks pushed_at", () => {
    const db = new TrackerDB(":memory:");
    db.saveViewpoint({
      itemKey: "reply:t1:r1",
      bloggerId: "1001",
      bloggerName: "测试大V",
      kind: "author_reply",
      topicId: "t1",
      topicTitle: "今日复盘",
      url: "https://www.tgb.cn/a/t1#replyr1",
      publishedAt: "2026-12-07 14:20",
      rawContent: "前排继续看好",
      contextText: "主帖摘要",
      summary: "继续看好前排承接",
      mentionedStocks: ["示例股份"],
      sectors: ["算力"],
      stance: "看多",
      logic: "成交量温和放大",
      actionTrigger: "不破分时均线",
      cycleStage: "主升中继",
      patternMatch: "核心绕异动D吸",
      decisionPrediction: "A情景继续持股，B情景破位兑现",
      consistencyCheck: "与昨日观点一致",
      sentimentVerification: "9:25 3只锚定标至少2只正向",
      auctionAnchors: [
        { stock: "华胜天成", role: "第一高度", beatExpectation: "红盘", missExpectation: "低开-4%" },
      ],
      stockStrategies: [
        {
          stock: "四川长虹",
          sector: "华为算力",
          role: "趋势核心",
          exceedRule: "平开承接",
          buyPlan: "均线低吸2成",
          abortOrExit: "破均线止损",
        },
      ],
      executionPlaybook: { goPlan: "低吸核心", stopPlan: "空仓", forbidden: "不追强上强" },
      reviewActions: [
        { stock: "旧妖股", action: "止损清仓", detail: "竞价不及预期核按钮止损", lessonOrStatus: "已清仓" },
      ],
      isNoise: false,
    });
    db.saveViewpoint({
      itemKey: "reply:t1:r2",
      bloggerId: "1001",
      bloggerName: "测试大V",
      kind: "author_reply",
      topicId: "t1",
      topicTitle: "今日复盘",
      url: "https://www.tgb.cn/a/t1#replyr2",
      publishedAt: "2026-12-07 14:25",
      rawContent: "谢谢支持",
      contextText: "主帖摘要",
      summary: "无实质观点",
      mentionedStocks: [],
      sectors: [],
      stance: "中性",
      logic: "",
      actionTrigger: "",
      isNoise: true,
    });

    const list = db.getViewpointsByDate("2026-12-07", "1001");
    expect(list.length).toBe(1);
    expect(list[0].mentionedStocks).toEqual(["示例股份"]);
    expect(list[0].pushedAt).toBeNull();

    db.markPushed("reply:t1:r1", "2026-12-07T06:30:00.000Z");
    const updated = db.getViewpointByKey("reply:t1:r1");
    expect(updated?.pushedAt).toBe("2026-12-07T06:30:00.000Z");
    expect(updated?.cycleStage).toBe("主升中继");
    expect(updated?.patternMatch).toBe("核心绕异动D吸");
    expect(updated?.decisionPrediction).toBe("A情景继续持股，B情景破位兑现");
    expect(updated?.consistencyCheck).toBe("与昨日观点一致");
    expect(updated?.sentimentVerification).toBe("9:25 3只锚定标至少2只正向");
    expect(updated?.auctionAnchors[0]?.stock).toBe("华胜天成");
    expect(updated?.stockStrategies[0]?.buyPlan).toBe("均线低吸2成");
    expect(updated?.executionPlaybook.forbidden).toBe("不追强上强");
    expect(updated?.reviewActions).toEqual([
      { stock: "旧妖股", action: "止损清仓", detail: "竞价不及预期核按钮止损", lessonOrStatus: "已清仓" },
    ]);
    db.close();
  });

  test("migrates legacy viewpoints table missing decision columns", () => {
    const dir = mkdtempSync(join(tmpdir(), "tgb-db-mig-"));
    try {
      const dbPath = join(dir, "legacy.db");
      const raw = new Database(dbPath, { create: true });
      raw.exec(`
        CREATE TABLE viewpoints (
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
          is_noise INTEGER NOT NULL DEFAULT 0,
          pushed_at TEXT,
          created_at TEXT NOT NULL
        );
      `);
      raw.close();

      const migrated = new TrackerDB(dbPath);
      migrated.saveViewpoint({
        itemKey: "post:p1",
        bloggerId: "11520081",
        bloggerName: "风一样的胖刺猬",
        kind: "post",
        topicId: "p1",
        topicTitle: "复盘",
        url: "https://www.tgb.cn/a/p1",
        publishedAt: "2026-12-07 18:00",
        rawContent: "内容",
        contextText: "上下文",
        summary: "摘要",
        mentionedStocks: [],
        sectors: [],
        stance: "观望",
        logic: "等出清",
        actionTrigger: "竞价超预期",
        cycleStage: "退潮末期",
        patternMatch: "中位出清等待",
        decisionPrediction: "明日观察2进3",
        consistencyCheck: "一致",
        reviewActions: [{ stock: "测试股", action: "减仓", detail: "兑现一半", lessonOrStatus: "留半仓" }],
        isNoise: false,
      });
      const stored = migrated.getViewpointByKey("post:p1");
      expect(stored?.cycleStage).toBe("退潮末期");
      expect(stored?.reviewActions[0]?.action).toBe("减仓");
      migrated.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces alert cooldown", () => {
    const db = new TrackerDB(":memory:");
    const t0 = new Date("2026-12-07T08:00:00Z");
    const t1 = new Date("2026-12-07T09:00:00Z");
    const t2 = new Date("2026-12-07T10:05:00Z");

    expect(db.canSendAlert("cookie_expired", 2 * 3600 * 1000, t0)).toBe(true);
    db.recordAlert("cookie_expired", t0);
    expect(db.canSendAlert("cookie_expired", 2 * 3600 * 1000, t1)).toBe(false);
    expect(db.canSendAlert("cookie_expired", 2 * 3600 * 1000, t2)).toBe(true);
    db.close();
  });

  test("records llm_usage and aggregates signal stats", () => {
    const db = new TrackerDB(":memory:");
    const now = new Date("2026-12-07T09:00:00Z");
    db.recordLlmUsage(
      {
        task: "gate",
        nodeId: "ds",
        model: "deepseek-v4.1-flash",
        protocol: "anthropic",
        latencyMs: 500,
        usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
      },
      now,
    );
    db.recordLlmUsage(
      {
        task: "viewpoint",
        nodeId: "ds",
        model: "deepseek-v4.1-flash",
        protocol: "anthropic",
        latencyMs: 2500,
        usage: { promptTokens: 1000, completionTokens: 400, totalTokens: 1400 },
      },
      now,
    );
    db.saveViewpoint({
      itemKey: "reply:t:1",
      bloggerId: "1",
      bloggerName: "B",
      kind: "author_reply",
      topicId: "t",
      topicTitle: "T",
      url: "https://www.tgb.cn/a/t",
      publishedAt: "2026-12-07 10:00",
      rawContent: "价不到不买",
      contextText: "",
      summary: "重复原则",
      mentionedStocks: [],
      sectors: [],
      stance: "中性",
      logic: "",
      actionTrigger: "",
      signalLevel: "repeat",
      isNoise: false,
    });
    db.saveViewpoint({
      itemKey: "post:t",
      bloggerId: "1",
      bloggerName: "B",
      kind: "post",
      topicId: "t",
      topicTitle: "T",
      url: "https://www.tgb.cn/a/t",
      publishedAt: "2026-12-07 18:00",
      rawContent: "主帖",
      contextText: "",
      summary: "主帖策略",
      mentionedStocks: ["示例股"],
      sectors: ["算力"],
      stance: "看多",
      logic: "强",
      actionTrigger: "均线",
      signalLevel: "major",
      isNoise: false,
    });
    db.markPushed("post:t");

    // repeat 记录不应污染 getRecentViewpoints
    expect(db.getRecentViewpoints(10, "1").map((v) => v.itemKey)).toEqual(["post:t"]);

    const stats = db.getUsageStats("2026-12-07");
    expect(stats.byTaskAndModel.length).toBe(2);
    expect(stats.signals.repeat).toBe(1);
    expect(stats.signals.major).toBe(1);
    expect(stats.pushedCount).toBe(1);
    db.close();
  });

  test("prunes data older than 3 days, truncates WAL, and cleans old note/market files", () => {
    const dir = mkdtempSync(join(tmpdir(), "tgb-prune-"));
    try {
      const dbPath = join(dir, "tracker.db");
      const notesDir = join(dir, "notes");
      const marketDir = join(dir, "market/history");
      const bloggerNotesDir = join(notesDir, "Test_1");
      mkdirSync(bloggerNotesDir, { recursive: true });
      mkdirSync(marketDir, { recursive: true });

      writeFileSync(join(bloggerNotesDir, "2026-12-03.md"), "old", "utf8");
      writeFileSync(join(bloggerNotesDir, "2026-12-04.md"), "keep-boundary", "utf8");
      writeFileSync(join(bloggerNotesDir, "2026-12-07.md"), "keep-today", "utf8");
      writeFileSync(join(marketDir, "2026-12-01.json"), "{}", "utf8");
      writeFileSync(join(marketDir, "2026-12-06.json"), "{}", "utf8");

      const db = new TrackerDB(dbPath);
      const now = new Date("2026-12-07T21:00:00+08:00");

      // 超过3天的数据 (2026-12-03)
      db.markSeen({
        itemKey: "post:old",
        bloggerId: "1",
        kind: "post",
        topicId: "old",
        contentHash: "h1",
        publishedAt: "2026-12-03 18:00",
      });
      db.saveViewpoint({
        itemKey: "post:old",
        bloggerId: "1",
        bloggerName: "B",
        kind: "post",
        topicId: "old",
        topicTitle: "Old",
        url: "https://www.tgb.cn/a/old",
        publishedAt: "2026-12-03 18:00",
        rawContent: "old",
        contextText: "",
        summary: "old",
        mentionedStocks: [],
        sectors: [],
        stance: "中性",
        logic: "",
        actionTrigger: "",
        signalLevel: "major",
        isNoise: false,
      });
      db.recordLlmUsage(
        {
          task: "gate",
          nodeId: "n1",
          model: "m1",
          protocol: "openai",
          latencyMs: 50,
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        },
        new Date("2026-12-03T18:00:00+08:00"),
      );
      db.recordAlert("old_alert", new Date("2026-12-03T18:00:00+08:00"));

      // 3天以内的数据 (2026-12-06)
      db.markSeen({
        itemKey: "post:new",
        bloggerId: "1",
        kind: "post",
        topicId: "new",
        contentHash: "h2",
        publishedAt: "2026-12-06 18:00",
      });
      db.saveViewpoint({
        itemKey: "post:new",
        bloggerId: "1",
        bloggerName: "B",
        kind: "post",
        topicId: "new",
        topicTitle: "New",
        url: "https://www.tgb.cn/a/new",
        publishedAt: "2026-12-06 18:00",
        rawContent: "new",
        contextText: "",
        summary: "new",
        mentionedStocks: [],
        sectors: [],
        stance: "看多",
        logic: "",
        actionTrigger: "",
        signalLevel: "major",
        isNoise: false,
      });
      db.recordLlmUsage(
        {
          task: "viewpoint",
          nodeId: "n1",
          model: "m1",
          protocol: "openai",
          latencyMs: 80,
          usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
        },
        new Date("2026-12-06T18:00:00+08:00"),
      );
      db.recordAlert("new_alert", new Date("2026-12-06T18:00:00+08:00"));

      const pruned = db.pruneOldData(3, now);
      expect(pruned.deletedViewpoints).toBe(1);
      expect(pruned.deletedSeenItems).toBe(1);
      expect(pruned.deletedLlmUsage).toBe(1);
      expect(pruned.deletedAlerts).toBe(1);
      expect(pruned.vacuumed).toBe(true);

      expect(db.countSeenItems()).toBe(1);
      expect(db.getViewpointByKey("post:old")).toBeNull();
      expect(db.getViewpointByKey("post:new")).not.toBeNull();
      expect(db.getUsageStats().byTaskAndModel.length).toBe(1);

      db.close();
      const walPath = `${dbPath}-wal`;
      if (existsSync(walPath)) {
        expect(statSync(walPath).size).toBe(0);
      }

      expect(pruneOldNoteFiles(notesDir, 3, now)).toBe(1);
      expect(existsSync(join(bloggerNotesDir, "2026-12-03.md"))).toBe(false);
      expect(existsSync(join(bloggerNotesDir, "2026-12-04.md"))).toBe(true);
      expect(existsSync(join(bloggerNotesDir, "2026-12-07.md"))).toBe(true);

      expect(pruneOldMarketFiles(marketDir, 3, now)).toBe(1);
      expect(existsSync(join(marketDir, "2026-12-01.json"))).toBe(false);
      expect(existsSync(join(marketDir, "2026-12-06.json"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("getViewpointsSince returns viewpoints in lookback window excluding noise and repeat", () => {
    const db = new TrackerDB(":memory:");
    const base = {
      bloggerId: "11520081",
      bloggerName: "风一样的胖刺猬",
      kind: "post" as const,
      topicId: "t",
      topicTitle: "T",
      url: "https://www.tgb.cn/a/t",
      rawContent: "x",
      contextText: "",
      mentionedStocks: [],
      sectors: [],
      stance: "看多" as const,
      logic: "l",
      actionTrigger: "a",
    };
    db.saveViewpoint({
      ...base,
      itemKey: "too-old",
      publishedAt: "2026-12-06 18:00",
      summary: "前天",
      signalLevel: "major",
      isNoise: false,
    });
    db.saveViewpoint({
      ...base,
      itemKey: "yesterday-eve",
      publishedAt: "2026-12-07 20:30",
      summary: "昨晚复盘",
      signalLevel: "major",
      isNoise: false,
    });
    db.saveViewpoint({
      ...base,
      itemKey: "yesterday-repeat",
      publishedAt: "2026-12-07 21:00",
      summary: "重复观点",
      signalLevel: "repeat",
      isNoise: false,
    });
    db.saveViewpoint({
      ...base,
      itemKey: "morning-reply",
      publishedAt: "2026-12-08 08:35",
      summary: "今晨补充",
      signalLevel: "delta",
      isNoise: false,
    });

    const list = db.getViewpointsSince("2026-12-07T01:00:00.000Z", "2026-12-07 09:00", "11520081");
    expect(list.map((v) => v.itemKey)).toEqual(["yesterday-eve", "morning-reply"]);
    db.close();
  });

  test("stores predictions and prunes predictions older than 3 days", () => {
    const db = new TrackerDB(":memory:");
    db.savePrediction(
      {
        dateStr: "2026-12-03",
        cycleStage: "分歧",
        marketSummary: "旧摘要",
        candidates: [],
        markdown: "旧预测",
      },
      new Date("2026-12-03T09:30:00Z"),
    );
    db.savePrediction(
      {
        dateStr: "2026-12-07",
        cycleStage: "弱修复",
        marketSummary: "昨日摘要",
        candidates: [
          {
            code: "000521",
            name: "长虹美菱",
            lbc: 3,
            price: 6.07,
            floatCapYi: 53.1,
            amountYi: 4.74,
            turnoverPct: 9.16,
            theme: "白色家电",
            boardType: "换手板",
            firstTime: "09:31:33",
            lastTime: "09:31:33",
            zbc: 0,
            sixMonthMaxBoard: 0,
            sixMonthHad5Plus: false,
            dev10Pct: 22.1,
            dev30Pct: 25.0,
            passed: true,
            rejectReasons: [],
            bucket: "high_board",
          },
        ],
        markdown: "新预测",
      },
      new Date("2026-12-07T09:30:00Z"),
    );
    db.markPredictionPushed("2026-12-07", new Date("2026-12-07T09:31:00Z"));

    const latest = db.getLatestPrediction("2026-12-08");
    expect(latest?.dateStr).toBe("2026-12-07");
    expect(latest?.pushedAt).not.toBeNull();
    expect(latest?.candidates[0]?.name).toBe("长虹美菱");

    const pruned = db.pruneOldData(3, new Date("2026-12-08T01:00:00Z"));
    expect(pruned.deletedPredictions).toBe(1);
    expect(db.getPredictionByDate("2026-12-03")).toBeNull();
    expect(db.getPredictionByDate("2026-12-07")).not.toBeNull();
    db.close();
  });
});
