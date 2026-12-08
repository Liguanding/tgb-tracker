import type { LlmConfig, LlmTaskType } from "../config.ts";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmCompleteOptions {
  maxTokens?: number;
  temperature?: number;
  task?: LlmTaskType;
  selector?: string;
  disableThinking?: boolean;
}

export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface SingleLlmResult {
  text: string;
  usage?: LlmUsage;
}

export interface LlmClient {
  complete(messages: ChatMessage[], options?: LlmCompleteOptions): Promise<string>;
}

export type LlmErrorCode = "auth" | "rate_limit" | "transient" | "bad_request" | "empty_response";

/**
 * 带错误分类的结构化 LLM 请求错误，供号池做重试与熔断切换判断。
 */
export class LlmHttpError extends Error {
  readonly status?: number;
  readonly code: LlmErrorCode;
  readonly rawBody?: string;

  constructor(
    message: string,
    options: { status?: number; code: LlmErrorCode; rawBody?: string },
  ) {
    super(message);
    this.name = "LlmHttpError";
    this.status = options.status;
    this.code = options.code;
    this.rawBody = options.rawBody;
  }
}

export function classifyHttpStatus(status: number): LlmErrorCode {
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limit";
  if (status === 408 || status >= 500) return "transient";
  return "bad_request";
}

/**
 * 规范化 OpenAI Chat Completions 兼容中转站地址。
 */
export function buildOpenAiEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) return trimmed;
  if (/\/v\d+$/.test(trimmed)) return `${trimmed}/chat/completions`;
  return `${trimmed}/v1/chat/completions`;
}

/**
 * 规范化 OpenAI Responses API 地址。
 */
export function buildOpenAiResponsesEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/responses")) return trimmed;
  if (/\/v\d+$/.test(trimmed)) return `${trimmed}/responses`;
  return `${trimmed}/v1/responses`;
}

/**
 * 规范化 Anthropic/Claude 兼容中转站地址。
 */
export function buildAnthropicEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/messages")) return trimmed;
  if (/\/v\d+$/.test(trimmed)) return `${trimmed}/messages`;
  return `${trimmed}/v1/messages`;
}

interface ResponsesOutputItem {
  type?: string;
  content?: Array<{ type?: string; text?: string }>;
}

interface RawResponsesUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
}

interface ResponsesPayload {
  output_text?: string;
  output?: ResponsesOutputItem[];
  usage?: RawResponsesUsage;
}

function normalizeUsage(promptRaw: unknown, completionRaw: unknown, totalRaw?: unknown): LlmUsage | undefined {
  const promptTokens = typeof promptRaw === "number" && Number.isFinite(promptRaw) ? Math.max(0, promptRaw) : 0;
  const completionTokens =
    typeof completionRaw === "number" && Number.isFinite(completionRaw) ? Math.max(0, completionRaw) : 0;
  const totalTokens =
    typeof totalRaw === "number" && Number.isFinite(totalRaw)
      ? Math.max(0, totalRaw)
      : promptTokens + completionTokens;
  if (promptTokens === 0 && completionTokens === 0 && totalTokens === 0) return undefined;
  return { promptTokens, completionTokens, totalTokens };
}

function extractTextFromResponsesJson(data: ResponsesPayload): string {
  if (typeof data.output_text === "string" && data.output_text.trim()) {
    return data.output_text;
  }
  const chunks: string[] = [];
  for (const item of data.output || []) {
    for (const block of item.content || []) {
      if ((block.type === "output_text" || block.type === "text") && typeof block.text === "string") {
        chunks.push(block.text);
      }
    }
  }
  return chunks.join("");
}

function extractResponsesResult(rawText: string, contentType?: string | null): SingleLlmResult {
  const trimmed = rawText.trim();
  const isSse =
    Boolean(contentType && contentType.toLowerCase().includes("text/event-stream")) ||
    trimmed.startsWith("event:") ||
    trimmed.startsWith("data:");

  if (isSse) {
    const deltas: string[] = [];
    let completedFallback = "";
    let usage: LlmUsage | undefined;

    for (const rawLine of rawText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) continue;
      const dataStr = line.slice("data:".length).trim();
      if (!dataStr || dataStr === "[DONE]") continue;
      try {
        const evt = JSON.parse(dataStr) as {
          type?: string;
          delta?: string;
          response?: ResponsesPayload;
        };
        if (evt.type === "response.output_text.delta" && typeof evt.delta === "string") {
          deltas.push(evt.delta);
        } else if (evt.type === "response.completed" && evt.response) {
          const fallback = extractTextFromResponsesJson(evt.response);
          if (fallback) completedFallback = fallback;
          const u = evt.response.usage;
          if (u) {
            usage = normalizeUsage(u.input_tokens, u.output_tokens, u.total_tokens);
          }
        }
      } catch {
        // 忽略非 JSON SSE 心跳或注释行
      }
    }

    const joined = deltas.join("");
    return { text: joined || completedFallback, usage };
  }

  const parsed = JSON.parse(rawText) as ResponsesPayload;
  return {
    text: extractTextFromResponsesJson(parsed),
    usage: parsed.usage
      ? normalizeUsage(parsed.usage.input_tokens, parsed.usage.output_tokens, parsed.usage.total_tokens)
      : undefined,
  };
}

