import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPredictionMessages } from "../src/ai/prompts.ts";
import {
  formatMarketContextForPrompt,
  loadCachedMarketDays,
  summarizeMarketDays,
  type RawMarketDay,
} from "../src/market/review.ts";
import {
  computePriorMaxBoard,
  evaluateHardRules,
  formatScreenerForPrompt,
  type KLineBar,
} from "../src/market/screener.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const day = (
  date: string,
  up: RawMarketDay["up"],
  previous: RawMarketDay["previous"] = [],
  down: RawMarketDay["down"] = [],
): RawMarketDay => ({
  date,
  market: { up: 2500, down: 2400, turnover: 18500, source: "东方财富行情" },
  sealRate: 0.72,
  up,
  down,
  previous,
});

const stock = (code: string, level: number, change: number | null = 0, theme = "机器人", boardType = "换手板") => ({
  code,
  name: code,
  level,
  theme,
  boardType,
  change,
});

describe("Market Context Engine (review.mjs compatible)", () => {
  test("computes breaks, firstDown, returnUp, breakout, follow, boards, and premium accurately", () => {
    const raw: RawMarketDay[] = [
      day("2026-11-24", [stock("高标", 5, 0, "机器人", "一字板")]),
      day("2026-11-25", [stock("低位", 2)], [stock("高标", 5, -5)]),
      day("2026-11-26", [stock("低位", 3), stock("同题材", 1)], [stock("低位", 2, 5)], [["高标", "高标"]]),
      day("2026-11-27", [stock("新高", 6), stock("高标", 1)], [stock("低位", 3, null)]),
      day("2026-11-30", [stock("高标", 2)]),
    ];

    const summarized = summarizeMarketDays(raw);
    expect(summarized[1].breaks.map((b) => b.code)).toEqual(["高标"]);
    expect(summarized[1].premium).toBeCloseTo(-0.05, 5);
    expect(summarized[1].follow).toMatch(/D\+0.*低位/);
    expect(summarized[2].firstDown.map((d) => d.code)).toEqual(["高标"]);
    expect(summarized[2].rank[0]).toEqual(["机器人", 2]);
    expect(summarized[3].returnUp.map((r) => r.code)).toEqual(["高标"]);
    expect(summarized[3].breakout).toMatch(/5进6/);
    expect(summarized[4].returnUp.map((r) => r.name)).toEqual(["高标 第2次"]);
    expect(summarized[0].boards.oneWordHeight).toBe(5);
    expect(summarized[3].boards.turnoverHeight).toBe(6);

    const promptText = formatMarketContextForPrompt(summarized, 3);
    expect(promptText).toContain("近 3 个交易日客观情绪周期表");
    expect(promptText).toContain("2026-11-30");
    expect(promptText).toContain("题材风口 TOP6");
  });

  test("loads and deduplicates cached market JSON files across directories", () => {
    const dirA = mkdtempSync(join(tmpdir(), "tgb-mkt-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "tgb-mkt-b-"));
    tempDirs.push(dirA, dirB);

    writeFileSync(
      join(dirA, "2026-12-03.json"),
      JSON.stringify(day("2026-12-03", [stock("000001", 3)])),
    );
    writeFileSync(
      join(dirB, "2026-12-04.json"),
      JSON.stringify(day("2026-12-04", [stock("000002", 4)])),
    );
    writeFileSync(join(dirB, "ignore-me.json"), JSON.stringify({ foo: "bar" }));

    const loaded = loadCachedMarketDays([dirA, dirB]);
    expect(loaded.map((d) => d.date)).toEqual(["2026-12-03", "2026-12-04"]);
  });

  test("evaluateHardRules filters cap>150, price>30, prior>=5 boards, one-word, and extreme deviation", () => {
    const good = evaluateHardRules({
      code: "000521",
      name: "长虹美菱",
      lbc: 3,
      price: 6.07,
      floatCapYi: 53.1,
      turnoverPct: 9.16,
      boardType: "换手板",
      zbc: 0,
      sixMonthMaxBoard: 2,
      dev10Pct: 24,
      dev30Pct: 30,
    });
    expect(good.passed).toBe(true);
    expect(good.rejectReasons).toEqual([]);

    const bad = evaluateHardRules({
      code: "002268",
      name: "老高标大盘",
      lbc: 2,
      price: 35.5,
      floatCapYi: 172.9,
      turnoverPct: 19.2,
      boardType: "一字板",
      zbc: 3,
      sixMonthMaxBoard: 6,
      dev10Pct: 105,
      dev30Pct: 120,
    });
    expect(bad.passed).toBe(false);
    expect(bad.rejectReasons.length).toBeGreaterThanOrEqual(5);
  });

  test("computePriorMaxBoard ignores active streak and flags prior >=5 limit-up cycle", () => {
    const bars: KLineBar[] = [{ date: "2026-10-01", open: 10, close: 10, high: 10, low: 9.8, volume: 100 }];
    let px = 10;
    // 5 consecutive limit-up days earlier
    for (let i = 1; i <= 5; i++) {
      px = Number((px * 1.1).toFixed(2));
      bars.push({ date: `2026-10-0${i + 1}`, open: px, close: px, high: px, low: px, volume: 100 });
    }
    // Pullback day breaks streak
    px = Number((px * 0.95).toFixed(2));
    bars.push({ date: "2026-10-10", open: px, close: px, high: px * 1.01, low: px * 0.98, volume: 100 });
    // Active 2-board streak
    for (let i = 1; i <= 2; i++) {
      px = Number((px * 1.1).toFixed(2));
      bars.push({ date: `2026-12-0${i}`, open: px, close: px, high: px, low: px, volume: 100 });
    }
    expect(computePriorMaxBoard(bars, "000001")).toBe(5);
  });

  test("formatScreenerForPrompt includes next-board progression & max-board anchor, and buildPredictionMessages omits blogger contamination", () => {
    const passedStock = {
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

    const promptText = formatScreenerForPrompt({
      isTradingDay: true,
      dateStr: "2026-12-08",
      marketStats: {
        dateStr: "2026-12-08",
        upCount: 0,
        downCount: 0,
        turnoverYi: 15687,
        ztCount: 108,
        dtCount: 4,
        zbCount: 25,
        sealRatePct: 81,
        maxLbc: 4,
        maxLbcNames: ["电科网安(002268)"],
        topThemes: [{ theme: "白色家电", count: 5 }],
        yesterdayPremiumPct: 5.21,
      },
      marketContext: "",
      cycleHint: "修复/普涨加速",
      candidates: [passedStock],
      passedHighBoard: [passedStock],
      passedLowBoard: [],
      rejected: [],
    });

    expect(promptText).toContain("今日真实最高连板：4板（电科网安(002268)）");
    expect(promptText).toContain("长虹美菱(000521) 3板(明日3进4)");

    const msgs = buildPredictionMessages({
      dateStr: "2026-12-08",
      screenerPromptText: promptText,
      recentViewpoints: [
        {
          id: 1,
          itemKey: "old-post",
          bloggerId: "11520081",
          bloggerName: "风一样的胖刺猬",
          kind: "post",
          topicId: "t",
          topicTitle: "旧帖",
          url: "https://www.tgb.cn/a/t",
          publishedAt: "2026-12-07 20:00",
          rawContent: "华映科技量子科技",
          contextText: "",
          summary: "旧帖华映科技量子科技",
          mentionedStocks: ["华映科技"],
          sectors: ["量子科技"],
          stance: "看多",
          logic: "",
          actionTrigger: "",
          cycleStage: "",
          patternMatch: "",
          decisionPrediction: "",
          consistencyCheck: "",
          sentimentVerification: "",
          auctionAnchors: [],
          stockStrategies: [],
          executionPlaybook: { goPlan: "", stopPlan: "", forbidden: "" },
          reviewActions: [],
          signalLevel: "major",
          isNoise: false,
          pushedAt: null,
          createdAt: "",
        },
      ],
    });
    expect(msgs[1]?.content).not.toContain("华映科技");
    expect(msgs[1]?.content).not.toContain("量子科技");
  });
});
