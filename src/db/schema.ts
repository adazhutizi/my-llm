import {
  mysqlTable,
  bigint,
  varchar,
  text,
  boolean,
  int,
  json,
  datetime,
  mysqlEnum,
  longtext,
  index,
  uniqueIndex,
} from 'drizzle-orm/mysql-core';
import { sql } from 'drizzle-orm';

// ─── users ───────────────────────────────────────────────────────────────────

export const users = mysqlTable(
  'users',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    // username 可重名（同名用户靠 identifier 区分）；identifier 是唯一锚点，
    // 密钥绑定/展示都走 id。刻意保留 identifier 的 UNIQUE。
    username: varchar('username', { length: 100 }).notNull(),
    identifier: varchar('identifier', { length: 255 }).notNull().unique(),
    status: mysqlEnum('status', ['active', 'disabled', 'quota_exceeded']).notNull().default('active'),
    // Optional group membership (one user → at most one group). Nullable: NULL
    // means ungrouped. No DB-level foreign key (project convention: drizzle
    // "raw" mode, no relations()); integrity is enforced in code —
    // deleteUserGroup() nulls this column for all members before deleting the
    // group, so no user ever points at a vanished group.
    groupId: bigint('group_id', { mode: 'number', unsigned: true }),
    createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: datetime('updated_at').notNull().default(sql`CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`),
  },
  (table) => ({
    groupIdx: index('idx_users_group_id').on(table.groupId),
  }),
);

// ─── user_groups ─────────────────────────────────────────────────────────────

export const userGroups = mysqlTable('user_groups', {
  id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
  name: varchar('name', { length: 100 }).notNull().unique(),
  description: text('description'),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt: datetime('updated_at').notNull().default(sql`CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`),
});

// ─── apps ────────────────────────────────────────────────────────────────────

export const apps = mysqlTable('apps', {
  id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
  name: varchar('name', { length: 100 }).notNull(),
  description: text('description'),
  status: mysqlEnum('status', ['active', 'disabled', 'quota_exceeded']).notNull().default('active'),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt: datetime('updated_at').notNull().default(sql`CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`),
});

// ─── api_keys ────────────────────────────────────────────────────────────────

export const apiKeys = mysqlTable(
  'api_keys',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    keySecret: varchar('key_secret', { length: 64 }).notNull().unique(),
    keyPrefix: varchar('key_prefix', { length: 20 }).notNull(),
    mode: mysqlEnum('mode', ['user', 'app', 'admin', 'dedicated']).notNull(),
    userId: bigint('user_id', { mode: 'number', unsigned: true }),
    appId: bigint('app_id', { mode: 'number', unsigned: true }),
    providerId: bigint('provider_id', { mode: 'number', unsigned: true }),
    upstreamApiKeyEnc: text('upstream_api_key_enc'),
    name: varchar('name', { length: 100 }).notNull(),
    permissions: json('permissions'),
    status: mysqlEnum('status', ['active', 'revoked', 'expired', 'quota_exceeded']).notNull().default('active'),
    // Nullable expiry. `.default(sql`NULL`)` makes drizzle emit DEFAULT NULL
    // (it omits the NULL keyword by default). This column was formerly a
    // TIMESTAMP, where explicit_defaults_for_timestamp=OFF implicitly made a
    // bare TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP — an unset expiry
    // silently became "now". Migration 0001 hand-wrote `NULL DEFAULT NULL` to
    // defeat that; migration 0005 changed the type to DATETIME, which that
    // setting doesn't affect, so nullable defaults work naturally now.
    expiresAt: datetime('expires_at').default(sql`NULL`),
    createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    // ── 上游借调（dedicated 专用旁路字段，永不覆盖 upstream_api_key_enc）──
    // 原 key 上游额度耗尽时，管理员临时借用其他上游凭证：借调期间请求改用
    // borrowed_provider_id 的 baseUrl + borrowed_upstream_key 凭证；到期或手动
    // 还原 = 清空这组字段，回退 provider_id + upstream_api_key_enc。
    // borrow_started_at 语义为「借调开始时间」：空=立即，可预约未来时刻（未到
    // 开始时间前请求照常走原凭证，跨过开始时间自动切换）。
    borrowedUpstreamKey: text('borrowed_upstream_key'),
    borrowedProviderId: bigint('borrowed_provider_id', { mode: 'number', unsigned: true }),
    // 来源一对一密钥 id（从密钥借时记录；手动指定为 NULL）——凭证是快照，
    // 不存来源的话借调中无法回答「这是从谁那借的」。
    borrowedFromKeyId: bigint('borrowed_from_key_id', { mode: 'number', unsigned: true }),
    borrowExpiresAt: datetime('borrow_expires_at'),
    borrowStartedAt: datetime('borrow_started_at'),
    borrowNote: varchar('borrow_note', { length: 200 }),
    // 借调调用模式：passthrough=原样透传(从其他一对一密钥借，含跨服务商——
    // dedicated 一对一本义)；provider=走普通密钥的 Provider 管线(手动指定服务
    // 商：模型路由+双协议转换，网关转换客户端协议而非透传撞墙)。
    borrowMode: mysqlEnum('borrow_mode', ['passthrough', 'provider']).notNull().default('passthrough'),
  },
  (table) => ({
    keySecretIdx: index('idx_api_keys_key_secret').on(table.keySecret),
    modeUserIdIdx: index('idx_api_keys_mode_user_id').on(table.mode, table.userId),
    modeAppIdIdx: index('idx_api_keys_mode_app_id').on(table.mode, table.appId),
    providerIdIdx: index('idx_api_keys_provider_id').on(table.providerId),
  }),
);

