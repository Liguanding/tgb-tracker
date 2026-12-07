import type { LlmNodeConfig, LlmPoolConfig, LlmProtocol, LlmTaskType } from "../config.ts";
import {
  callSingleLlm,
  callSingleLlmWithUsage,
  LlmHttpError,
  type ChatMessage,
  type LlmClient,
  type LlmCompleteOptions,
  type LlmUsage,
} from "./client.ts";

export interface LlmCallMetadata {
  nodeId: string;
  nodeName: string;
  model: string;
  protocol: LlmProtocol;
  attempts: number;
  latencyMs: number;
  usage?: LlmUsage;
}

export interface NodeRuntimeStatus {
  id: string;
  name: string;
  model: string;
  protocol: LlmProtocol;
  enabled: boolean;
  healthy: boolean;
  cooldownUntil: number | null;
  consecutiveFailures: number;
  totalSuccess: number;
  totalFailure: number;
  lastError?: string;
}

export interface NodeTestResult {
  nodeId: string;
  ok: boolean;
  latencyMs: number;
  reply?: string;
  error?: string;
}

export interface LlmUsageEvent {
  task: LlmTaskType;
  nodeId: string;
  model: string;
  protocol: LlmProtocol;
  latencyMs: number;
  usage?: LlmUsage;
}

export interface LlmPoolOptions {
  fetchFn?: typeof fetch;
  nowFn?: () => number;
  randomFn?: () => number;
  retryDelayMs?: number;
  onFailover?: (message: string) => void;
  onUsage?: (entry: LlmUsageEvent) => void;
}

export interface LlmPoolClient extends LlmClient {
  completeWithMeta(
    messages: ChatMessage[],
    options?: LlmCompleteOptions,
  ): Promise<{ text: string; meta: LlmCallMetadata }>;
  selectNodes(options?: { task?: LlmTaskType; selector?: string; advanceRoundRobin?: boolean }): LlmNodeConfig[];
  testNode(nodeId: string): Promise<NodeTestResult>;
  getStatuses(): NodeRuntimeStatus[];
  hasAvailableNodes(): boolean;
}

interface InternalNodeState {
  cooldownUntil: number | null;
  consecutiveFailures: number;
  totalSuccess: number;
  totalFailure: number;
  lastError?: string;
}

function orderByWeightedRandom(
  nodes: LlmNodeConfig[],
  randomFn: () => number,
): LlmNodeConfig[] {
  const remaining = [...nodes];
  const ordered: LlmNodeConfig[] = [];
  while (remaining.length > 0) {
    const totalWeight = remaining.reduce((sum, n) => sum + Math.max(1, n.weight), 0);
    let r = Math.max(0, Math.min(0.999999999, randomFn())) * totalWeight;
    let pickedIdx = 0;
    for (let i = 0; i < remaining.length; i++) {
      r -= Math.max(1, remaining[i].weight);
      if (r < 0) {
        pickedIdx = i;
        break;
      }
    }
    ordered.push(remaining.splice(pickedIdx, 1)[0]);
  }
  return ordered;
}

/**
 * 创建多模型 / 多中转站号池客户端，支持路由策略、任务首选、重试与熔断切换。
 */
