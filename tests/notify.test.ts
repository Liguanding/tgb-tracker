import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { buildDingTalkPayload, buildDingTalkUrl } from "../src/notify/dingtalk.ts";
import { buildFeishuCardPayload, computeFeishuSign } from "../src/notify/feishu.ts";
import { createWebhookNotifier, type NotificationPayload } from "../src/notify/index.ts";
import { buildWeComPayload, truncateUtf8Bytes } from "../src/notify/wecom.ts";

const samplePayload: NotificationPayload = {
  type: "viewpoint",
  viewpoint: {
    bloggerName: "测试大V",
    bloggerId: "252069",
    kind: "author_reply",
    topicTitle: "周二市场推演",
    publishedAt: "2026-12-07 14:30",
    url: "https://www.tgb.cn/a/xyz",
    summary: "前排承接强，关注低吸机会",
    mentionedStocks: ["示例科技"],
    sectors: ["AI应用"],
    stance: "看多",
    logic: "板块换手充分",
    actionTrigger: "回踩5日线不破",
    cycleStage: "主升中继",
    patternMatch: "绕异动低吸",
    decisionPrediction: "A情景低吸，B情景观望",
    consistencyCheck: "一致",
    sentimentVerification: "9:25 核心锚正向占优",
    auctionAnchors: [
      { stock: "常山北明", role: "首阴标", beatExpectation: "红盘", missExpectation: "深水" },
    ],
    stockStrategies: [
      {
        stock: "华胜天成",
        sector: "算力",
        role: "趋势核心",
        exceedRule: "竞价平开承接",
        buyPlan: "均线低吸2成",
        abortOrExit: "破均线止损",
      },
    ],
    executionPlaybook: {
      goPlan: "轻仓低吸华胜天成",
      stopPlan: "核按钮则空仓",
      forbidden: "不追缩量一字",
    },
    reviewActions: [
      {
        stock: "旧妖股",
        action: "冲高兑现",
        detail: "早盘拉升兑现半仓锁定利润",
        lessonOrStatus: "留半仓观察",
      },
    ],
    rawContent: "前排换手充分，低吸为主。",
  },
};

