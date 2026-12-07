# tgb-tracker

淘股吧（[tgb.cn](https://www.tgb.cn/)）博主观点实时跟踪、AI 结构化提炼与 Webhook 推送工具。基于 **TypeScript + Bun** 构建，底层采集直接复用开源项目 [`lisniuse/tgb-cli`](https://github.com/lisniuse/tgb-cli)。

## 核心能力

1. **三路观点采集**
   - **复盘主帖**：博主最新发表的主帖正文。
   - **楼主续楼**：主帖下博主的盘中/盘后跟帖回复（配置 `TGB_COOKIE` 后自动补抓“只看楼主”翻页，避免热帖中被粉丝评论淹没）。
   - **跨帖回复**：博主在他人帖子下的最新发言（需配置 `TGB_COOKIE`），自动附带原帖标题与正文摘要作为上下文。
2. **三协议 AI 结构化提炼与多模型号池**
   - 支持第三方大模型中转站的 **OpenAI Chat Completions (`openai`)**、**OpenAI Responses API (`openai-responses` / `responses`)** 与 **Anthropic/Claude (`anthropic`)** 三种协议，并支持按节点配置自定义请求头 `headers`（如 `x-openai-actor-authorization`）。
   - **多模型号池（`llm-pool.json`）**：支持同时配置多个中转站/模型节点，支持 **优先级 (`priority`) / 轮询 (`round-robin`) / 加权随机 (`random-weighted`)** 三种调度策略、按任务类型（实时观点提炼 `viewpoint` vs 日报复盘 `digest`）路由不同模型、单节点瞬断自动重试、限流/鉴权错误自动熔断冷却并故障切换至备用节点，以及通过 `--llm <节点/标签>` 手动指定模型。
   - 自动过滤“谢谢打赏 / 顶一下 / 加油”等无实质观点水贴，输出结构化 JSON（核心观点、涉及标的、板块、态度、核心逻辑、观察/风控条件）。
   - 内置 `--mock-ai` 离线模式，未填 API Key 前即可先行验证采集、去重与推送格式。
3. **实时推送 + 本地沉淀**
   - **Webhook 实时推送**：支持 **飞书**（交互卡片 + 可选签名校验）、**钉钉**（Markdown + 可选加签）、**企业微信**（Markdown）。
   - **本地双层沉淀**：SQLite（`data/tracker.db`）去重与结构化存储 + Obsidian 兼容的按日 Markdown 流水及《日度观点复盘简报》（`data/notes/`）。
4. **智能潮汐轮询**
   - 交易日盘中（09:15–15:05）及每日晚间复盘高峰（19:00–23:30）高频轮询，其余时段自动降频并附带随机抖动。

---

## 快速开始（本地测试步骤）

### 1. 安装依赖并初始化配置

```bash
bun install
bun run dev init
```

该命令会在当前目录生成 `.env` 和 `bloggers.json`（均已加入 `.gitignore`，不会泄露密钥）。

### 2. 配置跟踪博主（`bloggers.json`）

打开淘股吧博主个人主页，例如 `https://www.tgb.cn/blog/252069`，其中数字 `252069` 即为博主 ID：

```json
[
  {
    "id": "252069",
    "alias": "示例博主",
    "trackPosts": true,
    "trackAuthorReplies": true,
    "trackCrossReplies": true,
    "maxActiveTopics": 5,
    "maxReplyTopics": 5
  }
]
```

### 3. 配置大模型号池（`llm-pool.json`）与环境变量（`.env`）

`bun run dev init` 会同时生成 `llm-pool.json` 和 `.env`：

- **方式 A：多模型号池（推荐，`llm-pool.json`）**
  - 可配置多个不同中转站/协议/模型节点（支持 `openai`、`openai-responses`、`anthropic` 三种协议及每节点自定义 `headers` 请求头）。
  - 支持在 `apiKey` / `baseUrl` 中写 `${RELAY_A_API_KEY}` 引用 `.env` 中的密钥，避免明文堆在 JSON 里。
  - 常用调度字段：
    - `strategy`: `"priority"`（按优先级故障转移）/ `"round-robin"`（轮询均衡）/ `"random-weighted"`（按权重随机）
    - `cooldownSeconds`: 节点限流或报错后的熔断冷却时间（401/403 鉴权错误会进入更长冷却）
    - `maxRetriesPerNode`: 遇到 5xx / 超时 / 空响应时单节点重试次数
    - `default.viewpoint` / `default.digest`: 分别为实时观点提炼和日度复盘指定首选节点顺序
- **方式 B：单模型兜底（`.env`）**
  - 如果删除或不使用 `llm-pool.json`，程序自动读取 `.env` 中的 `LLM_PROTOCOL`、`LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL`。
- **Webhook（按需填一个或多个）**：
  - 飞书：`FEISHU_WEBHOOK_URL`（如开启签名校验再填 `FEISHU_WEBHOOK_SECRET`）
  - 钉钉：`DINGTALK_WEBHOOK_URL`（如开启加签再填 `DINGTALK_WEBHOOK_SECRET`）
  - 企业微信：`WECOM_WEBHOOK_URL`
- **淘股吧 Cookie（可选但推荐）**：
  - 不填可抓取公开主帖及首页跟帖；填写 `TGB_COOKIE` 后可抓取**跨帖回复**与**只看楼主完整翻页**。
  - 获取方式：浏览器登录 `https://www.tgb.cn/` → `F12` → `Network` → 任意请求 → 复制请求头里的 `Cookie` 值。

### 4. 一步步验证链路

```bash
# 1) 查看号池节点清单并逐一测试连通性与延迟
bun run models -- --test

# 2) 全链路环境自检（Cookie、博主 ID、大模型号池、Webhook 配置）
bun run doctor

# 3) 验证 Webhook 推送是否能收到测试卡片
bun run test-push

# 4) 先用离线 Mock 抓最新 2 条测试本地入库与 Markdown 归档（不花 Token 也不推送）
bun run once -- --latest 2 --mock-ai --no-push

# 5) 接通真实号池 + Webhook，验证最新 2 条真实总结与推送效果
bun run once -- --latest 2

# 6) 临时指定某个节点、标签或模型名跑一次（例如只用 claude 或 fast 标签）
bun run once -- --latest 2 --llm relay-claude-strong
```

### 5. 日常启动监控

```bash
# 方式 A：先建立基线（把当前历史帖子标为已读，不推送），再开启持续轮询
bun run once -- --seed
bun run watch

# 方式 B：一条命令等价启动（空库时自动 seed，之后只推送新发言）
bun run watch -- --seed-first

# 盘后生成当日观点复盘简报（加上 --push 可同时发送到群）
bun run digest -- --push
```

> 说明：本工具仅限个人学习与投研辅助使用，请合理设置 `REQUEST_DELAY_MS` 与轮询间隔，遵守平台服务协议。
