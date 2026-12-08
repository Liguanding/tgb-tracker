import { getTodayDateString, type MarketConfig } from "../config.ts";
import type { ScreenedCandidate } from "../db.ts";
import { loadCachedMarketDays, summarizeMarketDays } from "./review.ts";

const DEFAULT_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

export interface KLineBar {
  date: string;
  open: number;
  close: number;
  high: number;
  low: number;
  volume: number;
}

export interface HardRuleInput {
  code: string;
  name: string;
  lbc: number;
  price: number;
  floatCapYi: number;
  turnoverPct: number;
  boardType: string;
  zbc: number;
  sixMonthMaxBoard: number;
  dev10Pct: number | null;
  dev30Pct: number | null;
}

export interface HardRuleEvaluation {
  passed: boolean;
  rejectReasons: string[];
  notes: string[];
}

export interface ClosingMarketStats {
  dateStr: string;
  upCount: number;
  downCount: number;
  turnoverYi: number;
  ztCount: number;
  dtCount: number;
  zbCount: number;
  sealRatePct: number;
  maxLbc: number;
  maxLbcNames?: string[];
  topThemes: Array<{ theme: string; count: number }>;
  yesterdayPremiumPct: number | null;
}

export interface ClosingScreenResult {
  isTradingDay: boolean;
  dateStr: string;
  reason?: string;
  marketStats: ClosingMarketStats | null;
  marketContext: string;
  cycleHint: string;
  candidates: ScreenedCandidate[];
  passedHighBoard: ScreenedCandidate[];
  passedLowBoard: ScreenedCandidate[];
  rejected: ScreenedCandidate[];
}

function formatHHMMSS(raw: unknown): string {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return "";
  const s = String(Math.trunc(num)).padStart(6, "0");
  return `${s.slice(0, 2)}:${s.slice(2, 4)}:${s.slice(4, 6)}`;
}

export function getTencentSymbol(code: string): string {
  if (code.startsWith("6")) return `sh${code}`;
  if (code.startsWith("8") || code.startsWith("4") || code.startsWith("92")) return `bj${code}`;
  return `sz${code}`;
}

export function isMainBoard(code: string): boolean {
  return code.startsWith("00") || code.startsWith("60");
}

function getLimitThresholdPct(code: string): number {
  if (code.startsWith("30") || code.startsWith("68")) return 19.5;
  if (code.startsWith("8") || code.startsWith("4") || code.startsWith("92")) return 29.5;
  return 9.7;
}

/**
 * 可靠文本抓取：优先原生 fetch，遇到 ECONNRESET/超时等连接复位时降级 curl --http1.1。
 */