// ─── app_users ───────────────────────────────────────────────────────────────

export const appUsers = mysqlTable(
  'app_users',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    appId: bigint('app_id', { mode: 'number', unsigned: true }).notNull(),
    externalUid: varchar('external_uid', { length: 255 }).notNull(),
    displayName: varchar('display_name', { length: 100 }),
    createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    appIdExternalUidUniq: uniqueIndex('idx_app_users_app_id_external_uid').on(
      table.appId,
      table.externalUid,
    ),
    appIdIdx: index('idx_app_users_app_id').on(table.appId),
  }),
);

// ─── features ─────────────────────────────────────────────────────────────────

export const features = mysqlTable(
  'features',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    appId: bigint('app_id', { mode: 'number', unsigned: true }).notNull(),
    featureId: varchar('feature_id', { length: 255 }).notNull(),
    displayName: varchar('display_name', { length: 100 }),
    createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    appIdFeatureIdUniq: uniqueIndex('idx_features_app_id_feature_id').on(
      table.appId,
      table.featureId,
    ),
    appIdIdx: index('idx_features_app_id').on(table.appId),
  }),
);

// ─── virtual_models ──────────────────────────────────────────────────────────

export const virtualModels = mysqlTable('virtual_models', {
  id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
  modelId: varchar('model_id', { length: 100 }).notNull().unique(),
  displayName: varchar('display_name', { length: 200 }).notNull(),
  provider: varchar('provider', { length: 50 }).notNull(),
  realModel: varchar('real_model', { length: 100 }).notNull(),
  fallbacks: json('fallbacks'),
  // 可选计费价格（NULL=未配置、报表不计费）。结构见 src/services/model-pricing.ts：
  // { mode:'token', currency, input/output/cache 每 1M tokens 单价 }
  // { mode:'per_image', currency, perImage 每张单价 }
  pricing: json('pricing'),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
});

// ─── providers ───────────────────────────────────────────────────────────────

export const providers = mysqlTable('providers', {
  id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
  name: varchar('name', { length: 50 }).notNull().unique(),
  apiType: mysqlEnum('api_type', ['openai', 'anthropic']).notNull().default('openai'),
  baseUrl: varchar('base_url', { length: 500 }).notNull(),
  apiKeyEnc: text('api_key_enc'),
  config: json('config'),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
});

// ─── rate_limits ─────────────────────────────────────────────────────────────

export const rateLimits = mysqlTable(
  'rate_limits',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    targetType: mysqlEnum('target_type', ['global', 'app', 'user', 'api_key']).notNull(),
    targetId: bigint('target_id', { mode: 'number', unsigned: true }),
    rpm: int('rpm').notNull().default(60),
    qps: int('qps').notNull().default(10),
    dailyTokens: bigint('daily_tokens', { mode: 'number', unsigned: true }),
    monthlyTokens: bigint('monthly_tokens', { mode: 'number', unsigned: true }),
    createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: datetime('updated_at').notNull().default(sql`CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`),
  },
  (table) => ({
    targetTypeTargetIdUniq: uniqueIndex('idx_rate_limits_target').on(
      table.targetType,
      table.targetId,
    ),
  }),
);

