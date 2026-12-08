import { appendFileSync, existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AnalyzedViewpoint } from "../ai/analyzer.ts";
import type { CollectedItem } from "../collector/tgb.ts";
import { getTodayDateString } from "../config.ts";

const KIND_LABELS = {
  post: "主帖",
  author_reply: "楼主续楼",
  cross_reply: "跨帖回复",
} as const;

function sanitizeDirName(name: string): string {
  return name.replace(/[\\/:*?"<>|\s]+/g, "_").replace(/^_+|_+$/g, "") || "blogger";
}

function extractDatePrefix(publishedAt: string): string {
  const match = publishedAt.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : getTodayDateString();
}

export function getBloggerNotesDir(notesDir: string, bloggerName: string, bloggerId: string): string {
  return join(notesDir, `${sanitizeDirName(bloggerName)}_${bloggerId}`);
}

/**
 * 将单条有效观点与可执行操盘策略追加写入 Obsidian 兼容的按日 Markdown 笔记。
 */
export function appendViewpointMarkdown(
  notesDir: string,
  item: CollectedItem,
  analysis: AnalyzedViewpoint,
): string {
  const dir = getBloggerNotesDir(notesDir, item.bloggerName, item.bloggerId);
  mkdirSync(dir, { recursive: true });

  const dateStr = extractDatePrefix(item.publishedAt);
  const filePath = join(dir, `${dateStr}.md`);

  if (!existsSync(filePath)) {
    const header = [
      "---",
      `blogger: "${item.bloggerName}"`,
      `blogger_id: "${item.bloggerId}"`,
      `date: ${dateStr}`,
      `tags: [淘股吧, 实操策略]`,
      "---",
      "",
      `# ${item.bloggerName} · ${dateStr} 实操策略流水`,
      "",
    ].join("\n");
    writeFileSync(filePath, header, "utf8");
  }

  const timeOnly = item.publishedAt.match(/\d{2}:\d{2}(?::\d{2})?/)?.[0] || item.publishedAt || "未知时间";
  const stocks = analysis.mentionedStocks.length > 0 ? analysis.mentionedStocks.join("、") : "无";
  const sectors = analysis.sectors.length > 0 ? analysis.sectors.join("、") : "无";

  const lines: string[] = [
    `## [${timeOnly}] 【${analysis.stance}】${analysis.summary}`,
    `- **来源类型**：${KIND_LABELS[item.kind]} · 《${item.topicTitle}》`,
    `- **周期 / 模式**：${analysis.cycleStage || "-"} ｜ ${analysis.patternMatch || "-"}`,
    `- **主线 / 标的**：${sectors} ｜ ${stocks}`,
  ];

  if (analysis.reviewActions.length > 0) {
    lines.push("", `### 🔄 今日复盘操作（已发生）`);
    analysis.reviewActions.forEach((r, idx) => {
      lines.push(
        `${idx + 1}. **${r.stock}**【${r.action || "复盘"}】：${r.detail || "-"}${r.lessonOrStatus ? ` ｜ 状态/反思：${r.lessonOrStatus}` : ""}`,
      );
    });
  }

  const pb = analysis.executionPlaybook;
  const hasPlaybook = Boolean(pb.goPlan || pb.stopPlan || pb.forbidden);
  const hasNextDayPlan = Boolean(
    analysis.sentimentVerification ||
      analysis.auctionAnchors.length > 0 ||
      analysis.stockStrategies.length > 0 ||
      hasPlaybook ||
      analysis.decisionPrediction,
  );

  if (hasNextDayPlan) {
    lines.push("", `### 🎯 次日操作预案（明日待执行）`);

    if (analysis.sentimentVerification || analysis.auctionAnchors.length > 0) {
      lines.push(`#### 1) 次日 9:25 竞价与情绪验证`);
      if (analysis.sentimentVerification) {
        lines.push(`- **情绪校验**：${analysis.sentimentVerification}`);
      }
      for (const a of analysis.auctionAnchors) {
        const roleTag = a.role ? `（${a.role}）` : "";
        lines.push(
          `- **${a.stock}**${roleTag}：超预期=${a.beatExpectation || "-"} ｜ 不及预期=${a.missExpectation || "-"}`,
        );
      }
    }

    if (analysis.stockStrategies.length > 0) {
      lines.push("", `#### 2) 次日具体标的操作预案`);
      analysis.stockStrategies.forEach((s, idx) => {
        const meta = [s.sector, s.role].filter(Boolean).join(" · ");
        lines.push(
          `${idx + 1}. **${s.stock}**${meta ? `（${meta}）` : ""}`,
          `   - 算超预期：${s.exceedRule || "-"}`,
          `   - 买点计划：${s.buyPlan || "-"}`,
          `   - 放弃/风控：${s.abortOrExit || "-"}`,
        );
      });
    } else if (analysis.logic || analysis.actionTrigger) {
      lines.push(`- **核心逻辑**：${analysis.logic || "见原文"}`);
      if (analysis.actionTrigger) lines.push(`- **触发条件**：${analysis.actionTrigger}`);
    }

    if (hasPlaybook) {
      lines.push("", `#### 3) 次日执行纪律`);
      if (pb.goPlan) lines.push(`- **可出手(A)**：${pb.goPlan}`);
      if (pb.stopPlan) lines.push(`- **须防守(B)**：${pb.stopPlan}`);
      if (pb.forbidden) lines.push(`- **今日禁区**：${pb.forbidden}`);
    } else if (analysis.decisionPrediction) {
      lines.push(`- **次日预案**：${analysis.decisionPrediction}`);
    }
  } else {
    if (analysis.reviewActions.length > 0) {
      lines.push("", `- **🎯 次日操作预案**：本条仅涉及今日复盘回顾，暂未新增次日执行标的。`);
    }
    if (analysis.logic || analysis.actionTrigger) {
      lines.push(`- **核心逻辑**：${analysis.logic || "见原文"}`);
      if (analysis.actionTrigger) lines.push(`- **触发条件**：${analysis.actionTrigger}`);
    }
  }

  if (analysis.consistencyCheck) {
    lines.push(`- **一致性校验**：${analysis.consistencyCheck}`);
  }

  lines.push(
    `- **原文链接**：[查看淘股吧原帖](${item.url})`,
    "",
    "> **原话摘录**：",
    ...item.content.split(/\r?\n/).map((line) => `> ${line}`),
    "",
    "---",
    "",
  );

  appendFileSync(filePath, lines.join("\n"), "utf8");
  return filePath;
}

/**
 * 保存某位博主的日度 AI 复盘与次日策略简报 Markdown。
 */
export function writeDailyDigestMarkdown(params: {
  notesDir: string;
  bloggerName: string;
  bloggerId: string;
  dateStr: string;
  markdown: string;
  morning?: boolean;
}): string {
  const dir = getBloggerNotesDir(params.notesDir, params.bloggerName, params.bloggerId);
  mkdirSync(dir, { recursive: true });

  const suffix = params.morning ? "morning-digest.md" : "digest.md";
  const label = params.morning ? "今日早盘执行策略" : "次日早盘执行策略";
  const filePath = join(dir, `${params.dateStr}-${suffix}`);
  const content = [
    "---",
    `blogger: "${params.bloggerName}"`,
    `blogger_id: "${params.bloggerId}"`,
    `date: ${params.dateStr}`,
    `tags: [淘股吧, ${label}]`,
    "---",
    "",
    `# ${params.bloggerName} · ${params.dateStr} ${label}`,
    "",
    params.markdown.trim(),
    "",
  ].join("\n");

  writeFileSync(filePath, content, "utf8");
  return filePath;
}

/**
 * 将盘后系统独立客观筛股与次日预测写入 notes/predictions/YYYY-MM-DD-predict.md（随 3 天清理策略自动轮转）。
 */
export function writePredictionMarkdown(params: {
  notesDir: string;
  dateStr: string;
  cycleStage: string;
  markdown: string;
}): string {
  const dir = join(params.notesDir, "predictions");
  mkdirSync(dir, { recursive: true });

  const filePath = join(dir, `${params.dateStr}-predict.md`);
  const content = [
    "---",
    `date: ${params.dateStr}`,
    `cycle_stage: "${params.cycleStage.replaceAll('"', '\\"')}"`,
    "tags: [客观预测, 盘后筛股]",
    "---",
    "",
    `# 客观盘后筛股与次日预测 · ${params.dateStr}`,
    "",
    params.markdown.trim(),
    "",
  ].join("\n");

  writeFileSync(filePath, content, "utf8");
  return filePath;
}

/**
 * 清理 notesDir 下超过 retentionDays 天的按日 Markdown 归档文件（按文件名前缀 YYYY-MM-DD 判断）。
 */
export function pruneOldNoteFiles(
  notesDir: string,
  retentionDays: number,
  now: Date = new Date(),
): number {
  if (retentionDays <= 0 || !existsSync(notesDir)) return 0;
  const cutoffDateStr = getTodayDateString(new Date(now.getTime() - retentionDays * 86_400_000));
  let deleted = 0;

  for (const entry of readdirSync(notesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const subDir = join(notesDir, entry.name);
    for (const file of readdirSync(subDir, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith(".md")) continue;
      const dateMatch = file.name.match(/^(\d{4}-\d{2}-\d{2})/);
      if (!dateMatch) continue;
      if (dateMatch[1] < cutoffDateStr) {
        unlinkSync(join(subDir, file.name));
        deleted += 1;
      }
    }
  }
  return deleted;
}
