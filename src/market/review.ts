import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MarketConfig } from "../config.ts";

export interface RawMarketUpStock {
  code: string;
  name: string;
  level: number;
  theme: string;
  boardType?: string | null;
}

export interface RawMarketPreviousStock {
  code: string;
  name: string;
  level: number;
  change: number | null;
}

export interface RawMarketDay {
  date: string;
  market: {
    up: number;
    down: number;
    turnover: number;
    source?: string;
  };
  sealRate: number | null;
  up: RawMarketUpStock[];
  down: Array<[string, string]>;
  downCount?: number;
  previous: RawMarketPreviousStock[];
  poolSource?: string;
}

export interface SummarizedMarketDay extends RawMarketDay {
  high: number;
  leaders: RawMarketUpStock[];
  failed: RawMarketPreviousStock[];
  breaks: RawMarketPreviousStock[];
  firstDown: Array<{ code: string; name: string; level: number }>;
  returnUp: Array<{ code: string; name: string; level: number }>;
  breakout: string;
  resistance: { from: number; to: number } | null;
  follow: string;
  rank: Array<[string, number]>;
  premium: number | null;
  ladderCount: number;
  boards: {
    oneWordHeight: number | null;
    oneWordNames: string;
    turnoverHeight: number | null;
    turnoverNames: string;
    coverage: number;
  };
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

const THEME_GROUPS: Array<[string, RegExp]> = [
  ["机器人", /机器人|机器狗|机械手/],
  ["算力租赁", /算力租赁|算力服务/],
  ["光通信", /光通信|光模块|光纤|光互联|^CPO$/i],
  ["PCB产业链", /PCB|覆铜板|印制电路板/i],
  ["算力/半导体", /算力|半导体|芯片|光刻|先进封装|存储|液冷|数据中心/],
];

const A_SHARES_BY_MARKET: Array<[string, number]> = [
  ["1.000002", 1000],
  ["0.399107", 1000],
  ["0.899050", 100],
];
const MARKET_TURNOVER_IDS = ["1.000001", "0.399001", "0.899050"];
const MARKET_QUOTE_IDS = [...new Set([...A_SHARES_BY_MARKET.map(([id]) => id), ...MARKET_TURNOVER_IDS])];

function formatNames(stocks: Array<{ name: string }>, limit = 4): string {
  const list = stocks
    .slice(0, limit)
    .map((s) => s.name)
    .join("、");
  return stocks.length > limit ? `${list}等${stocks.length}只` : list;
}

function computeBoardHeights(stocks: RawMarketUpStock[]) {
  const typed = stocks.filter((s) => ["一字板", "换手板", "T字板"].includes(String(s.boardType || "")));
  const pick = (type: "一字板" | "换手板") => {
    const matching = typed.filter((s) => s.boardType === type);
    const height = Math.max(0, ...matching.map((s) => s.level));
    return {
      height: height || (typed.length === stocks.length ? 0 : null),
      names: formatNames(matching.filter((s) => s.level === height)),
    };
  };
  const oneWord = pick("一字板");
  const turnover = pick("换手板");
  return {
    oneWordHeight: oneWord.height,
    oneWordNames: oneWord.names,
    turnoverHeight: turnover.height,
    turnoverNames: turnover.names,
    coverage: typed.length,
  };
}

/**
 * 复刻 review.mjs 的 summarize() 口径，计算每日节点突破、首阴候选、断板跌停/反包、题材排名及昨连板溢价。
 */
export function summarizeMarketDays(days: RawMarketDay[]): SummarizedMarketDay[] {
  const sorted = [...days].sort((a, b) => a.date.localeCompare(b.date));
  let resistance: { from: number; to: number } | null = null;
  const active = new Map<
    string,
    RawMarketPreviousStock & { index: number; hadDown: boolean; returnCount: number }
  >();
  let recentAnchor: { index: number; name: string } | null = null;

  return sorted.map((day, index) => {
    const upCodes = new Set(day.up.map((s) => s.code));
    const limitsDown = new Set(day.down.map(([code]) => code));
    const failed = day.previous.filter(
      (s) => s.level >= 4 && !upCodes.has(s.code) && s.change !== null,
    );
    const breaks = failed.filter((s) => s.level >= 5);
    const high = Math.max(0, ...day.up.map((s) => s.level));
    const leaders = day.up.filter((s) => s.level === high);
    const prevHigh = Math.max(0, ...day.previous.map((s) => s.level));

    const breakout =
      resistance && prevHigh < resistance.to && high >= resistance.to
        ? `${formatNames(leaders)} 突破${resistance.from}进${resistance.to}`
        : "";
    if (breakout) resistance = null;
    if (failed.length > 0) {
      const from = Math.max(...failed.map((s) => s.level));
      if (high <= from) resistance = { from, to: from + 1 };
    }

    const recent = [...active.values()];
    const firstDown = recent
      .filter((s) => !s.hadDown && limitsDown.has(s.code))
      .map((s) => ({ code: s.code, name: s.name, level: s.level }));
    const returnUp = recent
      .filter((s) => upCodes.has(s.code))
      .map((s) => {
        s.returnCount += 1;
        return { code: s.code, name: `${s.name} 第${s.returnCount}次`, level: s.level };
      });

    for (const s of breaks) {
      active.set(s.code, { ...s, index, hadDown: false, returnCount: 0 });
    }
    for (const s of firstDown) {
      const entry = active.get(s.code);
      if (entry) entry.hadDown = true;
    }
    for (const [code, s] of active.entries()) {
      if (index - s.index >= 5) active.delete(code);
    }

    if (breaks.length > 0 || firstDown.length > 0) {
      recentAnchor = { index, name: formatNames([...breaks, ...firstDown]) };
    }

    const seconds = day.up.filter((s) => s.level === 2);
    const follow =
      recentAnchor && index - recentAnchor.index <= 3 && seconds.length > 0
        ? `${recentAnchor.name} D+${index - recentAnchor.index}｜${formatNames(seconds)}`
        : "";

    const tally = new Map<string, number>();
    for (const { theme } of day.up) {
      if (theme) tally.set(theme, (tally.get(theme) ?? 0) + 1);
    }
    const rank = [...tally].sort(([a, n], [b, m]) => m - n || a.localeCompare(b, "zh-CN"));

    const previousLadder = day.previous.filter((s) => s.level >= 2 && s.change !== null);
    const premium =
      previousLadder.length > 0
        ? previousLadder.reduce((sum, s) => sum + (s.change || 0), 0) / previousLadder.length / 100
        : null;

    return {
      ...day,
      high,
      leaders,
      failed,
      breaks,
      firstDown,
      returnUp,
      breakout,
      resistance: resistance ? { ...resistance } : null,
      follow,
      rank,
      premium,
      ladderCount: day.up.filter((s) => s.level >= 2).length,
      boards: computeBoardHeights(day.up),
    };
  });
}

function isValidDayRecord(data: unknown): data is RawMarketDay {
  if (!data || typeof data !== "object") return false;
  const d = data as Partial<RawMarketDay>;
  return (
    typeof d.date === "string" &&
    ISO_DATE_RE.test(d.date) &&
    Boolean(d.market) &&
    Array.isArray(d.up) &&
    Array.isArray(d.down) &&
    Array.isArray(d.previous)
  );
}

/**
 * 从一个或多个缓存目录读取 review.mjs 生成的每日行情 JSON（按日期合并去重）。
 */
export function loadCachedMarketDays(dirs: Array<string | undefined>): RawMarketDay[] {
  const byDate = new Map<string, RawMarketDay>();
  for (const dir of dirs) {
    if (!dir || !existsSync(dir)) continue;
    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith(".json") && ISO_DATE_RE.test(f.slice(0, -5)));
    } catch {
      continue;
    }
    for (const file of files.sort()) {
      try {
        const parsed = JSON.parse(readFileSync(join(dir, file), "utf8"));
        if (!isValidDayRecord(parsed)) continue;
        const existing = byDate.get(parsed.date);
        // 优先保留字段更全（包含 market.source 或 boardType）的记录
        if (!existing || (!existing.market.source && parsed.market.source)) {
          byDate.set(parsed.date, parsed);
        }
      } catch {
        // 忽略损坏单日缓存
      }
    }
  }
  return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
}