// ─── ua_policies ─────────────────────────────────────────────────────────────
// User-Agent allow/block lists per target (global / user / app / api_key).
// Patterns are regex source strings matched case-insensitively against the
// request's User-Agent header; mode 'block' denies a match, mode 'allow'
// requires a match. Levels stack: any block hit denies, any configured allow
// level must match (see src/services/ua-policy.ts).

export const uaPolicies = mysqlTable(
  'ua_policies',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    targetType: mysqlEnum('target_type', ['global', 'app', 'user', 'api_key']).notNull(),
    targetId: bigint('target_id', { mode: 'number', unsigned: true }),
    mode: mysqlEnum('mode', ['block', 'allow']).notNull(),
    patterns: json('patterns'),
    createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: datetime('updated_at').notNull().default(sql`CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`),
  },
  (table) => ({
    targetTypeTargetIdUniq: uniqueIndex('idx_ua_policies_target').on(
      table.targetType,
      table.targetId,
    ),
  }),
);

// ─── usage_records ───────────────────────────────────────────────────────────

export const usageRecords = mysqlTable(
  'usage_records',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    recordTime: datetime('record_time').notNull(),
    apiKeyId: bigint('api_key_id', { mode: 'number', unsigned: true }).notNull(),
    appId: bigint('app_id', { mode: 'number', unsigned: true }),
    userId: bigint('user_id', { mode: 'number', unsigned: true }),
    model: varchar('model', { length: 100 }).notNull(),
    provider: varchar('provider', { length: 50 }).notNull(),
    promptTokens: bigint('prompt_tokens', { mode: 'number', unsigned: true }).notNull().default(0),
    completionTokens: bigint('completion_tokens', { mode: 'number', unsigned: true })
      .notNull()
      .default(0),
    totalTokens: bigint('total_tokens', { mode: 'number', unsigned: true }).notNull().default(0),
    // Anthropic prompt-cache breakdown. prompt_tokens holds the non-cached input
    // (Anthropic's input_tokens); cache_read/cache_creation are the cache hit/write
    // tokens Anthropic reports as SEPARATE fields not included in input_tokens.
    // OpenAI traffic leaves these 0 (its prompt_tokens already includes cached).
    // total_tokens = prompt + completion + cacheRead + cacheCreation across providers.
    cacheReadTokens: bigint('cache_read_tokens', { mode: 'number', unsigned: true }).notNull().default(0),
    cacheCreationTokens: bigint('cache_creation_tokens', { mode: 'number', unsigned: true }).notNull().default(0),
    // 生图模型按张计费的张数（桶内累计；images 路由记请求的 n，默认 1）。
    // 非图片路径不记（0），报表费用估算只对 per_image 定价模型消费。
    imageCount: int('image_count').notNull().default(0),
    requestCount: int('request_count').notNull().default(0),
    errorCount: int('error_count').notNull().default(0),
    // Reserved but unused: the gateway does not compute fees, so this stays 0.
    // Kept to avoid a destructive migration.
    costUsd: bigint('cost_usd', { mode: 'number', unsigned: true }).notNull().default(0),
    createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    // Quota-bucket uniqueness: trackUsage() does INSERT ... ON DUPLICATE KEY
    // UPDATE to aggregate usage per (api_key, hour, model, provider). Without a
    // unique key on those columns the UPDATE branch never fires and every
    // request inserts a new row (table bloat, request_count stuck at 1).
    bucketUniq: uniqueIndex('idx_usage_records_bucket').on(
      table.apiKeyId,
      table.recordTime,
      table.model,
      table.provider,
    ),
    apiKeyRecordTimeIdx: index('idx_usage_records_api_key_record_time').on(
      table.apiKeyId,
      table.recordTime,
    ),
    // Per-key per-model window aggregates (model-level quota precheck /
    // getUsageByModelForKey): the bucket index above has record_time BEFORE
    // model, so a time-range scan can't seek into one model — it reads every
    // row of the key in the window and filters. With model second, an
    // equality on (api_key_id, model) + range on record_time lands directly
    // on that model's rows. Scan size for a hot key drops from
    // hours × models × providers to hours × providers.
    apiKeyModelRecordTimeIdx: index('idx_usage_records_api_key_model_record_time').on(
      table.apiKeyId,
      table.model,
      table.recordTime,
    ),
    appRecordTimeIdx: index('idx_usage_records_app_record_time').on(
      table.appId,
      table.recordTime,
    ),
    userRecordTimeIdx: index('idx_usage_records_user_record_time').on(
      table.userId,
      table.recordTime,
    ),
  }),
);