export function createLlmPool(poolConfig: LlmPoolConfig, options: LlmPoolOptions = {}): LlmPoolClient {
  const fetchFn = options.fetchFn ?? fetch;
  const nowFn = options.nowFn ?? Date.now;
  const randomFn = options.randomFn ?? Math.random;
  const retryDelayMs = options.retryDelayMs ?? 400;
  const onFailover = options.onFailover;
  const onUsage = options.onUsage;

  const stateMap = new Map<string, InternalNodeState>();
  for (const node of poolConfig.nodes) {
    stateMap.set(node.id, {
      cooldownUntil: null,
      consecutiveFailures: 0,
      totalSuccess: 0,
      totalFailure: 0,
    });
  }

  let rrCursor = 0;

  function getEnabledNodes(): LlmNodeConfig[] {
    return poolConfig.nodes.filter((n) => n.enabled && Boolean(n.apiKey));
  }

  function orderByStrategy(nodes: LlmNodeConfig[], advanceRoundRobin: boolean): LlmNodeConfig[] {
    if (nodes.length <= 1) return [...nodes];
    if (poolConfig.strategy === "priority") {
      return [...nodes].sort((a, b) => a.priority - b.priority);
    }
    if (poolConfig.strategy === "round-robin") {
      const sorted = [...nodes].sort((a, b) => a.priority - b.priority);
      const start = rrCursor % sorted.length;
      if (advanceRoundRobin) {
        rrCursor = (rrCursor + 1) % sorted.length;
      }
      return [...sorted.slice(start), ...sorted.slice(0, start)];
    }
    return orderByWeightedRandom(nodes, randomFn);
  }

  function selectNodes(opts: { task?: LlmTaskType; selector?: string; advanceRoundRobin?: boolean } = {}): LlmNodeConfig[] {
    const enabled = getEnabledNodes();
    if (enabled.length === 0) {
      throw new Error(
        "号池中没有可用的模型节点（请检查 llm-pool.json 或 .env 中是否已配置 apiKey 且 enabled=true）",
      );
    }

    const advanceRR = opts.advanceRoundRobin ?? false;
    const selector = opts.selector?.trim();

    if (selector) {
      const tokens = selector
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);

      const matched: LlmNodeConfig[] = [];
      const seen = new Set<string>();

      for (const token of tokens) {
        // 精确 id 匹配优先
        const exact = enabled.filter((n) => n.id === token);
        const candidates =
          exact.length > 0
            ? exact
            : enabled.filter(
                (n) =>
                  n.tags.some((t) => t.toLowerCase() === token.toLowerCase()) ||
                  n.model.toLowerCase().includes(token.toLowerCase()),
              );
        for (const n of candidates) {
          if (!seen.has(n.id)) {
            seen.add(n.id);
            matched.push(n);
          }
        }
      }

      if (matched.length === 0) {
        const availableIds = enabled.map((n) => n.id).join(", ");
        throw new Error(`未匹配到模型节点 "${selector}"。当前可用节点 ID: ${availableIds}`);
      }
      return matched;
    }

    const task = opts.task;
    const preferredIds =
      task === "gate" || task === "viewpoint" || task === "digest"
        ? poolConfig.default[task] || []
        : [];

    if (preferredIds.length > 0) {
      const byId = new Map(enabled.map((n) => [n.id, n]));
      const preferred: LlmNodeConfig[] = [];
      const seen = new Set<string>();
      for (const id of preferredIds) {
        const node = byId.get(id);
        if (node && !seen.has(node.id)) {
          seen.add(node.id);
          preferred.push(node);
        }
      }
      const rest = orderByStrategy(
        enabled.filter((n) => !seen.has(n.id)),
        advanceRR,
      );
      return [...preferred, ...rest];
    }

    return orderByStrategy(enabled, advanceRR);
  }

  function recordSuccess(nodeId: string): void {
    const st = stateMap.get(nodeId);
    if (!st) return;
    st.consecutiveFailures = 0;
    st.cooldownUntil = null;
    st.totalSuccess += 1;
    st.lastError = undefined;
  }

  function recordFailure(nodeId: string, err: LlmHttpError, now: number): void {
    const st = stateMap.get(nodeId);
    if (!st) return;
    st.consecutiveFailures += 1;
    st.totalFailure += 1;
    st.lastError = err.message;

    const cooldownSec =
      err.code === "auth"
        ? Math.max(poolConfig.cooldownSeconds * 5, 600)
        : poolConfig.cooldownSeconds;
    st.cooldownUntil = now + cooldownSec * 1000;
  }

  async function sleepRetry(): Promise<void> {
    if (retryDelayMs <= 0) return;
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  }

  async function completeWithMeta(
    messages: ChatMessage[],
    opts: LlmCompleteOptions = {},
  ): Promise<{ text: string; meta: LlmCallMetadata }> {
    const ordered = selectNodes({
      task: opts.task,
      selector: opts.selector,
      advanceRoundRobin: true,
    });
    const now = nowFn();

    const ready: LlmNodeConfig[] = [];
    const cooling: LlmNodeConfig[] = [];
    for (const node of ordered) {
      const st = stateMap.get(node.id);
      if (st?.cooldownUntil && st.cooldownUntil > now) {
        cooling.push(node);
      } else {
        ready.push(node);
      }
    }

    // 冷却中节点按最早恢复时间排列，作为全部节点冷却时的最后兜底
    cooling.sort((a, b) => {
      const ca = stateMap.get(a.id)?.cooldownUntil ?? 0;
      const cb = stateMap.get(b.id)?.cooldownUntil ?? 0;
      return ca - cb;
    });

    const executionQueue = [...ready, ...cooling];
    const errors: string[] = [];

    for (let idx = 0; idx < executionQueue.length; idx++) {
      const node = executionQueue[idx];
      const maxRetries = poolConfig.maxRetriesPerNode;
      let attempts = 0;
      let nodeError: LlmHttpError | null = null;
      const startedAt = nowFn();

      while (attempts <= maxRetries) {
        attempts += 1;
        try {
          const singleRes = await callSingleLlmWithUsage(
            {
              protocol: node.protocol,
              baseUrl: node.baseUrl,
              apiKey: node.apiKey,
              model: node.model,
              timeoutMs: node.timeoutMs,
              headers: node.headers,
            },
            messages,
            opts,
            fetchFn,
          );
          recordSuccess(node.id);
          const latencyMs = Math.max(0, nowFn() - startedAt);
          onUsage?.({
            task: opts.task || "viewpoint",
            nodeId: node.id,
            model: node.model,
            protocol: node.protocol,
            latencyMs,
            usage: singleRes.usage,
          });
          return {
            text: singleRes.text,
            meta: {
              nodeId: node.id,
              nodeName: node.name,
              model: node.model,
              protocol: node.protocol,
              attempts,
              latencyMs,
              usage: singleRes.usage,
            },
          };
        } catch (rawErr) {
          const httpErr =
            rawErr instanceof LlmHttpError
              ? rawErr
              : new LlmHttpError(rawErr instanceof Error ? rawErr.message : String(rawErr), {
                  code: "transient",
                });
          nodeError = httpErr;

          const canRetrySameNode =
            (httpErr.code === "transient" || httpErr.code === "empty_response") &&
            attempts <= maxRetries;
          if (canRetrySameNode) {
            await sleepRetry();
            continue;
          }
          break;
        }
      }

      if (nodeError) {
        recordFailure(node.id, nodeError, nowFn());
        errors.push(`${node.id}(${node.model}): ${nodeError.message}`);
        if (idx < executionQueue.length - 1 && onFailover) {
          onFailover(
            `[LLM号池] 节点 ${node.id} (${node.model}) 失败 (${nodeError.message}) -> 切换至下一节点`,
          );
        }
      }
    }

    throw new Error(`LLM 号池全部可用节点均调用失败:\n- ${errors.join("\n- ")}`);
  }

  return {
    async complete(messages, opts = {}) {
      const res = await completeWithMeta(messages, opts);
      return res.text;
    },
    completeWithMeta,
    selectNodes,
    async testNode(nodeId: string): Promise<NodeTestResult> {
      const node = poolConfig.nodes.find((n) => n.id === nodeId);
      if (!node) {
        return { nodeId, ok: false, latencyMs: 0, error: `未知节点: ${nodeId}` };
      }
      if (!node.enabled) {
        return { nodeId, ok: false, latencyMs: 0, error: "节点已禁用 (enabled=false)" };
      }
      if (!node.apiKey) {
        return { nodeId, ok: false, latencyMs: 0, error: "未配置 apiKey" };
      }
      const start = nowFn();
      try {
        const reply = await callSingleLlm(
          {
            protocol: node.protocol,
            baseUrl: node.baseUrl,
            apiKey: node.apiKey,
            model: node.model,
            timeoutMs: node.timeoutMs,
            headers: node.headers,
          },
          [{ role: "user", content: "请只回复 OK" }],
          { maxTokens: 64, temperature: 0 },
          fetchFn,
        );
        return {
          nodeId,
          ok: true,
          latencyMs: Math.max(0, nowFn() - start),
          reply: reply.trim().slice(0, 40),
        };
      } catch (err) {
        return {
          nodeId,
          ok: false,
          latencyMs: Math.max(0, nowFn() - start),
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    getStatuses(): NodeRuntimeStatus[] {
      const now = nowFn();
      return poolConfig.nodes.map((node) => {
        const st = stateMap.get(node.id)!;
        const inCooldown = Boolean(st.cooldownUntil && st.cooldownUntil > now);
        return {
          id: node.id,
          name: node.name,
          model: node.model,
          protocol: node.protocol,
          enabled: node.enabled,
          healthy: node.enabled && Boolean(node.apiKey) && !inCooldown,
          cooldownUntil: inCooldown ? st.cooldownUntil : null,
          consecutiveFailures: st.consecutiveFailures,
          totalSuccess: st.totalSuccess,
          totalFailure: st.totalFailure,
          lastError: st.lastError,
        };
      });
    },
    hasAvailableNodes: () => getEnabledNodes().length > 0,
  };
}
