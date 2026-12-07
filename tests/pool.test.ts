import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLlmPool } from "../src/ai/pool.ts";
import {
  expandEnvPlaceholders,
  loadLlmPool,
  parseDotEnv,
  type LlmConfig,
  type LlmPoolConfig,
} from "../src/config.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makePoolConfig(overrides: Partial<LlmPoolConfig> = {}): LlmPoolConfig {
  return {
    source: "file",
    strategy: "priority",
    cooldownSeconds: 60,
    maxRetriesPerNode: 1,
    default: {},
    nodes: [
      {
        id: "node-a",
        name: "节点A",
        protocol: "openai",
        baseUrl: "https://a.test/v1",
        apiKey: "key-a",
        model: "gpt-4o-mini",
        priority: 1,
        weight: 10,
        timeoutMs: 5000,
        enabled: true,
        tags: ["fast", "viewpoint"],
      },
      {
        id: "node-b",
        name: "节点B",
        protocol: "anthropic",
        baseUrl: "https://b.test",
        apiKey: "key-b",
        model: "claude-3-5-sonnet-20241022",
        priority: 2,
        weight: 5,
        timeoutMs: 5000,
        enabled: true,
        tags: ["strong", "digest"],
      },
      {
        id: "node-c",
        name: "节点C",
        protocol: "openai",
        baseUrl: "https://c.test/v1",
        apiKey: "key-c",
        model: "deepseek-chat",
        priority: 3,
        weight: 1,
        timeoutMs: 5000,
        enabled: true,
        tags: ["backup"],
      },
    ],
    ...overrides,
  };
}

function okResponse(url: string, text: string): Response {
  if (url.includes("b.test")) {
    return new Response(JSON.stringify({ content: [{ type: "text", text }] }), { status: 200 });
  }
  return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), { status: 200 });
}

