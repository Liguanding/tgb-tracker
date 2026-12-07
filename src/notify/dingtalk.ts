import { createHmac } from "node:crypto";
import type { NotificationPayload, ViewpointNotification } from "./types.ts";

const KIND_LABELS = {
  post: "主帖",
  author_reply: "楼主续楼",
  cross_reply: "跨帖回复",
} as const;

export function computeDingTalkSign(timestamp: number, secret: string): string {
  const stringToSign = `${timestamp}\n${secret}`;
  const hmac = createHmac("sha256", secret).update(stringToSign).digest("base64");
  return encodeURIComponent(hmac);
}

export function buildDingTalkUrl(baseUrl: string, secret?: string, nowMs: number = Date.now()): string {
  if (!secret) return baseUrl;
  const sign = computeDingTalkSign(nowMs, secret);
  const sep = baseUrl.includes("?") ? "&" : "?";
  return `${baseUrl}${sep}timestamp=${nowMs}&sign=${sign}`;
}

function formatDingTalkViewpoint(vp: ViewpointNotification): { title: string; text: string } {
  const kindLabel = KIND_LABELS[vp.kind];
  const stocks = vp.mentionedStocks.length > 0 ? vp.mentionedStocks.join("、") : "无明确点名";
  const sectors = vp.sectors.length > 0 ? vp.sectors.join("、") : "未明确";

  if (vp.signalLevel === "delta") {
    const title = `【答疑快讯 · ${vp.stance}】${vp.bloggerName} · ${vp.mentionedStocks[0] || "单票观点"}`;
    const reviews = vp.reviewActions || [];
    const strats = vp.stockStrategies || [];
    const blockLines: string[] = [];

    if (reviews.length > 0) {
      blockLines.push(`- **🔄 今日复盘操作（已发生）：**`);
      for (const r of reviews) {
        blockLines.push(
          `  - **${r.stock}**【${r.action || "复盘"}】：${r.detail || "-"}${r.lessonOrStatus ? `（${r.lessonOrStatus}）` : ""}`,
        );
      }
    }

    if (strats.length > 0) {
      blockLines.push(`- **🎯 次日操作预案（明日待执行）：**`);
      for (const s of strats) {
        const action = [s.buyPlan, s.abortOrExit].filter(Boolean).join(" ｜ 风控: ");
        blockLines.push(
          `  - **${s.stock}**${s.exceedRule ? `（超预期=${s.exceedRule}）` : ""}：${action || vp.actionTrigger || "-"}`,
        );
      }
    }

    if (blockLines.length === 0) {
      blockLines.push(`- **🎯 次日买点/风控：** ${vp.actionTrigger || vp.logic || "见原话"}`);
    }

    const excerpt = vp.rawContent.trim().slice(0, 180).replace(/\n+/g, "\n> ");
    const lines = [
      `### ${title}`,
      `- **操盘结论：** ${vp.summary}`,
      `- **标的 / 板块：** ${stocks} ｜ ${sectors}`,
      ...blockLines,
      ...(vp.consistencyCheck ? [`- **一致性：** ${vp.consistencyCheck}`] : []),
      `- **来源：** 《${vp.topicTitle}》 (${vp.publishedAt || "刚刚"})`,
      "",
      `> ${excerpt}${vp.rawContent.trim().length > 180 ? "…" : ""}`,
      "",
      `[点击查看淘股吧原帖](${vp.url})`,
    ];
    return { title, text: lines.join("\n") };
  }

  const title = `【${vp.stance}】${vp.bloggerName} · ${kindLabel}`;

  const sections: string[] = [
    `### ${title}`,
    `- **操盘结论：** ${vp.summary}`,
    `- **周期 / 模式：** ${vp.cycleStage || "未标定"}${vp.patternMatch ? ` ｜ ${vp.patternMatch}` : ""}`,
    `- **主线 / 标的：** ${sectors} ｜ ${stocks}`,
  ];

  // 一、今日复盘操作（已发生）
  const reviews = vp.reviewActions || [];
  if (reviews.length > 0) {
    sections.push("", `#### 🔄 今日复盘操作（已发生）`);
    reviews.forEach((r, idx) => {
      sections.push(
        `${idx + 1}. **${r.stock}**【${r.action || "复盘"}】：${r.detail || "-"}${r.lessonOrStatus ? ` ｜ 状态/反思：${r.lessonOrStatus}` : ""}`,
      );
    });
  }

  // 二、次日操作预案（明日待执行）
  const anchors = vp.auctionAnchors || [];
  const strategies = vp.stockStrategies || [];
  const pb = vp.executionPlaybook;
  const hasPlaybook = Boolean(pb && (pb.goPlan || pb.stopPlan || pb.forbidden));
  const hasNextDayPlan = Boolean(
    vp.sentimentVerification || anchors.length > 0 || strategies.length > 0 || hasPlaybook || vp.decisionPrediction,
  );

  if (hasNextDayPlan) {
    sections.push("", `#### 🎯 次日操作预案（明日待执行）`);

    if (vp.sentimentVerification || anchors.length > 0) {
      sections.push(`**1) 次日 9:25 竞价与情绪验证**`);
      if (vp.sentimentVerification) {
        sections.push(`- **情绪校验：** ${vp.sentimentVerification}`);
      }
      for (const a of anchors) {
        const roleTag = a.role ? `（${a.role}）` : "";
        sections.push(
          `- **${a.stock}**${roleTag}：超预期=${a.beatExpectation || "-"} ｜ 不及预期=${a.missExpectation || "-"}`,
        );
      }
    }

    if (strategies.length > 0) {
      sections.push("", `**2) 次日具体标的操作预案**`);
      strategies.forEach((s, idx) => {
        const meta = [s.sector, s.role].filter(Boolean).join(" · ");
        sections.push(
          `${idx + 1}. **${s.stock}**${meta ? `（${meta}）` : ""}`,
          `   - 算超预期：${s.exceedRule || "-"}`,
          `   - 买点计划：${s.buyPlan || "-"}`,
          `   - 放弃/风控：${s.abortOrExit || "-"}`,
        );
      });
    } else if (vp.logic || vp.actionTrigger) {
      sections.push(
        `- **核心逻辑：** ${vp.logic || "见原话"}`,
        ...(vp.actionTrigger ? [`- **触发条件：** ${vp.actionTrigger}`] : []),
      );
    }

    if (hasPlaybook && pb) {
      sections.push("", `**3) 次日执行纪律**`);
      if (pb.goPlan) sections.push(`- **可出手(A)：** ${pb.goPlan}`);
      if (pb.stopPlan) sections.push(`- **须防守(B)：** ${pb.stopPlan}`);
      if (pb.forbidden) sections.push(`- **今日禁区：** ${pb.forbidden}`);
    } else if (vp.decisionPrediction) {
      sections.push(`- **次日预案：** ${vp.decisionPrediction}`);
    }
  } else {
    if (reviews.length > 0) {
      sections.push("", `- **🎯 次日操作预案：** 本条仅涉及今日复盘回顾，暂未新增次日执行标的。`);
    }
    if (vp.logic || vp.actionTrigger) {
      sections.push(
        `- **核心逻辑：** ${vp.logic || "见原话"}`,
        ...(vp.actionTrigger ? [`- **触发条件：** ${vp.actionTrigger}`] : []),
      );
    }
  }

  if (vp.consistencyCheck) {
    sections.push(`- **一致性/盘面校验：** ${vp.consistencyCheck}`);
  }

  const excerpt = vp.rawContent.trim().slice(0, 220).replace(/\n+/g, "\n> ");
  sections.push(
    `- **来源：** 《${vp.topicTitle}》 (${vp.publishedAt || "刚刚"})`,
    "",
    `> ${excerpt}${vp.rawContent.trim().length > 220 ? "…" : ""}`,
    "",
    `[点击查看淘股吧原帖](${vp.url})`,
  );

  return { title, text: sections.join("\n") };
}

