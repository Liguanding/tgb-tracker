import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LlmClient } from "../src/ai/client.ts";
import type { TaogubaClient } from "../src/collector/tgb.ts";
import type { AppConfig, BloggerConfig } from "../src/config.ts";
import { TrackerDB } from "../src/db.ts";
import type { NotificationPayload, Notifier } from "../src/notify/index.ts";
import { generateDailyDigests, runEveningPrediction, runOnce } from "../src/pipeline.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeConfig(dataDir: string): AppConfig {
  return {
    llm: {
      protocol: "openai",
      baseUrl: "https://mock.local/v1",
      apiKey: "test",
      model: "mock",
      timeoutMs: 5000,
    },
    llmPool: {
      source: "env",
      strategy: "priority",
      cooldownSeconds: 180,
      maxRetriesPerNode: 1,
      default: {},
      nodes: [
        {
          id: "env-default",
          name: "Mock Node",
          protocol: "openai",
          baseUrl: "https://mock.local/v1",
          apiKey: "test",
          model: "mock",
          priority: 1,
          weight: 1,
          timeoutMs: 5000,
          enabled: true,
          tags: ["default"],
        },
      ],
    },
    webhooks: {},
    pushMinLevel: "delta",
    retentionDays: 0,
    market: {
      enabled: false,
      localCacheDir: join(dataDir, "market/history"),
      autoFetch: false,
      windowDays: 5,
    },
    polling: { peakSeconds: 120, offpeakSeconds: 600, requestDelayMs: 0 },
    paths: {
      dataDir,
      dbPath: join(dataDir, "tracker.db"),
      notesDir: join(dataDir, "notes"),
      bloggersFile: join(dataDir, "bloggers.json"),
      llmPoolFile: join(dataDir, "llm-pool.json"),
    },
  };
}

function makeMockClient(): TaogubaClient {
  return {
    hasCookie: () => true,
    async getUserProfile(id: string) {
      return {
        userId: id,
        userName: "测试游资",
        fansCount: 1000,
        followingCount: 10,
        url: `https://www.tgb.cn/blog/${id}`,
      };
    },
    async getUserPosts() {
      return [
        {
          newTopicId: "topic1",
          title: "12月7日盘后复盘",
          viewCount: 1000,
          replyCount: 3,
          postedAt: "2026-12-07 18:00",
          url: "https://www.tgb.cn/a/topic1",
        },
      ];
    },
    async getUserReplies() {
      return [];
    },
    async fetchTopic() {
      return {
        topicId: "999",
        newTopicId: "topic1",
        url: "https://www.tgb.cn/a/topic1",
        title: "12月7日盘后复盘",
        author: "测试游资",
        authorId: "252069",
        publishedAt: "2026-12-07 18:00",
        viewCount: 1000,
        replyCount: 2,
        likeCount: 10,
        content: "今天AI应用方向放量走强，关注前排换手。",
        contentHtml: "<p>今天AI应用方向放量走强，关注前排换手。</p>",
        images: [],
        replies: [
          {
            replyId: "r1",
            author: "测试游资",
            authorId: "252069",
            isAuthor: true,
            time: "2026-12-07 18:10",
            floor: "2楼",
            likeCount: 5,
            content: "谢谢支持",
            contentHtml: "<p>谢谢支持</p>",
            images: [],
          },
          {
            replyId: "r2",
            author: "测试游资",
            authorId: "252069",
            isAuthor: true,
            time: "2026-12-07 18:20",
            floor: "3楼",
            likeCount: 8,
            content: "补充一句，明天若高开太多就不追了，等分歧。",
            contentHtml: "<p>补充一句，明天若高开太多就不追了，等分歧。</p>",
            images: [],
          },
        ],
        page: 1,
        totalPages: 1,
        sort: "latest",
      };
    },
  };
}

