#!/usr/bin/env bun
import { copyFileSync, existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { Command } from "commander";
import pc from "picocolors";
import { getLoginStatus } from "tgb-cli/src/api/auth.ts";
import { getUserProfile } from "tgb-cli/src/api/user.ts";
import { hasCookie } from "tgb-cli/src/config.ts";
import { createLlmPool, type LlmPoolClient } from "./ai/pool.ts";
import { pruneOldNoteFiles } from "./archive/markdown.ts";
import {
  getTodayDateString,
  isPeakHour,
  loadAppConfig,
  loadBloggers,
  nextPollDelayMs,
  reloadDotEnv,
  type AppConfig,
  type LlmNodeConfig,
  type LlmPoolConfig,
} from "./config.ts";
import { TrackerDB, type PruneResult } from "./db.ts";
import { loadMarketContext, pruneOldMarketFiles } from "./market/review.ts";
import { createWebhookNotifier } from "./notify/index.ts";
import { generateDailyDigests, runEveningPrediction, runOnce } from "./pipeline.ts";

function formatClock(date: Date = new Date()): string {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(date);
}

function parsePositiveIntOption(val: string, name: string): number {
  const num = Number.parseInt(val, 10);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`${name} 必须是正整数`);
  }
  return num;
}

function getSqliteTotalBytes(dbPath: string): number {
  let total = 0;
  for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (existsSync(p)) {
      total += statSync(p).size;
    }
  }
  return total;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function runRetentionPrune(
  db: TrackerDB,
  config: AppConfig,
  overrideDays?: number,
  forceVacuum = false,
): PruneResult & { deletedNotes: number; deletedMarket: number } {
  const days = overrideDays ?? config.retentionDays;
  const dbRes = db.pruneOldData(days, new Date(), { forceVacuum });
  const deletedNotes = pruneOldNoteFiles(config.paths.notesDir, days);
  const deletedMarket =
    days > 0
      ? pruneOldMarketFiles(config.market.localCacheDir, Math.max(days, config.market.windowDays + 5))
      : 0;
  return { ...dbRes, deletedNotes, deletedMarket };
}

function maskKey(key: string): string {
  if (!key) return pc.red("(未填)");
  if (key.length <= 8) return `${key.slice(0, 2)}***`;
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}

function filterNodesForDisplay(poolConfig: LlmPoolConfig, selector?: string): LlmNodeConfig[] {
  if (!selector?.trim()) return poolConfig.nodes;
  const tokens = selector
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  const matched: LlmNodeConfig[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const exact = poolConfig.nodes.filter((n) => n.id === token);
    const list =
      exact.length > 0
        ? exact
        : poolConfig.nodes.filter(
            (n) =>
              n.tags.some((t) => t.toLowerCase() === token.toLowerCase()) ||
              n.model.toLowerCase().includes(token.toLowerCase()),
          );
    for (const node of list) {
      if (!seen.has(node.id)) {
        seen.add(node.id);
        matched.push(node);
      }
    }
  }
  return matched;
}

function printPoolOverview(poolConfig: LlmPoolConfig, nodes: LlmNodeConfig[]): void {
  const sourceDesc =
    poolConfig.source === "file" ? `号池文件 (${poolConfig.filePath})` : "环境变量单模型兜底 (.env)";
  console.log(pc.bold("=== 大模型号池概览 ==="));
  console.log(`来源: ${sourceDesc}`);
  console.log(
    `策略: ${poolConfig.strategy} | 冷却: ${poolConfig.cooldownSeconds}s | 单节点重试: ${poolConfig.maxRetriesPerNode} 次`,
  );
  if (poolConfig.default.gate?.length || poolConfig.default.viewpoint?.length || poolConfig.default.digest?.length) {
    console.log(
      `任务首选路由: gate=[${(poolConfig.default.gate || []).join(", ")}] | viewpoint=[${(poolConfig.default.viewpoint || []).join(", ")}] | digest=[${(poolConfig.default.digest || []).join(", ")}]`,
    );
  }
  console.log("");

  if (nodes.length === 0) {
    console.log(pc.yellow("未匹配到任何节点。"));
    return;
  }

  for (const n of nodes) {
    const statusBadge = !n.enabled
      ? pc.dim("[禁用]")
      : n.apiKey
        ? pc.green("[就绪]")
        : pc.red("[缺Key]");
    const tags = n.tags.length > 0 ? ` tags=[${n.tags.join(",")}]` : "";
    console.log(
      `${statusBadge} ${pc.bold(n.id)} (${n.name}) | ${n.protocol} | model=${pc.cyan(n.model)} | p=${n.priority} w=${n.weight} | key=${maskKey(n.apiKey)}${tags}`,
    );
  }
}

