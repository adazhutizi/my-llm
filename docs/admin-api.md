# 管理 API 对接文档（对接密钥 sys_sk_）

供外部系统（运维平台 / 计费系统等）调用网关管理接口的对接文档。凭证为**静态对接密钥**（`sys_sk_` 前缀），由**超级管理员**在管理后台「对接密钥」页创建分配（普通管理员无权管理对接密钥）。本文所有参数与响应字段均以路由源码为准逐一核对。

---

## 1. 认证与权限

### 认证方式

```bash
Authorization: Bearer sys_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
# 也接受 x-api-key: sys_sk_...（与 LLM 接口同款兼容头）
```

- 静态长期有效（创建时可选过期时间），**无需登录换 JWT、无续期逻辑**；撤销即时生效（401）
- 仅可调用 `/admin/*` 管理接口；**不能**调用 LLM 接口（`/openai/*`、`/anthropic/*`）

### 权限模型（两层，均在服务端收口）

| 层 | 规则 | 违反时响应 |
|---|---|---|
| 读写档位 | `readonly` = 仅查询（GET/HEAD + 查询型 POST，见下节）；`readwrite` = 全方法 | `403 {"error":"对接密钥为只读权限，不允许 POST 请求"}` |
| 资源白名单 | 仅可访问创建时勾选的资源（= URL 第一段） | `403 {"error":"对接密钥未授权访问资源「users」"}` |

可授权资源（12 项）：`users`、`user-groups`、`apps`、`api-keys`、`providers`、`models`、`usage`、`reports`、`logs`、`quotas`、`rate-limits`、`ua-policies`。

**不可授权**（永远 403）：`admins`（管理账户）、`auth`（登录）、`analysis`（智能分析）、`borrow-requests`（自助借调）、`api-tokens`（对接密钥自身——静态密钥能创建静态密钥就是提权）。

> **scope 匹配按 URL 第一段**，注意两类特殊路径：① 配额查询 `GET /admin/quotas/api_keys/:id` 第一段是 `quotas`（需勾 quotas）；② 配额恢复 `POST /admin/api_keys/:id/restore` 第一段是 `api_keys`（下划线，**不在白名单**）——`sys_sk_` 无法恢复 API 密钥的配额，只能恢复 `users` / `apps`（对应 scope + readwrite）。

---

## 2. 通用约定（对接必读）

### 查询端点支持 POST payload（WAF 友好，推荐）

usage 全部 8 个端点、reports 全部 5 个端点、logs 列表（`/admin/logs`）同时支持 **GET（query string）与 POST（JSON body）**——参数名完全同名同义（下文各表的「过滤参数」对两种形态都适用），POST 时数值字段可直接传 JSON number。**经企业 WAF 的外部系统一律推荐 POST**：URL query 中的搜索串、请求路径、UA 片段等复杂值是 WAF 规则的高频误杀对象，body 传输不经过 URL 检查。

- POST body 非合法 JSON → 400（不会静默按「无过滤」全表扫描）
- **只读密钥可正常使用 POST 查询**：查询语义的 POST 在服务端精确路径白名单内（`QUERY_POST_ENDPOINTS`，子路径不误放行）；写语义的 POST（创建 / 归并 / AI 小结 / 配额恢复等）仍要求 readwrite

### 响应信封（三种形态）

| 形态 | 端点 | 示例 |
|---|---|---|
| `{ "data": T }` | 单对象 / 统计 / 无分页数组 | `{"data": {...}}` |
| `{ "data": [...], "pagination": {...} }` | 分页列表（部分还带 `summary`） | `{"data": [...], "pagination": {"page":1,"pageSize":20,"total":57}}` |
| 无信封 | 配额恢复 / 配额查询 / UA 名单删除 | `{"success": true}` |

### ⚠ 数值类型：SUM 聚合字段可能是字符串

MySQL `SUM()` 经驱动返回 DECIMAL 字符串。**`/admin/usage/*` 的 overview / trends / by-model 以及用户/应用详情内嵌的 `usage` 汇总**未做数字包装，这些字段在 JSON 中是**数字型字符串**（如 `"12345"`）；`/admin/reports/*` 与 `by-app-user` / `by-feature` 则是真 number。**对接侧对所有 token/请求数字段统一做 `Number(v)` 解析最稳妥。**