// ─── request_logs ────────────────────────────────────────────────────────────

export const requestLogs = mysqlTable(
  'request_logs',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    requestId: varchar('request_id', { length: 36 }).notNull().unique(),
    apiKeyId: bigint('api_key_id', { mode: 'number', unsigned: true }).notNull(),
    appId: bigint('app_id', { mode: 'number', unsigned: true }),
    userId: bigint('user_id', { mode: 'number', unsigned: true }),
    appUserId: varchar('app_user_id', { length: 255 }),
    featureId: varchar('feature_id', { length: 255 }),
    model: varchar('model', { length: 100 }),
    provider: varchar('provider', { length: 50 }),
    statusCode: int('status_code'),
    latencyMs: int('latency_ms'),
    promptTokens: int('prompt_tokens'),
    completionTokens: int('completion_tokens'),
    // Anthropic prompt-cache breakdown per request (null when not reported).
    cacheReadTokens: int('cache_read_tokens'),
    cacheCreationTokens: int('cache_creation_tokens'),
    // 生图请求的张数（请求的 n，默认 1）。NULL = 历史行/非图片请求——
    // 报表按张计费时 NULL 回退按 1 张估（该列只对 per_image 定价模型消费）。
    imageCount: int('image_count'),
    isStream: boolean('is_stream').notNull().default(false),
    errorMessage: text('error_message'),
    createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    createdAtIdx: index('idx_request_logs_created_at').on(table.createdAt),
    // 模型记录清理（系统设置）：GROUP BY model 的覆盖索引——(model, id) 索引
    // 扫描代替全表回表聚合；写入侧每行 INSERT 多维护一个窄索引（int 索引，
    // 写放大可忽略）。见 repositories/model-records.ts 的两步查询。
    modelIdx: index('idx_request_logs_model').on(table.model),
  }),
);

// ─── request_details ─────────────────────────────────────────────────────────

export const requestDetails = mysqlTable(
  'request_details',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    requestId: varchar('request_id', { length: 36 }).notNull().unique(),
    apiKeyId: bigint('api_key_id', { mode: 'number', unsigned: true }).notNull(),
    requestMethod: varchar('request_method', { length: 10 }),
    requestPath: varchar('request_path', { length: 500 }),
    requestHeaders: json('request_headers'),
    requestBody: json('request_body'),
    responseStatus: int('response_status'),
    responseHeaders: json('response_headers'),
    responseBody: json('response_body'),
    streamChunks: longtext('stream_chunks'),
    streamChunkCount: int('stream_chunk_count'),
    clientIp: varchar('client_ip', { length: 45 }),
    userAgent: varchar('user_agent', { length: 500 }),
    latencyMs: int('latency_ms'),
    createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    // Log archive markers. archivedAt != NULL means this row's big fields were
    // nulled because a later, more complete request in the same agentic loop
    // session superseded it; mergedInto points at that successor's requestId.
    // See plans/fizzy-painting-rabin.md. Nullable (DEFAULT NULL via
    // .default(sql`NULL`)); same explicit-NULL history as expiresAt — formerly
    // TIMESTAMP, now DATETIME (migration 0005).
    archivedAt: datetime('archived_at').default(sql`NULL`),
    mergedInto: varchar('merged_into', { length: 36 }),
  },
  (table) => ({
    requestIdIdx: index('idx_request_details_request_id').on(table.requestId),
    apiKeyCreatedAtIdx: index('idx_request_details_api_key_created_at').on(
      table.apiKeyId,
      table.createdAt,
    ),
    createdAtIdx: index('idx_request_details_created_at').on(table.createdAt),
    // Archive scan: WHERE archived_at IS NULL AND created_at < cutoff.
    archivedCreatedAtIdx: index('idx_request_details_archived_created').on(
      table.archivedAt,
      table.createdAt,
    ),
  }),
);

// ─── admin_users ──────────────────────────────────────────────────────────────