/**
 * 解析 OpenAI Responses API 的响应体（同时兼容标准 JSON 与 SSE 流式响应）。
 */
export function extractResponsesText(rawText: string, contentType?: string | null): string {
  return extractResponsesResult(rawText, contentType).text;
}

function mergeRequestHeaders(
  customHeaders: Record<string, string> | undefined,
  requiredHeaders: Record<string, string>,
): Record<string, string> {
  return {
    ...(customHeaders || {}),
    ...requiredHeaders,
  };
}

/**
 * 调用单个大模型节点并返回文本与 Token 用量统计，同时将异常统一转换为 LlmHttpError。
 */
export async function callSingleLlmWithUsage(
  config: LlmConfig,
  messages: ChatMessage[],
  options: LlmCompleteOptions = {},
  fetchFn: typeof fetch = fetch,
): Promise<SingleLlmResult> {
  if (!config.apiKey) {
    throw new LlmHttpError("未配置 API Key，请在 .env 或 llm-pool.json 中填写密钥", {
      code: "auth",
    });
  }

  const temperature = options.temperature ?? 0.2;
  const maxTokens = options.maxTokens ?? 1500;

  if (config.protocol === "anthropic") {
    const endpoint = buildAnthropicEndpoint(config.baseUrl);
    const systemParts = messages.filter((m) => m.role === "system").map((m) => m.content);
    const chatMessages = messages
      .filter((m) => m.role !== "system")
      .map((m) => ({ role: m.role as "user" | "assistant", content: m.content }));

    let response: Response;
    try {
      response = await fetchFn(endpoint, {
        method: "POST",
        signal: AbortSignal.timeout(config.timeoutMs),
        headers: mergeRequestHeaders(config.headers, {
          "Content-Type": "application/json",
          "x-api-key": config.apiKey,
          Authorization: `Bearer ${config.apiKey}`,
          "anthropic-version": "2023-06-01",
        }),
        body: JSON.stringify({
          model: config.model,
          max_tokens: maxTokens,
          temperature,
          system: systemParts.join("\n\n") || undefined,
          messages: chatMessages,
          ...(options.disableThinking ? { thinking: { type: "disabled" } } : {}),
        }),
      });
    } catch (err) {
      throw new LlmHttpError(
        `Anthropic 网络/超时异常: ${err instanceof Error ? err.message : String(err)}`,
        { code: "transient" },
      );
    }

    const rawText = await response.text();
    if (!response.ok) {
      throw new LlmHttpError(
        `Anthropic 接口调用失败 (${response.status}): ${rawText.slice(0, 400)}`,
        { status: response.status, code: classifyHttpStatus(response.status), rawBody: rawText },
      );
    }

    let data: {
      stop_reason?: string;
      content?: Array<{ type?: string; text?: string }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    try {
      data = JSON.parse(rawText) as typeof data;
    } catch {
      throw new LlmHttpError(`Anthropic 返回非 JSON 响应: ${rawText.slice(0, 300)}`, {
        status: response.status,
        code: "transient",
        rawBody: rawText,
      });
    }

    const text = (data.content || [])
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("");
    if (!text.trim()) {
      throw new LlmHttpError(`Anthropic 接口返回空内容: ${rawText.slice(0, 300)}`, {
        status: response.status,
        code: "empty_response",
        rawBody: rawText,
      });
    }
    if (
      data.stop_reason === "max_tokens" &&
      !(data.content || []).some((b) => b.type === "thinking") &&
      /^(We need\b|我们需要回答|Let'?s\b)/i.test(text.trim())
    ) {
      throw new LlmHttpError("Anthropic 输出被 max_tokens 截断且疑似返回原始思考过程", {
        status: response.status,
        code: "transient",
        rawBody: rawText,
      });
    }
    return {
      text,
      usage: data.usage ? normalizeUsage(data.usage.input_tokens, data.usage.output_tokens) : undefined,
    };
  }

  if (config.protocol === "openai-responses") {
    const endpoint = buildOpenAiResponsesEndpoint(config.baseUrl);
    const instructions = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");
    const input = messages
      .filter((m) => m.role !== "system")
      .map((m) => ({ role: m.role, content: m.content }));
    const isReasoningModel = /^(o\d|gpt-5|gpt-6)/i.test(config.model);

    const doResponsesCall = async (stream: boolean): Promise<Response> => {
      try {
        return await fetchFn(endpoint, {
          method: "POST",
          signal: AbortSignal.timeout(config.timeoutMs),
          headers: mergeRequestHeaders(config.headers, {
            "Content-Type": "application/json",
            Authorization: `Bearer ${config.apiKey}`,
          }),
          body: JSON.stringify({
            model: config.model,
            ...(instructions ? { instructions } : {}),
            input,
            max_output_tokens: maxTokens,
            ...(isReasoningModel ? {} : { temperature }),
            stream,
          }),
        });
      } catch (err) {
        throw new LlmHttpError(
          `OpenAI Responses 网络/超时异常: ${err instanceof Error ? err.message : String(err)}`,
          { code: "transient" },
        );
      }
    };

    let response = await doResponsesCall(false);
    let rawText = await response.text();

    // 兼容部分强要求 stream=true 的三方 Responses 中转站
    if (
      response.status === 400 &&
      (/stream\b.*(?:true|required|must)/i.test(rawText) || /Stream must be set to true/i.test(rawText))
    ) {
      response = await doResponsesCall(true);
      rawText = await response.text();
    }

    if (!response.ok) {
      throw new LlmHttpError(
        `OpenAI Responses 接口调用失败 (${response.status}): ${rawText.slice(0, 400)}`,
        { status: response.status, code: classifyHttpStatus(response.status), rawBody: rawText },
      );
    }

    let parsedResult: SingleLlmResult;
    try {
      parsedResult = extractResponsesResult(rawText, response.headers.get("content-type"));
    } catch {
      throw new LlmHttpError(`OpenAI Responses 返回非 JSON 响应: ${rawText.slice(0, 300)}`, {
        status: response.status,
        code: "transient",
        rawBody: rawText,
      });
    }

    if (!parsedResult.text.trim()) {
      throw new LlmHttpError(`OpenAI Responses 接口返回空内容: ${rawText.slice(0, 300)}`, {
        status: response.status,
        code: "empty_response",
        rawBody: rawText,
      });
    }
    return parsedResult;
  }

  const endpoint = buildOpenAiEndpoint(config.baseUrl);
  let response: Response;
  try {
    response = await fetchFn(endpoint, {
      method: "POST",
      signal: AbortSignal.timeout(config.timeoutMs),
      headers: mergeRequestHeaders(config.headers, {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      }),
      body: JSON.stringify({
        model: config.model,
        temperature,
        max_tokens: maxTokens,
        messages,
      }),
    });
  } catch (err) {
    throw new LlmHttpError(
      `OpenAI 网络/超时异常: ${err instanceof Error ? err.message : String(err)}`,
      { code: "transient" },
    );
  }

  const rawText = await response.text();
  if (!response.ok) {
    throw new LlmHttpError(
      `OpenAI 接口调用失败 (${response.status}): ${rawText.slice(0, 400)}`,
      { status: response.status, code: classifyHttpStatus(response.status), rawBody: rawText },
    );
  }

  let data: {
    choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  };
  try {
    data = JSON.parse(rawText) as typeof data;
  } catch {
    throw new LlmHttpError(`OpenAI 返回非 JSON 响应: ${rawText.slice(0, 300)}`, {
      status: response.status,
      code: "transient",
      rawBody: rawText,
    });
  }

  const content = data.choices?.[0]?.message?.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((c) => c.text || "").join("")
        : "";
  if (!text.trim()) {
    throw new LlmHttpError(`OpenAI 接口返回空内容: ${rawText.slice(0, 300)}`, {
      status: response.status,
      code: "empty_response",
      rawBody: rawText,
    });
  }
  return {
    text,
    usage: data.usage
      ? normalizeUsage(data.usage.prompt_tokens, data.usage.completion_tokens, data.usage.total_tokens)
      : undefined,
  };
}

export async function callSingleLlm(
  config: LlmConfig,
  messages: ChatMessage[],
  options: LlmCompleteOptions = {},
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const res = await callSingleLlmWithUsage(config, messages, options, fetchFn);
  return res.text;
}

export function createLlmClient(config: LlmConfig, fetchFn: typeof fetch = fetch): LlmClient {
  return {
    complete(messages, options = {}) {
      return callSingleLlm(config, messages, options, fetchFn);
    },
  };
}