### 时间约定

- 响应时间字段：UTC ISO 字符串（带 `Z`），北京时间 = UTC+8
- 过滤参数 `startDate` / `endDate`：传 ISO 8601；非法串不会报参数错误（返回空集或 500，取决于端点）
- 配额「今天 / 本月」、报表时间分桶均按**北京时间**切边；趋势 `timeBucket` 格式：hour=`YYYY-MM-DD HH:00:00`、day=`YYYY-MM-DD`、week=`YYYY-%u`（如 `2026-51`）、month=`YYYY-MM`

### 用户过滤：identifier 优先

外部系统的自然锚点是**用户标识 `identifier`**（对外唯一；username 可重名、内部 id 不可见）。所有带 `userId` 的查询端点均接受 `identifier` 等价替换：服务端按 identifier 精确换算 id；两者**互斥**（同传 400）；identifier 不存在返回空结果（全 0 / 空数组，不 404）。

### 错误与状态码

- 错误体：`{ "error": "<消息>" }`（认证类 401 是 `{ "error": { "message": "..." } }`）
- `400` 参数错误 / 状态前置不满足；`401` 密钥无效、撤销、过期；`403` 权限不足；`404` 不存在（受限资源不透露存在性）；`409` 并发冲突（仅 regenerate）
- **入参防御等级不一**（对接方自查）：`page`/`pageSize` 传非数字会 NaN 下传（可能 500）；枚举字段（status 等）路由层不校验，非法值 500；部分唯一约束冲突未捕获（500 而非 400，见各节标注）

### 字符串与 trim

users（username/identifier）、user-groups（name）、providers（apiKey）、api-keys（上游凭证）会自动 trim；其余字段不 trim，超 varchar 长度由 DB 拒绝（500）。

---

## 3. 端点详细说明（按授权资源）

> 「过滤参数」表对 GET（query）与 POST（JSON body）同样适用，字段同名同义。

### 3.1 users — 用户管理

**用户对象**：`{ id, username（允许重名）, identifier（全局唯一锚点）, status: 'active'|'disabled'|'quota_exceeded', groupId: number|null, createdAt, updatedAt }`

#### GET /admin/users — 分页列表

| 过滤参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| page | number | 否 | 1 | 传数字 |
| pageSize | number | 否 | 20 | |
| search | string | 否 | - | trim 后对 username **或** identifier LIKE 模糊（通配符转义为字面量） |
| groupId | number | 否 | - | 精确；NaN 忽略 |

响应：`{data: [用户对象], pagination}`，排序 createdAt DESC。

#### POST /admin/users — 创建

| Body | 类型 | 必填 | 校验 | 说明 |
|---|---|---|---|---|
| username | string | 是 | trim 非空 | varchar 100 |
| identifier | string | 是 | trim 非空、UNIQUE | varchar 255；冲突 400「用户标识已存在」 |
| groupId | number | 否 | 非 number 一律归 null | 可创建后 PATCH 指派 |

响应：201 `{data: 用户对象}`。

#### GET /admin/users/:id — 详情（含历史用量）

id 非数字 400；不存在 404。响应 `data` = 用户对象 + `usage`（**全部历史、无时间过滤**）：`totalTokens` / `totalPromptTokens` / `totalCompletionTokens` / `totalCacheReadTokens` / `totalCacheCreationTokens` / `totalRequests` / `totalErrors` —— ⚠ **数字型字符串**。

#### PATCH /admin/users/:id — 部分更新（全可选）

| Body | 类型 | 说明 |
|---|---|---|
| username | string | trim 后空串 400 |
| identifier | string | 改撞他人 400「用户标识已存在」 |
| status | string | `'active'` / `'disabled'`；**禁用是删除前置**；非法值 500 |
| groupId | number\|null | **三态**：缺省=不变、null=移出分组、number=指派 |

#### DELETE /admin/users/:id — 删除（须先禁用）

`status='active'` 时 400「用户正在使用中，请先禁用后再删除」。响应 `{data: {message: 'User deleted'}}`。

### 3.2 user-groups — 用户分组

**分组对象**：`{ id, name（UNIQUE）, description: string|null, memberCount: number, createdAt, updatedAt }`（创建/更新响应不含 memberCount）。