async function fetchJsonOrText<T>(
  address: string,
  params: Record<string, string | number> | null,
  referer: string,
  decode: (text: string) => T = JSON.parse,
): Promise<T> {
  const url = new URL(address);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, String(v));
    }
  }
  const response = await fetch(url, {
    headers: { "User-Agent": DEFAULT_UA, Referer: referer },
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error(`${url.hostname}${url.pathname} HTTP ${response.status}`);
  return decode(await response.text());
}

function getShanghaiDateTime(now: Date = new Date()): { date: string; time: string } {
  const formatted = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Shanghai",
    dateStyle: "short",
    timeStyle: "short",
  }).format(now);
  const [date, time] = formatted.split(" ");
  return { date, time };
}

/**
 * 抓取最近一个已收盘交易日的数据（16:30 后才拉取当日收盘口径），并缓存到本地 history 目录。
 */
export async function fetchLatestClosedTradingDay(
  localCacheDir: string,
  existingDates: Set<string>,
  now: Date = new Date(),
): Promise<RawMarketDay | null> {
  const calPayload = await fetchJsonOrText<{ data?: { sh000001?: { day?: Array<[string]> } } }>(
    "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get",
    { param: "sh000001,day,,,20,qfq" },
    "https://gu.qq.com/",
  );
  const rows = calPayload.data?.sh000001?.day || [];
  const { date: today, time } = getShanghaiDateTime(now);
  const closedSessions = rows
    .map(([d]) => d)
    .filter((d) => ISO_DATE_RE.test(d) && (d < today || (d === today && time >= "16:30")));
  const targetDate = closedSessions.at(-1);
  if (!targetDate || existingDates.has(targetDate)) return null;

  const dayCompact = targetDate.replaceAll("-", "");

  const fetchEastPool = async (endpoint: string, sort: string) => {
    return fetchJsonOrText(
      `https://push2ex.eastmoney.com/${endpoint}`,
      {
        ut: "7eea3edcaed734bea9cbfc24409ed989",
        dpt: "wz.ztzt",
        Pageindex: "0",
        pagesize: "1000",
        sort,
        date: dayCompact,
      },
      "https://quote.eastmoney.com/",
      (body) => {
        const parsed = JSON.parse(body) as {
          rc?: number;
          data?: { qdate?: number; tc?: number; pool?: Array<Record<string, unknown>> };
        };
        if (
          parsed.rc !== 0 ||
          !Array.isArray(parsed.data?.pool) ||
          !Number.isInteger(parsed.data?.qdate) ||
          (parsed.data?.qdate || 0) < Number(dayCompact)
        ) {
          throw new Error(`${targetDate} 东财股池 ${endpoint} 不可用`);
        }
        return parsed.data!.pool!;
      },
    );
  };

  const fetchThsThemes = async () => {
    const allRows: Array<Record<string, unknown>> = [];
    let rate: number | null = null;
    let total = 0;
    for (let page = 1; ; page++) {
      const payload = await fetchJsonOrText<{
        status_code?: number;
        data?: {
          info?: Array<Record<string, unknown>>;
          page?: { total?: number };
          limit_up_count?: { today?: { num?: number; rate?: number } };
        };
      }>(
        "https://data.10jqka.com.cn/dataapi/limit_up/limit_up_pool",
        {
          date: dayCompact,
          page,
          limit: 200,
          filter: "HS,GEM2STAR",
          field: "199112,10,9001,330323,330324,330325,9002,330329,133971,133970,1968584,3475914,9003,9004",
          order_field: "330324",
          order_type: 0,
        },
        "https://data.10jqka.com.cn/",
      );
      if (payload.status_code !== 0 || !Array.isArray(payload.data?.info)) {
        throw new Error(`同花顺 ${targetDate} 涨停原因请求失败`);
      }
      if (page === 1) {
        total = payload.data.page?.total ?? 0;
        rate = payload.data.limit_up_count?.today?.rate ?? null;
      }
      allRows.push(...payload.data.info);
      if (page * 200 >= total || payload.data.info.length === 0) break;
    }

    const labels: Record<string, string> = {};
    const boardTypes: Record<string, string | null> = {};
    for (const stock of allRows) {
      const code = String(stock.code || "");
      if (!code) continue;
      const label = String(stock.reason_type || "")
        .split(/[+＋]/)[0]
        .trim();
      const group = THEME_GROUPS.find(([, pattern]) => pattern.test(label));
      labels[code] = group?.[0] ?? (label === "--" || label === "-" ? "" : label);
      boardTypes[code] = stock.limit_up_type ? String(stock.limit_up_type) : null;
    }
    return { rate, labels, boardTypes };
  };

  const fetchEastMarket = async () => {
    const payload = await fetchJsonOrText<{
      rc?: number;
      data?: { diff?: Array<Record<string, number>> };
    }>(
      "https://push2delay.eastmoney.com/api/qt/ulist.np/get",
      {
        fltt: 2,
        secids: MARKET_QUOTE_IDS.join(","),
        fields: "f6,f12,f13,f104,f105,f106,f124",
      },
      "https://quote.eastmoney.com/",
    );
    const rows = payload.data?.diff || [];
    if (payload.rc !== 0 || rows.length !== MARKET_QUOTE_IDS.length) {
      throw new Error(`${targetDate} 东财全市场行情不完整`);
    }
    const quotes = new Map(rows.map((q) => [`${q.f13}.${q.f12}`, q]));
    for (const id of MARKET_QUOTE_IDS) {
      const stamp = quotes.get(id)?.f124;
      const dt =
        typeof stamp === "number" && Number.isSafeInteger(stamp) && stamp > 0
          ? getShanghaiDateTime(new Date(stamp * 1000))
          : null;
      if (!dt || dt.date !== targetDate || dt.time < "15:00") {
        throw new Error(`${targetDate} 全市场快照日期非目标交易日`);
      }
    }
    let up = 0;
    let down = 0;
    for (const [id] of A_SHARES_BY_MARKET) {
      const q = quotes.get(id)!;
      up += q.f104;
      down += q.f105;
    }
    const turnover = Math.round(
      MARKET_TURNOVER_IDS.reduce((sum, id) => sum + (quotes.get(id)?.f6 || 0), 0) / 1e8,
    );
    return { up, down, turnover, source: "东方财富行情" };
  };

  const [upPool, downPool, prevPool, ths, market] = await Promise.all([
    fetchEastPool("getTopicZTPool", "fbt:asc"),
    fetchEastPool("getTopicDTPool", "fund:asc"),
    fetchEastPool("getYesterdayZTPool", "zs:desc"),
    fetchThsThemes(),
    fetchEastMarket().catch(() => ({ up: 0, down: 0, turnover: 0, source: undefined })),
  ]);

  if (upPool.length === 0) return null;

  const record: RawMarketDay = {
    date: targetDate,
    market,
    sealRate: ths.rate,
    down: downPool.map((s) => [String(s.c || ""), String(s.n || "")]),
    up: upPool.map((s) => {
      const code = String(s.c || "");
      return {
        code,
        name: String(s.n || ""),
        level: Number(s.lbc) || 1,
        theme: ths.labels[code] ?? "",
        boardType: ths.boardTypes[code] ?? null,
      };
    }),
    previous: prevPool.map((s) => ({
      code: String(s.c || ""),
      name: String(s.n || ""),
      level: Number(s.ylbc) || 1,
      change: typeof s.zdp === "number" && Number.isFinite(s.zdp) && s.zdp > -100 ? s.zdp : null,
    })),
    poolSource: "东方财富",
  };

  mkdirSync(localCacheDir, { recursive: true });
  const targetFile = join(localCacheDir, `${targetDate}.json`);
  const tmpFile = join(localCacheDir, `.${targetDate}-${process.pid}.tmp`);
  try {
    writeFileSync(tmpFile, JSON.stringify(record), "utf8");
    renameSync(tmpFile, targetFile);
  } finally {
    rmSync(tmpFile, { force: true });
  }

  return record;
}