describe("runOnce pipeline", () => {
  test("processes unseen items, filters noise, archives Markdown, and pushes once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tgb-pipe-"));
    tempDirs.push(dir);
    const config = makeConfig(dir);
    const db = new TrackerDB(config.paths.dbPath);
    const bloggers: BloggerConfig[] = [
      {
        id: "252069",
        trackPosts: true,
        trackAuthorReplies: true,
        trackCrossReplies: false,
        maxActiveTopics: 5,
        maxReplyTopics: 5,
      },
    ];

    const sent: NotificationPayload[] = [];
    const notifier: Notifier = {
      hasChannels: () => true,
      configuredChannels: () => ["feishu"],
      async send(payload) {
        sent.push(payload);
        return [{ channel: "feishu", ok: true }];
      },
    };

    const llmClient: LlmClient = {
      async complete(messages, opts) {
        const userText = messages[1]?.content || "";
        if (opts?.task === "gate") {
          if (userText.includes("价不到不追")) {
            return JSON.stringify({ level: "repeat", reason: "重复已有原则", target_stock: "" });
          }
          return JSON.stringify({ level: "delta", reason: "分歧提示", target_stock: "测试股" });
        }
        return JSON.stringify({
          is_noise: false,
          summary: "AI应用走强但不追高",
          mentioned_stocks: ["测试股"],
          sectors: ["AI应用"],
          stance: "观望",
          logic: "高开过多不追，等分歧承接",
          action_trigger: "明日盘中分歧",
          cycle_stage: "冰转暖观察窗",
          pattern_match: "中位出清后试错",
          decision_prediction: "A情景分歧转强低吸，B情景观望",
          consistency_check: "延续前日思路",
          sentiment_verification: "9:25 锚定标正向",
          auction_anchors: [
            { stock: "测试锚", role: "高标", beat_expectation: "红盘", miss_expectation: "跌停" },
          ],
          stock_strategies: [
            {
              stock: "测试股",
              sector: "AI应用",
              role: "趋势核心",
              exceed_rule: "平开承接",
              buy_plan: "水下低吸1成",
              abort_or_exit: "破均线止损",
            },
          ],
          execution_playbook: {
            go_plan: "低吸测试股",
            stop_plan: "空仓",
            forbidden: "不追高",
          },
        });
      },
    };

    const res1 = await runOnce({
      config,
      bloggers,
      db,
      client: makeMockClient(),
      llmClient,
      notifier,
      log: () => {},
      warn: () => {},
    });

    // 谢谢支持 被前置规则 0 Token 过滤，主帖走 major，第2条回复走 delta
    expect(res1.totalFetched).toBe(3);
    expect(res1.totalPreFiltered).toBe(1);
    expect(res1.totalMajor).toBe(1);
    expect(res1.totalDelta).toBe(1);
    expect(res1.totalNoise).toBe(1);
    expect(res1.totalPushed).toBe(2);
    expect(sent.length).toBe(2);

    const mdPath = join(config.paths.notesDir, "测试游资_252069", "2026-12-07.md");
    expect(existsSync(mdPath)).toBe(true);
    const mdContent = readFileSync(mdPath, "utf8");
    expect(mdContent).toContain("AI应用走强但不追高");
    expect(mdContent).toContain("次日操作预案（明日待执行）");
    expect(mdContent).toContain("次日具体标的操作预案");
    expect(mdContent).toContain("测试股");
    expect(mdContent).not.toContain("谢谢支持");

    // Second run with identical content should do zero work
    const res2 = await runOnce({
      config,
      bloggers,
      db,
      client: makeMockClient(),
      llmClient,
      notifier,
      log: () => {},
      warn: () => {},
    });
    expect(res2.totalProcessed).toBe(0);
    expect(res2.totalPushed).toBe(0);

    // Repeat reply should be silenced (no Stage 2, no push) & pushMinLevel="major" suppresses delta push
    const repeatClient = makeMockClient();
    repeatClient.fetchTopic = async () => ({
      ...(await makeMockClient().fetchTopic("topic1")),
      replies: [
        {
          replyId: "r-repeat",
          author: "测试游资",
          authorId: "252069",
          isAuthor: true,
          time: "2026-12-07 18:30",
          floor: "4楼",
          likeCount: 1,
          content: "价不到不追",
          contentHtml: "<p>价不到不追</p>",
          images: [],
        },
        {
          replyId: "r-delta-muted",
          author: "测试游资",
          authorId: "252069",
          isAuthor: true,
          time: "2026-12-07 18:35",
          floor: "5楼",
          likeCount: 2,
          content: "中国长城看均线",
          contentHtml: "<p>中国长城看均线</p>",
          images: [],
        },
      ],
    });
    const majorOnlyConfig = { ...config, pushMinLevel: "major" as const };
    const res3 = await runOnce({
      config: majorOnlyConfig,
      bloggers,
      db,
      client: repeatClient,
      llmClient,
      notifier,
      log: () => {},
      warn: () => {},
    });
    expect(res3.totalRepeat).toBe(1);
    expect(res3.totalDelta).toBe(1);
    expect(res3.totalPushed).toBe(0);
    db.close();
  });

  test("supports --seed and --latest modes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tgb-seed-"));
    tempDirs.push(dir);
    const config = makeConfig(dir);
    const db = new TrackerDB(config.paths.dbPath);
    const bloggers: BloggerConfig[] = [
      {
        id: "252069",
        trackPosts: true,
        trackAuthorReplies: true,
        trackCrossReplies: false,
        maxActiveTopics: 5,
        maxReplyTopics: 5,
      },
    ];

    const notifier: Notifier = {
      hasChannels: () => false,
      configuredChannels: () => [],
      async send() {
        return [];
      },
    };

    const seedRes = await runOnce(
      { config, bloggers, db, client: makeMockClient(), notifier, log: () => {}, warn: () => {} },
      { seed: true },
    );
    expect(seedRes.bloggers[0].seededCount).toBe(3);
    expect(seedRes.totalProcessed).toBe(0);

    // Fresh DB with --latest 1 should only analyze 1 newest item and seed the other 2
    const db2 = new TrackerDB(":memory:");
    const latestRes = await runOnce(
      { config, bloggers, db: db2, client: makeMockClient(), notifier, log: () => {}, warn: () => {} },
      { latest: 1, mockAi: true, noPush: true },
    );
    expect(latestRes.bloggers[0].seededCount).toBe(2);
    expect(latestRes.totalProcessed).toBe(1);
    db.close();
    db2.close();
  });

  test("skips unseen items older than retentionDays to prevent re-analysis after pruning", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tgb-ret-"));
    tempDirs.push(dir);
    const config = { ...makeConfig(dir), retentionDays: 3 };
    const db = new TrackerDB(config.paths.dbPath);
    const bloggers: BloggerConfig[] = [
      {
        id: "252069",
        trackPosts: true,
        trackAuthorReplies: true,
        trackCrossReplies: false,
        maxActiveTopics: 5,
        maxReplyTopics: 5,
      },
    ];
    const client: TaogubaClient = {
      ...makeMockClient(),
      async getUserPosts() {
        return [
          {
            newTopicId: "topic-ret",
            title: "跨多日复盘帖",
            viewCount: 1000,
            replyCount: 2,
            postedAt: "2026-12-02 18:00",
            url: "https://www.tgb.cn/a/topic-ret",
          },
        ];
      },
      async fetchTopic() {
        return {
          topicId: "888",
          newTopicId: "topic-ret",
          url: "https://www.tgb.cn/a/topic-ret",
          title: "跨多日复盘帖",
          author: "测试游资",
          authorId: "252069",
          publishedAt: "2026-12-02 18:00",
          viewCount: 1000,
          replyCount: 1,
          likeCount: 5,
          content: "四天前的主帖，超出3天保留期不应被重复分析。",
          contentHtml: "<p>四天前的主帖</p>",
          images: [],
          replies: [
            {
              replyId: "r-fresh",
              author: "测试游资",
              authorId: "252069",
              isAuthor: true,
              time: "2026-12-07 19:00",
              floor: "2楼",
              likeCount: 3,
              content: "最新补充：明天竞价观察华胜天成强弱。",
              contentHtml: "<p>最新补充</p>",
              images: [],
            },
          ],
          page: 1,
          totalPages: 1,
          sort: "latest",
        };
      },
    };
    const notifier: Notifier = {
      hasChannels: () => false,
      configuredChannels: () => [],
      async send() {
        return [];
      },
    };

    const res = await runOnce(
      { config, bloggers, db, client, notifier, log: () => {}, warn: () => {} },
      { mockAi: true, noPush: true, now: new Date("2026-12-07T20:00:00+08:00") },
    );
    expect(res.totalFetched).toBe(2);
    expect(res.totalProcessed).toBe(1);
    expect(db.getViewpointByKey("post:topic-ret")).toBeNull();
    expect(db.getViewpointByKey("reply:topic-ret:r-fresh")).not.toBeNull();
    db.close();
  });

  test("generateDailyDigests --morning aggregates previous evening + weekend viewpoints and sends morning title", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tgb-morning-"));
    tempDirs.push(dir);
    const config = makeConfig(dir);
    const db = new TrackerDB(config.paths.dbPath);

    const common = {
      bloggerId: "11520081",
      bloggerName: "风一样的胖刺猬",
      kind: "post" as const,
      topicId: "t",
      topicTitle: "T",
      url: "https://www.tgb.cn/a/t",
      rawContent: "原文",
      contextText: "",
      mentionedStocks: ["华胜天成"],
      sectors: ["算力"],
      stance: "看多" as const,
      logic: "强",
      actionTrigger: "竞价承接",
      signalLevel: "major" as const,
      isNoise: false,
    };

    // 周五盘后观点（对周一 09:00 应被 64h 窗口命中；对周二 09:00 的 24h 窗口应被排除）
    db.saveViewpoint({
      ...common,
      itemKey: "fri-post",
      publishedAt: "2026-12-04 19:00",
      summary: "周五复盘总结",
    });

    const sent: NotificationPayload[] = [];
    const notifier: Notifier = {
      hasChannels: () => true,
      configuredChannels: () => ["dingtalk"],
      async send(payload) {
        sent.push(payload);
        return [{ channel: "dingtalk", ok: true }];
      },
    };

    // 周一 09:00 AM（64h 跨周末回看窗口，应命中周五盘后）
    const monRes = await generateDailyDigests(
      { config, db, notifier },
      {
        morning: true,
        mockAi: true,
        push: false,
        now: new Date("2026-12-07T09:00:00+08:00"),
      },
    );
    expect(monRes.length).toBe(1);
    expect(monRes[0].count).toBe(1);
    const monMd = readFileSync(monRes[0].filePath, "utf8");
    expect(monMd).toContain("周五复盘总结");

    // 周一晚间观点（对周二 09:00 应被 24h 窗口命中）
    db.saveViewpoint({
      ...common,
      itemKey: "mon-night",
      publishedAt: "2026-12-07 20:30",
      summary: "周一晚间早盘预案",
    });

    // 周二 09:00 AM（24h 回看窗口）
    const tueRes = await generateDailyDigests(
      { config, db, notifier },
      {
        morning: true,
        mockAi: true,
        push: true,
        now: new Date("2026-12-08T09:00:00+08:00"),
      },
    );
    expect(tueRes.length).toBe(1);
    expect(tueRes[0].dateStr).toBe("2026-12-08");
    expect(tueRes[0].count).toBe(1);
    expect(tueRes[0].filePath).toContain("2026-12-08-morning-digest.md");
    expect(tueRes[0].pushed).toBe(true);
    expect(sent[0]?.type).toBe("digest");
    if (sent[0]?.type === "digest") {
      expect(sent[0].title).toBe("《今日早盘执行策略》风一样的胖刺猬 (2026-12-08)");
      expect(sent[0].markdown).toContain("周一晚间早盘预案");
      expect(sent[0].markdown).not.toContain("周五复盘总结");
    }

    db.close();
  });

  test("runEveningPrediction saves & pushes prediction, skips holidays, and feeds morning cross-validation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tgb-predict-"));
    tempDirs.push(dir);
    const config = makeConfig(dir);
    const db = new TrackerDB(config.paths.dbPath);

    const sent: NotificationPayload[] = [];
    const notifier: Notifier = {
      hasChannels: () => true,
      configuredChannels: () => ["dingtalk"],
      async send(payload) {
        sent.push(payload);
        return [{ channel: "dingtalk", ok: true }];
      },
    };

    const holidayRes = await runEveningPrediction(
      { config, db, notifier },
      {
        dateStr: "2026-12-06",
        screenResult: {
          isTradingDay: false,
          dateStr: "2026-12-06",
          reason: "非交易日",
          marketStats: null,
          marketContext: "",
          cycleHint: "",
          candidates: [],
          passedHighBoard: [],
          passedLowBoard: [],
          rejected: [],
        },
        push: true,
      },
    );
    expect(holidayRes.isTradingDay).toBe(false);
    expect(sent.length).toBe(0);

    const candidate = {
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
      dev10Pct: 24,
      dev30Pct: 28,
      passed: true,
      rejectReasons: [],
      bucket: "high_board" as const,
      notes: ["黄金市值 53.1亿"],
    };

    const predRes = await runEveningPrediction(
      { config, db, notifier },
      {
        dateStr: "2026-12-08",
        now: new Date("2026-12-08T17:30:00+08:00"),
        mockAi: true,
        push: true,
        screenResult: {
          isTradingDay: true,
          dateStr: "2026-12-08",
          marketStats: {
            dateStr: "2026-12-08",
            upCount: 5235,
            downCount: 312,
            turnoverYi: 15687,
            ztCount: 108,
            dtCount: 4,
            zbCount: 25,
            sealRatePct: 81,
            maxLbc: 4,
            topThemes: [{ theme: "白色家电", count: 5 }],
            yesterdayPremiumPct: 3.2,
          },
          marketContext: "",
          cycleHint: "修复/普涨加速",
          candidates: [candidate],
          passedHighBoard: [candidate],
          passedLowBoard: [],
          rejected: [],
        },
      },
    );
    expect(predRes.isTradingDay).toBe(true);
    expect(predRes.passedCount).toBe(1);
    expect(predRes.pushed).toBe(true);
    expect(existsSync(predRes.filePath)).toBe(true);
    expect(sent[0]?.type).toBe("digest");
    if (sent[0]?.type === "digest") {
      expect(sent[0].title).toBe("《客观盘后筛股与次日预测》(2026-12-08)");
      expect(sent[0].markdown).toContain("长虹美菱");
    }

    // 翌日早盘策略应自动加载昨晚预测用于交叉对照
    db.saveViewpoint({
      itemKey: "tue-eve",
      bloggerId: "11520081",
      bloggerName: "风一样的胖刺猬",
      kind: "post",
      topicId: "t2",
      topicTitle: "周二晚盘",
      url: "https://www.tgb.cn/a/t2",
      publishedAt: "2026-12-08 20:00",
      rawContent: "明天继续看修复，观察长虹美菱竞价。",
      contextText: "",
      summary: "继续观察长虹美菱",
      mentionedStocks: ["长虹美菱"],
      sectors: ["白色家电"],
      stance: "看多",
      logic: "连板换手",
      actionTrigger: "高开换手",
      signalLevel: "major",
      isNoise: false,
    });

    let capturedDigestUserPrompt = "";
    const spyLlm: LlmClient = {
      async complete(msgs) {
        capturedDigestUserPrompt = msgs[1]?.content || "";
        return "交叉对照早盘策略输出";
      },
    };
    const morningRes = await generateDailyDigests(
      { config, db, llmClient: spyLlm, notifier },
      {
        morning: true,
        push: false,
        now: new Date("2026-12-09T08:55:00+08:00"),
      },
    );
    expect(morningRes.length).toBe(1);
    expect(capturedDigestUserPrompt).toContain("系统昨日独立客观预测记录（2026-12-08");
    expect(capturedDigestUserPrompt).toContain("长虹美菱(000521)");
    db.close();
  });

  test("runOnce --seed-first seeds newly added blogger without affecting existing blogger pushes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tgb-seed-first-"));
    tempDirs.push(dir);
    const config = makeConfig(dir);
    const db = new TrackerDB(config.paths.dbPath);

    // Pre-populate existing blogger "252069" and one seen item
    db.upsertBlogger({
      userId: "252069",
      userName: "测试游资",
      alias: "测试游资",
      url: "https://www.tgb.cn/blog/252069",
    });
    db.markSeen({
      itemKey: "post:old-seen",
      bloggerId: "252069",
      kind: "post",
      topicId: "old-seen",
      contentHash: "hash-old",
      publishedAt: "2026-12-22 10:00",
    });

    const bloggers: BloggerConfig[] = [
      {
        id: "252069",
        alias: "测试游资",
        trackPosts: true,
        trackAuthorReplies: false,
        trackCrossReplies: false,
        maxActiveTopics: 2,
        maxReplyTopics: 2,
      },
      {
        id: "7737030",
        alias: "jl韭菜抄家",
        trackPosts: true,
        trackAuthorReplies: false,
        trackCrossReplies: false,
        maxActiveTopics: 2,
        maxReplyTopics: 2,
      },
    ];

    const client: TaogubaClient = {
      hasCookie: () => true,
      async getUserProfile(id) {
        return {
          userId: id,
          userName: id === "7737030" ? "jl韭菜抄家" : "测试游资",
          url: `https://www.tgb.cn/blog/${id}`,
          fansCount: 0,
          followingCount: 0,
        };
      },
      async getUserPosts(id) {
        return [
          {
            newTopicId: `topic-${id}`,
            title: id === "7737030" ? "应用二波" : "新主帖",
            viewCount: 100,
            replyCount: 0,
            postedAt: "2026-12-22 14:00",
            url: `https://www.tgb.cn/a/topic-${id}`,
          },
        ];
      },
      async getUserReplies() {
        return [];
      },
      async fetchTopic(topicId) {
        const isNew = topicId === "topic-7737030";
        return {
          topicId: isNew ? "2" : "1",
          newTopicId: topicId,
          url: `https://www.tgb.cn/a/${topicId}`,
          title: isNew ? "应用二波" : "新主帖",
          author: isNew ? "jl韭菜抄家" : "测试游资",
          authorId: isNew ? "7737030" : "252069",
          publishedAt: "2026-12-22 14:00",
          viewCount: 100,
          replyCount: 0,
          likeCount: 5,
          content: isNew ? "历史主帖，首次接入应静默建基线。" : "AI 算力龙头承接有力，关注均线买点。",
          contentHtml: "<p>content</p>",
          images: [],
          replies: [],
          page: 1,
          totalPages: 1,
          sort: "latest",
        };
      },
    };

    const sent: NotificationPayload[] = [];
    const notifier: Notifier = {
      hasChannels: () => true,
      configuredChannels: () => ["dingtalk"],
      async send(payload) {
        sent.push(payload);
        return [{ channel: "dingtalk", ok: true }];
      },
    };

    const res = await runOnce(
      { config, bloggers, db, client, notifier, log: () => {}, warn: () => {} },
      { seedFirst: true, mockAi: true, now: new Date("2026-12-22T14:30:00+08:00") },
    );

    const oldStats = res.bloggers.find((b) => b.bloggerId === "252069")!;
    const newStats = res.bloggers.find((b) => b.bloggerId === "7737030")!;
    expect(oldStats.seededCount).toBe(0);
    expect(oldStats.processedCount).toBe(1);
    expect(oldStats.pushedCount).toBe(1);

    expect(newStats.seededCount).toBe(1);
    expect(newStats.processedCount).toBe(0);
    expect(newStats.pushedCount).toBe(0);
    expect(db.hasBlogger("7737030")).toBe(true);
    expect(sent.length).toBe(1);
    db.close();
  });
});