| 方法与路径 | Body / 过滤参数 | 说明 |
|---|---|---|
| GET /admin/user-groups | - | 全量（无分页），含 memberCount |
| POST /admin/user-groups | `{ name（必填 trim 非空，UNIQUE，冲突 400）, description? }` | 201 |
| PATCH /admin/user-groups/:id | `{ name?（空串 400）, description?（null=清空） }` | 空原样返回 |
| DELETE /admin/user-groups/:id | - | **无前置条件**；事务内成员 groupId 置 null（用户保留）→ 删管理员分配 → 删分组 |

### 3.3 apps — 应用管理

**应用对象**：`{ id, name（可重名）, description, ownerId: number|null, status: 'active'|'disabled'|'quota_exceeded', createdAt, updatedAt }`

| 方法与路径 | 参数 | 说明 |
|---|---|---|
| GET /admin/apps | `?page&pageSize&search（name 或 description 模糊）` | 分页 |
| POST /admin/apps | `{ name（必填，不 trim）, description?, ownerId? }` | 201 |
| GET /admin/apps/:id | - | 详情含 `users[]`（app_users 全行：externalUid/displayName）、`features[]`、`usage`（⚠ 字符串数字） |
| PATCH /admin/apps/:id | `{ name?, description?（null=清空）, status? }` | |
| DELETE /admin/apps/:id | - | 须先禁用，否则 400 |
| POST /admin/apps/:id/users | `{ externalUid（必填）, displayName? }` | ⚠ 重复添加撞 UNIQUE **未捕获 → 500**，先查重 |
| PATCH /admin/apps/:id/users/:uid | `{ displayName（必填，null=清空） }` | ⚠ 行不存在时 200 且无 `data` 键 |
| DELETE /admin/apps/:id/users/:uid | - | 幂等 |
| GET /admin/apps/:id/features | - | 功能标识列表 |
| PATCH /admin/apps/:id/features/:featureId | `{ displayName（必填，null=清空） }` | 同上无 data 语义 |
| DELETE /admin/apps/:id/features/:featureId | - | 幂等 |

### 3.4 api-keys — API 密钥管理

**密钥对象**（列表/详情脱敏——不含明文与上游凭证）：`{ id, keyPrefix, mode: 'user'|'app'|'admin'|'dedicated', name, status: 'active'|'revoked'|'expired'|'quota_exceeded', userId, appId, providerId, permissions, expiresAt, createdAt, user: {id, username, identifier?}|null, app: {id, name}|null, provider: {id, name}|null, hasBorrowedKey: 0|1, borrow: { active, scheduled, expired, mode: 'passthrough'|'provider', providerId, providerName, fromKeyId, fromKeyName, startedAt, expiresAt, note }|null }`

#### GET /admin/api-keys — 分页列表

| 过滤参数 | 类型 | 说明 |
|---|---|---|
| page / pageSize | number | 默认 1 / 20 |
| mode | string | `user` / `app` / `admin` / `dedicated` |
| status | string | `active` / `revoked` / `expired` / `quota_exceeded` |
| userId / appId | number | 精确 |
| groupId | number | 归属用户属于该分组（无主密钥天然排除） |
| search | string | trim 后 LIKE 匹配 name **或** keyPrefix（转义） |

#### POST /admin/api-keys — 创建（**明文仅返回一次**）

| Body | 类型 | 必填 | 说明 |
|---|---|---|---|
| mode | string | **是** | 枚举，决定前缀 usr_sk_ / app_sk_ / adm_sk_ / ded_sk_ |
| name | string | 否 | 默认 `` `${mode}-key` `` |
| userId | number | mode=user **是** | |
| appId | number | mode=app **是** | |
| providerId | number | mode=dedicated **是** | 绑定服务商（透传取 baseUrl origin） |
| upstreamApiKey | string | mode=dedicated **是** | 上游凭证，自动 trim |
| expiresAt | string(date) | 否 | null=永不过期；**无格式校验**（非法串 500） |
| permissions | object | 否 | 含 `modelPolicy` 时 Zod 校验（畸形 400），整体替换 |

**permissions.modelPolicy 结构**：

