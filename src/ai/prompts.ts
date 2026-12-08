import type { CollectedItem } from "../collector/tgb.ts";
import type { StoredPrediction, StoredViewpoint } from "../db.ts";
import type { ChatMessage } from "./client.ts";

const KIND_LABELS = {
  post: "复盘/观点主帖",
  author_reply: "楼主续楼跟帖",
  cross_reply: "跨帖回复评论",
} as const;

export interface AnalysisPromptContext {
  playbook?: string;
  recentHistory?: StoredViewpoint[];
  marketContext?: string;
}

/**
 * Stage 1 轻量门控分类 Prompt（不喂长篇战法与大盘表，仅用最少 Token 判定信息增量级别）。
 */
export function buildGateMessages(
  item: CollectedItem,
  recentHistory: StoredViewpoint[],
): ChatMessage[] {
  const system = `你是A股论坛观点门控分类器，负责判断博主一条新回复是否有增量交易信息，避免重复推送。
严格输出合法 JSON：{"level":"major|delta|repeat|noise","reason":"15字以内说明","target_stock":"具体股票名或空字符串"}

分类标准（从严把关）：
- "noise": 纯礼貌致谢、打卡、闲聊、情绪感叹，无任何市场/板块/个股交易含义。
- "repeat": 仅重复已有大原则或早盘计划（例如“价不到不买”“看主帖”“按计划执行”“不追高”），没有点出新股票、没有新价位、没有观点反转。
- "delta": 针对具体某只/几只股票或某个具体板块给出明确新表态、价位、买入/避坑/观察条件（含回答粉丝提问中涉及的具体股票，例如“看”“不去不碰”“等均线”且引用内容里有明确股票名）。
- "major": 完整的《早盘操作计划》、收盘全面复盘总结、或盘中重大态度反转/全线提示风险纠偏（如突然提示全线减仓、核按钮退潮）。`;

  const historyLines =
    recentHistory.length > 0
      ? recentHistory
          .map((h, i) => {
            const stocks = h.mentionedStocks.length > 0 ? h.mentionedStocks.join("、") : "无";
            return `${i + 1}. [${h.publishedAt || "-"}] (${h.stance}) 标的:${stocks} | ${h.summary}`;
          })
          .join("\n")
      : "(暂无近期记录)";

  const user = `【博主近期已沉淀观点】
${historyLines}

【本次新发言】
所属主帖：《${item.topicTitle}》
上下文/引用提问：
${item.context}

博主回复正文：
${item.content || "(纯图片)"}`;

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

/**
 * Stage 2-Delta 轻量单票答疑快讯 Prompt（只聚焦被提及的具体标的与操作条件，不重复生成 9:25 大盘锚定表）。
 */
export function buildDeltaMessages(
  item: CollectedItem,
  promptContext: AnalysisPromptContext = {},
): ChatMessage[] {
  const playbookPart = promptContext.playbook?.trim()
    ? `\n\n【博主战法要点参考】\n${promptContext.playbook.trim().slice(0, 1200)}`
    : "";

  const system = `你是A股短线实战策略助手。当前是博主的**单票/局部答疑跟帖**（非全市场主帖），请紧扣博主原话与被引用粉丝提问，提炼精简、可执行的单票操作快讯。
**时态严格区分（铁律）**：
- 若原话回顾的是**今日或盘中已执行的买卖/止损/持股动作或交易总结**，放入 \`review_actions\`（复盘操作）；
- 若原话给出的是**次日可观察、待低吸/打板/避坑的操作计划**，放入 \`stock_strategies\`（次日预案）；若两者都有则分别填入各自数组，切勿混淆已清仓复盘与次日预案。
严禁编造未出现的股票名；不需编造全市场 9:25 锚定表（auction_anchors 留空 [] 即可，除非原话明确点出大盘竞价锚）。${playbookPart}

严格输出合法 JSON：
{
  "is_noise": false,
  "summary": "一句话操盘结论（20~50字，必须点出具体股票/板块与明确动作）",
  "mentioned_stocks": ["股票名"],
  "sectors": ["板块"],
  "stance": "看多 | 看空 | 观望 | 纠偏 | 中性",
  "logic": "1~2句说明原因",
  "action_trigger": "关键触发或避坑条件",
  "cycle_stage": "简短周期标注（无则留空）",
  "pattern_match": "命中博主哪条战法（如：绕异动D吸 / 严禁排缩量一字）",
  "review_actions": [
    {
      "stock": "具体股票名或板块",
      "action": "今日已执行动作（如：低吸买入 / 冲高兑现 / 止损清仓 / 持仓格局 / 盘中做T）",
      "detail": "具体买卖位置与盘中原因回顾",
      "lesson_or_status": "当前状态或反思（如：已清仓 / 留仓待次日处理）"
    }
  ],
  "sentiment_verification": "",
  "auction_anchors": [],
  "stock_strategies": [
    {
      "stock": "次日拟观察/操作的股票名",
      "sector": "板块",
      "role": "角色或形态",
      "exceed_rule": "怎么算超预期/可做（没有则填按原话条件）",
      "buy_plan": "次日具体买点/观察方式或明确不参与",
      "abort_or_exit": "放弃/止损/兑现条件"
    }
  ],
  "execution_playbook": {
    "go_plan": "",
    "stop_plan": "",
    "forbidden": ""
  },
  "decision_prediction": "",
  "consistency_check": "与近期观点是否一致（1句）"
}`;

  const historyNote =
    promptContext.recentHistory && promptContext.recentHistory.length > 0
      ? `【近期已发要点】\n${promptContext.recentHistory
          .slice(-3)
          .map((h) => `- ${h.summary} (${h.mentionedStocks.join("、") || "无"})`)
          .join("\n")}\n\n`
      : "";

  const user = `${historyNote}博主：${item.bloggerName}
发布时间：${item.publishedAt || "未知"}
所属主帖：《${item.topicTitle}》
上下文/引用提问：
${item.context}

博主本次回复：
${item.content || "(纯图片)"}`;

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

export function buildViewpointMessages(
  item: CollectedItem,
  promptContext: AnalysisPromptContext = {},
): ChatMessage[] {
  const playbookSection = promptContext.playbook?.trim()
    ? `\n\n【博主核心交易体系画像】\n${promptContext.playbook.trim()}`
    : "";

  const system = `你是一名A股短线实战策略官。你的唯一目标是：把淘股吧博主（结合他的战法画像、客观盘面数据与近期历史发言）的观点，拆解为**次日盘前与盘中可以直接对照执行的操盘策略单**。

禁止写空泛的投研报告套话，必须落实到**具体股票名称、明确的竞价超预期标准、情绪验证方法与可执行动作**。${playbookSection}

核心规则：
1. 纯礼貌互动（如“谢谢打赏/顶一下/加油/早安/打卡”且无任何个股、板块、情绪观点），设 "is_noise": true。
2. **严格锚定真实标的（严禁编造股票名）**：review_actions、auction_anchors 和 stock_strategies 中出现的股票名称，必须来自博主发言正文、被引用粉丝提问、或附带的客观盘面梯队数据，绝不能凭空臆测！
3. **时态与区块隔离铁律（复盘 vs 次日预案严禁混淆）**：
   - **今日复盘操作（\`review_actions\`）**：只填**今天/盘中已经发生**的实盘交割、低吸、兑现、止损、持仓推演或卖飞/踏空反思；若博主今天空仓未动，可如实填一条 \`stock:"仓位/大局"\`, \`action:"空仓观望"\`。
   - **次日操作预案（\`auction_anchors\` / \`stock_strategies\` / \`execution_playbook\`）**：只填**下一个交易日**待观察验证、准备出手或持仓待处理的目标。**严禁把今天已经清仓卖掉且明日无后续介入计划的复盘标的混进 \`stock_strategies\`**！若整条发言纯属复盘回顾、没有提出任何次日计划，\`stock_strategies\` 与 \`auction_anchors\` 请返回空数组 \`[]\`。
4. 如果是主帖或早盘计划：
   - **auction_anchors**：提取博主点名（或当前周期最核心）的 3~6 只**次日 9:25 竞价情绪锚定标**，写清楚每只“怎么开算超预期”、“怎么开算不及预期”。
   - **stock_strategies**：把博主为次日筛选的 3~6 只**次日可操作或持仓待处理标的**逐一列出，写清楚各自的板块、梯队角色、怎么算超预期、具体买点计划（低吸价位/均线承接/弱转强打板及仓位）与放弃/兑现条件。
5. 如果是短回复（例如回复粉丝问某一只股票）：
   - 结合“被引用内容”定位具体股票，按时态分入 \`review_actions\` 或 \`stock_strategies\`；未涉及情绪锚时 **auction_anchors** 可返回空数组 []。
6. "stance" 只能取："看多"、"看空"、"观望"、"纠偏"、"中性"。
7. 必须严格输出合法 JSON，不要输出任何额外解释文字。

JSON 格式：
{
  "is_noise": false,
  "summary": "一句话核心操盘结论（20~55字，直接说重点方向和节奏）",
  "mentioned_stocks": ["股票名1", "股票名2"],
  "sectors": ["核心题材1", "题材2"],
  "stance": "看多",
  "logic": "核心逻辑（1~2句直击要点）",
  "action_trigger": "最核心的入场/风控触发条件",
  "cycle_stage": "周期定位与当前锚定节点（如：退潮末期弱修复 · 证通电子首阴后 · 待破6进7）",
  "pattern_match": "命中的博主战法（如：绕异动分段趋势水下D吸 / 中位出清前控仓防强上强）",
  "review_actions": [
    {
      "stock": "今日已操作的股票名或板块",
      "action": "已执行动作（如：低吸买入 / 冲高兑现 / 止损清仓 / 持仓格局 / 盘中做T / 空仓观望）",
      "detail": "具体买卖点位、盘中走势与操作理由回顾",
      "lesson_or_status": "当前持仓状态或复盘反思（如：已清仓 / 留半仓待次日处理 / 纠错卖出）"
    }
  ],
  "sentiment_verification": "明天9:25-9:35情绪验证标准：看哪些指标/锚定标达到什么比例算修复可出手，什么信号出现必须空仓",
  "auction_anchors": [
    {
      "stock": "具体股票名",
      "role": "角色（如：高位阵眼/跌停负反馈锚/断板首阴标）",
      "beat_expectation": "怎么开算超预期（尽量量化幅度或封单，如：红盘或-2%以内高承接）",
      "miss_expectation": "怎么开算不及预期（如：低开超-4%或一字跌停压盘）"
    }
  ],
  "stock_strategies": [
    {
      "stock": "次日可操作或持仓待处理股票名",
      "sector": "所属板块",
      "role": "梯队地位（如：绕异动趋势核心 / 3板换手身位 / 2进3节点票）",
      "exceed_rule": "次日怎么算超预期（竞价表现/量能/分时承接标准）",
      "buy_plan": "次日具体买法或持仓处理（如：水下-2%均线承接低吸1-2成 / 9:25超预期高开低吸 / 炸板回封打板）",
      "abort_or_exit": "次日放弃/止损/兑现条件（如：低开不及预期放弃；盘中破均线或炸板不回封兑现）"
    }
  ],
  "execution_playbook": {
    "go_plan": "A情景（情绪验证通过）开仓方向、首选标的与仓位上限",
    "stop_plan": "B情景（情绪不及预期）防守/减仓/空仓执行纪律",
    "forbidden": "今日明确禁区（如点名严禁接力的补跌/高异动风险股、禁止缩量强上强等）"
  },
  "decision_prediction": "一句话概括博主次日最可能动作",
  "consistency_check": "与近期历史观点及客观盘面数据的一致性简评"
}`;

  const sections: string[] = [];

  if (promptContext.marketContext?.trim()) {
    sections.push(`【客观 A 股情绪周期与节点数据】\n${promptContext.marketContext.trim()}`);
  }

  if (promptContext.recentHistory && promptContext.recentHistory.length > 0) {
    const historyLines = promptContext.recentHistory.map((h, i) => {
      const stocks = h.mentionedStocks.length > 0 ? h.mentionedStocks.join("、") : "无";
      const cycle = h.cycleStage ? ` | 周期:${h.cycleStage}` : "";
      const pattern = h.patternMatch ? ` | 模式:${h.patternMatch}` : "";
      return `${i + 1}. [${h.publishedAt || "时间未知"}] (${h.stance}${cycle}${pattern}) 标的:${stocks}\n   摘要: ${h.summary}${h.actionTrigger ? ` | 条件: ${h.actionTrigger}` : ""}`;
    });
    sections.push(`【该博主近期历史观点（按时间正序，用于连续跟踪校验）】\n${historyLines.join("\n")}`);
  }

  const imageNote =
    item.images.length > 0 ? `\n附加图片数量：${item.images.length} 张（若正文极短，核心信息可能在图片中）` : "";

  sections.push(`【本次最新发言】
博主：${item.bloggerName} (ID: ${item.bloggerId})
类型：${KIND_LABELS[item.kind]}
发布时间：${item.publishedAt || "未知"}
所属帖子：《${item.topicTitle}》
上下文背景：
${item.context}

博主本次发言正文：
${item.content || "(纯图片内容)"}${imageNote}`);

  return [
    { role: "system", content: system },
    { role: "user", content: sections.join("\n\n---\n\n") },
  ];
}

export function buildDailyDigestMessages(params: {
  bloggerName: string;
  dateStr: string;
  viewpoints: StoredViewpoint[];
  playbook?: string;
  marketContext?: string;
  morning?: boolean;
  latestPrediction?: StoredPrediction | null;
}): ChatMessage[] {
  const playbookPart = params.playbook?.trim()
    ? `\n\n【博主交易体系画像】\n${params.playbook.trim().slice(0, 1800)}`
    : "";

  const crossCheckLine = params.latestPrediction
    ? `\n5. **🔍 交叉对照验证（客观预测 vs 博主实盘，对照 ${params.latestPrediction.dateStr} 盘后预测）**：对比①「周期判断」一致或分歧；②「共振标的」（客观筛股池与博主点名重合，重点看竞价确认）；③「分歧与盲区」（客观通过但博主未提 / 博主点名但客观池触发市值/股价/老高标剔除，给出今早取舍纪律）。`
    : "";

  const system = params.morning
    ? `你是一名 A 股短线实战策略编辑。现在是**${params.dateStr} 早盘开盘前（约 08:55）**，请结合博主战法体系与客观盘面数据，将他前一晚至今晨的全部发言整理为一份开盘即用的《今日早盘执行策略单》（总篇幅控制在 2400 字以内，确保推送卡片完整展示）。${playbookPart}

输出使用 Markdown，必须严格按【已发生复盘】与【今日早盘操作预案】两大块拆开（拒绝空话，全部落实到具体股票与数字条件）：
1. **🔄 昨日/近期复盘操作与周期校准**（汇总博主前日/昨日已做的买卖/止损/持仓处理、关键反思，并对照客观涨跌停/封板率/连板溢价/首阴节点校验判断）
2. **🎯 今日早盘操作预案 — 9:25 竞价锚定与情绪验证表**（列出 3~6 只关键锚定标、各自超预期/不及预期标准，以及情绪验证通过/否决阈值）
3. **🎯 今日早盘操作预案 — 重点标的一对一执行策略**（逐只列出今日开盘拟操作/持仓待处理标的：板块与地位、怎么算超预期、具体买点与仓位、放弃/止损/兑现条件）
4. **🎯 今日早盘操作预案 — 今日 A/B 操盘纪律与禁区**（可出手方案 vs 必须空仓防守条件 + 明确点名的禁区风险股）${crossCheckLine}
${params.latestPrediction ? "6" : "5"}. **一致性评估与观点时间线**

忠实于原始观点与客观数据，不编造未出现的信息，不给出投资收益承诺。`
    : `你是一名 A 股短线实战策略编辑。请结合博主战法体系与客观盘面数据，将他当天全部分散发言整理为一份可直接对照操盘的《次日早盘执行策略单》。${playbookPart}

输出使用 Markdown，必须严格按【已发生复盘】与【次日操作预案】两大块拆开（拒绝空话，全部落实到具体股票与数字条件）：
1. **🔄 今日复盘操作与周期校准**（汇总博主当天已做的买卖/止损/持仓处理、关键经验反思，并对照客观涨跌停/封板率/连板溢价/首阴节点校验判断）
2. **🎯 次日早盘操作预案 — 9:25 竞价锚定与情绪验证表**（列出 3~6 只关键锚定标、各自超预期/不及预期标准，以及情绪验证通过/否决阈值）
3. **🎯 次日早盘操作预案 — 重点标的一对一执行策略**（逐只列出次日拟操作/待处理标的：板块与地位、怎么算超预期、具体买点与仓位、放弃/止损/兑现条件）
4. **🎯 次日早盘操作预案 — 明日 A/B 操盘纪律与禁区**（可出手方案 vs 必须空仓防守条件 + 明确点名的禁区风险股）${crossCheckLine}
${params.latestPrediction ? "6" : "5"}. **一致性评估与观点时间线**

忠实于原始观点与客观数据，不编造未出现的信息，不给出投资收益承诺。`;

  const lines = params.viewpoints.map((v, idx) => {
    const stocks = v.mentionedStocks.length > 0 ? v.mentionedStocks.join("、") : "无";
    const sectors = v.sectors.length > 0 ? v.sectors.join("、") : "无";
    const reviewText =
      v.reviewActions.length > 0
        ? `\n- 复盘操作：${v.reviewActions.map((r) => `${r.stock}[${r.action}:${r.detail} | ${r.lessonOrStatus}]`).join("；")}`
        : "";
    const anchorsText =
      v.auctionAnchors.length > 0
        ? `\n- 竞价锚：${v.auctionAnchors.map((a) => `${a.stock}(超:${a.beatExpectation}/弱:${a.missExpectation})`).join("；")}`
        : "";
    const stratText =
      v.stockStrategies.length > 0
        ? `\n- 次日标策略：${v.stockStrategies.map((s) => `${s.stock}[${s.exceedRule} -> ${s.buyPlan} | 止损:${s.abortOrExit}]`).join("；")}`
        : "";
    return `${idx + 1}. [${v.publishedAt || "时间未知"}] (${v.stance}) 标的:${stocks} | 板块:${sectors}
- 周期/模式：${v.cycleStage || "-"} ｜ ${v.patternMatch || "-"}
- 摘要：${v.summary}
- 情绪验证：${v.sentimentVerification || "-"}
- 条件：${v.actionTrigger || "无"}${reviewText}${anchorsText}${stratText}
- 原话：${v.rawContent.slice(0, 320)}`;
  });

  const marketBlock = params.marketContext?.trim()
    ? `【客观 A 股情绪与节点数据】\n${params.marketContext.trim()}\n\n---\n\n`
    : "";

  const predictionBlock = params.latestPrediction
    ? (() => {
        const p = params.latestPrediction;
        const passedList = p.candidates
          .filter((c) => c.passed)
          .slice(0, 8)
          .map((c) => `${c.name}(${c.code}) ${c.lbc}板/${c.theme}/流通${c.floatCapYi}亿/换手${c.turnoverPct}%`)
          .join("；");
        const rejectedList = p.candidates
          .filter((c) => !c.passed)
          .slice(0, 5)
          .map((c) => `${c.name}(${c.lbc}板:${c.rejectReasons.join(",")})`)
          .join("；");
        return `【系统昨日独立客观预测记录（${p.dateStr}，供交叉对照验证）】
- 客观周期判定：${p.cycleStage || "-"}
- 客观筛股通过池：${passedList || "无"}
- 客观硬规则剔除样本：${rejectedList || "无"}
- 客观推演正文节选：
${p.markdown.slice(0, 900)}

---

`;
      })()
    : "";

  const user = `${marketBlock}${predictionBlock}博主：${params.bloggerName}
日期：${params.dateStr}
有效观点共 ${params.viewpoints.length} 条：

${lines.join("\n\n")}`;

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

/**
 * 盘后系统独立客观选股与次日预测 Prompt（不依赖博主晚间发文，独立完成量化过滤与竞价剧本推演）。
 */
export function buildPredictionMessages(params: {
  dateStr: string;
  screenerPromptText: string;
  playbook?: string;
  recentViewpoints?: StoredViewpoint[];
}): ChatMessage[] {
  const playbookPart = params.playbook?.trim()
    ? `\n\n必须严格遵循以下战法体系与筛选纪律：\n${params.playbook.trim().slice(0, 1800)}`
    : "";

  const system = `你是一名独立运行的 A 股短线量化复盘与次日选股系统。现在是 ${params.dateStr} 收盘后，博主尚未发布（或无需参考）晚间复盘，你需要仅依据客观收盘数据与战法硬条件，独立给出明日可执行的《客观盘后筛股与次日预测》。${playbookPart}

硬约束：
- **严禁编造数据或推荐被“硬条件剔除”的标的做买入推荐**！只能从【硬条件通过】池中选择主选与备选标的。
- 若连板通过池为空或当日属于高风险冰点/出清期，必须诚实提示降低预期或仅保留 1~2 只换手首板/低吸观察标。
- 总篇幅务必精炼，严格控制在 **2000 字以内**（确保钉钉/企业微信卡片完整展示不截断）。

请严格按以下 Markdown 结构输出：
1. **📊 今日收盘节点与明日情绪推演**（给出节点定性、核心指标、明日预期仓位上限及龙头首阴/断板博弈窗口判断）
2. **🎯 明日 9:25 主选目标池（2~4 只）**（每只列明：代码、连板、题材、流通市值/换手、核心入选逻辑、**明日 9:25 竞价锚定与买点条件**、**核按钮/不及预期放弃线**）
3. **🧩 换手低位 / 1进2 备选（1~2 只）**（如通过池无合适标的则说明空仓观望理由）
4. **🚫 量化排雷禁区点名**（点名 2~4 只市场关注度高但被硬条件剔除的高危股及具体踩雷原因：如>150亿、>30元、近6月>=5板老高标、缩量一字/烂板、偏离预警）
5. **⚖️ 明日早盘 A/B 执行纪律**（A 方案主动出手条件 vs B 方案防守空仓条件）`;

  const refBlock =
    params.recentViewpoints && params.recentViewpoints.length > 0
      ? `\n\n【辅助参考：博主最近 1~2 日持仓/周期背景（仅作参考，不得覆盖今日客观硬条件）】\n${params.recentViewpoints
          .slice(-4)
          .map(
            (v) =>
              `- [${v.publishedAt}] ${v.cycleStage || "-"} | 标的:${v.mentionedStocks.join("、") || "-"} | ${v.summary}`,
          )
          .join("\n")}`
      : "";

  return [
    { role: "system", content: system },
    { role: "user", content: `${params.screenerPromptText}${refBlock}` },
  ];
}