describe("LLM Pool", () => {
  test("fails over immediately on 429 rate limit and skips cooled node on subsequent call", async () => {
    let now = 1_000_000;
    const calls: string[] = [];
    const failovers: string[] = [];

    const fakeFetch = (async (url: string | URL | Request) => {
      const s = String(url);
      calls.push(s);
      if (s.includes("a.test")) {
        return new Response("rate limit exceeded", { status: 429 });
      }
      return okResponse(s, "from-node-b");
    }) as typeof fetch;

    const pool = createLlmPool(makePoolConfig({ maxRetriesPerNode: 2 }), {
      fetchFn: fakeFetch,
      nowFn: () => now,
      retryDelayMs: 0,
      onFailover: (msg) => failovers.push(msg),
    });

    const first = await pool.completeWithMeta([{ role: "user", content: "hi" }]);
    expect(first.text).toBe("from-node-b");
    expect(first.meta.nodeId).toBe("node-b");
    // 429 不在同一节点上重试，node-a 只被调用 1 次
    expect(calls.filter((u) => u.includes("a.test")).length).toBe(1);
    expect(failovers.length).toBe(1);

    // 冷却期内再次调用，直接跳过 node-a 命中 node-b
    now += 10_000;
    const second = await pool.completeWithMeta([{ role: "user", content: "hi again" }]);
    expect(second.meta.nodeId).toBe("node-b");
    expect(calls.filter((u) => u.includes("a.test")).length).toBe(1);

    const statuses = pool.getStatuses();
    expect(statuses.find((s) => s.id === "node-a")?.healthy).toBe(false);
    expect(statuses.find((s) => s.id === "node-b")?.totalSuccess).toBe(2);
  });

  test("applies long cooldown and immediate failover on 401 auth error", async () => {
    let now = 2_000_000;
    const calls: string[] = [];

    const fakeFetch = (async (url: string | URL | Request) => {
      const s = String(url);
      calls.push(s);
      if (s.includes("a.test")) {
        return new Response("invalid api key", { status: 401 });
      }
      return okResponse(s, "ok");
    }) as typeof fetch;

    const pool = createLlmPool(makePoolConfig({ cooldownSeconds: 60, maxRetriesPerNode: 2 }), {
      fetchFn: fakeFetch,
      nowFn: () => now,
      retryDelayMs: 0,
    });

    const res = await pool.completeWithMeta([{ role: "user", content: "test" }]);
    expect(res.meta.nodeId).toBe("node-b");
    expect(calls.filter((u) => u.includes("a.test")).length).toBe(1);

    // 401 冷却至少 600s，在 300s 后依然处于冷却中
    const nodeAStatus = pool.getStatuses().find((s) => s.id === "node-a");
    expect(nodeAStatus?.cooldownUntil).toBeGreaterThanOrEqual(now + 600_000);
    now += 300_000;
    expect(pool.getStatuses().find((s) => s.id === "node-a")?.healthy).toBe(false);
  });

  test("retries transient 503 error on same node and succeeds on retry", async () => {
    let attemptsOnA = 0;
    const fakeFetch = (async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes("a.test")) {
        attemptsOnA += 1;
        if (attemptsOnA === 1) return new Response("service unavailable", { status: 503 });
      }
      return okResponse(s, "recovered-a");
    }) as typeof fetch;

    const pool = createLlmPool(makePoolConfig({ maxRetriesPerNode: 1 }), {
      fetchFn: fakeFetch,
      retryDelayMs: 0,
    });

    const res = await pool.completeWithMeta([{ role: "user", content: "hi" }]);
    expect(res.text).toBe("recovered-a");
    expect(res.meta.nodeId).toBe("node-a");
    expect(res.meta.attempts).toBe(2);
  });

  test("recovers using earliest-cooling node when all nodes are in cooldown", async () => {
    let now = 3_000_000;
    let shouldFail = true;

    const fakeFetch = (async (url: string | URL | Request) => {
      const s = String(url);
      if (shouldFail) {
        return new Response("busy", { status: 429 });
      }
      return okResponse(s, "healed");
    }) as typeof fetch;

    const pool = createLlmPool(
      makePoolConfig({
        cooldownSeconds: 100,
        maxRetriesPerNode: 0,
        nodes: makePoolConfig().nodes.slice(0, 2),
      }),
      {
        fetchFn: fakeFetch,
        nowFn: () => now,
        retryDelayMs: 0,
      },
    );

    await expect(pool.complete([{ role: "user", content: "fail all" }])).rejects.toThrow("全部可用节点均调用失败");

    // 全部节点均在冷却中，此时服务端恢复，应选择最早恢复的节点兜底成功
    shouldFail = false;
    now += 1_000;
    const recovered = await pool.completeWithMeta([{ role: "user", content: "recover" }]);
    expect(recovered.text).toBe("healed");
    expect(recovered.meta.nodeId).toBe("node-a");
  });

  test("rotates nodes under round-robin strategy", async () => {
    const picked: string[] = [];
    const fakeFetch = (async (url: string | URL | Request) => okResponse(String(url), "ok")) as typeof fetch;

    const pool = createLlmPool(makePoolConfig({ strategy: "round-robin" }), {
      fetchFn: fakeFetch,
      retryDelayMs: 0,
    });

    for (let i = 0; i < 4; i++) {
      const res = await pool.completeWithMeta([{ role: "user", content: String(i) }]);
      picked.push(res.meta.nodeId);
    }
    expect(picked).toEqual(["node-a", "node-b", "node-c", "node-a"]);
  });

  test("orders nodes by weight under random-weighted strategy", async () => {
    const fakeFetch = (async (url: string | URL | Request) => okResponse(String(url), "ok")) as typeof fetch;
    // totalWeight = 10 + 5 + 1 = 16; randomFn=0.7 -> 11.2, skips node-a (10) and picks node-b
    const pool = createLlmPool(makePoolConfig({ strategy: "random-weighted" }), {
      fetchFn: fakeFetch,
      randomFn: () => 0.7,
      retryDelayMs: 0,
    });

    const res = await pool.completeWithMeta([{ role: "user", content: "w" }]);
    expect(res.meta.nodeId).toBe("node-b");
  });

  test("supports task routing and --llm selector by id, tag, or model", async () => {
    const fakeFetch = (async (url: string | URL | Request) => okResponse(String(url), "ok")) as typeof fetch;
    const pool = createLlmPool(
      makePoolConfig({
        default: {
          viewpoint: ["node-a", "node-c"],
          digest: ["node-b", "node-a"],
        },
      }),
      { fetchFn: fakeFetch, retryDelayMs: 0 },
    );

    const vpRes = await pool.completeWithMeta([{ role: "user", content: "vp" }], { task: "viewpoint" });
    expect(vpRes.meta.nodeId).toBe("node-a");

    const digestRes = await pool.completeWithMeta([{ role: "user", content: "dg" }], { task: "digest" });
    expect(digestRes.meta.nodeId).toBe("node-b");

    expect(pool.selectNodes({ selector: "node-c" }).map((n) => n.id)).toEqual(["node-c"]);
    expect(pool.selectNodes({ selector: "strong" }).map((n) => n.id)).toEqual(["node-b"]);
    expect(pool.selectNodes({ selector: "deepseek" }).map((n) => n.id)).toEqual(["node-c"]);
    expect(pool.selectNodes({ selector: "node-c,node-a" }).map((n) => n.id)).toEqual(["node-c", "node-a"]);
    expect(() => pool.selectNodes({ selector: "not-exist" })).toThrow("未匹配到模型节点");
  });

  test("expands ${ENV_VAR} placeholders and falls back to .env when file missing", () => {
    expect(expandEnvPlaceholders("${MY_KEY}", { MY_KEY: "secret-123" })).toBe("secret-123");

    const fallback: LlmConfig = {
      protocol: "openai",
      baseUrl: "https://fallback.test/v1",
      apiKey: "env-key",
      model: "gpt-4o-mini",
      timeoutMs: 30_000,
    };

    const dir = mkdtempSync(join(tmpdir(), "tgb-pool-cfg-"));
    tempDirs.push(dir);

    const missingPool = loadLlmPool(join(dir, "nonexistent.json"), fallback, {});
    expect(missingPool.source).toBe("env");
    expect(missingPool.nodes[0].apiKey).toBe("env-key");
    expect(missingPool.nodes[0].enabled).toBe(true);

    const poolPath = join(dir, "llm-pool.json");
    writeFileSync(
      poolPath,
      JSON.stringify({
        strategy: "round-robin",
        nodes: [
          {
            id: "r1",
            protocol: "anthropic",
            baseUrl: "${CUSTOM_URL}",
            apiKey: "${CUSTOM_KEY}",
            model: "claude-3-5-sonnet-20241022",
          },
        ],
      }),
    );

    const loaded = loadLlmPool(poolPath, fallback, {
      CUSTOM_URL: "https://relay.example.com",
      CUSTOM_KEY: "ant-key-999",
    });
    expect(loaded.source).toBe("file");
    expect(loaded.strategy).toBe("round-robin");
    expect(loaded.nodes[0].baseUrl).toBe("https://relay.example.com");
    expect(loaded.nodes[0].apiKey).toBe("ant-key-999");
  });

  test("parses .env with comments, quotes, export prefix, and equals inside cookie values", () => {
    const parsed = parseDotEnv(`
# comment line
TGB_COOKIE="acw_tc=abc123; JSESSIONID=xyz==456"
export LLM_API_KEY='sk-test-key'
EMPTY_VAR=
LLM_MODEL=gpt-4o-mini
`);
    expect(parsed).toEqual({
      TGB_COOKIE: "acw_tc=abc123; JSESSIONID=xyz==456",
      LLM_API_KEY: "sk-test-key",
      EMPTY_VAR: "",
      LLM_MODEL: "gpt-4o-mini",
    });
  });

  test("loads protocol=responses and expands placeholders in custom headers", () => {
    const dir = mkdtempSync(join(tmpdir(), "tgb-pool-resp-"));
    tempDirs.push(dir);
    const poolPath = join(dir, "llm-pool.json");
    writeFileSync(
      poolPath,
      JSON.stringify({
        nodes: [
          {
            id: "resp-node",
            protocol: "responses",
            baseUrl: "https://asia.6901.top/v1",
            apiKey: "${MY_KEY}",
            model: "gpt-5",
            headers: {
              "x-openai-actor-authorization": "${ACTOR_HDR}",
            },
          },
        ],
      }),
    );

    const fallback: LlmConfig = {
      protocol: "openai",
      baseUrl: "https://fallback.test/v1",
      apiKey: "",
      model: "gpt-4o-mini",
      timeoutMs: 30_000,
    };

    const loaded = loadLlmPool(poolPath, fallback, {
      MY_KEY: "sk-123",
      ACTOR_HDR: "local-image-extension",
    });
    expect(loaded.nodes[0].protocol).toBe("openai-responses");
    expect(loaded.nodes[0].headers).toEqual({
      "x-openai-actor-authorization": "local-image-extension",
    });
  });

  test("routes gate task to configured gate nodes and emits onUsage", async () => {
    const usages: Array<{ task: string; nodeId: string; totalTokens?: number }> = [];
    const fakeFetch = (async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes("b.test")) {
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "gate-ok" }],
            usage: { input_tokens: 50, output_tokens: 10 },
          }),
          { status: 200 },
        );
      }
      return okResponse(s, "main-ok");
    }) as typeof fetch;

    const pool = createLlmPool(
      makePoolConfig({
        default: {
          gate: ["node-b", "node-a"],
          viewpoint: ["node-a"],
        },
      }),
      {
        fetchFn: fakeFetch,
        retryDelayMs: 0,
        onUsage: (e) => usages.push({ task: e.task, nodeId: e.nodeId, totalTokens: e.usage?.totalTokens }),
      },
    );

    const res = await pool.completeWithMeta([{ role: "user", content: "classify" }], { task: "gate" });
    expect(res.meta.nodeId).toBe("node-b");
    expect(res.meta.usage?.totalTokens).toBe(60);
    expect(usages).toEqual([{ task: "gate", nodeId: "node-b", totalTokens: 60 }]);
  });
});