```json
{
  "mode": "all | allow | block",
  "models": ["gpt-4o", "..."],
  "limits": {
    "gpt-4o": { "dailyTokens": 1000000, "monthlyTokens": null }
  }
}
```

- `allow`=仅名单内可用、`block`=名单内禁用；判定按请求体 `model` 字符串
- `limits.<模型>.dailyTokens / monthlyTokens`：正整数或 null（不限），北京时间切边；超限仅 429 拦截

响应 201：`{data: {...行, plainText: "usr_sk_...（47 字符）"}}` —— **plainText 仅此一次**。

#### 其余端点

| 方法与路径 | 参数 | 说明 |
|---|---|---|
| GET /admin/api-keys/:id | - | 详情（多 user.identifier） |
| GET /admin/api-keys/:id/secret | - | `{data: {id, keySecret}}` 取回明文；不存在/越权 404 |
| PATCH /admin/api-keys/:id | `{ name?, permissions?（整体替换）, expiresAt?（null/空串=清除）, upstreamApiKey?（仅 dedicated；纯空白 400）, providerId?（须存在） }` | **带 providerId 或 upstreamApiKey（换绑/轮换）会先解除借调**；只改 name/expiresAt 不清 |
| POST /admin/api-keys/:id/revoke | - | 撤销；重复调用 no-op 成功 |
| POST /admin/api-keys/:id/regenerate | - | **仅 revoked 可用**（否则 400「请先撤销」）；并发抢先后 **409**；新明文仅此一次；顺带清借调与已过期 expiresAt |
| DELETE /admin/api-keys/:id | - | 仅非 active 可删（否则 400「请先撤销」） |
| POST /admin/api-keys/:id/borrow | 见下 | 设置/替换上游借调（仅 dedicated） |
| DELETE /admin/api-keys/:id/borrow | - | 手动还原，幂等 |

**borrow Body**（两种来源二选一）：

| 字段 | 类型 | 说明 |
|---|---|---|
| sourceKeyId | number | 从其他一对一密钥借：复制来源**原始绑定凭证**快照（不看来源借调状态）；不能等于自身；跨服务商须同时传 `allowCrossProvider: true`（否则 400） |
| providerId | number | 手动指定服务商（走模型路由+协议转换）；`upstreamApiKey` 可选（留空借该服务商默认密钥，未配默认 400） |
| startAt | string(date)\|null | 已过去的时刻（>60s 前）**自动归一化为 null=立即开始**；可预约未来 |
| expiresAt | string(date) | 须 >now 且 >startAt（否则 400）；null=不限期 |
| note | string | trim 后 200 字符 |

### 3.5 providers — 服务商

**对象**：`{ id, name（UNIQUE）, apiType: 'openai'|'anthropic', baseUrl, apiKeyEnc: string|null, config: object|null, isActive, createdAt }` —— ⚠ **`apiKeyEnc` 为历史命名，实存明文默认上游密钥，列表/详情原样返回（敏感）**。`config` 已知键：`estimateFallback`（boolean，Token 估算回退开关）。

| 方法与路径 | 参数 | 说明 |
|---|---|---|
| GET /admin/providers | - | 全量（无分页） |
| POST /admin/providers | `{ name（必填）, baseUrl（必填）, apiType?（默认 openai）, apiKey? 或 apiKeyEnc?（两键名都接受；null/空白=null）, config?, isActive?（默认 true） }` | ⚠ name 撞 UNIQUE 未捕获 → 500 |
| PATCH /admin/providers/:id | 同上全可选；`apiKey: null`=清除默认密钥 | 轮换默认密钥入口 |
| DELETE /admin/providers/:id | - | 须先 `isActive=false`（否则 400） |

### 3.6 models — 虚拟模型

**对象**：`{ id, modelId（UNIQUE，客户端请求的模型名）, displayName, provider（服务商 name 字符串，不校验存在）, realModel（上游真实模型名）, fallbacks: string[]|null（降级链=虚拟模型 id 数组）, isActive, createdAt }`

| 方法与路径 | 参数 | 说明 |
|---|---|---|
| GET /admin/models | - | 全量（无分页） |
| POST /admin/models | `{ modelId, displayName, provider, realModel（四项必填）, fallbacks?, isActive? }` | ⚠ modelId 撞 UNIQUE → 500 |
| PATCH /admin/models/:id | 同上全可选 | 改 modelId 即改客户端调用名（在用客户端会 404） |
| DELETE /admin/models/:id | - | 须先 `isActive=false` |