describe("Webhook notifiers", () => {
  test("includes concrete execution strategy sections in DingTalk, Feishu, and WeCom payloads", () => {
    const dt = buildDingTalkPayload(samplePayload) as { markdown: { text: string } };
    expect(dt.markdown.text).toContain("今日复盘操作（已发生）");
    expect(dt.markdown.text).toContain("旧妖股");
    expect(dt.markdown.text).toContain("次日操作预案（明日待执行）");
    expect(dt.markdown.text).toContain("次日 9:25 竞价与情绪验证");
    expect(dt.markdown.text).toContain("常山北明");
    expect(dt.markdown.text).toContain("次日具体标的操作预案");
    expect(dt.markdown.text).toContain("华胜天成");
    expect(dt.markdown.text).toContain("次日执行纪律");
    expect(dt.markdown.text).toContain("不追缩量一字");

    const fs = buildFeishuCardPayload(samplePayload) as {
      card: { elements: Array<{ content: string }> };
    };
    expect(fs.card.elements[0].content).toContain("今日复盘操作（已发生）");
    expect(fs.card.elements[0].content).toContain("次日操作预案（明日待执行）");
    expect(fs.card.elements[0].content).toContain("华胜天成");
    expect(fs.card.elements[0].content).toContain("次日 9:25 竞价与情绪验证");

    const wc = buildWeComPayload(samplePayload) as { markdown: { content: string } };
    expect(wc.markdown.content).toContain("今日复盘操作（已发生）");
    expect(wc.markdown.content).toContain("次日操作预案（明日待执行）");
    expect(wc.markdown.content).toContain("华胜天成");
    expect(wc.markdown.content).toContain("次日执行纪律");
  });

  test("renders recap-only card distinctly when there is no next-day plan", () => {
    const recapOnlyPayload: NotificationPayload = {
      type: "viewpoint",
      viewpoint: {
        ...samplePayload.viewpoint,
        sentimentVerification: "",
        auctionAnchors: [],
        stockStrategies: [],
        executionPlaybook: { goPlan: "", stopPlan: "", forbidden: "" },
        decisionPrediction: "",
      },
    };
    const dt = buildDingTalkPayload(recapOnlyPayload) as { markdown: { text: string } };
    expect(dt.markdown.text).toContain("今日复盘操作（已发生）");
    expect(dt.markdown.text).toContain("本条仅涉及今日复盘回顾，暂未新增次日执行标的");
  });

  test("renders compact delta flash alert without full 9:25 anchor table", () => {
    const deltaPayload: NotificationPayload = {
      type: "viewpoint",
      viewpoint: {
        ...samplePayload.viewpoint,
        signalLevel: "delta",
      },
    };
    const dt = buildDingTalkPayload(deltaPayload) as { markdown: { title: string; text: string } };
    expect(dt.markdown.title).toContain("答疑快讯");
    expect(dt.markdown.text).toContain("今日复盘操作（已发生）");
    expect(dt.markdown.text).toContain("次日操作预案（明日待执行）");
    expect(dt.markdown.text).not.toContain("次日 9:25 竞价与情绪验证");
    expect(dt.markdown.text).toContain("华胜天成");

    const fs = buildFeishuCardPayload(deltaPayload) as {
      card: { header: { title: { content: string } }; elements: Array<{ content: string }> };
    };
    expect(fs.card.header.title.content).toContain("答疑快讯");
    expect(fs.card.elements[0].content).toContain("今日复盘操作（已发生）");
    expect(fs.card.elements[0].content).toContain("次日操作预案（明日待执行）");
    expect(fs.card.elements[0].content).not.toContain("次日 9:25 竞价与情绪验证");

    const wc = buildWeComPayload(deltaPayload) as { markdown: { content: string } };
    expect(wc.markdown.content).toContain("答疑快讯");
    expect(wc.markdown.content).toContain("今日复盘操作（已发生）");
    expect(wc.markdown.content).toContain("次日操作预案（明日待执行）");
    expect(wc.markdown.content).not.toContain("9:25 竞价与情绪验证");
  });
  test("computes Feishu HMAC signature and red header for 看多", () => {
    const nowMs = 1700000000000;
    const body = buildFeishuCardPayload(samplePayload, "sec-123", nowMs) as {
      msg_type: string;
      timestamp: string;
      sign: string;
      card: { header: { template: string } };
    };
    expect(body.msg_type).toBe("interactive");
    expect(body.card.header.template).toBe("red");
    expect(body.timestamp).toBe("1700000000");
    expect(body.sign).toBe(computeFeishuSign("1700000000", "sec-123"));
  });

  test("computes DingTalk URL-encoded HMAC signature", () => {
    const nowMs = 1700000000123;
    const url = buildDingTalkUrl("https://oapi.dingtalk.com/robot/send?access_token=abc", "SECxyz", nowMs);
    const expectedHmac = createHmac("sha256", "SECxyz").update(`${nowMs}\nSECxyz`).digest("base64");
    expect(url).toBe(
      `https://oapi.dingtalk.com/robot/send?access_token=abc&timestamp=${nowMs}&sign=${encodeURIComponent(expectedHmac)}`,
    );
  });

  test("truncates WeCom markdown strictly under 4096 UTF-8 bytes", () => {
    const longText = "中".repeat(2500);
    const truncated = truncateUtf8Bytes(longText, 4096);
    expect(new TextEncoder().encode(truncated).length).toBeLessThanOrEqual(4096);

    const payload = buildWeComPayload({
      type: "digest",
      bloggerName: "测试",
      dateStr: "2026-12-07",
      markdown: longText,
    }) as { msgtype: string; markdown: { content: string } };
    expect(payload.msgtype).toBe("markdown");
    expect(new TextEncoder().encode(payload.markdown.content).length).toBeLessThanOrEqual(4096);
  });

  test("dispatches to all configured channels and aggregates partial failures", async () => {
    const fakeFetch = (async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes("feishu")) return new Response(JSON.stringify({ code: 0 }), { status: 200 });
      if (s.includes("dingtalk")) return new Response(JSON.stringify({ errcode: 310000, errmsg: "sign error" }), { status: 200 });
      return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
    }) as typeof fetch;

    const notifier = createWebhookNotifier(
      {
        feishu: { url: "https://open.feishu.cn/open-apis/bot/v2/hook/1" },
        dingtalk: { url: "https://oapi.dingtalk.com/robot/send?access_token=2" },
        wecom: { url: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=3" },
      },
      fakeFetch,
    );

    const results = await notifier.send(samplePayload);
    expect(results).toEqual([
      { channel: "feishu", ok: true },
      { channel: "dingtalk", ok: false, error: "钉钉返回错误 (310000): sign error" },
      { channel: "wecom", ok: true },
    ]);
  });
});
