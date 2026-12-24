# LLM API 网关

多模型 LLM API 网关，同时兼容 OpenAI 和 Anthropic 协议，统一管理多个服务商（OpenAI、Anthropic、DashScope 等）。内置中文管理后台，支持 API 密钥管理、虚拟模型映射、配额限流、请求日志和用量统计。

## 功能特性

- **双协议兼容** — 同时支持 OpenAI（Chat Completions + Responses API）和 Anthropic Messages API；三类 chat 接口均支持流式 function calling / tool use（工具调用与完整参数一次性下发，不做参数的逐 token 增量流式）。客户端与上游服务商**协议族一致时原样透传**（请求/响应不经协议改写、保留全部参数），**仅在跨协议族时**才做 OpenAI ↔ Anthropic 协议互转（详见 [协议族与请求路由](#协议族与请求路由)）
- **多服务商适配** — 通过 Provider 适配器模式统一对接 OpenAI、Anthropic、阿里云 DashScope
- **向量嵌入与图片生成** — 兼容 OpenAI Embeddings 和 Images API，透传转发
- **虚拟模型映射** — 自定义模型别名，支持 fallback 链
- **密钥管理** — 四种模式：用户密钥（`usr_sk_`）、应用密钥（`app_sk_`）、管理员密钥（`adm_sk_`）、一对一专用密钥（`ded_sk_`）；支持撤销与重新生成——为防误操作，重新生成采用**两步闸**：必须先撤销密钥（旧密钥立即失效）才能生成新密钥，密钥名称、配额、模型限制、绑定关系等配置全部保留，已过期的有效期自动清除（未过期保留）；重新生成不重置当日/当月用量（配额与限流跟随密钥记录本身，不可通过换钥洗配额）；一对一密钥支持随时换绑服务商与轮换上游密钥，粘贴的凭证自动去除首尾空白（带空白的凭证会被上游拒绝鉴权）
- **终端用户识别** — 应用密钥支持 `X-App-User-Id` 请求头，追踪每个终端用户用量
- **功能场景标识** — `X-Feature-Id` 请求头标记请求的功能场景（如聊天、翻译、摘要），按功能维度统计用量
- **网关用户管理** — 管理后台维护网关用户（用户名 + 用户标识）；用户名允许重名，同名用户以**全局唯一的用户标识**区分，标识冲突时提示「用户标识已存在」；密钥绑定与用量统计均跟随用户记录本身，不受重名影响
- **用户分组** — 网关用户可归入分组，便于按组筛选请求日志；分组在「用户管理」页面维护
- **配额与限流** — 基于 Redis 的令牌桶限流 + Token 配额管理，多实例共享计数，超限自动禁用；限流分全局 / 应用 / 用户 / 密钥四级：应用 / 用户 / 密钥级未配置时按默认 QPS/RPM（10/60）兜底，**全局限流默认不启用**（在「系统设置」显式保存配置后才对全网关生效）；请求前按客户端声明的输出上限（`max_tokens` / `max_output_tokens` / `max_completion_tokens`）预检日/月 Token 配额；**流式请求在流结束后按真实用量判定并同样触发自动禁用**（客户端中途断开的请求也按已产生用量记账，不会因断开漏计）；一对一密钥（`ded_sk_`）因透传请求体格式未知、不做请求前预检，超限判定完全发生在流结束 / 响应后的记账时点——因此超限后的**下一个**请求起返回 429；配额周期重置（北京时区日/月切边）后，被禁用目标在下次请求时若用量已回落即自动恢复，无需管理员介入；月配额超限的目标在整月内不自动恢复（需管理员手动恢复，**解封带前置校验**——日/月窗口仍超限时拒绝解封并返回 409 完整诊断：超限窗口、当前用量/限额、自动恢复时间与指引，须先调高限额或等待窗口滚动，杜绝「解封后下一个请求立即再被封」；配额对话框对超限状态显示红色横幅，列出各超限窗口明细与恢复时间，密钥登录用户侧栏的只读配额弹窗同款可见）
- **临时额度** — 在配额对话框为用户 / 应用 / 密钥临时提高日 / 月 Token 上限：**不改动原有额度**（永久配置原样保留），按**北京自然天**窗口生效（开始日期可选——支持预约未来某天生效，截止日期必填，「一天 / 三天 / 一周 / 两周 / 一个月」快捷档位自动换算），到期自动回落原值、无需人工清理；配置仅存 Redis（不落库，丢失即回落原值，方向安全），配额预检、超限禁用、自动恢复、解封诊断全部按临时上限执行；批量展示场景（概览页配额卡片、各列表页的「今日配额」列）**刻意按固定额度显示**（用量超固定额度照常红色过载——临时宽限不掩盖监控信号），临时额度只在「查特定实体」的展示中以实际上限呈现——配额对话框与密钥登录用户侧栏按实际生效上限显示并带生效中 / 已预约 / 已过期三态横幅，可随时手动提前解除
- **按密钥的模型限制** — 每个 API 密钥可配置可用模型策略：全部可用（默认）/ 仅允许指定模型（白名单）/ 仅禁用指定模型（黑名单），并为单个模型设置该密钥的日 / 月 Token 配额；名单外的模型调用返回 403（`model_not_allowed`），模型配额超限返回 429 且**不影响该密钥其他模型的使用**；`GET /openai/v1/models` 按密钥策略过滤；一对一密钥（`ded_sk_`）不走虚拟模型、不受此限制
- **UA 访问控制** — 按正则匹配 User-Agent 的黑白名单，分**全局 / 用户 / 应用 / 密钥四级**就近配置（全局在「系统设置」，其余在各自管理页的「UA 名单」）；四级**叠加判定**：黑名单任一级命中即拒绝（403 `user_agent_not_allowed`），配置了白名单的级要求 UA 必须匹配该级白名单——下级配置不能放宽上级限制；正则不区分大小写，`^$` 可拦截无 User-Agent 的客户端；保存时校验正则安全性（拒绝嵌套量词等危险构造，防灾难性回溯；单条 ≤512 字符、每级 ≤100 条），配置保存后最长 5 秒内生效；对**所有密钥模式生效**（含一对一透传密钥）
- **上游临时借调** — 一对一密钥（`ded_sk_`）的上游 key 额度耗尽时，管理员可在密钥页「借调」临时借用其他上游凭证：**从其他一对一密钥借**（复制其原始绑定的凭证快照，调用方式保持原样透传不变，跨服务商借用需确认客户端调用与借来上游兼容）或**手动指定服务商**（该密钥的请求改走普通密钥的调用逻辑——虚拟模型路由 + OpenAI ↔ Anthropic 协议自动转换，跨协议场景由网关转换而非透传）；借调可**预约开始时间**，到期时间支持快捷档位（1 小时 / 2 / 4 / 8 小时 / 1 / 2 / 3 天 / 1 周，从开始时间起算）或手动填写；到期后自动恢复原上游凭证（最迟在下次请求时生效），也可随时手动还原；原密钥凭证永不被覆盖，借调期间 token 用量按借用的服务商记账（详见 [上游临时借调](#上游临时借调)）；在密钥页换绑服务商 / 轮换上游密钥时，进行中或已预约的借调自动解除并立即启用新绑定；此外支持**用户自助借调**——密钥登录用户之间在后台自行协商借用彼此一对一密钥的凭证（申请 → 对方同意生效，详见 [用户自助借调](#用户自助借调)），无需管理员介入
- **Token 计费口径统一** — 跨服务商统一拆解 prompt cache（缓存命中 token 单列），配额与用量统计均包含缓存 token，避免长会话大量命中缓存时配额少算
- **Token 估算回退可控** — 上游偶发不返回用量时，默认只按真实用量计费（记 0、不估算）；可在「服务商」页为单个服务商开启按字符数的估算兜底（默认关闭，对英文/代码流量可能偏高），对 OpenAI/Anthropic 兼容接口与一对一透传统一生效
- **多实例水平扩展** — 所有共享状态（限流、配额、归档调度、迁移）基于 Redis，可在 k8s 中无状态横向扩容
- **请求日志** — 全量请求记录，支持按时间、模型、服务商、状态码、网关用户、API 密钥、功能标识、终端用户标识筛选；到达上游的错误请求（401/403/429/5xx）同样完整落库（真实状态码与响应体，token 记 0），网关入口层直接拒绝的请求（未认证 401、限流/配额 429）不记录（详见 [错误处理](#错误处理)）；超过保留期（默认 0 = 含当天）的 agentic loop 会话历史自动归并——覆盖 Chat Completions / Responses / Anthropic Messages 三类 chat 接口（按请求体内容识别 `messages` / `input`，与请求路径无关，dedicated 透传走任意路径同样生效；Embeddings / Images 不参与），仅保留每会话最完整的尾部记录，前驱请求的明细字段（请求/响应体等）清空以节省存储；请求体内联的 base64 二进制（图片 / 音频 / 视频 / 文档）在**落库时自动替换为占位符**（保留媒体类型与解码字节数，如 `data:image/png;base64,<omitted 13409792B>`）——带媒体内容的 agentic 会话每轮重发全部历史，内联数据逐轮累积可把单条日志撑到几十 MB（多模态音视频比图片更甚），剥离后详情加载、AI 小结与归档扫描均不受影响；覆盖 OpenAI `image_url`/`video_url`/`input_audio`、Anthropic `image`/`audio`/`file` 等各内容形态的 data URL（含带 codec 参数的视频）与裸 base64 两种内联方式，经文件接口上传的 `file_id` 引用天然不含数据、无需处理；**转发上游的请求仍是原内容**（剥离只发生在日志存储侧，不影响模型识别图片/音视频），已落库存量数据不变；超过保留窗口上界（默认 30 天）的明细记录不再归并，直接物理删除以控制表增长（归并参数为代码内默认，见 `src/config/schema.ts`）；需要手动归并时可在管理后台「系统设置 → 日志归并」随时触发（可选包含当天数据）；管理后台「请求日志」列表以彩色箭头标示同一会话内被归并行指向其完整后继记录的关系（仅当源、目同处一页时显示，跨页可在请求详情中跳转至完整记录）
- **日志 AI 小结** — 对单条请求日志的完整请求体调用大模型生成中文小结（一句话意图、任务类型、关键上下文、值得注意的点），按需生成、Redis 缓存 30 天，超长请求自动分片 map-reduce 汇总；总结模板可在系统设置页自定义，未设置时使用系统预制默认模板
- **智能分析 Agent** — 对话式运营数据分析助手：管理员用自然语言提问，Agent 自主调用只读查询工具（用量汇总 / 趋势 / 模型维度 Top / 自定义参数化查询，支持跨表 JOIN 关联）获取网关运营数据，以中文 + Markdown 表格流式回答（适合可视化时输出 Mermaid 图表：饼图 / 流程图 / 时序图）；**仅兼容 OpenAI 类型服务商**（OpenAI、DashScope；Anthropic 暂不支持——其流式响应未解析工具调用，会导致工具循环拿不到 function call），模型需支持工具调用（function calling）；推理模型（o 系列 / gpt-5）可流式输出思考过程；查询工具内置表与列白名单 + 参数绑定，敏感字段（API 密钥、上游 key、请求/响应头、客户端 IP 等）一律拒绝返回，全程只读不写；前端支持多会话管理（左侧历史列表，可新建 / 切换 / 重命名 / 删除，会话数据仅保存在浏览器本地，不上传服务端）
- **用量统计** — 按 API Key、应用、用户、模型、功能标识多维度统计，终端用户用量报表
- **报表分析** — 复用请求日志全部过滤条件（时间、模型、服务商、状态码、分组、网关用户、API 密钥、应用、终端用户、功能标识、请求路径、UA 等），对所选区间绘制统计图表：KPI 卡片（总请求 / 总 Token / 缓存 Token / 错误率 / 平均延迟）、时间趋势折线（请求量 + Token + 缓存 Token 双轴，支持小时 / 天 / 周 / 月粒度，按北京时区分桶；切换粒度时默认时间窗自动联动——小时取近 48 小时、天取近 7 天、周取近 12 周、月取近 12 个月，手动改过时间或从日志页跳转带入的时间窗则不被覆盖）、模型 / 服务商 / 状态码分布（饼图占比 + 柱状图排名）；各实体管理页均提供「报表」按钮一键带入过滤条件，可继续下钻到请求日志明细
- **管理后台** — Next.js 中文面板，支持静态部署

## 快速开始

### 环境要求

- Node.js >= 20
- pnpm >= 11（通过 `corepack enable` 自动启用）
- MySQL >= 8.0
- Redis >= 6（强依赖：限流令牌桶 / 配额缓存 / 归档选主锁 / 迁移锁的共享状态）

### 安装与启动

```bash
# 安装依赖（自动启用 pnpm）
corepack enable
pnpm install

# 配置环境变量
cp .env.example .env
# 编辑 .env，填入数据库密码、JWT Secret（>=16字符）、Redis 地址

# 初始化数据库
pnpm exec drizzle-kit generate
node --env-file=.env --import tsx src/db/migrate.ts

# 启动 Redis（开发环境，任选其一）
docker run -d -p 6379:6379 --name gw-redis redis:8
#   带密码模拟生产认证：docker run -d -p 6379:6379 redis:8 --requirepass yourpass，并在 .env 设 REDIS_PASSWORD
# 或本机已安装的 redis-server

# 启动服务（Redis 必须先就绪——启动时 ping 不通会直接退出）
node --env-file=.env --import tsx src/index.ts
# 或开发模式
pnpm dev
```

首次启动时，若管理员表为空，会自动创建 `admin` 用户并在控制台打印随机密码。

### 管理员 API 密钥

配置日志分析功能时，网关会**自动创建**一个管理员密钥（`adm_sk_`）作为分析调用的记账锚点，通常无需手动操作。

如需手动创建（例如程序化调用管理 API），可执行：

```bash
pnpm db:seed
# 输出: adm_sk_xxxxxxxx
```

管理后台登录使用 JWT（首次启动自动创建的 `admin` 账户 + 控制台打印的随机密码），不直接使用 `adm_sk_`。

## 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `3000` | 服务端口 |
| `NODE_ENV` | `development` | 运行环境（`development` / `production` / `test`） |
| `DB_HOST` | `localhost` | 数据库地址 |
| `DB_PORT` | `3306` | 数据库端口 |
| `DB_USER` | `root` | 数据库用户 |
| `DB_PASSWORD` | — | **必填** 数据库密码 |
| `DB_NAME` | `llm_gateway` | 数据库名 |
| `DB_POOL_SIZE` | `10` | 数据库连接池大小（1~200）。批量聚合端点并发高或多副本共库时可调大；注意 MySQL 侧 `max_connections`（默认 151）需容纳 副本数 × 池大小 |
| `JWT_SECRET` | — | **必填** JWT 签名密钥（>=16 字符） |
| `JWT_EXPIRES_IN` | `86400` | JWT 有效期（秒），默认 24 小时 |
| `JWT_RENEW_THRESHOLD` | `28800` | JWT 滑动续期阈值（秒），剩余寿命低于此值时管理后台请求自动续签；改 `JWT_EXPIRES_IN` 时需同步调整（默认约为其 1/3） |
| `REDIS_URL` | `redis://localhost:6379` | **必填** Redis 地址（TLS 用 `rediss://` scheme） |
| `REDIS_PASSWORD` | — | Redis 密码（生产通常必填） |
| `REDIS_USERNAME` | — | Redis 6+ ACL 用户名（留空走经典 AUTH） |
| `REDIS_KEY_PREFIX` | `llmgw:` | Redis key 前缀（多套网关共享同一 Redis 时隔离） |
| `REDIS_MAX_RETRIES` | `1` | 断连时命令排队重试次数。设小值让 Redis 不可达时快速 reject（配合命令超时实现 fail-open），而非长时间排队阻塞请求 |
| `REDIS_COMMAND_TIMEOUT_MS` | `1000` | 已发出命令的超时（ms）。`REDIS_MAX_RETRIES` 只管断连排队、不管慢响应——不配则 Redis 卡顿会拖垮限流、使 fail-open 失效 |
| `REDIS_CONNECT_TIMEOUT_MS` | `2000` | Redis 连接建立超时（ms） |
| `LOG_LEVEL` | `info` | 日志级别（`trace` / `debug` / `info` / `warn` / `error` / `fatal`） |

## API 接口

### 认证方式

所有 API 请求通过以下两种方式鉴权（任选其一）：

- `Authorization: Bearer <api_key>`
- `x-api-key: <api_key>`（兼容 Vercel AI SDK 的 Anthropic provider）

### 外部系统调用管理接口（对接密钥）

除管理后台外，`/admin/*` 管理接口可供外部系统直接调用。由**超级管理员**在管理后台「对接密钥」页创建静态密钥（`sys_sk_` 前缀，分配只读/读写权限与资源白名单；普通管理员不可管理对接密钥）后：

```bash
# 批量查询多个工号近半年、含模型细分的用量（推荐调用形态：POST + JSON body）
curl -X POST "https://your-gateway:3000/admin/usage/by-users" \
  -H "Authorization: Bearer sys_sk_xxx..." -H "Content-Type: application/json" \
  -d '{"identifiers":["0012259","0159086"],"groupBy":"model",
       "startDate":"2026-06-19T00:00:00.000Z","endDate":"2026-12-18T00:00:00.000Z"}'
```

- 静态长期有效，无需登录换 JWT、无续期逻辑；撤销即时生效
- 只读密钥可查询（GET/HEAD + 查询型 POST）；读写密钥可调创建/修改/删除类接口
- 仅可访问创建时勾选的资源（如仅「用量统计」）；未授权资源返回 403
- `sys_sk_` 不能调用 LLM 接口（`/openai/*`、`/anthropic/*`），LLM 密钥也不能调管理接口
- **WAF 友好**：查询类端点（用量/报表/日志列表）全部支持 POST + JSON body 传过滤条件，URL 上无业务参数
- **按用户标识查询**：带 `userId` 的查询端点均接受 `identifier`（工号，外部唯一锚点），无需内部 id；批量端点 `/admin/usage/by-users` 一次最多 200 个工号，未命中的工号在响应 `missing` 数组中单独报告

**完整的可调用端点清单、字段级参数说明与更多示例见 [docs/admin-api.md](docs/admin-api.md)（管理 API 对接文档）。**

### 支持的协议

#### 协议族与请求路由

三类 chat 接口按**客户端协议族**与所命中模型的**上游服务商协议族**是否一致，分两种处理路径：

| 客户端接口（协议族） | 上游服务商 | 处理路径 |
|---|---|---|
| Chat Completions / Responses（OpenAI） | OpenAI 兼容（OpenAI、DashScope） | 原样透传 |
| Anthropic Messages（Anthropic） | Anthropic | 原样透传 |
| Chat Completions / Responses（OpenAI） | Anthropic | 协议互转 |
| Anthropic Messages（Anthropic） | OpenAI 兼容 | 协议互转 |

- **原样透传**（同族，默认且最常见）：请求体除虚拟模型名替换为上游真实模型名外原样转发，上游响应（含流式 SSE）原样返回。客户端可使用的全部参数都保留——如 Chat Completions 的 `n`/`seed`/`logprobs`/`response_format`/`tool_choice`、Responses 的 `previous_response_id`/`store`/`include`、Anthropic 的 content block 级 `cache_control`/`top_k`。请求仍完整经过认证、限流、配额、日志中间件。
- **协议互转**（跨族）：网关在 OpenAI 与 Anthropic 协议间互转请求与响应（例如用 Claude 模型服务 OpenAI 协议的客户端，或用 GPT 服务 Anthropic 协议的客户端）。互转经由统一的内部表示，会损失少量对方协议不存在的字段。**工具调用的多轮对话完整支持跨族**：OpenAI Chat Completions 的 assistant 顶层 `tool_calls` 与 `{role:"tool", tool_call_id}` 结果消息、Responses 的 `function_call`/`function_call_output` item，都会正确归一化为对方协议的 `tool_use`/`tool_result` 结构，跨协议的多轮 agent 历史不丢失。**图片（vision）输入也完整支持跨族**：OpenAI 的 `image_url`/`input_image`（http URL 或 `data:` base64）与 Anthropic 的 `image`（`source` base64/url）互转归一化，URL 图片不在网关侧下载（直接透传给上游）。

> 边界：Responses 接口要求上游支持 OpenAI Responses 端点；若上游服务商仅提供 Chat Completions（部分兼容服务商），Responses 客户端请求会从上游收到 404。

#### 1. OpenAI Chat Completions（旧版）

```
POST /openai/v1/chat/completions
```

```bash
curl https://your-gateway/openai/v1/chat/completions \
  -H "Authorization: Bearer app_sk_xxxx" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-4",
    "messages": [{"role": "user", "content": "你好"}],
    "max_tokens": 100
  }'
```

支持 `stream: true`、`tools`（function calling）等标准参数；`stream` 与 `tools` 可组合使用，流式下的工具调用以完整 `tool_calls`（含参数）一次性下发。

#### 2. OpenAI Responses API（新版）

```
POST /openai/v1/responses
```

```bash
curl https://your-gateway/openai/v1/responses \
  -H "Authorization: Bearer app_sk_xxxx" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-4",
    "input": "你好",
    "max_output_tokens": 100
  }'
```

`input` 支持字符串或数组格式：

```json
{
  "model": "gpt-4",
  "input": [
    {"role": "system", "content": "你是一个助手"},
    {"role": "user", "content": "你好"},
    {"type": "function_call", "call_id": "call_123", "name": "get_weather", "arguments": "{\"city\":\"北京\"}"},
    {"type": "function_call_output", "call_id": "call_123", "output": "晴天，25°C"}
  ],
  "tools": [
    {
      "type": "function",
      "name": "get_weather",
      "description": "查询天气",
      "parameters": {
        "type": "object",
        "properties": {"city": {"type": "string"}}
      }
    }
  ]
}
```

支持 `stream: true`，流式事件遵循 OpenAI Responses 规范。文本内容的完整序列：`response.created` → `response.output_item.added` → `response.content_part.added` → `response.output_text.delta`（逐 token）→ `response.output_text.done` → `response.content_part.done` → `response.output_item.done` → `response.completed`（终态）。带 `tools` 时，每个 function call 同样合成 `response.output_item.added`（`status: in_progress`）→ `response.output_item.done`（`status: completed`，完整 `arguments` 一次性到达）事件链。`response.completed` 携带按 `output_index` 排序的完整 `output`（message 与 function_call item 共存）与 `usage`，兼容 OpenAI 官方 SDK / Vercel AI SDK / Agents SDK。

#### 3. Anthropic Messages API

```
POST /anthropic/v1/messages
```

```bash
curl https://your-gateway/anthropic/v1/messages \
  -H "Authorization: Bearer app_sk_xxxx" \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "claude-sonnet-4-20250514",
    "max_tokens": 100,
    "messages": [{"role": "user", "content": "你好"}]
  }'
```

支持 `stream: true`、`tools`、`system` 等标准参数；流式 `tool_use` 同样支持——工具调用以完整的 `content_block_start`（tool_use）→ `content_block_delta`（`input_json_delta`，完整 JSON 一次性到达）→ `content_block_stop` 生命周期下发，`message_delta` 的 `stop_reason` 为 `tool_use`。

#### 4. OpenAI Embeddings（向量嵌入）

```
POST /openai/v1/embeddings
```

```bash
curl https://your-gateway/openai/v1/embeddings \
  -H "Authorization: Bearer app_sk_xxxx" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "text-embedding-3-small",
    "input": "你好世界"
  }'
```

`input` 支持字符串或字符串数组（批量嵌入）。支持 `encoding_format`、`dimensions` 等标准参数。仅 OpenAI 兼容服务商（OpenAI、DashScope）支持此接口。

#### 5. OpenAI Images（图片生成与编辑）

```
POST /openai/v1/images/generations
```

```bash
curl https://your-gateway/openai/v1/images/generations \
  -H "Authorization: Bearer app_sk_xxxx" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "dall-e-3",
    "prompt": "一只可爱的猫咪",
    "n": 1,
    "size": "1024x1024"
  }'
```

支持 `quality`、`style`、`response_format` 等标准参数。仅 OpenAI 兼容服务商支持此接口。

用量记账与计费模式：请求的生成张数（`n`，默认 1）始终记录；新一代模型（gpt-image 系列）按 token 计费，其响应携带的 `usage`（文本/图片输入 + 图片输出 token）会按与对话接口相同的口径记账（含缓存拆解），旧系列（DALL·E 2/3）响应无 usage、token 记 0、按张计费。

**图片编辑**（gpt-image 系列，`multipart/form-data`）：

```
POST /openai/v1/images/edits
```

```bash
curl https://your-gateway/openai/v1/images/edits \
  -H "Authorization: Bearer app_sk_xxxx" \
  -F "model=gpt-image-2.5-sunburst" \
  -F "prompt=给猫戴上一顶红色的帽子" \
  -F "image[]=@cat.png" \
  -F "mask=@mask.png"
```

编辑请求走 multipart 表单（生成走 JSON、编辑走表单）：`image`（单图）/ `image[]`（多参考图，可重复）/ `mask`（蒙版局部编辑）等文件字段原样透传，网关仅替换虚拟模型名——字段名、文件名与字段值的大小写及顺序均原样保留；文件内容按原始字节解析转发，二进制无损；支持 `input_fidelity`、`size`、`quality`、`n` 等标准参数。用量记账与计费模式与生成完全同口径（按张 / 按 token），按 Key 的模型限制名单同样生效。`/v1/images/variations` 已被 OpenAI 退役（官方指引改用编辑接口），网关不提供。请求日志对表单请求记录元信息（模型、提示词、张数、文件名与大小），文件内容不落库。注意：编辑端点是否可用取决于所选服务商（OpenAI 原生支持；部分 OpenAI 兼容端点可能不提供 `/images/edits`，调用会收到该服务商返回的错误）。

#### 6. OpenAI Models（模型列表）

```
GET /openai/v1/models
```

```bash
curl https://your-gateway/openai/v1/models \
  -H "Authorization: Bearer app_sk_xxxx"
```

返回网关中已激活的虚拟模型列表，格式兼容 OpenAI 标准。纯本地查询，不调用上游服务商。若所用密钥配置了模型限制（白名单 / 黑名单，见「管理后台 → API 密钥」），列表只返回该密钥实际可调用的模型。非一对一密钥的调用会计入请求日志（便于排查客户端拉取模型的连通性；不产生 token 用量，也不参与配额与限流统计——一对一密钥的请求会被透传到上游，不在此列）。

### 终端用户识别

使用**应用密钥**（`app_sk_`）时，通过 `X-App-User-Id` 请求头标识终端用户，用于用量统计：

```bash
curl https://your-gateway/openai/v1/chat/completions \
  -H "Authorization: Bearer app_sk_xxxx" \
  -H "X-App-User-Id: user_12345" \
  -H "Content-Type: application/json" \
  -d '{"model": "gpt-4", "messages": [{"role": "user", "content": "你好"}]}'
```

网关会自动在 `app_users` 表中创建/关联用户记录，并在管理后台的「用户用量」页面展示各终端用户的 Token 消耗；可在该页面为终端用户添加备注名以便辨认（显示在用户标识旁）。

### 功能场景标识

所有密钥模式均可通过 `X-Feature-Id` 请求头标记请求的功能场景，用于按功能维度统计和筛选：

```bash
curl https://your-gateway/openai/v1/chat/completions \
  -H "Authorization: Bearer app_sk_xxxx" \
  -H "X-App-User-Id: user_12345" \
  -H "X-Feature-Id: chat" \
  -H "Content-Type: application/json" \
  -d '{"model": "gpt-4", "messages": [{"role": "user", "content": "你好"}]}'
```

功能标识为自定义字符串（如 `chat`、`translation`、`summarization`），网关不做验证，直接透传存储。可在管理后台的「功能用量」页面查看各功能标识的 Token 消耗汇总（可为功能标识添加备注名以便辨认），也可在「请求日志」页面按功能标识筛选。两个标识（用户标识与功能标识）独立可选，可同时传递、只传一个或都不传。

### 请求 ID

客户端可通过 `X-Request-ID` 请求头传入自定义请求 ID 用于跨系统链路追踪，网关在响应头中回显该值；未传则自动生成 UUID。请求日志按请求 ID 唯一存储——同一 `X-Request-ID` 重发（重试、连接级缓存、上游网关聚合等）会以最新请求内容覆盖此前的记录并保留首次时间，故日志中不会出现重复 ID。

### 错误处理

- **非流式**：上游错误按对应协议（OpenAI / Anthropic）的标准错误格式返回真实状态码（上游 5xx 映射为 502，其余原样透传）。
- **流式**（`stream: true`）若上游在响应头阶段即返回非 2xx（如模型不支持所传参数、端点不存在、限流、服务端错误），网关**不开 SSE 流**，直接返回 HTTP 错误（真实状态码 + JSON 错误体）——包括部分服务商用 SSE content-type 包装错误响应的场景也已兼容；仅当流建立后中途异常，才在已建立的 SSE 流中下发错误事件（而非静默空流）。客户端应处理这两种错误形态，而非将无内容输出误判为模型返回空。

**错误请求也会落日志**：只要请求到达了上游（成功或失败），都会完整记录到「请求日志」——包括非流式与流式的上游 401/403/429/5xx（chat 三接口、Embeddings、Images 各链路），记录真实状态码与上游响应体，token 记 0 并计入错误统计，便于排查上游密钥失效、限流等问题。上游错误同时会输出到网关控制台日志（429 与 5xx 为 error 级、其余 4xx 为 warn 级，带请求 ID / 服务商 / 模型 / 上游响应体前 500 字），无需打开后台即可在运维日志中发现上游限流与故障。反之，**网关自身在入口层拒绝的请求不落日志**（未通过认证的 401、限流 429、模型名单 / UA 名单 403、配额预检 429——这类请求未到达上游、无法归属用量；UA 名单拒绝会在网关控制台输出 warn 级日志，含命中级别 / 模式 / 正则与 UA 摘要，便于排查）。

> 排查提示：日志里找不到某条 401 时，先看响应体 `error.message`——若是网关固定文案（如 `Invalid API key`、`API key is not active`、`Bound provider is disabled`），说明请求在网关鉴权层就被拒了（按上述口径不落日志）；若是上游风格文案，则该请求应已落日志，可按时间/密钥筛选或检查后端 `Failed to log request` 报错。

## 管理后台

### 访问方式

- **开发模式**：`pnpm --filter llm-gateway-dashboard dev`，访问 http://localhost:3001
- **生产模式**：构建后由网关在 `/dashboard` 路径提供服务

```bash
pnpm --filter llm-gateway-dashboard build
# 启动网关后访问 http://your-gateway:3000/dashboard
```

### 功能页面

各页面中选项来自动态数据的下拉（分组 / 应用 / 服务商 / 模型 / 网关用户 / API 密钥等，含列表过滤器和表单选择器）均支持输入关键字搜索过滤；固定枚举选项（密钥类型 / 状态 / 角色 / API 类型 / 时间粒度等）为普通下拉。

| 页面 | 说明 |
|------|------|
| 概览 | 系统总览：Token 消耗趋势图、配额状态卡片（按用量降序排列并带序号，可按用户 / 应用 / 密钥 / 分组筛选，分组多时下拉可搜索）；卡片通过**批量接口一次加载全部配了限额的实体**及今日 / 本月 / 上月用量（不再逐实体请求、也不受列表分页截断——用户或密钥数量增长后早期实体不会从卡片中消失）；点击卡片一键跳转到该实体的请求日志（按实体类型自动带入网关用户 / 应用 / 密钥过滤条件） |
| 服务商 | 管理 LLM 服务商（API 地址、密钥、协议类型、Token 估算回退开关）；支持按名称、接口地址或类型搜索；每行可一键跳转到该服务商的报表或请求日志 |
| 用户管理 | 管理网关用户并维护用户分组（对话框形式）；用户名可与其他用户重名（以用户标识区分，标识全局唯一，冲突时提示「用户标识已存在」）；用户名与标识在创建/修改时自动去除首尾空白；支持按用户名或标识搜索；每行可配置配额与 UA 名单、一键跳转到该用户的报表或请求日志 |
| API 密钥 | 创建/吊销密钥，支持用户、应用、管理员、一对一专用四种模式；已撤销的密钥可**重新生成**（换新密钥并恢复激活，名称、配额、模型限制等配置保留，新密钥明文仅显示一次），已过期的密钥需先撤销再重新生成以继续使用；支持按名称或密钥前缀搜索，并按密钥类型（用户 / 应用 / 管理员 / 一对一）与状态（激活 / 已撤销 / 已过期 / 配额超限）筛选；可为每个密钥配置可用模型（全部 / 白名单 / 黑名单）与按模型的日/月 Token 配额，并查看各模型实际用量，以及密钥级 UA 名单（对所有密钥模式生效，含一对一）；每行可一键跳转到该密钥的报表或请求日志 |
| 虚拟模型 | 配置模型别名和 fallback 链；支持按模型 ID、名称、实际模型或服务商搜索，并可按服务商（下拉支持输入关键字模糊搜索）与状态（启用 / 禁用）筛选；可为每个模型配置可选的计费价格（人民币或美元，用于报表费用估算）——按 Token 三档单价（每 100 万 tokens 的输入 / 输出 / 缓存价；embedding 模型只需填输入价；按 token 计费的生图模型如 gpt-image 系列同样用此模式，「输入」填文本输入价、「输出」填图片输出价），或生图按张计费（DALL·E 系列）；每行可一键跳转到报表或请求日志，同时带入该模型与其当前绑定服务商的过滤条件 |
| 应用管理 | 创建应用，为应用分配密钥；支持按名称或描述搜索；每行可配置配额与 UA 名单、一键跳转到该应用的报表或请求日志 |
| 用户用量 | 按终端用户维度统计 Token 消耗（需配合 `X-App-User-Id` 使用）；可为每个终端用户添加备注名（显示在用户标识旁），支持按用户标识或备注模糊搜索；每行可一键跳转到该终端用户的报表或请求日志 |
| 功能用量 | 按功能标识维度统计 Token 消耗（需配合 `X-Feature-Id` 使用）；可为每个功能标识添加备注名（显示在功能标识旁），支持按功能标识或备注模糊搜索；每行可一键跳转到该功能标识的报表或请求日志 |
| 请求日志 | 查看请求记录，支持按时间、模型、服务商、状态码、分组、网关用户、API 密钥、功能标识、终端用户标识筛选（模型、服务商、分组、网关用户、API 密钥、应用等下拉筛选器均支持输入关键字搜索；选分组或网关用户后，API 密钥下拉自动收窄到该用户/分组的密钥），并支持按请求路径与 UA 模糊匹配；向下浏览日志时过滤栏自动折叠并固定到列表顶部（常显生效条件摘要，一键展开调整，无需滚回页首）；过滤栏「报表」按钮携带当前过滤条件与时间窗一键跳转到报表分析页；列表展示请求路径与 UA，详情含请求/响应头与响应内容（流式请求展示合并后的完整文本与 token 用量）并可一键生成 AI 小结；图片生成响应（b64_json/URL）在详情内直接渲染缩略图，点击页内放大查看（多图支持按钮与方向键切换，亦可新标签页打开原图），超长字段（base64 等）展示时折叠为省略提示防止页面冻结；同会话归并关系以彩色箭头可视化；模型列表拉取（`GET /openai/v1/models`，非一对一密钥）同样计入请求日志 |
| 报表分析 | 复用请求日志全部过滤条件（时间、模型、服务商、状态码、分组、网关用户、API 密钥、应用、终端用户、功能标识、请求路径、UA 等；过滤区与请求日志页一致，模型、服务商、分组等下拉筛选器均支持输入关键字搜索），对所选区间绘制统计图表：KPI 卡片（总请求 / 总 Token / 缓存 Token / 错误率 / 平均延迟 / 预估费用）、时间趋势折线（请求量 + Token + 缓存 Token 双轴，支持小时 / 天 / 周 / 月粒度，按北京时区分桶；切换粒度时默认时间窗自动联动——小时取近 48 小时、天取近 7 天、周取近 12 周、月取近 12 个月，手动改过时间或从日志页跳转带入的时间窗则不被覆盖）、模型 / 服务商 / 状态码分布（饼图占比 + 柱状图排名）；**预估费用**——按「虚拟模型」页配置的价格 × 用量估算金额（Token 模型按输入 / 输出 / 缓存三档、生图模型按张数），人民币与美元分开小计不做汇率折算，KPI 卡片展示两币种合计、趋势图附带费用曲线、模型分布附费用明细表，未配置价格的模型单独提示，**已禁用的模型只要配置了价格，其历史流量同样计入费用**（补配价格后即时生效），一对一密钥（`ded_sk_`）的透传流量不参与计价（费用卡片与费用明细处常驻该口径提示，避免误读）；底部可一键下钻到对应过滤条件的请求日志明细（时间窗一并携带，与请求日志页「报表」按钮互为反向跳转）；各实体管理页（用户 / 应用 / 密钥 / 模型 / 服务商 / 用户用量 / 功能用量）均有「报表」按钮一键带入过滤条件 |
| 智能分析 | 对话式运营数据助手：自然语言提问，Agent 自主调用只读查询工具取数并以中文 + Markdown 表格流式回答（支持跨表 JOIN 关联，适合可视化时输出 Mermaid 图表：饼图 / 流程图 / 时序图）；推理模型可显示思考过程；查询内置表/列白名单与敏感字段拒绝，仅读不写；支持多会话（左侧历史列表，可新建 / 切换 / 重命名 / 删除，每项显示最后对话时间，数据仅存浏览器本地）；使用前需在「系统设置」配置支持工具调用的模型（仅 OpenAI 类型服务商，如 OpenAI / DashScope；Anthropic 暂不支持） |
| 系统设置 | 配置全局限流（QPS/RPM、日/月 Token 限额；显式启用——未保存配置时不对全网关限流，仅应用/用户/密钥级默认限流兜底）、UA 访问控制（全局 User-Agent 黑白名单，与用户/应用/密钥级名单叠加判定）、日志保留期（详情/列表天数）、日志归并（手动触发会话归并，可选择包含当天数据，与每日自动归档同一逻辑）、清理模型记录（列出请求日志中出现过的全部模型名——含客户端填错、未登记的名称与空名称，支持按名称搜索、默认只看未登记；可按模型名彻底删除其请求日志、请求详情与用量统计，删除后日志/报表的模型过滤器不再出现该名称，统计口径相应减少；操作不可撤销，确认后执行）、日志分析模型（服务商 + 模型名，保存时自动创建记账密钥）、日志总结模板（可自定义，未设置用预制默认）、智能分析 Agent（仅可选 OpenAI 类型服务商 + 支持工具调用的模型、Agent 系统提示词、思考过程流式开关，保存时自动创建记账密钥）、查看系统信息、修改管理员密码 |
| 对接密钥 | 供外部系统调用管理接口的静态密钥（`sys_sk_` 前缀）：无需账号密码登录换 JWT，长期有效；两档权限（只读 = 查询 / 读写 = 可创建、修改、删除）× 资源白名单（用户、密钥、应用、模型、服务商、用量、报表、日志、配额、限流、UA 名单等 12 项可任意组合，构成最小权限）；明文仅创建时显示一次，支持可选过期时间与最后使用时间观测，撤销即时生效；仅超级管理员可创建/撤销；管理员账户、登录、智能分析与对接密钥自身不可授权 |
| 管理账户 | 管理后台管理员账号（创建、删除、改角色、重置密码）；支持管理员 / 超级管理员 / 分组管理员三种角色，分组管理员创建时须勾选辖管分组（可多选），已有分配可随时调整（行内「分组」按钮）；仅超级管理员可见 |

### 登录

登录页为单一表单，服务端按密码形态**智能识别**凭证类型：密码以网关密钥前缀（`usr_sk_` / `app_sk_` / `adm_sk_` / `ded_sk_`）开头 → 用户密钥登录（见下节）；否则按管理员账号密码登录（首次启动时控制台打印的超级管理员密码；后续管理员由超级管理员在「管理账户」页面创建）。

### 管理员角色

后台管理员分三种角色：

- **超级管理员**（`super_admin`）— 首次启动自动创建的 `admin` 用户即此角色，拥有全部权限，可管理其他管理员账号。
- **管理员**（`admin`）— 由超级管理员创建的子管理员，可使用除「管理账户」外的所有功能页面（用户、应用、密钥、模型、服务商、日志、用量、配额、限流、系统设置等）；「管理账户」页面与导航入口仅超级管理员可见，子管理员直访返回 403。
- **分组管理员**（`group_admin`）— 受限查看角色，见下下节「分组管理员（受限查看）」；由超级管理员创建并分配一个或多个用户分组。

### 用户密钥登录（受限查看）

「用户管理」中的网关用户可用自己的凭据登录后台，**查看自己的报表分析、请求日志与名下密钥配置，与其他用户自助协商借调，并自助轮换自己一对一密钥的上游凭证**。与管理员共用登录表单，密码带密钥前缀即自动识别为密钥登录：

- **用户名**填**用户标识**（`identifier`，全局唯一的锚点，不是可重名的用户名）；**密码**填**关联到该用户的任意 API 密钥**（`usr_sk_` 等）——不要求是某个特定密钥，名下任意一枚有效密钥均可。
- **权限范围**：登录后默认进入**API 密钥**页，侧栏显示「报表分析」「请求日志」「API 密钥」三项；查询范围被服务端强制限定在该用户标识下（该用户全部密钥的请求都可见，不限于登录所用密钥）；日志详情与 AI 小结同样只能访问自己的记录。「API 密钥」页对自己名下的密钥**只读**：
  - 可查看密钥列表与详情（名称、状态、类型、模型限制、过期时间、借调状态等配置）；列表的类型过滤器只提供「User / 一对一转发」两项——个人名下只可能有这两种密钥，App 与 Admin 类型不会出现；
  - 可通过「查看」按钮**取回密钥明文**（忘钥自助找回，仅限自己的密钥）；
  - 可通过「配额」「UA 名单」按钮只读查看该密钥的配额状态、用量、限流与 User-Agent 名单配置（控件只读、无保存按钮）；
  - 名下**激活 / 配额超限**的一对一密钥可**自助轮换上游凭证**（「换上游密钥」按钮）：仅更换该密钥自身的上游 API 密钥，绑定服务商不变（换服务商找管理员）；换绑立即生效，且会**解除该密钥进行中或已预约的借调**（与管理员换绑同口径，对话框会先行提示）；
  - 「今日配额」列正常显示；
  - 左下角用户信息区显示**自己账号的用户级日 / 月配额双行进度条**（按各自限额着色：≥100% 红 / ≥80% 黄 / 其余绿；未配置对应限额时仅显示用量文字，超限窗口标红并提示「已超限」），点击该区域弹出只读「配额信息」对话框——含今日 / 本月 / 上月 Token 用量与百分比、频率限制（RPM/QPS）、Token 上限（日 / 月，管理员给自己设了临时额度时按实际生效上限显示并在顶部显示临时额度横幅），与管理员在「用户管理」页打开的配额对话框同款、仅查看不可保存；
  - 页面顶部有**自助借调**面板：可向其他用户的一对一密钥发起借用申请、处理（同意 / 拒绝）别人借用自己的申请（见 [用户自助借调](#用户自助借调)）；
  - 除上述自助轮换外，密钥本身的其余写操作（创建 / 编辑 / 模型限制 / 管理员借调 / 撤销 / 重新生成 / 删除等）均不可用。
  其余管理功能一律 403 不可用，访问其他页面会被重定向回 API 密钥页。
- **密钥有效性**：复用网关密钥校验——密钥须为激活或配额超限状态且未过期（已撤销 / 已过期密钥不能用于登录）；用户被禁用后无法登录（配额超限的用户仍可登录查看）。
- **会话**：与管理员会话相同的 JWT 有效期与自动续期；无密码可改（修改密钥请在客户端侧重新配置，或在管理侧轮换密钥）。

```bash
# 登录接口（密码带密钥前缀自动走密钥登录；显式 loginType=key 亦可）
curl -X POST http://your-gateway:3000/admin/auth/login \
  -H "Content-Type: application/json" \
  -d '{"username":"<用户标识>","password":"usr_sk_xxx"}'
```

### 分组管理员（受限查看）

由超级管理员在「管理账户」页面创建的受限管理员角色，用管理员账号密码正常登录，**只读查看一个或多个所辖分组内全体成员「自身原本可查看」的数据**——与管理员共用登录表单，无需任何特殊配置。

- **创建与分配**：创建时角色选「分组管理员」并勾选辖管分组（至少一个，可多选）；已有分配可随时通过行内「分组」按钮调整（保存后全量替换）；升为普通管理员（分组管理员是受限只读角色，转普通管理员为权限扩大）会同时清空分组分配。
- **权限范围**：登录后默认进入**概览**页，侧栏显示「概览」「报表分析」「请求日志」「API 密钥」四项。查询范围被服务端强制限定在**所辖分组的成员**名下：
  - 概览页的统计卡片、用量趋势、配额状态与最近请求全部只统计所辖分组成员（应用维度的卡片不显示——应用不属分组成员数据；配额筛选下拉只含辖管分组，无「未归组」项——未归组用户不在辖内）；
  - 可见成员**名下全部密钥**的报表、请求日志（含详情与 AI 小结）；
  - 「API 密钥」页对成员名下密钥只读：可查看列表与详情、通过「查看」按钮取回密钥明文、只读查看「配额」「UA 名单」与限流配置——与成员本人密钥登录时可见的内容完全一致；
  - 一切写操作均不可用，其余管理功能一律 403。
- **不能越权**：看不到未分配分组、无分组用户、应用 / 管理员 / 无绑定用户的一对一密钥的任何数据；查询条件里传别人的用户或密钥 ID 只会得到空结果（服务端按「成员属于所辖分组」强制交集）。
- **成员归属实时生效**：用户换分组后，分组管理员对其数据的可见性即时变化；仅「辖管分组集合」的调整在已登录会话的令牌过期前可能滞后（默认 24 小时，与管理员降级同一机制）。

> 部署升级提示：该角色依赖数据库迁移（`admin_users.role` 枚举扩展 + `admin_group_assignments` 新表），启动网关时自动应用，无需手动操作。

## 一对一代理（Dedicated Proxy）

一对一专用密钥（`ded_sk_`）绑定单个上游服务商，网关做**纯透传转发**：替换域名与 API 密钥，路径、请求体、查询参数原样保留（请求体按**原始字节**转发——multipart 表单里的二进制文件如图片无损，字段名、大小写与顺序逐字节原样，图像编辑等表单类接口可放心使用）；请求头保留客户端原始格式（含字段名大小写）转发，仅替换凭证值并剥离代理链特征头（详见下文「请求头处理」）。不做协议转换。

### 使用场景

- 对接不支持标准 OpenAI/Anthropic 协议的服务商
- 需要保持客户端原始请求格式不变
- 使用第三方 SDK（如 Vercel AI SDK）直连上游

### 使用方式

1. 在管理后台创建服务商，记录其 API 地址和密钥
2. 创建 API 密钥时选择「一对一」模式（`ded_sk_`），绑定该服务商
3. 客户端将网关地址作为 base URL，请求路径与上游完全一致

```bash
# 示例：智谱 CodingPlan 的 Anthropic 兼容接口
# 上游地址：https://open.bigmodel.cn/api/anthropic/v1/messages
# 客户端配置 base URL 为 http://your-gateway:3000/api/anthropic
# SDK 自动请求 /v1/messages，网关透传到上游

curl http://your-gateway:3000/api/anthropic/v1/messages \
  -H "x-api-key: ded_sk_xxxx" \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{"model":"claude-sonnet-4-20250514","max_tokens":100,"messages":[{"role":"user","content":"你好"}]}'
```

一对一密钥支持**任意路径**，网关不做路径映射，直接拼接 `base_url + 请求路径` 转发到上游。

### 更换上游 / 轮换密钥

一对一密钥可在「API 密钥」页随时编辑，重新绑定服务商或轮换上游密钥（密钥留空表示保持不变）：

- **上游密钥自动去除首尾空白** — 从聊天记录、表格等处粘贴密钥时带入的不可见空格 / 换行会被自动清除。密钥输入框为密码格式，多余空白肉眼无法发现，而带空白的凭证会被上游直接拒绝鉴权——表现为「换绑后无法使用」且反复重试无解
- **换绑 / 轮换自动解除借调** — 若该密钥存在进行中或已预约的借调，保存换绑或轮换时自动解除并立即启用新绑定（借来的凭证属于旧上游，继续生效会让新绑定“看起来没有换成功”）；仅修改名称 / 有效期不影响借调
- 仅「一对一」密钥可配置上游服务商与密钥，其他模式的密钥提交这两个字段会被拒绝

### 请求头处理

dedicated 透传转发时保留客户端请求头的原始格式（含字段名大小写），仅做以下最小处理：

- **凭证换值不改名** — 客户端鉴权头（`Authorization` 或 `x-api-key`）保留原字段名与大小写，值替换为该密钥绑定的上游真实 key（`Authorization` 走 `Bearer …`、`x-api-key` 走裸 key）。
- **剥离代理链特征头** — 网关前方反向代理注入的 `X-Forwarded-*`、`CF-*`、`True-Client-IP`、`Via` 等“转发指纹”会被剥除——直连客户端从不发这些头，保留它们会让上游风控把请求识别为“经转发”而触发限制（这是 dedicated 代理相比直连更容易触发上游风控的常见根因）；hop-by-hop 头（`Connection`、`Keep-Alive` 等）与 `Host` 同样剥除。
- **协议头不自动补** — `anthropic-version` 等协议版本头不补全，完全以客户端为准。

同协议族透传（OpenAI→OpenAI、Anthropic→Anthropic 的兼容接口）的请求头按相同规则处理。

### 响应头

- **非流式响应**：透传上游全部响应头（仅剥 `Transfer-Encoding` / `Content-Encoding`，后者已在网关侧解压，透传会导致客户端对明文重复解压）。
- **流式（SSE）响应**：透传上游 `Content-Type` 原值（如 `text/event-stream; charset=utf-8`）——浏览器 `EventSource`、部分 SDK 与中间代理严格按该 MIME 判定 SSE，缺失会被拒。上游其余响应头不透传（`Content-Encoding` 同上、`Content-Length` 与实际转发字节不保证一致、上游 `x-request-id` 会与网关回显的 `X-Request-ID` 混淆）。
- 所有响应（含兼容接口）均回显 `X-Request-ID`（见下文「请求 ID」），供客户端与请求日志对账。

### Token 记账

dedicated 透传同样会记录每次请求的 token 用量（用于配额扣减与用量统计），优先采用上游返回的真实 `usage`。流式请求在**流结束后**统一记账并执行配额检查（超限即禁用目标，自下一个请求起返回 429；客户端中途断开的流式也按已产生的部分用量记账）。**上游未返回 usage 时默认记 0、不再估算**；若需对这种情况兜底，可在管理后台「服务商」编辑页为该服务商勾选「启用 Token 估算回退」——开启后仅对**生成类接口**（Chat Completions、Messages、Responses）按请求/响应体字符数粗估。此开关默认关闭，且对 OpenAI/Anthropic 兼容接口与一对一透传三条链路统一生效（即上文各类 chat 接口的用量统计也受同一开关控制）。**非生成类接口**（`count_tokens`、Images、Embeddings、Models 等）无论开关如何都不参与估算，只取上游真实值、无则记 0。

非生成类不估算是刻意设计：`count_tokens`（Anthropic 的预估工具、本身不计费）、图片生成（响应体含图片 base64，字符估算必然虚高；gpt-image 系列虽按 token 计费，但上游会返回真实 usage、无需估算）、向量嵌入（无 completion）等接口若走估算，会把请求体/响应体（如图片 base64）误算成巨额 token，造成虚假计费与配额虚增。客户端收到的响应始终为上游原样透传，记账口径不影响客户端可见数据。

### 请求日志

一对一密钥的请求与兼容接口一样会完整记录到请求日志：请求/响应内容、token 用量、状态码、延迟均落库，可在「请求日志」页面按状态码、服务商、密钥等筛选。流式请求从 SSE 事件中提取用量；当客户端请求 `stream: true` 但上游返回非流式错误（如 429 限流、5xx）时，该错误的状态码与响应体同样会被记录，便于排查上游限流与异常。

## 上游临时借调

一对一密钥的上游 key 额度耗尽时，管理员可临时把其他上游凭证借给该密钥使用。借调是 `api_keys` 上的旁路字段组——**原密钥凭证永不被覆盖**，还原只是清空借调字段，零丢失风险。

### 两种借调方式

| 方式 | 借用的内容 | 调用方式 | 适用场景 |
|------|-----------|---------|---------|
| **从其他一对一密钥借** | 复制来源密钥**原始绑定**的凭证快照（不受来源自身借调状态影响） | 保持一对一透传**不变**：按客户端实际调用原样转发（与原绑定服务商无关） | 同服务商换 key（最常见）；跨服务商需自行确认客户端调用方式与借来上游兼容，界面上须勾选「允许选择不同服务商的密钥」 |
| **手动指定服务商** | 该服务商的默认密钥，或手动填写的上游 key | 改走**普通密钥的调用逻辑**：虚拟模型路由 + 协议自动转换 | 跨协议借调（如 OpenAI 协议客户端借 Anthropic 上游），由网关自动转换请求 |

手动指定方式的行为契约：请求路径须为网关标准路由（`/openai/v1/*`、`/anthropic/v1/messages` 等），`model` 须为该服务商在「模型管理」登记的虚拟模型（`GET /openai/v1/models` 会相应过滤）；不再支持任意路径透传。

### 时间控制

- **开始时间** — 默认立即开始；可预约未来时刻，未到开始时间前请求照常走原上游凭证，到点后自动切换。**已过的开始时间自动视为「立即开始」**（选好时间后浏览其他选项再提交，中间的时间差不会导致被拒）
- **到期时间** — 可空（不限期，直到手动还原）；支持快捷档位（1 小时 / 2 / 4 / 8 小时 / 1 / 2 / 3 天 / 1 周，按开始时间起算）或手动填写
- **到期自动恢复** — 无定时器，最迟在该密钥下一次请求时自动恢复原上游凭证；管理员也可在借调对话框中随时「立即还原」
- **换绑即解除** — 在密钥页重新绑定服务商或轮换上游密钥时，进行中 / 已预约的借调自动解除（与重新生成密钥同口径），立即启用新绑定

借调期间 token 用量按**借用的服务商**记账（请求日志、报表自然区分）；密钥状态、网关侧配额与限流不受借调影响。

### 管理 API

```bash
# 从其他一对一密钥借（复制其原始绑定的凭证快照），2 小时后自动恢复
curl -X POST https://your-gateway/admin/api-keys/78/borrow \
  -H "Authorization: Bearer adm_sk_xxxx" \
  -H "Content-Type: application/json" \
  -d '{"sourceKeyId": 63, "expiresAt": "2026-10-31T12:00:00+08:00", "note": "向刘凤英借用"}'

# 手动指定服务商（走协议转换）；密钥留空则用该服务商的默认密钥
curl -X POST https://your-gateway/admin/api-keys/78/borrow \
  -H "Authorization: Bearer adm_sk_xxxx" \
  -H "Content-Type: application/json" \
  -d '{"providerId": 2, "upstreamApiKey": "sk-...", "startAt": "2026-10-31T09:00:00+08:00"}'

# 跨服务商从密钥借用须显式确认（防误操作）
curl -X POST https://your-gateway/admin/api-keys/78/borrow \
  -H "Authorization: Bearer adm_sk_xxxx" \
  -H "Content-Type: application/json" \
  -d '{"sourceKeyId": 14, "allowCrossProvider": true}'

# 手动还原（幂等）
curl -X DELETE https://your-gateway/admin/api-keys/78/borrow \
  -H "Authorization: Bearer adm_sk_xxxx"
```

管理后台「API 密钥」页：一对一密钥行有「借调」按钮，列表「上游」列显示借调状态（进行中 / 已预约 / 已过期）、借自哪个密钥与到期时间。

### 用户自助借调

密钥登录用户（见[用户密钥登录](#用户密钥登录受限查看)）之间可以**自行协商**借用彼此一对一密钥的上游凭证，全程无需管理员介入。生效机制与管理员借调完全一致（凭证快照 + 预约开始 + 到期自动恢复，原凭证永不被覆盖），差别只在授权人——由**被借用密钥的主人**在后台审批：

1. **发起申请**：用户在「API 密钥」页顶部「发起借用申请」，选择自己的一对一密钥（借用落在它上面）、要借用的他人一对一密钥、借用时间窗与备注说明，提交后等待对方处理（同一对密钥同时只能有一个待处理申请，避免重复打扰）；
2. **对方审批**：被借用方登录后，「API 密钥」页顶部会醒目提示收到的申请（申请人、双方密钥、时间窗、备注），选择**同意**（确认后立即生效，或按预约的开始时间生效）或**拒绝**；
3. **提前结束**：同意后借出方可随时「收回借出」、借入方可随时「提前归还」，无需等到期。

约束与边界：

- 默认**仅限同服务商**的一对一密钥之间借用（透传借用不转换协议，跨服务商的兼容性由网关替用户把关）；发起时勾选「允许选择不同服务商的密钥」可跨服务商借用——按客户端实际调用方式原样透传，与借来上游的协议兼容性需自行确认（如 OpenAI 协议请求打到 Anthropic 端点会 4xx）；需网关自动协议转换请联系管理员改用手动指定方式；
- **到期时间必填**（自助借出不宜不限期），到期自动恢复原凭证；借用的是对方密钥**原始绑定**的凭证快照（与管理员借调同口径，不受对方自身借调状态影响）；
- 只能借用**绑定到其他用户名下**的一对一密钥（无主密钥没有审批人）；申请者名下待处理申请上限 20 条；
- 申请只是流程记录：同意后借调的实际状态以密钥上的实时借调为准，管理员换绑 / 还原等操作不会回写申请记录；
- **列表显示窗口**：待处理的申请和借期未过的已同意申请始终显示（有待办或「提前归还 / 收回」入口）；已终结的申请按各自的终结时刻短暂留痕——**已撤回的显示 15 分钟**（操作确认），已拒绝 / 已提前结束 / 借期已过的显示 **1 天**（供回看结果），之后不再显示（数据不删，历史仍可经智能分析查询）。

## 模型路由

请求中的 `model` 字段按以下优先级解析：

1. **虚拟模型表** — 查询 `virtual_models` 表匹配 `modelId`，获取实际服务商和模型名
2. **前缀兜底** — 未匹配到虚拟模型时按前缀分配：
   - `gpt-`、`o1-`、`o3-`、`text-embedding-`、`dall-e-` → OpenAI
   - `claude-` → Anthropic
   - `qwen-` → DashScope

## 管理 API

管理接口使用管理员密钥（`adm_sk_`）或 JWT 鉴权：

```bash
# 创建应用密钥
curl -X POST https://your-gateway/admin/api-keys \
  -H "Authorization: Bearer adm_sk_xxxx" \
  -H "Content-Type: application/json" \
  -d '{"mode": "app", "name": "my-app", "appId": 1}'

# 撤销密钥（重新生成的前置步骤——两步闸防误改）
curl -X POST https://your-gateway/admin/api-keys/42/revoke \
  -H "Authorization: Bearer adm_sk_xxxx"

# 重新生成密钥（仅对已撤销的密钥可用，否则 400）
# 旧密钥已在撤销时失效；换新密钥并恢复激活，配置原样保留，
# 已过期的有效期自动清除；新明文仅本次响应返回一次
curl -X POST https://your-gateway/admin/api-keys/42/regenerate \
  -H "Authorization: Bearer adm_sk_xxxx"
# → {"data": { ..., "status": "active", "plainText": "app_sk_newsecret..."}}

# 查询终端用户用量
curl "https://your-gateway/admin/usage/by-app-user?appId=1" \
  -H "Authorization: Bearer adm_sk_xxxx"
```

## 多实例部署

网关设计为**无状态**水平扩展——所有跨实例共享状态都落 Redis，可在 k8s 中直接增加副本数扩容，无需额外配置。

### Redis 共享状态

| 用途 | 说明 |
|------|------|
| 限流令牌桶 | QPS/RPM 计数跨实例共享，N 副本不会把限流放大 N 倍 |
| 配额缓存 | 乐观递增走 Lua 原子操作，多 pod 看到同一配额增量 |
| 归档选主锁 | 每天归档全局只跑一次（按 UTC 日期选主，避免 N pod 重复扫表） |
| 迁移锁 | 滚动更新含新迁移时，多 pod 串行化 DDL，杜绝并发建表 |

Redis 是**强依赖**：启动时 ping 不通即 `exit(1)`；运行时短暂抖动则 **fail-open** 降级——限流放行、配额预检回退直查数据库（准确）、归档/迁移跳过本次下周期重试。因此生产 Redis 须保证高可用（阿里云 Tair / ElastiCache / Sentinel / Cluster）。

### 容器部署注意

- **MySQL 连接数**：`max_connections ≥ 10 × 副本数 + 余量`（每副本连接池上限 10）；ioredis 每副本默认 1 连接，不构成压力
- **优雅下线**：流式上游超时兜底 1 小时，k8s 需配 `terminationGracePeriodSeconds: 3700`，否则长流式生成会在默认 30s 被强杀
- **时区**：容器 `TZ` 可任意设置——归档锁 key 与 runHour 强制走 UTC，数据库连接 session 也钉死 UTC，时间逻辑不依赖进程时区（`TZ` 仅影响日志时间戳）
- **自动迁移**：启动时自动应用迁移（分布式锁串行化），生产无需手动 `pnpm db:migrate`

### 本地验证（无需 k8s）

```bash
# 共享同一 MySQL + 同一 Redis，起两个实例
PORT=3001 node --env-file=.env --import tsx src/index.ts &
PORT=3002 node --env-file=.env --import tsx src/index.ts &

# 同一 api_key 轮询打 :3001/:3002，合计超 QPS 后开始 429——验证限流跨实例共享
# fail-open：docker stop gw-redis 后限流仍放行（非 429）、配额预检回退 DB、归档 tick 跳过
```

## 开发

```bash
# 后端开发（热重载）
pnpm dev

# 前端开发
pnpm --filter llm-gateway-dashboard dev

# 运行测试
pnpm test

# 单个测试文件
pnpm exec vitest run tests/openai-provider.test.ts

# 构建生产版本
pnpm build

# 数据库迁移
pnpm exec drizzle-kit generate   # 生成迁移
node --env-file=.env --import tsx src/db/migrate.ts   # 执行迁移（勿用 pnpm db:migrate：该脚本不加载 .env，会在 jwt.secret 配置校验失败）
pnpm db:seed                     # 填充初始数据

# 开发本地容器构建与推送（示例）
docker build --provenance=false -t swr.cn-south-1.myhuaweicloud.com/anjoyfood/my-llm .
docker push swr.cn-south-1.myhuaweicloud.com/anjoyfood/my-llm
```

### 临时连生产环境调试

需要用生产数据排查问题时，基于通用模板生成 `.env.prod` 填入真实凭证（**该文件已被 `.gitignore` 忽略，绝不入库**）：

```bash
cp .env.example .env.prod    # Windows: copy .env.example .env.prod
# 编辑 .env.prod：填入生产的 MySQL / Redis / JWT 配置；
# PORT 建议改 3010（避开本地 dev 的 3000），NODE_ENV 保持 development
```

临时调用：

```bash
# 只查数据（推荐）：跑一次性脚本，不起服务
node --env-file=.env.prod --import tsx scripts/<你的脚本>.ts

# 起一个连生产的本地网关实例
tsx --env-file=.env.prod src/index.ts
```

注意：

- 起完整服务会执行数据库迁移（幂等）并启动日志归档调度（与生产共用 Redis 锁，互斥不重复）；仅查数据建议用一次性脚本。
- 本地实例与生产共享同一 Redis（`REDIS_KEY_PREFIX` 与生产一致），调试期间的请求会真实计入生产配额与日志。
- `NODE_ENV` 保持 `development`（本地日志走 pino-pretty，不触发生产行为）。
- 用完即删 `.env.prod`；凭证若已外泄，先去生产侧轮换。

- **后端**：Hono + Drizzle ORM + MySQL + Pino
- **前端**：Next.js 16 + React 19 + shadcn/ui + Tailwind CSS + Recharts + Mermaid