### 3.7 usage — 用量统计（数据源 = usage_records 小时聚合表；GET/POST 双方法）

⚠ **本组 overview / trends / by-model 的 SUM 字段是数字型字符串**；by-key / by-app / by-user 返回原始列（真 number）；by-app-user / by-feature 已包装（真 number）。

| 端点（GET 或 POST） | 过滤参数 | 响应要点 |
|---|---|---|
| /admin/usage/overview | `startDate&endDate&apiKeyId&appId` + `userId` 或 `identifier`（均可选，**强烈建议传时间窗**） | 单行：totalTokens / totalPromptTokens / totalCompletionTokens / totalCacheReadTokens / totalCacheCreationTokens / totalRequests / totalErrors（字符串） |
| /admin/usage/trends | 同上 + `granularity`（hour/day/week/month，默认 day） | ⚠ **granularity 无校验，传错值 500**；数组按 timeBucket 升序，字段同 overview |
| /admin/usage/by-key | `apiKeyId`（**必填**，缺 400）+ 时间窗 | 逐小时明细（recordTime/model/token 字段，真 number），**无分页无 LIMIT**——务必传时间窗 |
| /admin/usage/by-app | `appId`（**必填**）+ 时间窗 | 同上 |
| /admin/usage/by-user | `userId` 或 `identifier`（**至少一个**，缺 400）+ 时间窗 | 同上 |
| /admin/usage/by-users | **批量工号对账**：`identifiers`（数组，POST body；GET 用逗号分隔或重复参数）或 `userIds`，二选一互斥，**最多 200 个/次** + 时间窗；可选 **`groupBy: "model"`**（多用户×模型细分：每用户多一个 `models` 明细数组，按 totalTokens 降序，用户层总量=各模型之和，无用量用户 `models` 为空数组） | 每用户一行汇总（含 identifier/username）；**无用量也返回全 0 行**；未命中的工号单列 `missing` 数组；行序=请求顺序；**全字段真 number**（本端点无字符串包袱） |
| /admin/usage/by-model | `startDate&endDate` + `userId` 或 `identifier` + `apiKeyId&appId`（**按用户×模型聚合**，如「某用户各模型用量」） | 按 model GROUP BY（字符串数字），无排序无 LIMIT |
| /admin/usage/by-app-user | `appId?&featureId?&search?（模糊 app_user_id 或备注）&时间窗&page&pageSize` | `{data, summary, pagination}`，数据源 request_logs，真 number，totalTokens DESC |
| /admin/usage/by-feature | `appId?&appUserId?&search?&时间窗&page&pageSize` | 同上构，按 (appId, featureId) 分组 |

### 3.8 reports — 报表分析（数据源 = request_logs 明细，全真 number；GET/POST 双方法）

五端点共用过滤参数（与日志列表同词表）：

| 过滤参数 | 类型 | 说明 |
|---|---|---|
| startDate / endDate | ISO | **强烈建议传**（唯一能吃 created_at 索引的条件） |
| apiKeyId / appId / userId / groupId / statusCode | number | 精确（0/畸形丢弃）；groupId 经子查询、排除无主日志 |
| identifier | string | **用户标识**（userId 的对外等价形式，互斥同传 400；不存在→空结果） |
| model / provider | string | 精确（虚拟模型名 / 服务商名） |
| appUserId / featureId | string | 精确 |
| requestPath / userAgent | string | LIKE 模糊（**值中 `%`/`_` 按通配符生效**）；要求 JOIN details，已物理清除的日志不匹配 |
| hideArchived | `'true'` 字面量 | 只留未归并行 |

