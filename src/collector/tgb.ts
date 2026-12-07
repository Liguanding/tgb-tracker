import { createHash } from "node:crypto";
import { load } from "cheerio";
import { BASE_URL, REPLY_SORTS } from "tgb-cli/src/constants.ts";
import { hasCookie as defaultHasCookie } from "tgb-cli/src/config.ts";
import { http, LoginRequiredError } from "tgb-cli/src/http.ts";
import {
  extractPageFromInput,
  fetchTopic as defaultFetchTopic,
  parseTopicPage,
  type FetchTopicOptions,
} from "tgb-cli/src/api/topic.ts";
import {
  getUserPosts as defaultGetUserPosts,
  getUserProfile as defaultGetUserProfile,
  getUserReplies as defaultGetUserReplies,
} from "tgb-cli/src/api/user.ts";
import { extractNewTopicId, isNumericId } from "tgb-cli/src/utils/text.ts";
import type { Reply, Topic, UserProfile, UserTopic } from "tgb-cli/src/types.ts";
import type { BloggerConfig } from "../config.ts";
import type { ItemKind } from "../db.ts";

export interface CollectedItem {
  itemKey: string;
  contentHash: string;
  kind: ItemKind;
  bloggerId: string;
  bloggerName: string;
  topicId: string;
  replyId?: string;
  topicTitle: string;
  url: string;
  publishedAt: string;
  content: string;
  context: string;
  images: string[];
}

export interface BloggerCollectionResult {
  bloggerId: string;
  bloggerName: string;
  profileUrl: string;
  items: CollectedItem[];
  cookieExpired: boolean;
  warnings: string[];
}

export interface TaogubaClient {
  hasCookie(): boolean;
  getUserProfile(input: string): Promise<UserProfile>;
  getUserPosts(input: string, page?: number): Promise<UserTopic[]>;
  getUserReplies(input: string, page?: number): Promise<UserTopic[]>;
  fetchTopic(input: string, options?: FetchTopicOptions): Promise<Topic>;
}

/**
 * 抓取帖子页面并补全每条跟帖引用的原评论（div.comment-data-quote），让短回复也带完整上下文。
 */
export async function fetchTopicWithQuotes(
  input: string,
  page = 1,
  sort: "earliest" | "latest" = "latest",
): Promise<Topic> {
  const newTopicId = extractNewTopicId(input);
  if (!newTopicId || isNumericId(newTopicId)) {
    return defaultFetchTopic(input, { page, sort });
  }
  const effectivePage = page > 0 ? page : extractPageFromInput(input) || 1;
  const type = REPLY_SORTS[sort];
  const url =
    effectivePage <= 1
      ? `${BASE_URL}/a/${newTopicId}?type=${type}`
      : `${BASE_URL}/a/${newTopicId}-${effectivePage}?type=${type}`;

  const html = await http.getText(url, { referer: `${BASE_URL}/a/${newTopicId}` });
  const topic = parseTopicPage(html, url, effectivePage, sort);

  const $ = load(html);
  const quoteByReplyId = new Map<string, string>();
  $(".comment-data").each((_, element) => {
    const block = $(element);
    const quoteText = block.find(".comment-data-quote").first().text().replace(/\s+/g, " ").trim();
    if (!quoteText) return;
    const textNode = block.find(".comment-data-text").first();
    const replyId =
      textNode.attr("id")?.match(/reply(\d+)/)?.[1] ||
      block.find('a[onclick*="AddUseful"]').attr("data-reply-id") ||
      "";
    if (replyId) quoteByReplyId.set(replyId, quoteText);
  });

  if (quoteByReplyId.size > 0) {
    for (const reply of topic.replies) {
      if (!reply.quote && reply.replyId) {
        const q = quoteByReplyId.get(reply.replyId);
        if (q) reply.quote = q;
      }
    }
  }

  return topic;
}

