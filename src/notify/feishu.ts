import { createHmac } from "node:crypto";
import type { ViewpointStance } from "../db.ts";
import type { NotificationPayload, ViewpointNotification } from "./types.ts";

const KIND_LABELS = {
  post: "主帖",
  author_reply: "楼主续楼",
  cross_reply: "跨帖回复",
} as const;

function stanceColor(stance: ViewpointStance): string {
  switch (stance) {
    case "看多":
      return "red";
    case "看空":
      return "green";
    case "纠偏":
      return "orange";
    case "观望":
    case "中性":
    default:
      return "blue";
  }
}

export function computeFeishuSign(timestamp: string, secret: string): string {
  const stringToSign = `${timestamp}\n${secret}`;
  return createHmac("sha256", stringToSign).update("").digest("base64");
}

function escapeLarkMd(text: string): string {
  return text.replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function clip(text: string, maxLen: number): string {
  const clean = text.trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen)}…`;
}

function formatFeishuViewpoint(vp: ViewpointNotification): string {
  const stocks = vp.mentionedStocks.length > 0 ? vp.mentionedStocks.join("、") : "未明确点名";
  const sectors = vp.sectors.length > 0 ? vp.sectors.join("、") : "未明确";

  if (vp.signalLevel === "delta") {
    const stratLines = (vp.stockStrategies || []).map((s) => {
      const action = [s.buyPlan, s.abortOrExit].filter(Boolean).map(escapeLarkMd).join(" ｜ 风控: ");
      return `• **${escapeLarkMd(s.stock)}**${s.exceedRule ? `（超预期=${escapeLarkMd(s.exceedRule)}）` : ""}：${action || escapeLarkMd(vp.actionTrigger || "-")}`;
    });
    const fallback =
      stratLines.length > 0
        ? stratLines
        : [`**买点/风控：**${escapeLarkMd(vp.actionTrigger || vp.logic || "见原话")}`];
    return [
      `**操盘结论：**${escapeLarkMd(vp.summary)}`,
      `**标的 / 板块：**${escapeLarkMd(stocks)} ｜ ${escapeLarkMd(sectors)}`,
      ...fallback,
      ...(vp.consistencyCheck ? [`**一致性：**${escapeLarkMd(vp.consistencyCheck)}`] : []),
      `**来源：**《${escapeLarkMd(vp.topicTitle)}》 (${vp.publishedAt || "刚刚"})`,
      "---",
      `**原话：**${escapeLarkMd(clip(vp.rawContent, 180))}`,
      `\n[点击直达淘股吧原帖](${vp.url})`,
    ].join("\n");
  }

  const lines: string[] = [
    `**操盘结论：**${escapeLarkMd(vp.summary)}`,
    `**周期 / 模式：**${escapeLarkMd(vp.cycleStage || "未标定")}${vp.patternMatch ? ` ｜ ${escapeLarkMd(vp.patternMatch)}` : ""}`,
    `**主线 / 标的：**${escapeLarkMd(sectors)} ｜ ${escapeLarkMd(stocks)}`,
  ];

  const anchors = vp.auctionAnchors || [];
  if (vp.sentimentVerification || anchors.length > 0) {
    lines.push("", "**一、次日 9:25 竞价与情绪验证**");
    if (vp.sentimentVerification) {
      lines.push(`• 情绪校验：${escapeLarkMd(vp.sentimentVerification)}`);
    }
    for (const a of anchors) {
      const roleTag = a.role ? `（${escapeLarkMd(a.role)}）` : "";
      lines.push(
        `• **${escapeLarkMd(a.stock)}**${roleTag}：超预期=${escapeLarkMd(a.beatExpectation || "-")} ｜ 不及预期=${escapeLarkMd(a.missExpectation || "-")}`,
      );
    }
  }

  const strategies = vp.stockStrategies || [];
  if (strategies.length > 0) {
    lines.push("", "**二、具体标的操作策略**");
    strategies.forEach((s, idx) => {
      const meta = [s.sector, s.role].filter(Boolean).map(escapeLarkMd).join(" · ");
      lines.push(
        `${idx + 1}. **${escapeLarkMd(s.stock)}**${meta ? `（${meta}）` : ""}`,
        `   - 算超预期：${escapeLarkMd(s.exceedRule || "-")}`,
        `   - 买点计划：${escapeLarkMd(s.buyPlan || "-")}`,
        `   - 放弃/风控：${escapeLarkMd(s.abortOrExit || "-")}`,
      );
    });
  } else if (vp.logic || vp.actionTrigger) {
    lines.push(`**核心逻辑：**${escapeLarkMd(vp.logic || "见原话")}`);
    if (vp.actionTrigger) lines.push(`**触发条件：**${escapeLarkMd(vp.actionTrigger)}`);
  }

  const pb = vp.executionPlaybook;
  if (pb && (pb.goPlan || pb.stopPlan || pb.forbidden)) {
    lines.push("", "**三、执行纪律**");
    if (pb.goPlan) lines.push(`• 可出手(A)：${escapeLarkMd(pb.goPlan)}`);
    if (pb.stopPlan) lines.push(`• 须防守(B)：${escapeLarkMd(pb.stopPlan)}`);
    if (pb.forbidden) lines.push(`• 今日禁区：${escapeLarkMd(pb.forbidden)}`);
  } else if (vp.decisionPrediction) {
    lines.push(`**次日预案：**${escapeLarkMd(vp.decisionPrediction)}`);
  }

  if (vp.consistencyCheck) {
    lines.push(`**一致性/盘面校验：**${escapeLarkMd(vp.consistencyCheck)}`);
  }

  lines.push(
    `**来源：**《${escapeLarkMd(vp.topicTitle)}》 (${vp.publishedAt || "刚刚"})`,
    "---",
    `**原话摘录：**\n${escapeLarkMd(clip(vp.rawContent, 240))}`,
    `\n[点击直达淘股吧原帖](${vp.url})`,
  );

  return lines.join("\n");
}

export function buildFeishuCardPayload(
  payload: NotificationPayload,
  secret?: string,
  nowMs: number = Date.now(),
): Record<string, unknown> {
  let title = "";
  let template = "blue";
  let mdBody = "";

  if (payload.type === "viewpoint") {
    const vp = payload.viewpoint;
    template = stanceColor(vp.stance);
    title =
      vp.signalLevel === "delta"
        ? `【答疑快讯 · ${vp.stance}】${vp.bloggerName} · ${vp.mentionedStocks[0] || "单票观点"}`
        : `【${vp.stance}】${vp.bloggerName} · ${KIND_LABELS[vp.kind]}`;
    mdBody = formatFeishuViewpoint(vp);
  } else if (payload.type === "digest") {
    title = `《次日早盘执行策略》${payload.bloggerName} (${payload.dateStr})`;
    template = "indigo";
    mdBody = escapeLarkMd(clip(payload.markdown, 3400));
  } else {
    title = `⚠️ ${payload.title}`;
    template = "orange";
    mdBody = escapeLarkMd(payload.message);
  }

  const body: Record<string, unknown> = {
    msg_type: "interactive",
    card: {
      config: { wide_screen_mode: true },
      header: {
        template,
        title: { tag: "plain_text", content: title },
      },
      elements: [
        {
          tag: "markdown",
          content: mdBody,
        },
      ],
    },
  };

  if (secret) {
    const timestamp = String(Math.floor(nowMs / 1000));
    body.timestamp = timestamp;
    body.sign = computeFeishuSign(timestamp, secret);
  }

  return body;
}

export async function sendFeishuWebhook(
  config: { url: string; secret?: string },
  payload: NotificationPayload,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const body = buildFeishuCardPayload(payload, config.secret);
  const response = await fetchFn(config.url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`飞书 HTTP ${response.status}: ${text.slice(0, 200)}`);
  }
  const parsed = JSON.parse(text) as { code?: number; StatusCode?: number; msg?: string };
  const code = parsed.code ?? parsed.StatusCode;
  if (code !== undefined && code !== 0) {
    throw new Error(`飞书返回错误 (${code}): ${parsed.msg || text.slice(0, 200)}`);
  }
}