| 端点（GET 或 POST） | 额外参数 | 响应 data |
|---|---|---|
| /admin/reports/overview | - | `{totalRequests, totalErrors, errorRate（0–1 小数，展示 ×100）, avgLatencyMs, totalTokens, totalPromptTokens, totalCompletionTokens, totalCacheReadTokens, totalCacheCreationTokens}` |
| /admin/reports/trends | `granularity`（有校验，非枚举回落 day） | 数组（LIMIT 100000）：timeBucket + 上述字段（无 errorRate/延迟） |
| /admin/reports/by-model | - | `[{key: string|null（NULL=未知）, totalRequests, totalErrors, totalTokens, ...}]`，Token 降序 LIMIT 50 |
| /admin/reports/by-provider | - | 同上（key=provider 名，借用期间记借用方） |
| /admin/reports/by-status | - | `[{statusClass: number|null（FLOOR(status/100)*100；NULL=无响应日志）, totalRequests, totalTokens}]` |

### 3.9 logs — 请求日志

#### GET 或 POST /admin/logs — 列表（14 维过滤 + 分页）

过滤参数同 3.8 的共用表 + `page`/`pageSize`（默认 1/20）。响应 `{data, pagination}`，排序 `createdAt DESC, id DESC`（稳定分页）。行字段：`id, requestId, apiKeyId, appId, userId, appUserId, featureId, model, provider, statusCode（dedicated 无响应为 null）, latencyMs, promptTokens, completionTokens, cacheReadTokens, cacheCreationTokens, isStream, errorMessage, createdAt, archivedAt（非 null=已归并）, mergedInto（归并目标 requestId）, requestPath, userAgent`。

#### GET /admin/logs/:requestId — 详情

`data` = request_details 整行 + `aiSummary`（**仅已有缓存**，不触发生成）：`requestMethod, requestPath, requestHeaders（明文、原始大小写）, requestBody（归并后 null）, responseStatus, responseHeaders（小写）, responseBody（流式=合成 {model, content, stream_chunk_count, usage}）, streamChunks, streamChunkCount, clientIp, userAgent, latencyMs, createdAt, archivedAt, mergedInto, aiSummary`。404：`Request not found` / `Request detail not found`。

#### POST /admin/logs/:requestId/summary — AI 小结（readwrite）

Body `{ force?: boolean }`（默认走 30 天缓存）。**前置**：系统设置已配日志分析模型（否则 400）。响应 `{summary, meta: {model, provider, promptTokens, completionTokens, sharded, shardCount, generatedAt}}`。消耗真实上游 token。

#### POST /admin/logs/archive — 手动归并（⚠ 运维操作，readwrite，慎用）

Body 全可选：`{ retentionDays?（默认 0=含当天）, sessionTimeoutMin?（默认 10080）, batchSize?（默认 200，**勿调大**——单行可超 1MB，过大会 OOM） }`。**会物理删除**超期行（details 默认 30 天、logs 默认 180 天，保留期在系统设置改）。响应 `{scanned, cleaned, kept, deleted, deletedLogs, cutoff}`。

#### GET /admin/logs/filter-options

`{data: {models: string[], providers: string[]}}`（去重值）。

### 3.10 quotas — 配额

#### GET /admin/quotas/:type/:id — 配额状态（无信封）

`type` ∈ `api_keys` / `users` / `apps`（下划线）。响应顶层对象：

```json
{
  "type": "api_key", "id": 5, "status": "active",
  "limits": { "dailyTokens": 1000000, "monthlyTokens": null },
  "usage": {
    "today":  { "tokens": 123456, "percentage": 12 },
    "month":  { "tokens": 9876543, "percentage": 9 },
    "lastMonth": { "tokens": 8765432 }
  },
  "modelPolicy": { "mode": "allow", "models": ["..."], "limits": {} },
  "models": [ { "model": "gpt-4o", "limits": {"dailyTokens": null, "monthlyTokens": null}, "todayTokens": 0, "monthTokens": 0 } ]
}
```

（`modelPolicy` / `models` 仅 type=api_keys；usage 按北京时间切边；tokens 为 `usage_records.total_tokens` 求和。）

#### POST /admin/:type/:id/restore — 恢复配额（无信封，readwrite）

实际路径 `POST /admin/users/:id/restore` 等。**仅 `quota_exceeded` 状态可恢复**（否则 400 `not_quota_exceeded`，不幂等）。响应 `{success: true, type, id, previousStatus: 'quota_exceeded', newStatus: 'active'}`。

### 3.11 rate-limits — 限流与 Token 配额

一张表同时承载限流（rpm/qps）与 Token 限额（dailyTokens/monthlyTokens）——`GET /admin/quotas` 的 `limits` 即读这里。