export function createDefaultTaogubaClient(): TaogubaClient {
  return {
    hasCookie: defaultHasCookie,
    getUserProfile: defaultGetUserProfile,
    getUserPosts: defaultGetUserPosts,
    getUserReplies: defaultGetUserReplies,
    fetchTopic: (input, options = {}) => {
      if (options.authorOnly) {
        return defaultFetchTopic(input, options);
      }
      return fetchTopicWithQuotes(input, options.page ?? 1, options.sort ?? "latest");
    },
  };
}

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export function truncateText(text: string, maxLen: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen)}…`;
}

export async function sleepWithJitter(baseMs: number, randomFn: () => number = Math.random): Promise<void> {
  if (baseMs <= 0) return;
  const ms = Math.round(baseMs * (0.8 + randomFn() * 0.4));
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function buildReplyItem(params: {
  reply: Reply;
  topic: Topic;
  kind: "author_reply" | "cross_reply";
  bloggerId: string;
  bloggerName: string;
}): CollectedItem {
  const { reply, topic, kind, bloggerId, bloggerName } = params;
  const fallbackId = hashText(`${reply.time}|${reply.content}`);
  const replyId = reply.replyId || fallbackId;
  const itemKey = `reply:${topic.newTopicId}:${replyId}`;
  const context =
    kind === "author_reply"
      ? `主帖《${topic.title}》正文摘要：${truncateText(topic.content, 300)}`
      : `原帖《${topic.title}》（作者：${topic.author}）摘要：${truncateText(topic.content, 300)}`;
  const fullContext = reply.quote ? `${context}\n被引用内容：${truncateText(reply.quote, 200)}` : context;

  return {
    itemKey,
    contentHash: hashText(`${reply.content}|${reply.images.join(",")}`),
    kind,
    bloggerId,
    bloggerName,
    topicId: topic.newTopicId,
    replyId,
    topicTitle: topic.title,
    url: reply.replyId ? `${topic.url}#reply${reply.replyId}` : topic.url,
    publishedAt: reply.time || topic.publishedAt || "",
    content: reply.content.trim(),
    context: fullContext,
    images: reply.images,
  };
}

function mergeUniqueReplies(existing: Reply[], incoming: Reply[]): Reply[] {
  const byKey = new Map<string, Reply>();
  for (const r of existing) {
    const key = r.replyId || hashText(`${r.time}|${r.content}`);
    byKey.set(key, r);
  }
  for (const r of incoming) {
    const key = r.replyId || hashText(`${r.time}|${r.content}`);
    if (!byKey.has(key)) byKey.set(key, r);
  }
  return Array.from(byKey.values());
}

/**
 * 采集单个博主的最新主帖、楼主跟帖与跨帖回复。
 */