/**
 * 将客观 A 股情绪与节点数据格式化为精简、高信息密度的 Prompt 上下文。
 */
export function formatMarketContextForPrompt(
  summarized: SummarizedMarketDay[],
  windowDays = 5,
): string {
  if (summarized.length === 0) return "";
  const recent = summarized.slice(-Math.max(1, windowDays));
  const latest = recent[recent.length - 1];

  const rows = recent.map((d) => {
    const rateStr = d.sealRate !== null ? `${Math.round(d.sealRate * 100)}%` : "-";
    const premStr = d.premium !== null ? `${(d.premium * 100).toFixed(2)}%` : "-";
    const turnStr = d.market.turnover > 0 ? `${d.market.turnover}亿` : "-";
    const upDown = d.market.up > 0 || d.market.down > 0 ? `${d.market.up}/${d.market.down}` : "-";
    const downCnt = d.downCount ?? d.down.length;
    const turnH = d.boards.turnoverHeight ?? "-";
    const oneH = d.boards.oneWordHeight ?? "-";
    return `| ${d.date} | ${upDown} | ${d.up.length}/${downCnt} | ${rateStr} | ${d.ladderCount} | ${premStr} | ${turnStr} | ${d.high}板(换${turnH}/一${oneH}) |`;
  });

  const ladderLines: string[] = [];
  for (let lv = latest.high; lv >= 2; lv--) {
    const stocks = latest.up.filter((s) => s.level === lv);
    if (stocks.length === 0) continue;
    const desc = stocks
      .slice(0, 8)
      .map((s) => {
        const tag = s.boardType ? `[${s.boardType.replace("板", "")}]` : "";
        const th = s.theme ? `(${s.theme})` : "";
        return `${s.name}${tag}${th}`;
      })
      .join("、");
    ladderLines.push(`- ${lv}板(${stocks.length})：${desc}${stocks.length > 8 ? " 等" : ""}`);
  }

  const topThemes = latest.rank
    .slice(0, 6)
    .map(([name, cnt]) => `${name}(${cnt})`)
    .join("、");

  const nodeLines = [
    latest.breakout
      ? `- 高度破局：${latest.breakout}`
      : latest.resistance
        ? `- 高度压制：待破 ${latest.resistance.from}进${latest.resistance.to}`
        : "- 高度破局：无明确压制",
    `- 首阴候选(昨≥5板断板)：${latest.breaks.length > 0 ? latest.breaks.map((s) => `${s.name}(${s.level}进${s.level + 1}断,${s.change !== null ? s.change.toFixed(2) : "-"}%)`).join("、") : "无"}`,
    `- 断板后首次跌停：${latest.firstDown.length > 0 ? latest.firstDown.map((s) => s.name).join("、") : "无"}`,
    `- 断板后再次涨停：${latest.returnUp.length > 0 ? latest.returnUp.map((s) => s.name).join("、") : "无"}`,
    latest.follow ? `- 节点附近2板：${latest.follow}` : null,
  ].filter(Boolean);

  return [
    `### 近 ${recent.length} 个交易日客观情绪周期表（截至 ${latest.date}）`,
    `| 日期 | 涨/跌家数 | 涨停/跌停 | 封板率 | 连板家数 | 昨连板溢价 | 成交额 | 最高板(换手/一字) |`,
    `| --- | --- | --- | --- | --- | --- | --- | --- |`,
    ...rows,
    "",
    `### 最新交易日 (${latest.date}) 节点与梯队状态`,
    ...nodeLines,
    `- 题材风口 TOP6：${topThemes || "暂无"}`,
    ladderLines.length > 0 ? ladderLines.join("\n") : "- 2板及以上梯队：空",
  ].join("\n");
}