export async function fetchTextReliable(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 15_000,
): Promise<string> {
  const mergedHeaders: Record<string, string> = {
    "User-Agent": DEFAULT_UA,
    ...headers,
  };

  try {
    const res = await fetch(url, {
      headers: mergedHeaders,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) {
      return await res.text();
    }
  } catch {
    // 降级到 curl --http1.1 处理东财 TLS reset
  }

  const args = ["-sS", "--http1.1", "-m", String(Math.max(5, Math.ceil(timeoutMs / 1000)))];
  for (const [k, v] of Object.entries(mergedHeaders)) {
    args.push("-H", `${k}: ${v}`);
  }
  args.push(url);

  const proc = Bun.spawnSync(["curl", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    const errText = new TextDecoder().decode(proc.stderr).trim();
    throw new Error(`curl 请求失败 (${proc.exitCode}): ${errText || url}`);
  }
  return new TextDecoder().decode(proc.stdout);
}

async function fetchJsonReliable<T>(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 15_000,
): Promise<T> {
  const text = await fetchTextReliable(url, headers, timeoutMs);
  return JSON.parse(text) as T;
}

/**
 * 解析腾讯前复权日线返回为有序 KLineBar 数组。
 */
export function parseTencentKLines(rawBars: unknown[]): KLineBar[] {
  const bars: KLineBar[] = [];
  for (const row of rawBars) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const date = String(row[0] ?? "");
    const open = Number(row[1]);
    const close = Number(row[2]);
    const high = Number(row[3]);
    const low = Number(row[4]);
    const volume = Number(row[5]);
    if (!date || !Number.isFinite(close) || close <= 0) continue;
    bars.push({ date, open, close, high, low, volume });
  }
  return bars;
}

/**
 * 计算近6个月（扣除当前正在进行的连板段后）历史最大连板高度。
 */
export function computePriorMaxBoard(bars: KLineBar[], code: string): number {
  if (bars.length < 2) return 0;
  const threshold = getLimitThresholdPct(code);
  const isLimitUp = new Array<boolean>(bars.length).fill(false);

  for (let i = 1; i < bars.length; i++) {
    const prev = bars[i - 1];
    const curr = bars[i];
    if (prev.close <= 0) continue;
    const pct = ((curr.close - prev.close) / prev.close) * 100;
    const sealed = curr.high > 0 && Math.abs(curr.close - curr.high) <= Math.max(0.02, curr.high * 0.002);
    if (pct >= threshold && sealed) {
      isLimitUp[i] = true;
    }
  }

  // 剥离尾部正在进行中的连板段，专注排查“近6个月前序老周期是否出过>=5板”
  let endIdx = isLimitUp.length - 1;
  while (endIdx >= 0 && isLimitUp[endIdx]) {
    endIdx -= 1;
  }

  let maxStreak = 0;
  let currStreak = 0;
  for (let i = 1; i <= endIdx; i++) {
    if (isLimitUp[i]) {
      currStreak += 1;
      if (currStreak > maxStreak) maxStreak = currStreak;
    } else {
      currStreak = 0;
    }
  }
  return maxStreak;
}

/**
 * 计算相对于基准指数的 10 日 / 30 日累计偏离值（近似深交所/上交所严重异动监控口径）。
 */
export function computeIndexDeviations(
  stockBars: KLineBar[],
  indexBars: KLineBar[],
): { dev10Pct: number | null; dev30Pct: number | null } {
  const indexByDate = new Map(indexBars.map((b) => [b.date, b.close]));
  const calc = (lookback: number): number | null => {
    if (stockBars.length <= lookback) return null;
    const end = stockBars[stockBars.length - 1];
    const start = stockBars[stockBars.length - 1 - lookback];
    const idxEnd = indexByDate.get(end.date);
    const idxStart = indexByDate.get(start.date);
    if (!start.close || !idxStart || !idxEnd) return null;
    const stockRet = ((end.close - start.close) / start.close) * 100;
    const idxRet = ((idxEnd - idxStart) / idxStart) * 100;
    return Number((stockRet - idxRet).toFixed(1));
  };

  return {
    dev10Pct: calc(10),
    dev30Pct: calc(30),
  };
}

/**
 * 按游资博主硬性筛选铁律评估单只涨停标的：
 * 1) 非 ST
 * 2) 流通市值 <= 150 亿（最优 25~80 亿）
 * 3) 股价 <= 30 元
 * 4) 近 6 个月未出过 >= 5 板老高标
 * 5) 非一字板 / 非严重烂板（zbc >= 3）/ 连板换手 >= 4%
 * 6) 未触发严重异动红线（10日偏离 > 95% 或 30日偏离 > 190% 预警剔除）
 */
export function evaluateHardRules(input: HardRuleInput): HardRuleEvaluation {
  const rejectReasons: string[] = [];
  const notes: string[] = [];

  if (/ST/i.test(input.name)) {
    rejectReasons.push("ST/退市风险股");
  }
  if (!isMainBoard(input.code)) {
    notes.push("非沪深主板(10cm核心主战区外)");
  }
  if (input.floatCapYi > 150) {
    rejectReasons.push(`流通市值 ${input.floatCapYi.toFixed(1)}亿 > 150亿`);
  } else if (input.floatCapYi >= 25 && input.floatCapYi <= 80) {
    notes.push(`黄金市值 ${input.floatCapYi.toFixed(1)}亿`);
  }

  if (input.price > 30) {
    rejectReasons.push(`股价 ${input.price.toFixed(2)}元 > 30元`);
  }

  if (input.sixMonthMaxBoard >= 5) {
    rejectReasons.push(`近6月曾出${input.sixMonthMaxBoard}板(老高标禁忌)`);
  }

  if (input.boardType === "一字板") {
    rejectReasons.push("缩量一字板(无合理换手买点)");
  } else if (input.lbc >= 2 && input.turnoverPct < 4) {
    rejectReasons.push(`连板换手偏低(${input.turnoverPct.toFixed(1)}% < 4%)`);
  }

  if (input.zbc >= 3) {
    rejectReasons.push(`日内炸板${input.zbc}次(烂板分歧过大)`);
  }

  if (input.dev10Pct !== null && input.dev10Pct >= 95) {
    rejectReasons.push(`10日偏离 ${input.dev10Pct.toFixed(1)}% 临近/触发严重异动`);
  } else if (input.dev30Pct !== null && input.dev30Pct >= 190) {
    rejectReasons.push(`30日偏离 ${input.dev30Pct.toFixed(1)}% 临近/触发严重异动`);
  }

  if (input.turnoverPct >= 8 && input.turnoverPct <= 25) {
    notes.push(`健康换手 ${input.turnoverPct.toFixed(1)}%`);
  }
  if (input.lbc >= 2 && input.lbc <= 4) {
    notes.push(`${input.lbc}板中位核心窗口`);
  }

  return {
    passed: rejectReasons.length === 0,
    rejectReasons,
    notes,
  };
}

function classifyBoardType(fbt: string, _lbt: string, zbc: number): "一字板" | "换手板" | "T字板" {
  const auctionSealed = fbt === "09:25:00";
  if (auctionSealed && zbc === 0) return "一字板";
  if (auctionSealed && zbc > 0) return "T字板";
  return "换手板";
}

async function fetchKLinesBySymbol(sym: string): Promise<KLineBar[]> {
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${encodeURIComponent(
    `${sym},day,,,130,qfq`,
  )}`;
  const payload = await fetchJsonReliable<{
    code?: number;
    data?: Record<string, { day?: unknown[]; qfqday?: unknown[] }>;
  }>(url, { Referer: "https://gu.qq.com/" }, 12_000);
  const block = payload.data?.[sym];
  const raw = block?.qfqday ?? block?.day ?? [];
  return parseTencentKLines(raw);
}

async function fetchStockKLines(code: string): Promise<KLineBar[]> {
  return fetchKLinesBySymbol(getTencentSymbol(code));
}

async function fetchIndexSnapshot(): Promise<{ upCount: number; downCount: number; turnoverYi: number }> {
  const url =
    "https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&secids=1.000002,0.399107,0.899050,1.000001,0.399001&fields=f6,f12,f13,f104,f105";
  try {
    const payload = await fetchJsonReliable<{
      rc?: number;
      data?: { diff?: Array<{ f6?: number; f12?: string; f13?: number; f104?: number; f105?: number }> };
    }>(url, { Referer: "https://quote.eastmoney.com/" }, 10_000);
    const rows = payload.data?.diff ?? [];
    const byId = new Map(rows.map((r) => [`${r.f13}.${r.f12}`, r]));
    let upCount = 0;
    let downCount = 0;
    for (const id of ["1.000002", "0.399107", "0.899050"]) {
      const r = byId.get(id);
      upCount += Number(r?.f104 || 0);
      downCount += Number(r?.f105 || 0);
    }
    const turnover =
      (["1.000001", "0.399001", "0.899050"].reduce((sum, id) => sum + Number(byId.get(id)?.f6 || 0), 0)) / 1e8;
    if (upCount > 0 || downCount > 0 || turnover > 0) {
      return {
        upCount,
        downCount,
        turnoverYi: Math.round(turnover),
      };
    }
  } catch {
    // 东财 push2 偶发连接重置，降级到腾讯指数行情获取成交额
  }

  try {
    const raw = await fetchTextReliable(
      "https://qt.gtimg.cn/q=sh000001,sz399001,bj899050",
      { Referer: "https://gu.qq.com/" },
      10_000,
    );
    let totalWan = 0;
    for (const line of raw.split("\n")) {
      const m = line.match(/="([^"]+)"/);
      if (!m) continue;
      const parts = m[1].split("~");
      const wan = Number(parts[37]);
      if (Number.isFinite(wan) && wan > 0) totalWan += wan;
    }
    return {
      upCount: 0,
      downCount: 0,
      turnoverYi: Math.round(totalWan / 10000),
    };
  } catch {
    return { upCount: 0, downCount: 0, turnoverYi: 0 };
  }
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      out[idx] = await worker(items[idx]);
    }
  });
  await Promise.all(runners);
  return out;
}

function inferPositionCap(stats: ClosingMarketStats): string {
  const { sealRatePct, ztCount, dtCount, maxLbc } = stats;
  if (dtCount >= 20 || sealRatePct < 60) {
    return "≤ 2成（冰点/强分歧防守）";
  }
  if (maxLbc >= 6 && ztCount >= 60 && sealRatePct >= 75 && dtCount <= 5) {
    return "5成（高度破局主升确认）";
  }
  if (maxLbc <= 4) {
    return "3~4成，单票 ≤ 1.5成（高度未破4板压制，不因普涨追高）";
  }
  return "3~4成（分化轮动控仓）";
}

function inferCycleHint(stats: ClosingMarketStats): string {
  const { sealRatePct, upCount, downCount, ztCount, dtCount, maxLbc, yesterdayPremiumPct } = stats;
  const hasBreadth = upCount + downCount > 0;
  const breadth = hasBreadth ? upCount / (upCount + downCount) : null;
  const breadthText = hasBreadth ? `涨跌 ${upCount}/${downCount}，` : `涨停 ${ztCount} 家，`;
  const premText =
    yesterdayPremiumPct !== null ? `${yesterdayPremiumPct >= 0 ? "+" : ""}${yesterdayPremiumPct.toFixed(2)}%` : "未知";
  const detail = `（${breadthText}封板率 ${sealRatePct}%，跌停 ${dtCount} 家，连板最高 ${maxLbc} 板，昨连板溢价 ${premText}）`;

  if (dtCount >= 20 || (sealRatePct < 60 && (breadth === null || breadth < 0.3))) {
    return `冰点/强分歧${detail}`;
  }
  if (sealRatePct >= 75 && dtCount <= 5 && ((breadth !== null && breadth >= 0.68) || (breadth === null && ztCount >= 80 && (yesterdayPremiumPct ?? 0) >= 2))) {
    return `修复/普涨加速${detail}`;
  }
  if (yesterdayPremiumPct !== null && yesterdayPremiumPct < -1.5 && (breadth === null || breadth < 0.5)) {
    return `高位分歧/中位出清${detail}`;
  }
  return `震荡分化轮动${detail}`;
}

/**
 * 收盘后实时抓取全市场涨停池、炸板池、跌停池与前复权 K 线，并严格按游资博主硬条件量化筛股。
 */
export async function screenClosingMarket(options: {
  dateStr?: string;
  now?: Date;
  marketConfig?: MarketConfig;
} = {}): Promise<ClosingScreenResult> {
  const now = options.now ?? new Date();
  const dateStr = options.dateStr || getTodayDateString(now);
  const compactDate = dateStr.replaceAll("-", "");
  const headers = { Referer: "https://quote.eastmoney.com/" };

  const eastPoolUrl = (endpoint: string, sort: string, pageSize = 500) =>
    `https://push2ex.eastmoney.com/${endpoint}?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=0&pagesize=${pageSize}&sort=${sort}&date=${compactDate}`;

  const [ztPayload, zbPayload, dtPayload, prevPayload, snapshot] = await Promise.all([
    fetchJsonReliable<{
      rc?: number;
      data?: { qdate?: number; tc?: number; pool?: Array<Record<string, unknown>> };
    }>(eastPoolUrl("getTopicZTPool", "lbc:desc", 1000), headers),
    fetchJsonReliable<{
      rc?: number;
      data?: { qdate?: number; tc?: number; pool?: Array<Record<string, unknown>> };
    }>(eastPoolUrl("getTopicZBPool", "zbc:desc", 500), headers).catch(() => ({ data: { tc: 0, pool: [] } })),
    fetchJsonReliable<{
      rc?: number;
      data?: { qdate?: number; tc?: number; pool?: Array<Record<string, unknown>> };
    }>(eastPoolUrl("getTopicDTPool", "fund:asc", 500), headers).catch(() => ({ data: { tc: 0, pool: [] } })),
    fetchJsonReliable<{
      rc?: number;
      data?: { pool?: Array<Record<string, unknown>> };
    }>(eastPoolUrl("getYesterdayZTPool", "zs:desc", 500), headers).catch(() => ({ data: { pool: [] } })),
    fetchIndexSnapshot(),
  ]);

  const returnedDate = String(ztPayload.data?.qdate ?? "");
  if (returnedDate !== compactDate) {
    return {
      isTradingDay: false,
      dateStr,
      reason: `目标日期 ${dateStr} 非交易日或收盘涨停池未更新（返回 qdate=${returnedDate || "空"}）`,
      marketStats: null,
      marketContext: "",
      cycleHint: "",
      candidates: [],
      passedHighBoard: [],
      passedLowBoard: [],
      rejected: [],
    };
  }

  const ztPool = ztPayload.data?.pool ?? [];
  const ztCount = Number(ztPayload.data?.tc ?? ztPool.length);
  const zbCount = Number(zbPayload.data?.tc ?? zbPayload.data?.pool?.length ?? 0);
  const dtCount = Number(dtPayload.data?.tc ?? dtPayload.data?.pool?.length ?? 0);
  const sealRatePct = ztCount + zbCount > 0 ? Math.round((ztCount / (ztCount + zbCount)) * 100) : 0;

  const prevRows = (prevPayload.data?.pool ?? []).filter(
    (r) => Number(r.ylbc) >= 2 && typeof r.zdp === "number" && Number.isFinite(r.zdp) && r.zdp > -100,
  );
  const yesterdayPremiumPct =
    prevRows.length > 0
      ? Number((prevRows.reduce((sum, r) => sum + Number(r.zdp || 0), 0) / prevRows.length).toFixed(2))
      : null;

  const themeCount = new Map<string, number>();
  let maxLbc = 0;
  for (const row of ztPool) {
    const lbc = Number(row.lbc || 1);
    if (lbc > maxLbc) maxLbc = lbc;
    const theme = String(row.hybk || "").trim();
    if (theme) themeCount.set(theme, (themeCount.get(theme) ?? 0) + 1);
  }
  const topThemes = [...themeCount.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([theme, count]) => ({ theme, count }));

  const nonStZt = ztPool.filter((r) => !/ST/i.test(String(r.n || "")));
  const maxLbcNames = nonStZt
    .filter((r) => Number(r.lbc || 1) === maxLbc && maxLbc > 0)
    .slice(0, 4)
    .map((r) => `${String(r.n || "")}(${String(r.c || "")})`);

  const marketStats: ClosingMarketStats = {
    dateStr,
    upCount: snapshot.upCount,
    downCount: snapshot.downCount,
    turnoverYi: snapshot.turnoverYi,
    ztCount,
    dtCount,
    zbCount,
    sealRatePct,
    maxLbc,
    maxLbcNames,
    topThemes,
    yesterdayPremiumPct,
  };
  const cycleHint = inferCycleHint(marketStats);

  // 组装待深度 K 线体检的候选池：所有非 ST 连板(>=2板) + 符合初步市值股价门槛的换手首板 Top 10
  const multiBoards = nonStZt
    .filter((r) => Number(r.lbc || 1) >= 2)
    .sort((a, b) => Number(b.lbc || 0) - Number(a.lbc || 0) || Number(b.amount || 0) - Number(a.amount || 0))
    .slice(0, 30);
  const firstBoards = nonStZt
    .filter((r) => {
      const lbc = Number(r.lbc || 1);
      const capYi = Number(r.ltsz || 0) / 1e8;
      const price = Number(r.p || 0) / 1000;
      const code = String(r.c || "");
      return lbc === 1 && isMainBoard(code) && capYi > 0 && capYi <= 150 && price > 0 && price <= 30;
    })
    .sort((a, b) => Number(b.amount || 0) - Number(a.amount || 0))
    .slice(0, 10);

  const inspectList = [...multiBoards, ...firstBoards];
  const [szIndexBars, shIndexBars] = await Promise.all([
    fetchKLinesBySymbol("sz399107").catch(() => [] as KLineBar[]),
    fetchKLinesBySymbol("sh000001").catch(() => [] as KLineBar[]),
  ]);

  const candidates = await mapWithConcurrency(inspectList, 6, async (row): Promise<ScreenedCandidate> => {
    const code = String(row.c || "");
    const name = String(row.n || "");
    const lbc = Number(row.lbc || 1);
    const price = Number((Number(row.p || 0) / 1000).toFixed(2));
    const floatCapYi = Number((Number(row.ltsz || 0) / 1e8).toFixed(1));
    const amountYi = Number((Number(row.amount || 0) / 1e8).toFixed(2));
    const turnoverPct = Number(Number(row.hs || 0).toFixed(2));
    const theme = String(row.hybk || "").trim() || "其他";
    const firstTime = formatHHMMSS(row.fbt);
    const lastTime = formatHHMMSS(row.lbt);
    const zbc = Number(row.zbc || 0);
    const boardType = classifyBoardType(firstTime, lastTime, zbc);

    let sixMonthMaxBoard = 0;
    let dev10Pct: number | null = null;
    let dev30Pct: number | null = null;
    try {
      const stockBars = await fetchStockKLines(code);
      sixMonthMaxBoard = computePriorMaxBoard(stockBars, code);
      const baseIndex = code.startsWith("6") ? shIndexBars : szIndexBars;
      const devs = computeIndexDeviations(stockBars, baseIndex);
      dev10Pct = devs.dev10Pct;
      dev30Pct = devs.dev30Pct;
    } catch {
      // K 线请求偶发失败时保留基础硬件指标筛选，不阻断整批流程
    }

    const ruleRes = evaluateHardRules({
      code,
      name,
      lbc,
      price,
      floatCapYi,
      turnoverPct,
      boardType,
      zbc,
      sixMonthMaxBoard,
      dev10Pct,
      dev30Pct,
    });

    return {
      code,
      name,
      lbc,
      price,
      floatCapYi,
      amountYi,
      turnoverPct,
      theme,
      boardType,
      firstTime,
      lastTime,
      zbc,
      sixMonthMaxBoard,
      sixMonthHad5Plus: sixMonthMaxBoard >= 5,
      dev10Pct,
      dev30Pct,
      passed: ruleRes.passed,
      rejectReasons: ruleRes.rejectReasons,
      bucket: lbc >= 2 ? "high_board" : "low_board",
      notes: ruleRes.notes,
    };
  });

  const topThemeSet = new Set(marketStats.topThemes.map((t) => t.theme));
  const sortHighBoard = (a: ScreenedCandidate, b: ScreenedCandidate) => {
    const aMain = isMainBoard(a.code) ? 0 : 1;
    const bMain = isMainBoard(b.code) ? 0 : 1;
    if (aMain !== bMain) return aMain - bMain;
    if (a.lbc !== b.lbc) return b.lbc - a.lbc;
    const aBreak = a.zbc === 0 ? 0 : 1;
    const bBreak = b.zbc === 0 ? 0 : 1;
    if (aBreak !== bBreak) return aBreak - bBreak;
    const aHot = topThemeSet.has(a.theme) ? 0 : 1;
    const bHot = topThemeSet.has(b.theme) ? 0 : 1;
    if (aHot !== bHot) return aHot - bHot;
    return Math.abs(a.floatCapYi - 50) - Math.abs(b.floatCapYi - 50);
  };
  const sortLowBoard = (a: ScreenedCandidate, b: ScreenedCandidate) => {
    const aHot = topThemeSet.has(a.theme) ? 0 : 1;
    const bHot = topThemeSet.has(b.theme) ? 0 : 1;
    if (aHot !== bHot) return aHot - bHot;
    if (a.zbc !== b.zbc) return a.zbc - b.zbc;
    return b.amountYi - a.amountYi;
  };

  const passedHighBoard = candidates.filter((c) => c.passed && c.bucket === "high_board").sort(sortHighBoard);
  const passedLowBoard = candidates.filter((c) => c.passed && c.bucket === "low_board").sort(sortLowBoard);
  const rejected = candidates.filter((c) => !c.passed).sort((a, b) => b.lbc - a.lbc || b.amountYi - a.amountYi);

  let marketContext = "";
  if (options.marketConfig) {
    try {
      const days = loadCachedMarketDays([options.marketConfig.historyDir, options.marketConfig.localCacheDir]);
      if (days.length > 0) {
        marketContext = summarizeMarketDays(days)
          .slice(-3)
          .map((d) => {
            const rateStr = d.sealRate !== null ? `${Math.round(d.sealRate * 100)}%` : "-";
            const premStr = d.premium !== null ? `${(d.premium * 100).toFixed(2)}%` : "-";
            const downCnt = d.downCount ?? d.down.length;
            return `- ${d.date}: 涨停${d.up.length} 跌停${downCnt} 封板${rateStr} 最高${d.high}板 昨连板溢价${premStr}`;
          })
          .join("\n");
      }
    } catch {
      marketContext = "";
    }
  }

  return {
    isTradingDay: true,
    dateStr,
    marketStats,
    marketContext,
    cycleHint,
    candidates,
    passedHighBoard,
    passedLowBoard,
    rejected,
  };
}

/**
 * 将量化筛股结果压缩为给大模型推理的高信息密度客观数据表。
 */
export function formatScreenerForPrompt(result: ClosingScreenResult): string {
  if (!result.isTradingDay || !result.marketStats) return result.reason || "";
  const s = result.marketStats;
  const themesText = s.topThemes.map((t) => `${t.theme}(${t.count})`).join("、") || "分散";
  const formatItem = (c: ScreenedCandidate) => {
    const devText = c.dev10Pct !== null ? `10日偏离${c.dev10Pct}%` : "偏离未知";
    const status = c.passed ? `通过[${c.notes?.join(";") || "合规"}]` : `剔除[${c.rejectReasons.join("; ")}]`;
    return `- ${c.name}(${c.code}) ${c.lbc}板(明日${c.lbc}进${c.lbc + 1}) | ${c.theme} | 现价${c.price}元 流通${c.floatCapYi}亿 成交${c.amountYi}亿 换手${c.turnoverPct}% | ${c.boardType}(首封${c.firstTime || "-"}/炸${c.zbc}次) | 前序6月最高${c.sixMonthMaxBoard}板 ${devText} -> ${status}`;
  };

  const maxBoardDesc =
    s.maxLbcNames && s.maxLbcNames.length > 0 ? s.maxLbcNames.join("、") : "见下表";

  const blocks = [
    `【${s.dateStr} 收盘客观市场数据】`,
    `- 情绪判据：${result.cycleHint}`,
    `- 今日真实最高连板：${s.maxLbc}板（${maxBoardDesc}）`,
    `- 量化仓位上限：${inferPositionCap(s)}`,
    `- 成交额：${s.turnoverYi > 0 ? `${s.turnoverYi}亿` : "未知"} | 涨停 ${s.ztCount} 家 | 炸板 ${s.zbCount} 家 | 封板率 ${s.sealRatePct}% | 跌停 ${s.dtCount} 家`,
    `- 涨停题材分布 TOP6：${themesText}`,
    "",
    `【已定量锁定 · 明日主选（最多 3 只，严禁增删）】`,
    ...(result.passedHighBoard.length > 0 ? result.passedHighBoard.slice(0, 3).map(formatItem) : ["- 无符合硬条件连板标的（明日严控仓位，仅看低位首板或空仓）"]),
    "",
    `【已定量锁定 · 首板备选（最多 2 只，严禁增删）】`,
    ...(result.passedLowBoard.length > 0 ? result.passedLowBoard.slice(0, 2).map(formatItem) : ["- 无合规首板"]),
    "",
    `【已定量锁定 · 高危排雷（最多 3 只）】`,
    ...result.rejected.slice(0, 3).map(formatItem),
  ];

  if (result.marketContext.trim()) {
    blocks.push("", "【历史情绪走势（仅截至昨日，严禁把昨日股票/板数/题材套用到今日）】", result.marketContext.trim());
  }

  return blocks.join("\n");
}
