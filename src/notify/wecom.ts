import type { ViewpointStance } from "../db.ts";
import type { NotificationPayload } from "./types.ts";

const KIND_LABELS = {
  post: "主帖",
  author_reply: "楼主续楼",
  cross_reply: "跨帖回复",
} as const;

function stanceTag(stance: ViewpointStance): string {
  switch (stance) {
    case "看多":
      return `<font color="warning">看多</font>`;
    case "看空":
      return `<font color="info">看空</font>`;
    case "纠偏":
      return `<font color="warning">纠偏</font>`;
    default:
      return `<font color="comment">${stance}</font>`;
  }
}

/**
 * 企微群机器人 markdown 限制最大 4096 字节（UTF-8）。
 */
export function truncateUtf8Bytes(input: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(input).length <= maxBytes) return input;
  let result = "";
  let bytes = 0;
  const suffix = "\n…(内容过长已截断，请点击原帖链接查看)";
  const limit = maxBytes - encoder.encode(suffix).length;
  for (const ch of input) {
    const chBytes = encoder.encode(ch).length;
    if (bytes + chBytes > limit) break;
    result += ch;
    bytes += chBytes;
  }
  return result + suffix;
}

export function buildWeComPayload(payload: NotificationPayload): Record<string, unknown> {
  let content = "";

  if (payload.type === "viewpoint") {
    const vp = payload.viewpoint;
    const kindLabel = KIND_LABELS[vp.kind];
    const stocks = vp.mentionedStocks.length > 0 ? vp.mentionedStocks.join("、") : "未明确点名";
    const sectors = vp.sectors.length > 0 ? vp.sectors.join("、") : "未明确";

    if (vp.signalLevel === "delta") {
      const reviews = vp.reviewActions || [];
      const strats = vp.stockStrategies || [];
      const blockLines: string[] = [];
      if (reviews.length > 0) {
        blockLines.push(`**🔄 今日复盘操作（已发生）**`);
        for (const r of reviews) {
          blockLines.push(
            `> **${r.stock}**【${r.action || "复盘"}】：${r.detail || "-"}${r.lessonOrStatus ? `（${r.lessonOrStatus}）` : ""}`,
          );
        }
      }
      if (strats.length > 0) {
        blockLines.push(`**🎯 次日操作预案（明日待执行）**`);
        for (const s of strats) {
          const action = [s.buyPlan, s.abortOrExit].filter(Boolean).join(" ｜ 风控:");
          blockLines.push(`> **${s.stock}**：${action || vp.actionTrigger || "-"}`);
        }
      }
      if (blockLines.length === 0) {
        blockLines.push(`> 次日买点/风控：${vp.actionTrigger || vp.logic || "见原话"}`);
      }
      const excerpt = vp.rawContent.trim().slice(0, 160).replace(/\n+/g, " ");
      content = [
        `### 【答疑快讯 · ${stanceTag(vp.stance)}】${vp.bloggerName} · ${vp.mentionedStocks[0] || "单票观点"}`,
        `**操盘结论**：${vp.summary}`,
        `> 标的/板块：${stocks} ｜ ${sectors}`,
        ...blockLines,
        `> 来源：《${vp.topicTitle}》 (${vp.publishedAt || "刚刚"})`,
        `原话：${excerpt}`,
        `[点击查看原帖](${vp.url})`,
      ].join("\n");
      return {
        msgtype: "markdown",
        markdown: { content: truncateUtf8Bytes(content, 4096) },
      };
    }

    const lines: string[] = [
      `### 【${stanceTag(vp.stance)}】${vp.bloggerName} · ${kindLabel}`,
      `**操盘结论**：${vp.summary}`,
      `> 周期/模式：${vp.cycleStage || "-"} ｜ ${vp.patternMatch || "-"}`,
      `> 主线/标的：${sectors} ｜ ${stocks}`,
    ];

    const reviews = vp.reviewActions || [];
    if (reviews.length > 0) {
      lines.push("", `**🔄 今日复盘操作（已发生）**`);
      reviews.forEach((r, i) => {
        lines.push(
          `${i + 1}. **${r.stock}**【${r.action || "复盘"}】：${r.detail || "-"}${r.lessonOrStatus ? ` ｜ 状态/反思：${r.lessonOrStatus}` : ""}`,
        );
      });
    }

    const anchors = vp.auctionAnchors || [];
    const strategies = vp.stockStrategies || [];
    const pb = vp.executionPlaybook;
    const hasPlaybook = Boolean(pb && (pb.goPlan || pb.stopPlan || pb.forbidden));
    const hasNextDayPlan = Boolean(
      vp.sentimentVerification || anchors.length > 0 || strategies.length > 0 || hasPlaybook || vp.decisionPrediction,
    );

    if (hasNextDayPlan) {
      lines.push("", `**🎯 次日操作预案（明日待执行）**`);
      if (vp.sentimentVerification || anchors.length > 0) {
        lines.push(`**1) 次日 9:25 竞价与情绪验证**`);
        if (vp.sentimentVerification) lines.push(`> 校验：${vp.sentimentVerification}`);
        for (const a of anchors) {
          lines.push(`> ${a.stock}(${a.role || "锚"})：超预期=${a.beatExpectation || "-"} / 弱=${a.missExpectation || "-"}`);
        }
      }

      if (strategies.length > 0) {
        lines.push("", `**2) 次日具体标的操作预案**`);
        strategies.forEach((s, i) => {
          lines.push(
            `${i + 1}. **${s.stock}**（${[s.sector, s.role].filter(Boolean).join("·") || "-"}）：超预期=${s.exceedRule || "-"}；买法=${s.buyPlan || "-"}；风控=${s.abortOrExit || "-"}`,
          );
        });
      } else if (vp.logic || vp.actionTrigger) {
        lines.push(`> 核心逻辑：${vp.logic || "见原话"}`);
        if (vp.actionTrigger) lines.push(`> 触发条件：${vp.actionTrigger}`);
      }

      if (hasPlaybook && pb) {
        lines.push("", `**3) 次日执行纪律**`);
        if (pb.goPlan) lines.push(`> 可出手(A)：${pb.goPlan}`);
        if (pb.stopPlan) lines.push(`> 须防守(B)：${pb.stopPlan}`);
        if (pb.forbidden) lines.push(`> 今日禁区：${pb.forbidden}`);
      }
    } else {
      if (reviews.length > 0) {
        lines.push("", `> **🎯 次日操作预案**：本条仅涉及今日复盘回顾，暂未新增次日执行标的。`);
      }
      if (vp.logic || vp.actionTrigger) {
        lines.push(`> 核心逻辑：${vp.logic || "见原话"}`);
        if (vp.actionTrigger) lines.push(`> 触发条件：${vp.actionTrigger}`);
      }
    }

    const excerpt = vp.rawContent.trim().slice(0, 180).replace(/\n+/g, " ");
    lines.push(
      `> 来源：《${vp.topicTitle}》 (${vp.publishedAt || "刚刚"})`,
      `原话：${excerpt}`,
      `[点击查看原帖](${vp.url})`,
    );

    content = lines.join("\n");
  } else if (payload.type === "digest") {
    const title = payload.title || `《次日早盘执行策略》${payload.bloggerName} (${payload.dateStr})`;
    content = `### ${title}\n\n${payload.markdown}`;
  } else {
    content = `### ⚠️ ${payload.title}\n\n${payload.message}`;
  }

  return {
    msgtype: "markdown",
    markdown: {
      content: truncateUtf8Bytes(content, 4096),
    },
  };
}

export async function sendWeComWebhook(
  config: { url: string },
  payload: NotificationPayload,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const body = buildWeComPayload(payload);
  const response = await fetchFn(config.url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`企业微信 HTTP ${response.status}: ${text.slice(0, 200)}`);
  }
  const parsed = JSON.parse(text) as { errcode?: number; errmsg?: string };
  if (parsed.errcode !== undefined && parsed.errcode !== 0) {
    throw new Error(`企业微信返回错误 (${parsed.errcode}): ${parsed.errmsg || text.slice(0, 200)}`);
  }
}
