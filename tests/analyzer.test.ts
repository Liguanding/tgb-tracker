import { describe, expect, test } from "bun:test";
import {
  analyzeItem,
  classifyItemGate,
  isObviousNoiseItem,
  parseAnalysisResponse,
} from "../src/ai/analyzer.ts";
import {
  buildAnthropicEndpoint,
  buildOpenAiEndpoint,
  buildOpenAiResponsesEndpoint,
  callSingleLlmWithUsage,
  createLlmClient,
} from "../src/ai/client.ts";
import { buildDeltaMessages, buildViewpointMessages } from "../src/ai/prompts.ts";
import type { CollectedItem } from "../src/collector/tgb.ts";

const sampleItem: CollectedItem = {
  itemKey: "reply:abc:123",
  contentHash: "hash123",
  kind: "author_reply",
  bloggerId: "252069",
  bloggerName: "测试博主",
  topicId: "abc",
  replyId: "123",
  topicTitle: "12月市场复盘",
  url: "https://www.tgb.cn/a/abc#reply123",
  publishedAt: "2026-12-07 14:10",
  content: "算力核心承接很强，午后若不破均线继续格局。",
  context: "主帖《12月市场复盘》摘要：聚焦算力方向",
  images: [],
};

describe("LLM endpoints and parsing", () => {
  test("normalizes OpenAI and Anthropic relay URLs", () => {
    expect(buildOpenAiEndpoint("https://relay.example.com")).toBe("https://relay.example.com/v1/chat/completions");
    expect(buildOpenAiEndpoint("https://relay.example.com/v1/")).toBe("https://relay.example.com/v1/chat/completions");
    expect(buildOpenAiEndpoint("https://relay.example.com/v1/chat/completions")).toBe(
      "https://relay.example.com/v1/chat/completions",
    );

    expect(buildAnthropicEndpoint("https://relay.example.com")).toBe("https://relay.example.com/v1/messages");
    expect(buildAnthropicEndpoint("https://relay.example.com/v1")).toBe("https://relay.example.com/v1/messages");
    expect(buildAnthropicEndpoint("https://relay.example.com/v1/messages")).toBe(
      "https://relay.example.com/v1/messages",
    );

    expect(buildOpenAiResponsesEndpoint("https://asia.6901.top")).toBe("https://asia.6901.top/v1/responses");
    expect(buildOpenAiResponsesEndpoint("https://asia.6901.top/v1")).toBe("https://asia.6901.top/v1/responses");
    expect(buildOpenAiResponsesEndpoint("https://asia.6901.top/v1/responses")).toBe(
      "https://asia.6901.top/v1/responses",
    );
  });

  test("calls OpenAI relay and parses response", async () => {
    let seenUrl = "";
    let seenAuth = "";
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      seenAuth = (init?.headers as Record<string, string>)?.Authorization || "";
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "```json\n{\"is_noise\":false,\"summary\":\"算力看多\",\"mentioned_stocks\":[\"中际旭创\"],\"sectors\":[\"算力\"],\"stance\":\"看多\",\"logic\":\"承接强\",\"action_trigger\":\"不破均线\"}\n```" } }],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const client = createLlmClient(
      {
        protocol: "openai",
        baseUrl: "https://relay.test/v1",
        apiKey: "sk-test",
        model: "gpt-4o-mini",
        timeoutMs: 5000,
      },
      fakeFetch,
    );

    const result = await analyzeItem(sampleItem, client);
    expect(seenUrl).toBe("https://relay.test/v1/chat/completions");
    expect(seenAuth).toBe("Bearer sk-test");
    expect(result.stance).toBe("看多");
    expect(result.mentionedStocks).toEqual(["中际旭创"]);
  });

  test("calls Anthropic relay and handles malformed JSON retry", async () => {
    let calls = 0;
    let seenApiKey = "";
    let seenBearer = "";
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      const hdrs = init?.headers as Record<string, string>;
      seenApiKey = hdrs?.["x-api-key"] || "";
      seenBearer = hdrs?.Authorization || "";
      const text =
        calls === 1
          ? "好的，我来帮你分析一下..."
          : JSON.stringify({
              is_noise: false,
              summary: "算力承接强继续观察",
              mentioned_stocks: [],
              sectors: ["算力"],
              stance: "看多",
              logic: "量价配合良好",
              action_trigger: "均线支撑",
            });
      return new Response(JSON.stringify({ content: [{ type: "text", text }] }), { status: 200 });
    }) as typeof fetch;

    const client = createLlmClient(
      {
        protocol: "anthropic",
        baseUrl: "https://claude-relay.test",
        apiKey: "ant-test",
        model: "claude-3-5-sonnet-20241022",
        timeoutMs: 5000,
      },
      fakeFetch,
    );

    const result = await analyzeItem(sampleItem, client);
    expect(calls).toBe(2);
    expect(seenApiKey).toBe("ant-test");
    expect(seenBearer).toBe("Bearer ant-test");
    expect(result.summary).toBe("算力承接强继续观察");
  });

  test("parses fenced JSON and normalizes fields", () => {
    const parsed = parseAnalysisResponse(`以下是提取结果：\n\`\`\`json\n{"is_noise": false, "summary": "纠偏转弱", "stance": "纠偏"}\n\`\`\``);
    expect(parsed.stance).toBe("纠偏");
    expect(parsed.mentionedStocks).toEqual([]);
    expect(parsed.sectors).toEqual([]);
  });

  test("supports offline mock mode", async () => {
    const res = await analyzeItem(sampleItem, null, { mock: true });
    expect(res.isNoise).toBe(false);
    expect(res.summary).toContain("[Mock提炼]");

    const noiseRes = await analyzeItem({ ...sampleItem, content: "谢谢打赏！" }, null, { mock: true });
    expect(noiseRes.isNoise).toBe(true);
  });

  test("calls OpenAI Responses API with custom headers and omits temperature for gpt-5", async () => {
    let seenUrl = "";
    let seenActorHeader = "";
    let seenBody: Record<string, unknown> = {};

    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      const hdrs = init?.headers as Record<string, string>;
      seenActorHeader = hdrs["x-openai-actor-authorization"] || "";
      seenBody = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          output: [
            {
              type: "message",
              content: [
                {
                  type: "output_text",
                  text: JSON.stringify({
                    is_noise: false,
                    summary: "算力核心承接强",
                    mentioned_stocks: [],
                    sectors: ["算力"],
                    stance: "看多",
                    logic: "午后不破均线继续格局",
                    action_trigger: "不破分时均线",
                  }),
                },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const client = createLlmClient(
      {
        protocol: "openai-responses",
        baseUrl: "https://asia.6901.top/v1",
        apiKey: "sk-real-key",
        model: "gpt-5",
        timeoutMs: 5000,
        headers: {
          "x-openai-actor-authorization": "local-image-extension",
        },
      },
      fakeFetch,
    );

    const result = await analyzeItem(sampleItem, client);
    expect(seenUrl).toBe("https://asia.6901.top/v1/responses");
    expect(seenActorHeader).toBe("local-image-extension");
    expect("temperature" in seenBody).toBe(false);
    expect(seenBody.stream).toBe(false);
    expect(result.stance).toBe("看多");
    expect(result.summary).toBe("算力核心承接强");
  });

  test("retries OpenAI Responses API with stream=true when relay requires streaming", async () => {
    const streamFlags: unknown[] = [];

    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      streamFlags.push(body.stream);
      if (body.stream === false) {
        return new Response(JSON.stringify({ error: { message: "Stream must be set to true" } }), { status: 400 });
      }
      const sse = [
        'event: response.output_text.delta',
        'data: {"type":"response.output_text.delta","delta":"{\\"is_noise\\":false,\\"summary\\":\\"流式响应成功\\","}',
        '',
        'event: response.output_text.delta',
        'data: {"type":"response.output_text.delta","delta":"\\"mentioned_stocks\\":[],\\"sectors\\":[\\"算力\\"],\\"stance\\":\\"看多\\",\\"logic\\":\\"强承接\\",\\"action_trigger\\":\\"\\"}"}',
        '',
        'data: [DONE]',
      ].join("\n");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const client = createLlmClient(
      {
        protocol: "openai-responses",
        baseUrl: "https://asia.6901.top/v1",
        apiKey: "sk-real-key",
        model: "gpt-5",
        timeoutMs: 5000,
      },
      fakeFetch,
    );

    const result = await analyzeItem(sampleItem, client, {
      promptContext: {
        playbook: "天时＞节点＞地利＞人和",
        marketContext: "涨停37家，跌停58家",
      },
    });
    expect(streamFlags).toEqual([false, true]);
    expect(result.summary).toBe("流式响应成功");
    expect(result.stance).toBe("看多");
  });

  test("injects playbook, recent history, and market context into prompt messages", async () => {
    let seenSystem = "";
    let seenUser = "";
    const fakeLlm = {
      async complete(messages: Array<{ role: string; content: string }>) {
        seenSystem = messages[0].content;
        seenUser = messages[1].content;
        return JSON.stringify({
          is_noise: false,
          summary: "节点试错",
          mentioned_stocks: ["华胜天成"],
          sectors: ["华为算力"],
          stance: "观望",
          logic: "等中位出清",
          action_trigger: "水下承接",
          cycle_stage: "退潮转冰点",
          pattern_match: "绕异动D吸",
          decision_prediction: "A情景低吸，B情景空仓",
          consistency_check: "与昨日预判一致",
          sentiment_verification: "9:25 观察常山北明与全筑股份竞价修复",
          auction_anchors: [
            {
              stock: "常山北明",
              role: "6进7首阴标",
              beat_expectation: "竞价红盘承接",
              miss_expectation: "低开超-4%",
            },
          ],
          stock_strategies: [
            {
              stock: "华胜天成",
              sector: "华为算力",
              role: "绕异动趋势核心",
              exceed_rule: "平开或微高开承接",
              buy_plan: "水下均线低吸2成",
              abort_or_exit: "破均线止损",
            },
          ],
          execution_playbook: {
            go_plan: "情绪验证通过后低吸华胜天成",
            stop_plan: "核心锚跌停则空仓",
            forbidden: "严禁追涨缩量强上强",
          },
        });
      },
    };

    const res = await analyzeItem(sampleItem, fakeLlm, {
      promptContext: {
        playbook: "【龙头首阴核心规则】中位出清前控仓",
        marketContext: "### 近 5 个交易日客观情绪周期表\n最高3板",
        recentHistory: [
          {
            id: 1,
            itemKey: "post:prev",
            bloggerId: "11520081",
            bloggerName: "风一样的胖刺猬",
            kind: "post",
            topicId: "prev",
            topicTitle: "昨日复盘",
            url: "https://www.tgb.cn/a/prev",
            publishedAt: "2026-12-06 18:00",
            rawContent: "原文",
            contextText: "",
            summary: "昨日提示分歧",
            mentionedStocks: ["华胜天成"],
            sectors: ["华为算力"],
            stance: "看空",
            logic: "分歧",
            actionTrigger: "",
            cycleStage: "高潮分歧",
            patternMatch: "高潮控仓",
            decisionPrediction: "",
            consistencyCheck: "",
            sentimentVerification: "",
            auctionAnchors: [],
            stockStrategies: [],
            executionPlaybook: { goPlan: "", stopPlan: "", forbidden: "" },
            reviewActions: [],
            isNoise: false,
            signalLevel: "major",
            pushedAt: null,
            createdAt: "2026-12-06T10:00:00Z",
          },
        ],
      },
    });

    expect(seenSystem).toContain("【龙头首阴核心规则】");
    expect(seenUser).toContain("客观 A 股情绪周期与节点数据");
    expect(seenUser).toContain("该博主近期历史观点");
    expect(seenUser).toContain("昨日提示分歧");
    expect(res.cycleStage).toBe("退潮转冰点");
    expect(res.patternMatch).toBe("绕异动D吸");
    expect(res.decisionPrediction).toBe("A情景低吸，B情景空仓");
    expect(res.consistencyCheck).toBe("与昨日预判一致");
    expect(res.sentimentVerification).toContain("9:25");
    expect(res.auctionAnchors[0]?.stock).toBe("常山北明");
    expect(res.stockStrategies[0]?.buyPlan).toBe("水下均线低吸2成");
    expect(res.executionPlaybook.forbidden).toBe("严禁追涨缩量强上强");
  });

  test("narrow pre-filter catches unquoted politeness while preserving quoted/signal replies", () => {
    expect(
      isObviousNoiseItem({ ...sampleItem, content: "谢谢打赏！", context: "主帖摘要" }),
    ).toBe(true);
    expect(
      isObviousNoiseItem({ ...sampleItem, content: "666", context: "主帖摘要" }),
    ).toBe(true);
    // 有引用提问即使只有 1 个字也不预过滤
    expect(
      isObviousNoiseItem({
        ...sampleItem,
        content: "看",
        context: "主帖摘要\n被引用内容：风哥，周一中国长城看吗",
      }),
    ).toBe(false);
    // 有实质动作关键词的短句不预过滤
    expect(
      isObviousNoiseItem({ ...sampleItem, content: "破了就兑现", context: "主帖摘要" }),
    ).toBe(false);
    // 主帖绝不预过滤
    expect(
      isObviousNoiseItem({ ...sampleItem, kind: "post", content: "谢谢" }),
    ).toBe(false);
  });

  test("classifyItemGate shortcuts posts and classifies replies via gate model", async () => {
    const postGate = await classifyItemGate({ ...sampleItem, kind: "post" }, null, []);
    expect(postGate.level).toBe("major");

    let seenTask = "";
    const fakeGateClient = {
      async complete(_messages: unknown, opts?: { task?: string }) {
        seenTask = opts?.task || "";
        return JSON.stringify({
          level: "repeat",
          reason: "仅重复价不到不买原则",
          target_stock: "",
        });
      },
    };
    const replyGate = await classifyItemGate(
      { ...sampleItem, content: "没有到你就不去嘛" },
      fakeGateClient as never,
      [],
    );
    expect(seenTask).toBe("gate");
    expect(replyGate.level).toBe("repeat");
    expect(replyGate.reason).toBe("仅重复价不到不买原则");
  });

  test("parses review_actions separately from next-day stock_strategies and enforces prompt separation", () => {
    const vpMsgs = buildViewpointMessages(sampleItem);
    expect(vpMsgs[0].content).toContain("review_actions");
    expect(vpMsgs[0].content).toContain("时态与区块隔离铁律");

    const deltaMsgs = buildDeltaMessages(sampleItem);
    expect(deltaMsgs[0].content).toContain("review_actions");
    expect(deltaMsgs[0].content).toContain("时态严格区分");

    const parsed = parseAnalysisResponse(
      JSON.stringify({
        is_noise: false,
        summary: "今日兑现高位股并规划次日低吸核心",
        mentioned_stocks: ["旧龙头", "新核心"],
        sectors: ["算力"],
        stance: "看多",
        logic: "高低切换",
        action_trigger: "次日竞价承接",
        review_actions: [
          {
            stock: "旧龙头",
            action: "冲高兑现",
            detail: "早盘涨停开盘分歧时全出",
            lesson_or_status: "已清仓",
          },
        ],
        stock_strategies: [
          {
            stock: "新核心",
            sector: "算力",
            role: "趋势中军",
            exceed_rule: "竞价平开高走",
            buy_plan: "水下均线低吸",
            abort_or_exit: "破均线止损",
          },
        ],
      }),
      "major",
    );
    expect(parsed.reviewActions).toEqual([
      {
        stock: "旧龙头",
        action: "冲高兑现",
        detail: "早盘涨停开盘分歧时全出",
        lessonOrStatus: "已清仓",
      },
    ]);
    expect(parsed.stockStrategies[0]?.stock).toBe("新核心");
  });

  test("extracts token usage across OpenAI, OpenAI Responses, and Anthropic", async () => {
    const oaiRes = await callSingleLlmWithUsage(
      { protocol: "openai", baseUrl: "https://oai.test/v1", apiKey: "k", model: "m", timeoutMs: 5000 },
      [{ role: "user", content: "hi" }],
      {},
      (async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "ok" } }],
            usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
    );
    expect(oaiRes.usage).toEqual({ promptTokens: 120, completionTokens: 30, totalTokens: 150 });

    const respRes = await callSingleLlmWithUsage(
      { protocol: "openai-responses", baseUrl: "https://r.test/v1", apiKey: "k", model: "gpt-5", timeoutMs: 5000 },
      [{ role: "user", content: "hi" }],
      {},
      (async () =>
        new Response(
          JSON.stringify({
            output_text: "ok",
            usage: { input_tokens: 200, output_tokens: 50, total_tokens: 250 },
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
    );
    expect(respRes.usage).toEqual({ promptTokens: 200, completionTokens: 50, totalTokens: 250 });

    const antRes = await callSingleLlmWithUsage(
      { protocol: "anthropic", baseUrl: "https://a.test", apiKey: "k", model: "claude", timeoutMs: 5000 },
      [{ role: "user", content: "hi" }],
      {},
      (async () =>
        new Response(
          JSON.stringify({
            content: [{ type: "text", text: "ok" }],
            usage: { input_tokens: 80, output_tokens: 20 },
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
    );
    expect(antRes.usage).toEqual({ promptTokens: 80, completionTokens: 20, totalTokens: 100 });
  });
});