#### GET /admin/rate-limits

`?targetType=global|app|user|api_key&targetId`（均可选可组合；**global 行 targetId=null**）。响应 `{data: [{id, targetType, targetId, rpm, qps, dailyTokens, monthlyTokens, createdAt, updatedAt}]}`。

#### PUT /admin/rate-limits — upsert（readwrite）

| Body | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| targetType | string | **是** | - | 枚举，否则 400 |
| targetId | number\|null | 否 | null | **global 必须不传或 null**（唯一键是 targetId IS NULL）；非 global 须传具体 id |
| rpm | number | 否 | 60 | |
| qps | number | 否 | 10 | |
| dailyTokens | number\|null | 否 | null | 日 Token 限额（北京切边） |
| monthlyTokens | number\|null | 否 | null | 月 Token 限额 |

更新返回 200、新建 201，均 `{data: 行}`；**写后立即生效**（主动失效缓存）。无 DELETE——清除限额=PUT 置 null。

### 3.12 ua-policies — UA 黑白名单

#### GET /admin/ua-policies

`?targetType&targetId`（同上）。响应 `{data: [{id, targetType, targetId, mode: 'block'|'allow', patterns: string[], createdAt, updatedAt}]}`。

#### PUT /admin/ua-policies — upsert（readwrite）

| Body | 类型 | 必填 | 校验 | 说明 |
|---|---|---|---|---|
| targetType | string | **是** | 枚举 | |
| targetId | number | **非 global 必填** | 正整数；global 传了也会存 null | |
| mode | string | **是** | `block`（命中即拒）/ `allow`（必须命中） | |
| patterns | string[] | **是** | 每条 1~512 字符、最多 100 条；**allow+空数组 400** | 正则源串，运行时 `i` 大小写不敏感 |

⚠ 每条 pattern 额外过危险正则校验（400 带下标）：语法错误 / 括号深度 >10 / 量词总数 >32 / 嵌套量词形态（`(a+)+` 类）。空 UA 按 `''` 参与匹配（`^$` 可拦无 UA 客户端）。

#### DELETE /admin/ua-policies（readwrite）

Query `targetType`（必填）+ `targetId`（非 global 必填）。**幂等**，响应 `{success: true}`（无信封）。

---

## 4. 对接方注意事项汇总

1. **数值解析**：所有 token / 请求数字段统一 `Number(v)`（部分端点是字符串）。
2. **唯一冲突响应不一**：users / user-groups 友好 400；providers（name）、models（modelId）、apps 的 app 用户（externalUid）冲突是 **500**——先查重再创建。
3. **枚举与长度**：status / apiType 等非法值 500；超 varchar 长度 500。
4. **分页参数**：`page`/`pageSize` 传真数字（非数字会 NaN 下传）。
5. **granularity**：reports 侧有校验（回落 day）；**usage/trends 传错值 500**。
6. **时间窗**：所有统计/日志端点 startDate 均非强制，但**不传 = 全表扫描**，大库可能超时——始终传时间窗。
7. **无分页端点**：`by-key`/`by-app`/`by-user` 逐小时明细、`usage/by-model`、`user-groups`、`providers`、`models` 均无分页无 LIMIT。
8. **删除类端点的共同前置**：users / apps 须先禁用；providers / models 须先停用；api-keys 须先撤销。
9. **明文仅一次**：api-keys 创建与 regenerate 的 `plainText`；取回走 `/secret`。
10. **LIKE 参数**：logs/reports 的 `requestPath`/`userAgent` 值中 `%`/`_` 是通配符；usage 的 `search` 已转义为字面量。
11. **WAF 环境**：查询一律用 POST body（见第 2 节）；只读密钥同样可用。

---

## 5. 完整对接示例：查询用户近半年用量

以「查询用户标识 `0012259` 近半年用量」为例（只读密钥 + `usage` scope 即可完成，无需其他权限）。

### 前置条件

- 管理员在「对接密钥」页创建密钥：权限**只读**、授权范围勾**用量统计**（usage）
- 密钥明文（`sys_sk_` 开头）仅创建时显示一次，先保存
- 直接用 `identifier` 查询——**无需知道内部 userId**，也不需要 `users` 权限

### 调用一：近半年汇总