// role: 'admin' | 'super_admin' | 'group_admin'。group_admin = 分组管理员：
// 后台受限查看者，仅可只读查看所辖分组（admin_group_assignments 分配，可多组）
// 全体成员的 API 密钥 / 报表分析 / 请求日志 / 配额等页面，数据范围收口见
// middleware/admin-auth.ts 与各受限路由（与密钥登录 role='user' 同一套模式）。
export const adminUsers = mysqlTable('admin_users', {
  id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
  username: varchar('username', { length: 100 }).notNull().unique(),
  passwordHash: varchar('password_hash', { length: 255 }).notNull(),
  role: mysqlEnum('role', ['admin', 'super_admin', 'group_admin']).notNull().default('admin'),
  status: mysqlEnum('status', ['active', 'disabled']).notNull().default('active'),
  // See api_keys.expiresAt — nullable; same explicit-NULL history, formerly
  // TIMESTAMP now DATETIME (migration 0005).
  lastLoginAt: datetime('last_login_at').default(sql`NULL`),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt: datetime('updated_at').notNull().default(sql`CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`),
});

// ─── admin_group_assignments ──────────────────────────────────────────────────
// 分组管理员（admin_users.role='group_admin'）↔ 用户分组（user_groups）多对多
// 分配：一个分组管理员可辖一个或多个分组，登录时分组 id 数组写入 JWT 的
// groupIds claim（无状态，分配变更后旧 token 到期前仍带旧集合——与角色降级
// 同一 trade-off）。不设 DB 级外键（项目约定），完整性由代码维护：
// deleteUserGroup() 在同一事务里先删本表相关行再删分组。
// 本表属管理域数据（同 admin_users 整表），刻意不进 query_table 白名单。
export const adminGroupAssignments = mysqlTable(
  'admin_group_assignments',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    adminUserId: bigint('admin_user_id', { mode: 'number', unsigned: true }).notNull(),
    groupId: bigint('group_id', { mode: 'number', unsigned: true }).notNull(),
    createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    adminGroupUniq: uniqueIndex('idx_admin_group_assignments_pair').on(
      table.adminUserId,
      table.groupId,
    ),
    adminUserIdx: index('idx_admin_group_assignments_admin').on(table.adminUserId),
    groupIdx: index('idx_admin_group_assignments_group').on(table.groupId),
  }),
);

// ─── borrow_requests ──────────────────────────────────────────────────────────
// 用户自助借调申请（2026-12）：密钥登录用户（role='user'）之间自行协商借调——
// 申请者指定自己的一对一密钥（target_key_id，借调落在它上面）与他人的一对一
// 密钥（source_key_id，凭证来源），来源密钥的主人登录后在 API 密钥页看到
// 申请、同意或拒绝；同意 = 把申请的时间窗与凭证快照写入 target 的借用字段
// 组（borrow_mode='passthrough'），与管理员借调共用同一生效/惰性恢复机制。
// 申请只是流程记录：凭证快照在同意时刻写入 api_keys.borrowed_*，之后管理员
// 换绑/还原/regenerate 等清借调的动作**不回写本表**——借调是否仍生效以
// api_keys.borrowed_* 的实时状态为准（handled_by 记录处理人 users.id）。
export const borrowRequests = mysqlTable(
  'borrow_requests',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    // 申请者（发起借用的人）users.id
    requesterUserId: bigint('requester_user_id', { mode: 'number', unsigned: true }).notNull(),
    // 申请者的一对一密钥（借调落在它上面）api_keys.id
    targetKeyId: bigint('target_key_id', { mode: 'number', unsigned: true }).notNull(),
    // 被借用的一对一密钥（凭证来源；其主人 = 审批人）api_keys.id
    sourceKeyId: bigint('source_key_id', { mode: 'number', unsigned: true }).notNull(),
    // pending=待处理；approved=已同意（借调已写入）；rejected=已拒绝；
    // cancelled=申请者已取消；terminated=同意后经申请入口提前结束
    status: mysqlEnum('status', ['pending', 'approved', 'rejected', 'cancelled', 'terminated'])
      .notNull()
      .default('pending'),
    // 申请说明（申请者填写）
    note: varchar('note', { length: 200 }),
    // 处理回复（审批人填写，可空）
    replyNote: varchar('reply_note', { length: 200 }),
    // 期望开始时间（空=同意后立即开始），语义同 api_keys.borrow_started_at
    startAt: datetime('start_at'),
    // 到期时间（必填：自助借出不宜不限期），到期惰性恢复回原凭证
    expiresAt: datetime('expires_at').notNull(),
    // 申请方发起时显式确认跨服务商借用（透传协议兼容性自担）——批准时刻
    // 据此跳过「生效快照与服务商一致」校验；缺省 false=仅同服务商申请。
    crossProvider: boolean('cross_provider').notNull().default(false),
    // 处理时间
    handledAt: datetime('handled_at'),
    // 处理人 users.id（同意/拒绝=来源密钥主人；取消=申请者；终止=任一方）
    handledBy: bigint('handled_by', { mode: 'number', unsigned: true }),
    createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: datetime('updated_at').notNull().default(sql`CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`),
  },
  (table) => ({
    requesterIdx: index('idx_borrow_requests_requester').on(table.requesterUserId),
    // 收件箱查询：来源密钥主人的待处理申请（join api_keys 后按 user_id 过滤，
    // 此索引加速按来源密钥的反查）
    sourceIdx: index('idx_borrow_requests_source_key').on(table.sourceKeyId),
    statusIdx: index('idx_borrow_requests_status').on(table.status),
  }),
);