export async function collectBloggerItems(
  blogger: BloggerConfig,
  client: TaogubaClient = createDefaultTaogubaClient(),
  options: { requestDelayMs?: number } = {},
): Promise<BloggerCollectionResult> {
  const delayMs = options.requestDelayMs ?? 1200;
  const warnings: string[] = [];
  let cookieExpired = false;
  const loggedIn = client.hasCookie();

  const profile = await client.getUserProfile(blogger.id);
  const bloggerId = profile.userId;
  const bloggerName = blogger.alias || profile.userName;
  const items: CollectedItem[] = [];
  const fetchedTopicIds = new Set<string>();

  if (blogger.trackPosts || blogger.trackAuthorReplies) {
    await sleepWithJitter(delayMs);
    const posts = await client.getUserPosts(bloggerId, 1);
    const activePosts = posts.slice(0, blogger.maxActiveTopics);

    for (const postMeta of activePosts) {
      await sleepWithJitter(delayMs);
      let topic: Topic;
      try {
        topic = await client.fetchTopic(postMeta.newTopicId, { page: 1, sort: "latest" });
      } catch (err) {
        if (err instanceof LoginRequiredError) {
          if (loggedIn) cookieExpired = true;
          warnings.push(`主帖 ${postMeta.newTopicId} 需要登录态，已跳过`);
          continue;
        }
        warnings.push(`抓取主帖 ${postMeta.newTopicId} 失败: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }

      fetchedTopicIds.add(topic.newTopicId);

      if (blogger.trackPosts && topic.content.trim()) {
        items.push({
          itemKey: `post:${topic.newTopicId}`,
          contentHash: hashText(`${topic.title}|${topic.content}|${topic.images.join(",")}`),
          kind: "post",
          bloggerId,
          bloggerName,
          topicId: topic.newTopicId,
          topicTitle: topic.title,
          url: topic.url,
          publishedAt: topic.publishedAt || postMeta.postedAt || "",
          content: topic.content.trim(),
          context: `博主《${bloggerName}》发表的主帖《${topic.title}》`,
          images: topic.images,
        });
      }

      if (blogger.trackAuthorReplies) {
        let authorReplies = topic.replies.filter((r) => r.authorId === bloggerId || r.isAuthor);

        // 若多页热帖且配置了 Cookie，补抓“只看楼主”首页与末页，避免漏掉被粉丝评论淹没的续楼
        if (loggedIn && topic.totalPages > 1) {
          try {
            await sleepWithJitter(delayMs);
            const authorPage1 = await client.fetchTopic(topic.newTopicId, { page: 1, authorOnly: true });
            authorReplies = mergeUniqueReplies(authorReplies, authorPage1.replies);

            if (authorPage1.totalPages > 1) {
              await sleepWithJitter(delayMs);
              const authorLast = await client.fetchTopic(topic.newTopicId, {
                page: authorPage1.totalPages,
                authorOnly: true,
              });
              authorReplies = mergeUniqueReplies(authorReplies, authorLast.replies);
            }
          } catch (err) {
            if (err instanceof LoginRequiredError) {
              cookieExpired = true;
              warnings.push(`Cookie 已失效，无法拉取《${topic.title}》只看楼主完整页`);
            } else {
              warnings.push(
                `拉取《${topic.title}》只看楼主失败: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        }

        for (const reply of authorReplies) {
          if (!reply.content.trim() && reply.images.length === 0) continue;
          items.push(
            buildReplyItem({
              reply,
              topic,
              kind: "author_reply",
              bloggerId,
              bloggerName,
            }),
          );
        }
      }
    }
  }

  if (blogger.trackCrossReplies) {
    if (!loggedIn) {
      warnings.push("未配置 TGB_COOKIE，已跳过跨帖最新回复采集（仅采集主帖与首页可见跟帖）");
    } else {
      try {
        await sleepWithJitter(delayMs);
        const replyTopics = await client.getUserReplies(bloggerId, 1);
        const externalTopics = replyTopics
          .filter((t) => !fetchedTopicIds.has(t.newTopicId))
          .slice(0, blogger.maxReplyTopics);

        for (const meta of externalTopics) {
          await sleepWithJitter(delayMs);
          try {
            const topic = await client.fetchTopic(meta.newTopicId, { page: 1, sort: "latest" });
            const matched = topic.replies.filter((r) => r.authorId === bloggerId);
            for (const reply of matched) {
              if (!reply.content.trim() && reply.images.length === 0) continue;
              items.push(
                buildReplyItem({
                  reply,
                  topic,
                  kind: "cross_reply",
                  bloggerId,
                  bloggerName,
                }),
              );
            }
          } catch (err) {
            if (err instanceof LoginRequiredError) {
              cookieExpired = true;
              warnings.push(`Cookie 已失效，无法读取跨帖回复 ${meta.newTopicId}`);
              break;
            }
            warnings.push(`抓取跨帖 ${meta.newTopicId} 失败: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      } catch (err) {
        if (err instanceof LoginRequiredError) {
          cookieExpired = true;
          warnings.push("Cookie 已失效，无法获取博主最新回复列表（getUserReplies）");
        } else {
          warnings.push(`获取博主回复列表失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  // 按时间从早到晚排序，保证推送和落盘顺序自然
  items.sort((a, b) => a.publishedAt.localeCompare(b.publishedAt));

  return {
    bloggerId,
    bloggerName,
    profileUrl: profile.url,
    items,
    cookieExpired,
    warnings,
  };
}