function createCli(): Command {
  const program = new Command();
  program
    .name("tgb-tracker")
    .description("淘股吧博主观点实时跟踪、AI 结构化提炼与 Webhook 推送工具")
    .version("0.2.0");

  program
    .command("init")
    .description("初始化本地配置文件 (.env、bloggers.json 和 llm-pool.json)")
    .action(() => {
      const pairs: Array<[string, string]> = [
        [".env.example", ".env"],
        ["bloggers.example.json", "bloggers.json"],
        ["llm-pool.example.json", "llm-pool.json"],
      ];
      for (const [src, dst] of pairs) {
        const srcPath = resolve(src);
        const dstPath = resolve(dst);
        if (existsSync(dstPath)) {
          console.log(pc.yellow("已存在，跳过: ") + dst);
        } else if (!existsSync(srcPath)) {
          console.log(pc.red("缺少模板文件: ") + src);
        } else {
          copyFileSync(srcPath, dstPath);
          console.log(pc.green("✓ 已生成: ") + dst);
        }
      }
      console.log("");
      console.log("下一步：");
      console.log("  1. 编辑 bloggers.json 填入要跟踪的博主 ID 或主页链接");
      console.log("  2. 编辑 llm-pool.json（多模型号池，支持在 .env 中放密钥）和 Webhook 配置");
      console.log("  3. 运行 bun run doctor 或 bun run models -- --test 检查连通性");
    });

  program
    .command("models")
    .description("查看大模型号池节点列表，并可选测试每个节点的连通性与延迟")
    .option("--llm-pool <path>", "指定 llm-pool.json 路径")
    .option("--llm <selector>", "仅过滤指定的节点 ID、标签或模型名")
    .option("--test", "依次测试匹配且启用的节点连通性")
    .action(async (opts: { llmPool?: string; llm?: string; test?: boolean }) => {
      const config = loadAppConfig({ llmPoolFile: opts.llmPool });
      const nodes = filterNodesForDisplay(config.llmPool, opts.llm);
      printPoolOverview(config.llmPool, nodes);

      if (!opts.test) return;

      console.log("");
      console.log(pc.bold("开始探测节点连通性…"));
      const pool = createLlmPool(config.llmPool);
      let anyFail = false;

      for (const node of nodes) {
        if (!node.enabled || !node.apiKey) {
          console.log(pc.dim(`- ${node.id}: 跳过 (${!node.enabled ? "已禁用" : "未配置 apiKey"})`));
          continue;
        }
        const res = await pool.testNode(node.id);
        if (res.ok) {
          console.log(
            pc.green(`✓ ${node.id} (${node.model}): ${res.latencyMs}ms | 回复: ${res.reply || "OK"}`),
          );
        } else {
          anyFail = true;
          console.log(pc.red(`✗ ${node.id} (${node.model}): ${res.error}`));
        }
      }

      if (anyFail) process.exitCode = 1;
    });

  program
    .command("market")
    .description("查看喂给 AI 的近几日客观 A 股情绪周期表与最新节点梯队数据")
    .option("--no-fetch", "仅读取本地与 MARKET_HISTORY_DIR 缓存，不联网拉取最新收盘日")
    .action(async (opts: { fetch?: boolean }) => {
      const config = loadAppConfig();
      const res = await loadMarketContext(config.market, {
        fetchOverride: opts.fetch === false ? false : undefined,
      });
      if (res.warning) {
        console.log(pc.yellow(`! ${res.warning}`));
      }
      if (!res.text) {
        console.log(pc.yellow("暂无可用盘面行情数据。"));
        return;
      }
      console.log(pc.dim(`已加载 ${res.daysCount} 个交易日缓存，最新日期: ${res.latestDate}`));
      console.log("");
      console.log(res.text);
    });

  program
    .command("doctor")
    .description("自检淘股吧连通性、Cookie 登录态、博主配置、大模型号池与 Webhook")
    .option("--bloggers <path>", "指定 bloggers.json 路径")
    .option("--blogger <idOrUrl>", "临时检查单个博主 ID 或主页 URL")
    .option("--llm-pool <path>", "指定 llm-pool.json 路径")
    .option("--llm <selector>", "仅测试号池中匹配的模型节点")
    .option("--skip-llm", "跳过大模型连通性测试")
    .action(
      async (opts: {
        bloggers?: string;
        blogger?: string;
        llmPool?: string;
        llm?: string;
        skipLlm?: boolean;
      }) => {
        const config = loadAppConfig({ bloggersFile: opts.bloggers, llmPoolFile: opts.llmPool });
        console.log(pc.bold("=== tgb-tracker 环境自检 ==="));

        // 1. 淘股吧登录态
        if (hasCookie()) {
          const login = await getLoginStatus();
          if (login.loggedIn) {
            console.log(pc.green(`✓ 淘股吧 Cookie 有效: ${login.userName || "已登录"} (ID: ${login.userId || "?"})`));
          } else {
            console.log(pc.red("✗ 淘股吧 Cookie 已配置但校验失败（可能已过期）"));
          }
        } else {
          console.log(pc.yellow("! 未配置 TGB_COOKIE（公开主帖和首页跟帖可抓，跨帖回复与只看楼主完整翻页需登录）"));
        }

        // 2. 博主配置校验
        try {
          const bloggers = loadBloggers(config.paths.bloggersFile, opts.blogger);
          for (const b of bloggers) {
            try {
              const p = await getUserProfile(b.id);
              const pbNote = b.playbookFile
                ? existsSync(b.playbookFile)
                  ? ` | 战法画像: ${b.playbookFile}`
                  : pc.yellow(` | 战法画像缺失: ${b.playbookFile}`)
                : "";
              console.log(pc.green(`✓ 博主有效: ${b.alias || p.userName} (${p.userName}, ID: ${p.userId})`) + pbNote);
            } catch (err) {
              console.log(pc.red(`✗ 博主 ${b.id} 获取失败: ${err instanceof Error ? err.message : String(err)}`));
            }
          }
        } catch (err) {
          console.log(pc.red(`✗ 加载博主配置失败: ${err instanceof Error ? err.message : String(err)}`));
        }

        // 2.5 客观盘面数据校验
        if (!config.market.enabled) {
          console.log(pc.dim("- 客观盘面上下文已关闭 (MARKET_CONTEXT_ENABLED=false)"));
        } else {
          const m = await loadMarketContext(config.market, { fetchOverride: false });
          console.log(
            pc.green(
              `✓ 盘面数据: 已缓存 ${m.daysCount} 个交易日${m.latestDate ? ` (最新 ${m.latestDate})` : ""}${config.market.historyDir ? ` | 外部目录: ${config.market.historyDir}` : ""}`,
            ),
          );
        }

        // 3. 大模型号池自检
        const poolSource =
          config.llmPool.source === "file"
            ? `llm-pool.json (${config.llmPool.filePath})`
            : ".env 单模型回退";
        console.log(
          pc.dim(
            `号池来源: ${poolSource} | 策略: ${config.llmPool.strategy} | 节点数: ${config.llmPool.nodes.length}`,
          ),
        );

        const pool = createLlmPool(config.llmPool);
        if (opts.skipLlm) {
          console.log(pc.dim("- 已跳过大模型连通性测试 (--skip-llm)"));
        } else if (!pool.hasAvailableNodes()) {
          console.log(pc.yellow("! 号池中暂无可用节点（请检查 apiKey；测试采集与推送可先加 --mock-ai）"));
        } else {
          const targetNodes = filterNodesForDisplay(config.llmPool, opts.llm).filter(
            (n) => n.enabled && Boolean(n.apiKey),
          );
          if (targetNodes.length === 0) {
            console.log(pc.red(`✗ 未找到匹配 "${opts.llm}" 的启用节点`));
          } else {
            for (const node of targetNodes) {
              const res = await pool.testNode(node.id);
              if (res.ok) {
                console.log(
                  pc.green(
                    `✓ 节点 [${node.id}] (${node.protocol}/${node.model}) 可用: ${res.latencyMs}ms`,
                  ),
                );
              } else {
                console.log(
                  pc.red(`✗ 节点 [${node.id}] (${node.protocol}/${node.model}) 失败: ${res.error}`),
                );
              }
            }
          }
        }

        // 4. Webhook 通道
        const notifier = createWebhookNotifier(config.webhooks);
        const channels = notifier.configuredChannels();
        if (channels.length > 0) {
          console.log(pc.green(`✓ 已配置推送通道: ${channels.join(", ")}（可运行 bun run test-push 验证）`));
        } else {
          console.log(pc.yellow("! 未配置任何 Webhook，将仅保存本地 SQLite 与 Markdown"));
        }

        console.log(pc.dim(`数据目录: ${config.paths.dataDir}`));
      },
    );

  program
    .command("once")
    .description("执行单次采集、AI 总结、本地归档与 Webhook 推送")
    .option("--seed", "仅记录当前已存在内容为基线，不调用 AI 也不推送")
    .option("--seed-first", "若本地数据库为空，首次运行自动执行 --seed 建立基线")
    .option("--latest <n>", "仅对每个博主最新 N 条未处理内容执行 AI 总结并推送（其余标为已读）")
    .option("--blogger <idOrUrl>", "临时指定单个博主 ID 或主页 URL（无需修改 bloggers.json）")
    .option("--bloggers <path>", "指定 bloggers.json 路径")
    .option("--llm-pool <path>", "指定 llm-pool.json 路径")
    .option("--llm <selector>", "手动指定使用的模型节点（ID / 标签 / 模型名，支持逗号分隔）")
    .option("--mock-ai", "使用离线 Mock 分析代替真实大模型请求")
    .option("--no-push", "仅入库并写本地 Markdown，不发送 Webhook")
    .action(
      async (opts: {
        seed?: boolean;
        seedFirst?: boolean;
        latest?: string;
        blogger?: string;
        bloggers?: string;
        llmPool?: string;
        llm?: string;
        mockAi?: boolean;
        push?: boolean;
      }) => {
        const config = loadAppConfig({ bloggersFile: opts.bloggers, llmPoolFile: opts.llmPool });
        const bloggers = loadBloggers(config.paths.bloggersFile, opts.blogger);
        const latest = opts.latest ? parsePositiveIntOption(opts.latest, "--latest") : undefined;
        const db = new TrackerDB(config.paths.dbPath);

        try {
          const autoSeed = Boolean(opts.seedFirst) && db.countSeenItems() === 0;
          if (autoSeed) {
            console.log(pc.cyan("检测到首次空库，自动执行 --seed 建立基线…"));
          }
          const result = await runOnce(
            { config, bloggers, db },
            {
              seed: Boolean(opts.seed) || autoSeed,
              latest,
              mockAi: Boolean(opts.mockAi),
              noPush: opts.push === false,
              llmSelector: opts.llm,
            },
          );
          console.log("");
          console.log(
            pc.bold(
              `本次完成：抓取 ${result.totalFetched} 条 | 分析 ${result.totalProcessed} 条（噪音过滤 ${result.totalNoise} 条）| 推送 ${result.totalPushed} 条`,
            ),
          );
          for (const b of result.bloggers) {
            if (b.archivedFiles.length > 0) {
              console.log(pc.dim(`  [${b.bloggerName}] 归档文件: ${b.archivedFiles.join(", ")}`));
            }
          }
          if (config.retentionDays > 0) {
            const p = runRetentionPrune(db, config);
            const totalDeleted =
              p.deletedViewpoints +
              p.deletedSeenItems +
              p.deletedLlmUsage +
              p.deletedAlerts +
              p.deletedNotes +
              p.deletedMarket;
            if (totalDeleted > 0) {
              console.log(
                pc.dim(
                  `  [数据保留 ${config.retentionDays} 天] 已清理过期记录: 观点 ${p.deletedViewpoints} | 已读 ${p.deletedSeenItems} | 用量 ${p.deletedLlmUsage} | 笔记 ${p.deletedNotes}`,
                ),
              );
            }
          }
        } finally {
          db.close();
        }
      },
    );

  program
    .command("watch")
    .description("持续轮询监控博主观点（支持盘中/晚间高峰自适应间隔与号池故障切换）")
    .option("--interval <seconds>", "固定轮询间隔秒数（覆盖自动峰谷调度）")
    .option("--seed-first", "若本地数据库为空，首次运行自动执行 --seed 建立基线")
    .option("--blogger <idOrUrl>", "临时指定单个博主 ID 或主页 URL")
    .option("--bloggers <path>", "指定 bloggers.json 路径")
    .option("--llm-pool <path>", "指定 llm-pool.json 路径")
    .option("--llm <selector>", "手动指定使用的模型节点（ID / 标签 / 模型名，支持逗号分隔）")
    .option("--mock-ai", "使用离线 Mock 分析代替真实大模型请求")
    .option("--no-push", "不发送 Webhook 推送")
    .action(
      async (opts: {
        interval?: string;
        seedFirst?: boolean;
        blogger?: string;
        bloggers?: string;
        llmPool?: string;
        llm?: string;
        mockAi?: boolean;
        push?: boolean;
      }) => {
        const initialConfig = loadAppConfig({ bloggersFile: opts.bloggers, llmPoolFile: opts.llmPool });
        const overrideSeconds = opts.interval ? parsePositiveIntOption(opts.interval, "--interval") : undefined;
        const db = new TrackerDB(initialConfig.paths.dbPath);

        let lastPoolSignature = "";
        let persistentPool: LlmPoolClient | null = null;
        let waitingForConfig = false;
        let lastPruneAtMs = 0;

        let stopping = false;
        let sleepTimer: ReturnType<typeof setTimeout> | null = null;
        let resolveSleep: (() => void) | null = null;

        const interruptibleSleep = (ms: number): Promise<void> =>
          new Promise<void>((resolve) => {
            resolveSleep = resolve;
            sleepTimer = setTimeout(() => {
              sleepTimer = null;
              resolveSleep = null;
              resolve();
            }, ms);
          });

        const handleStop = () => {
          if (stopping) return;
          stopping = true;
          console.log(pc.yellow("\n收到退出信号，等待当前轮次完成后安全退出…"));
          if (sleepTimer) clearTimeout(sleepTimer);
          if (resolveSleep) resolveSleep();
        };

        process.on("SIGINT", handleStop);
        process.on("SIGTERM", handleStop);

        try {
          console.log(pc.bold("tgb-tracker watch 已启动（支持 .env / bloggers.json / llm-pool.json 热更新，按 Ctrl+C 停止）"));

          while (!stopping) {
            let nextDelayMs = 15_000;
            try {
              reloadDotEnv();
              const config = loadAppConfig({ bloggersFile: opts.bloggers, llmPoolFile: opts.llmPool });
              const bloggers = loadBloggers(config.paths.bloggersFile, opts.blogger);

              if (!opts.mockAi) {
                const sig = JSON.stringify(config.llmPool);
                if (sig !== lastPoolSignature || !persistentPool) {
                  lastPoolSignature = sig;
                  persistentPool = createLlmPool(config.llmPool, {
                    onFailover: (msg) => console.warn(pc.yellow(msg)),
                    onUsage: (entry) => db.recordLlmUsage(entry),
                  });
                }
              } else {
                persistentPool = null;
              }

              if (!opts.mockAi && (!persistentPool || !persistentPool.hasAvailableNodes())) {
                if (!waitingForConfig) {
                  waitingForConfig = true;
                  console.log(
                    pc.yellow(
                      `[${formatClock()}] 等待配置大模型 API Key（请编辑 .env 或 llm-pool.json），保存后 15 秒内自动生效…`,
                    ),
                  );
                }
                if (!stopping) await interruptibleSleep(15_000);
                continue;
              }

              if (waitingForConfig) {
                waitingForConfig = false;
                console.log(
                  pc.green(`[${formatClock()}] 检测到有效模型配置，开始监控 ${bloggers.length} 位博主！`),
                );
              }

              const shouldSeedNow = Boolean(opts.seedFirst) && db.countSeenItems() === 0;
              if (shouldSeedNow) {
                console.log(pc.cyan(`[${formatClock()}] 检测到首次空库，自动执行 --seed 建立基线…`));
              }

              const res = await runOnce(
                {
                  config,
                  bloggers,
                  db,
                  llmClient: shouldSeedNow ? null : persistentPool,
                },
                {
                  seed: shouldSeedNow,
                  mockAi: Boolean(opts.mockAi),
                  noPush: opts.push === false,
                  llmSelector: opts.llm,
                },
              );
              console.log(
                pc.dim(
                  `[${formatClock()}] 本轮完成：抓取 ${res.totalFetched} | major ${res.totalMajor} | delta ${res.totalDelta} | 去重 ${res.totalRepeat} | 过滤 ${res.totalNoise} | 推送 ${res.totalPushed}`,
                ),
              );

              if (config.retentionDays > 0 && Date.now() - lastPruneAtMs >= 60 * 60 * 1000) {
                const p = runRetentionPrune(db, config);
                lastPruneAtMs = Date.now();
                const prunedTotal =
                  p.deletedViewpoints +
                  p.deletedSeenItems +
                  p.deletedLlmUsage +
                  p.deletedAlerts +
                  p.deletedPredictions +
                  p.deletedNotes;
                if (prunedTotal > 0) {
                  console.log(
                    pc.dim(
                      `[${formatClock()}] 自动清理>${config.retentionDays}天数据: 观点 ${p.deletedViewpoints} | 已读 ${p.deletedSeenItems} | 预测 ${p.deletedPredictions} | 用量 ${p.deletedLlmUsage} | 笔记 ${p.deletedNotes}`,
                    ),
                  );
                }
              }

              nextDelayMs = nextPollDelayMs(config.polling, overrideSeconds);
              const modeLabel = overrideSeconds
                ? "固定间隔"
                : isPeakHour()
                  ? "高峰时段"
                  : "非高峰时段";
              console.log(pc.dim(`[${formatClock()}] ${modeLabel}，${Math.round(nextDelayMs / 1000)} 秒后进行下次检查`));
            } catch (err) {
              console.error(
                pc.red(`[${formatClock()}] 本轮配置加载或执行异常（15 秒后重试）: ${err instanceof Error ? err.message : String(err)}`),
              );
              nextDelayMs = 15_000;
            }

            if (stopping) break;
            await interruptibleSleep(nextDelayMs);
          }
        } finally {
          process.off("SIGINT", handleStop);
          process.off("SIGTERM", handleStop);
          db.close();
        }
      },
    );

  program
    .command("digest")
    .description("将指定日期或早盘回看窗口内的已沉淀观点生成《早盘执行策略单》")
    .option("--date <YYYY-MM-DD>", "指定日期（默认今天；配合 --morning 可不传）")
    .option("--morning", "早盘模式：汇总过去24小时（周一为64小时）观点生成《今日早盘执行策略》")
    .option("--since-hours <hours>", "自定义回看小时数")
    .option("--blogger <id>", "只生成指定博主 ID 的日度简报")
    .option("--llm-pool <path>", "指定 llm-pool.json 路径")
    .option("--llm <selector>", "手动指定使用的模型节点（ID / 标签 / 模型名）")
    .option("--mock-ai", "使用离线汇总代替大模型生成")
    .option("--push", "生成后同步推送到已配置的 Webhook")
    .action(
      async (opts: {
        date?: string;
        morning?: boolean;
        sinceHours?: string;
        blogger?: string;
        llmPool?: string;
        llm?: string;
        mockAi?: boolean;
        push?: boolean;
      }) => {
        const config = loadAppConfig({ llmPoolFile: opts.llmPool });
        const dateStr = opts.date || getTodayDateString();
        const sinceHours = opts.sinceHours
          ? parsePositiveIntOption(opts.sinceHours, "--since-hours")
          : undefined;
        const db = new TrackerDB(config.paths.dbPath);

        try {
          const results = await generateDailyDigests(
            { config, db },
            {
              dateStr,
              bloggerId: opts.blogger,
              morning: Boolean(opts.morning),
              sinceHours,
              mockAi: Boolean(opts.mockAi),
              push: Boolean(opts.push),
              llmSelector: opts.llm,
              onFailover: (msg) => console.warn(pc.yellow(msg)),
            },
          );
          if (results.length === 0) {
            console.log(
              pc.yellow(
                opts.morning || sinceHours
                  ? `最近回看窗口内暂无有效观点记录 (${dateStr})。`
                  : `日期 ${dateStr} 暂无有效观点记录。`,
              ),
            );
            return;
          }
          for (const r of results) {
            console.log(
              pc.green(`✓ [${r.bloggerName}] 已生成 ${r.dateStr} 早盘策略（${r.count} 条观点）-> ${r.filePath}`) +
                (r.pushed ? " [已推送]" : ""),
            );
          }
        } finally {
          db.close();
        }
      },
    );

  program
    .command("predict")
    .description("盘后独立拉取收盘数据与K线硬规则筛股，生成次日客观预测与目标池")
    .option("--date <YYYY-MM-DD>", "指定目标交易日（默认今天）")
    .option("--llm-pool <path>", "指定 llm-pool.json 路径")
    .option("--llm <selector>", "手动指定使用的模型节点（ID / 标签 / 模型名）")
    .option("--mock-ai", "使用离线模板代替大模型生成")
    .option("--push", "生成后同步推送到已配置的 Webhook")
    .action(
      async (opts: {
        date?: string;
        llmPool?: string;
        llm?: string;
        mockAi?: boolean;
        push?: boolean;
      }) => {
        const config = loadAppConfig({ llmPoolFile: opts.llmPool });
        const db = new TrackerDB(config.paths.dbPath);

        try {
          const res = await runEveningPrediction(
            { config, db },
            {
              dateStr: opts.date,
              mockAi: Boolean(opts.mockAi),
              push: Boolean(opts.push),
              llmSelector: opts.llm,
              onFailover: (msg) => console.warn(pc.yellow(msg)),
            },
          );
          if (!res.isTradingDay) {
            console.log(pc.yellow(`跳过预测：${res.skippedReason || `${res.dateStr} 非交易日`}`));
            return;
          }
          if (config.retentionDays > 0) {
            runRetentionPrune(db, config);
          }
          console.log(
            pc.green(
              `✓ 已生成 ${res.dateStr} 盘后客观预测（通过 ${res.passedCount} 只 / 剔除 ${res.rejectedCount} 只）-> ${res.filePath}`,
            ) + (res.pushed ? " [已推送]" : ""),
          );
        } finally {
          db.close();
        }
      },
    );

  program
    .command("test-push")
    .description("发送一条测试观点卡片到所有已配置的 Webhook，验证推送配置")
    .action(async () => {
      const config = loadAppConfig();
      const notifier = createWebhookNotifier(config.webhooks);
      if (!notifier.hasChannels()) {
        console.log(pc.red("✗ 未配置任何 Webhook（请在 .env 设置 FEISHU_WEBHOOK_URL / DINGTALK_WEBHOOK_URL / WECOM_WEBHOOK_URL）"));
        process.exitCode = 1;
        return;
      }

      const results = await notifier.send({
        type: "viewpoint",
        viewpoint: {
          bloggerName: "测试博主",
          bloggerId: "252069",
          kind: "author_reply",
          topicTitle: "测试主帖：AI 算力与低空经济轮动观察",
          publishedAt: formatClock(),
          url: "https://www.tgb.cn/blog/252069",
          summary: "【测试消息】核心前排分歧后承接有力，若午后不破分时均线可继续观察。",
          mentionedStocks: ["示例股份"],
          sectors: ["AI算力", "低空经济"],
          stance: "看多",
          logic: "板块成交额维持高位且前排回封坚决，属于良性分歧。",
          actionTrigger: "午后分时均线有效承接",
          cycleStage: "主升中继 · 良性分歧观察窗",
          patternMatch: "核心标的绕异动低吸（D吸）",
          decisionPrediction: "A情景：若午后板块回流且均线承接有力，低吸试错；B情景：若破位转弱，放弃开仓观望。",
          consistencyCheck: "与前日“分歧承接测试”预判一致，未偏离体系。",
          sentimentVerification: "9:25 观察 3 只锚定标中至少 2 只红盘或小幅低开承接，且跌停不扩大",
          auctionAnchors: [
            {
              stock: "示例龙头",
              role: "板块第一高度阵眼",
              beatExpectation: "竞价高开 +2%~+5% 且量比放大",
              missExpectation: "低开超 -3% 或大幅缩量走弱",
            },
          ],
          stockStrategies: [
            {
              stock: "示例股份",
              sector: "AI算力",
              role: "绕异动趋势核心",
              exceedRule: "9:25 平开或小幅高开，开盘 5 分钟站稳均价线",
              buyPlan: "分时回踩均价线不破低吸 1~2 成仓",
              abortOrExit: "有效跌破分时均线或板块集体转弱则放弃/止损",
            },
          ],
          executionPlaybook: {
            goPlan: "锚定标正向占优时，围绕示例股份等趋势核心低吸，总仓位 <= 3 成",
            stopPlan: "核心阵眼核按钮低开则管住手空仓",
            forbidden: "严禁追高缩量一字强上强标的",
          },
          reviewActions: [
            {
              stock: "旧周期高位股",
              action: "冲高兑现",
              detail: "早盘分歧冲高时主动减仓锁定利润，回避尾盘回落",
              lessonOrStatus: "已清仓，不恋战",
            },
          ],
          rawContent: "前排分歧承接挺好，下午看均线承接，破了就兑现。",
        },
      });

      let hasFailure = false;
      for (const r of results) {
        if (r.ok) {
          console.log(pc.green(`✓ ${r.channel} 推送成功`));
        } else {
          hasFailure = true;
          console.log(pc.red(`✗ ${r.channel} 推送失败: ${r.error}`));
        }
      }
      if (hasFailure) process.exitCode = 1;
    });

  program
    .command("stats")
    .description("查看大模型 Token 消耗统计（按 gate/viewpoint/digest 分任务）与信号分级分布")
    .option("--date <YYYY-MM-DD>", "按日期筛选（默认统计全量；传 today 表示今日）")
    .action((opts: { date?: string }) => {
      const config = loadAppConfig();
      const dateFilter = opts.date === "today" ? getTodayDateString() : opts.date;
      const db = new TrackerDB(config.paths.dbPath);

      try {
        const stats = db.getUsageStats(dateFilter);
        console.log(pc.bold(`=== tgb-tracker 成本与信号统计${dateFilter ? ` (${dateFilter})` : " (全量)"} ===`));
        console.log(
          `信号分布: major=${stats.signals.major} | delta=${stats.signals.delta} | repeat去重=${stats.signals.repeat} | noise水贴=${stats.signals.noise} | 实际推送=${stats.pushedCount}`,
        );
        console.log("");

        if (stats.byTaskAndModel.length === 0) {
          console.log(pc.dim("暂无大模型调用记录（开始分析新发言后将自动累计 Token 消耗）。"));
          return;
        }

        let grandTotalTokens = 0;
        let grandCalls = 0;
        for (const r of stats.byTaskAndModel) {
          grandTotalTokens += r.totalTokens;
          grandCalls += r.calls;
          console.log(
            `- [${pc.cyan(r.task)}] ${r.nodeId} (${r.model}): 调用 ${r.calls} 次 | 输入 ${r.promptTokens} + 输出 ${r.completionTokens} = ${pc.bold(String(r.totalTokens))} tokens | 平均耗时 ${r.avgLatencyMs}ms`,
          );
        }
        console.log("");
        console.log(pc.bold(`合计: ${grandCalls} 次调用，总计 ${grandTotalTokens} tokens`));
      } finally {
        db.close();
      }
    });

  program
    .command("prune")
    .description("清理超过保留天数的 SQLite 记录与 Markdown 笔记，并压缩数据库文件")
    .option("--days <n>", "保留天数（默认读取 DATA_RETENTION_DAYS，通常为 3）")
    .action((opts: { days?: string }) => {
      const config = loadAppConfig();
      const days = opts.days ? parsePositiveIntOption(opts.days, "--days") : config.retentionDays;
      const beforeBytes = getSqliteTotalBytes(config.paths.dbPath);
      const db = new TrackerDB(config.paths.dbPath);
      let res: ReturnType<typeof runRetentionPrune>;
      try {
        res = runRetentionPrune(db, config, days, true);
      } finally {
        db.close();
      }
      const afterBytes = getSqliteTotalBytes(config.paths.dbPath);
      console.log(pc.bold(`=== 数据清理完成（仅保留最近 ${days} 天，截止 ${res.cutoffBeijing}）===`));
      console.log(
        `删除记录: 观点 ${res.deletedViewpoints} | 已读 ${res.deletedSeenItems} | 预测 ${res.deletedPredictions} | Token用量 ${res.deletedLlmUsage} | 告警 ${res.deletedAlerts} | 笔记文件 ${res.deletedNotes} | 盘面缓存 ${res.deletedMarket}`,
      );
      console.log(
        `SQLite 占用（含 WAL）: ${formatBytes(beforeBytes)} -> ${pc.green(formatBytes(afterBytes))}${res.vacuumed ? " (已 VACUUM 压缩)" : ""}`,
      );
    });

  return program;
}

const program = createCli();
program.parseAsync(process.argv).catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(pc.red("✗ ") + msg);
  process.exitCode = 1;
});