```bash
curl -X POST "http://your-gateway:3000/admin/usage/overview" \
  -H "Authorization: Bearer sys_sk_xxx..." \
  -H "Content-Type: application/json" \
  -d '{
    "identifier": "0012259",
    "startDate": "2026-06-18T00:00:00.000Z",
    "endDate": "2026-12-18T08:00:00.000Z"
  }'
```

原始响应：

```json
{"data":{"totalTokens":"93784145","totalPromptTokens":"10548682","totalCompletionTokens":"1142407","totalCacheReadTokens":"82093056","totalCacheCreationTokens":"0","totalRequests":"1057","totalErrors":"29"}}
```

### 调用二：按月趋势

同参数改路径 `/admin/usage/trends`，加 `granularity`：

```json
{"data":[
  {"timeBucket":"2026-06","totalTokens":"49692407","totalPromptTokens":"6075876","totalCompletionTokens":"710931","totalCacheReadTokens":"42905600","totalCacheCreationTokens":"0","totalRequests":"656","totalErrors":"25"},
  {"timeBucket":"2026-07","totalTokens":"44091738","totalPromptTokens":"4472806","totalCompletionTokens":"431476","totalCacheReadTokens":"39187456","totalCacheCreationTokens":"0","totalRequests":"400","totalErrors":"4"},
  {"timeBucket":"2026-12","totalTokens":"0","totalPromptTokens":"0","totalCompletionTokens":"0","totalCacheReadTokens":"0","totalCacheCreationTokens":"0","totalRequests":"1","totalErrors":"0"}
]}
```

### 字段解读

| 字段 | 含义 |
|---|---|
| `totalTokens` | **总消耗（配额扣减口径）**= 下面四个 token 字段之和 |
| `totalPromptTokens` | 非缓存输入 token（每次请求真实读入的部分） |
| `totalCompletionTokens` | 模型输出 token |
| `totalCacheReadTokens` | **缓存命中**的输入 token（复用部分；占比高说明客户端在跑长上下文 agent 循环，属正常） |
| `totalCacheCreationTokens` | 缓存写入 token（Anthropic 协议特有） |
| `totalRequests` / `totalErrors` | 请求总数 / 失败请求数 |
| `timeBucket`（trends） | 时间桶，月粒度 `YYYY-MM`，按**北京时间**自然月切边 |

本例读数：近半年总消耗约 93.8M token，其中缓存命中 82.1M（87.6%）、非缓存输入 10.5M、输出 1.1M；共 1,057 次请求、29 次失败。

### 本例范围内的注意点

1. **数值是字符串**：所有汇总字段形如 `"93784145"`，解析须 `Number(v)`，直接做加法会变成字符串拼接
2. **每次动态算时间窗**：「近半年」= 当前时间往前推 6 个月，endDate 建议取当前时刻
3. **只读密钥的边界**：本密钥只能查 `/admin/usage/*`；调 `/admin/users` 等其他资源会 403（`{"error":"对接密钥未授权访问资源「users」"}`），属预期
4. `identifier` 与 `userId` 互斥（同传 400）；identifier 不存在返回全 0（空结果语义，不 404）

## 6. 其他示例

### 创建用户并签发密钥（readwrite，scope: users + api-keys）

```bash
curl -X POST http://your-gateway:3000/admin/users \
  -H "Authorization: Bearer sys_sk_xxx..." -H "Content-Type: application/json" \
  -d '{"username": "张三", "identifier": "zhangsan"}'

curl -X POST http://your-gateway:3000/admin/api-keys \
  -H "Authorization: Bearer sys_sk_xxx..." -H "Content-Type: application/json" \
  -d '{"mode": "user", "name": "张三的密钥", "userId": 123, "permissions": {"modelPolicy": {"mode": "allow", "models": ["gpt-4o"], "limits": {"gpt-4o": {"dailyTokens": 1000000}}}}}'
# 响应 data.plainText = "usr_sk_..."，明文仅此一次
```

### 权限不足的响应

```json
{ "error": "对接密钥为只读权限，不允许 POST 请求" }          // 403
{ "error": "对接密钥未授权访问资源「users」" }                // 403
{ "error": { "message": "Invalid, revoked or expired admin token" } }  // 401
```