export async function loadMarketContext(
  config: MarketConfig,
  options: { fetchOverride?: boolean } = {},
): Promise<{
  text: string;
  latestDate?: string;
  daysCount: number;
  warning?: string;
}> {
  if (!config.enabled) {
    return { text: "", daysCount: 0 };
  }

  const dirs = [config.historyDir, config.localCacheDir];
  let rawDays = loadCachedMarketDays(dirs);
  let warning: string | undefined;

  const shouldFetch = options.fetchOverride ?? config.autoFetch;
  if (shouldFetch) {
    try {
      const existing = new Set(rawDays.map((d) => d.date));
      const fetched = await fetchLatestClosedTradingDay(config.localCacheDir, existing);
      if (fetched) {
        rawDays = loadCachedMarketDays(dirs);
      }
    } catch (err) {
      warning = `拉取最新收盘行情失败（将使用本地缓存）: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  if (rawDays.length === 0) {
    return { text: "", daysCount: 0, warning };
  }

  const summarized = summarizeMarketDays(rawDays);
  const latestDate = summarized[summarized.length - 1]?.date;
  const text = formatMarketContextForPrompt(summarized, config.windowDays);
  return { text, latestDate, daysCount: summarized.length, warning };
}

/**
 * 清理项目本地缓存目录（localCacheDir）中早于 keepDays 天的盘面 JSON 文件。
 * 不会触碰外部共享目录 historyDir。
 */
export function pruneOldMarketFiles(
  localCacheDir: string,
  keepDays: number,
  now: Date = new Date(),
): number {
  if (keepDays <= 0 || !existsSync(localCacheDir)) return 0;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(now.getTime() - keepDays * 86_400_000));
  const get = (t: string) => parts.find((p) => p.type === t)?.value || "";
  const cutoffDateStr = `${get("year")}-${get("month")}-${get("day")}`;

  let deleted = 0;
  for (const entry of readdirSync(localCacheDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const match = entry.name.match(/^(\d{4}-\d{2}-\d{2})\.json$/);
    if (!match) continue;
    if (match[1] < cutoffDateStr) {
      rmSync(join(localCacheDir, entry.name), { force: true });
      deleted += 1;
    }
  }
  return deleted;
}