// ─── system_settings ─────────────────────────────────────────────────────────

// Generic key-value store for runtime-configurable system settings (the admin
// "系统设置" page). Values are stored as strings and coerced on read. The first
// use is log retention — keys log.detailsRetentionDays / log.logsRetentionDays,
// read by runLogArchive with a fallback to the config/schema.ts defaults.
export const systemSettings = mysqlTable(
  'system_settings',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    key: varchar('key', { length: 100 }).notNull(),
    value: text('value').notNull(),
    createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: datetime('updated_at').notNull().default(sql`CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`),
  },
  (table) => ({
    keyUniq: uniqueIndex('idx_system_settings_key').on(table.key),
  }),
);

// ─── admin_api_tokens ────────────────────────────────────────────────────────

// 外部系统对接密钥（sys_sk_）：静态长期密钥直接调 /admin/* 管理接口，无需
// 账号密码登录换 JWT。两档权限（readonly=仅 GET/HEAD；readwrite=全方法）×
// scope 资源白名单（/admin/<resource> 第一段，清单见 repositories/
// admin-api-tokens.ts 的 ADMIN_API_TOKEN_SCOPES）构成最小权限面。刻意**不进
// scope 清单的资源**（admins/auth/analysis/borrow-requests/api-tokens 自身）
// 永远 403——静态密钥不能管理管理员账户、不能自我复制。
// tokenSecret 明文存储+明文匹配（与 api_keys 同已知 trade-off）；认证路径
// **无缓存直查 DB**（token_secret UNIQUE 点查）→ 撤销即时生效。
export const adminApiTokens = mysqlTable('admin_api_tokens', {
  id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
  // 备注名（对接系统名，如 "运维平台"）
  name: varchar('name', { length: 100 }).notNull(),
  // 展示用前缀（前 12 字符，同 api_keys.keyPrefix 口径；全量明文仅创建时返回一次）
  tokenPrefix: varchar('token_prefix', { length: 20 }).notNull(),
  tokenSecret: varchar('token_secret', { length: 100 }).notNull().unique(),
  accessLevel: mysqlEnum('access_level', ['readonly', 'readwrite']).notNull(),
  // 资源白名单：ADMIN_API_TOKEN_SCOPES 的子集（json 数组）
  scopes: json('scopes').notNull(),
  status: mysqlEnum('status', ['active', 'revoked']).notNull().default('active'),
  lastUsedAt: datetime('last_used_at'),
  expiresAt: datetime('expires_at'),
  createdAt: datetime('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt: datetime('updated_at').notNull().default(sql`CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`),
});

// ─── re-exports for convenience ──────────────────────────────────────────────

export const schema = {
  users,
  userGroups,
  apps,
  apiKeys,
  appUsers,
  features,
  virtualModels,
  providers,
  rateLimits,
  uaPolicies,
  usageRecords,
  requestLogs,
  requestDetails,
  adminUsers,
  adminGroupAssignments,
  borrowRequests,
  systemSettings,
  adminApiTokens,
};

export type Schema = typeof schema;