export function buildDingTalkPayload(payload: NotificationPayload): Record<string, unknown> {
  if (payload.type === "viewpoint") {
    const { title, text } = formatDingTalkViewpoint(payload.viewpoint);
    return {
      msgtype: "markdown",
      markdown: { title, text },
    };
  }

  if (payload.type === "digest") {
    const title = payload.title || `《次日早盘执行策略》${payload.bloggerName} (${payload.dateStr})`;
    return {
      msgtype: "markdown",
      markdown: {
        title,
        text: `### ${title}\n\n${payload.markdown.slice(0, 3500)}`,
      },
    };
  }

  const title = `⚠️ ${payload.title}`;
  return {
    msgtype: "markdown",
    markdown: {
      title,
      text: `### ${title}\n\n${payload.message}`,
    },
  };
}

export async function sendDingTalkWebhook(
  config: { url: string; secret?: string },
  payload: NotificationPayload,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const url = buildDingTalkUrl(config.url, config.secret);
  const body = buildDingTalkPayload(payload);
  const response = await fetchFn(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`钉钉 HTTP ${response.status}: ${text.slice(0, 200)}`);
  }
  const parsed = JSON.parse(text) as { errcode?: number; errmsg?: string };
  if (parsed.errcode !== undefined && parsed.errcode !== 0) {
    throw new Error(`钉钉返回错误 (${parsed.errcode}): ${parsed.errmsg || text.slice(0, 200)}`);
  }
}
