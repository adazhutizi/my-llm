import { v4 as uuidv4 } from 'uuid';
import { eq, and, desc, sql } from 'drizzle-orm';
import { getDb } from '../index.js';
import { adminApiTokens } from '../schema.js';
import { formatUtcDateTime } from './logs.js';
import { getLogger } from '../../utils/logger.js';

// 外部系统对接密钥（sys_sk_）仓储 + 权限域单一真相源。
// 设计要点见 schema.ts 的 admin_api_tokens 注释；认证收口在
// middleware/auth.ts（sys_sk_ 分支）与 middleware/admin-auth.ts（scope 判定）。

/** scope 资源白名单 = /admin/<resource> 路径第一段。刻意排除：
 *  admins（管理管理员账户）、auth（登录）、analysis（智能分析会打上游 LLM）、
 *  borrow-requests（用户自助借调，主体必须是 user）、api-tokens（对接密钥
 *  自身——静态密钥能创建/撤销静态密钥就是自我提权）。 */
export const ADMIN_API_TOKEN_SCOPES = [
  'users',
  'user-groups',
  'apps',
  'api-keys',
  'providers',
  'models',
  'usage',
  'reports',
  'logs',
  'quotas',
  'rate-limits',
  'ua-policies',
] as const;

export type AdminApiTokenScope = (typeof ADMIN_API_TOKEN_SCOPES)[number];
export type AdminApiTokenAccessLevel = 'readonly' | 'readwrite';

/** 列表/详情视图（脱敏：不含 tokenSecret）。 */
export interface AdminApiTokenMeta {
  id: number;
  name: string;
  tokenPrefix: string;
  accessLevel: AdminApiTokenAccessLevel;
  scopes: string[];
  status: 'active' | 'revoked';
  lastUsedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
}

/** 与 api_keys 同款生成（uuid×2 去 hyphen 取 40 字符），前缀 sys_sk_ 与
 *  detectKeyMode 的四种 LLM 链前缀（usr/app/adm/ded_sk_）互不识别——sys_sk_
 *  误打 LLM 链会被 401，LLM 密钥也永远进不了管理接口。 */
export function generateAdminApiToken(): { plainText: string; prefix: string } {
  const random = uuidv4().replace(/-/g, '') + uuidv4().replace(/-/g, '');
  const plainText = `sys_sk_${random.substring(0, 40)}`;
  return { plainText, prefix: plainText.substring(0, 12) };
}

/**
 * 认证点查：明文等值匹配 + status=active + 未过期。无缓存直查（撤销即时
 * 生效是特性）；顺带更新 last_used_at（fire-and-forget，失败仅日志，DB 时钟
 * UTC_TIMESTAMP 与 pinned UTC session 同源）。
 */
export async function validateAdminApiToken(
  plainText: string,
): Promise<{ id: number; name: string; accessLevel: AdminApiTokenAccessLevel; scopes: string[] } | null> {
  const db = getDb();
  const [row] = await db
    .select({
      id: adminApiTokens.id,
      name: adminApiTokens.name,
      accessLevel: adminApiTokens.accessLevel,
      scopes: adminApiTokens.scopes,
      status: adminApiTokens.status,
      expiresAt: adminApiTokens.expiresAt,
    })
    .from(adminApiTokens)
    .where(eq(adminApiTokens.tokenSecret, plainText))
    .limit(1);

  if (!row || row.status !== 'active') return null;
  if (row.expiresAt != null && row.expiresAt.getTime() <= Date.now()) return null;

  // 观测用 lastUsedAt：fire-and-forget（DB 时钟 UTC_TIMESTAMP 与 pinned UTC
  // session 同源），失败仅 warn 日志，绝不影响认证路径。
  void db
    .update(adminApiTokens)
    .set({ lastUsedAt: sql`UTC_TIMESTAMP()` })
    .where(eq(adminApiTokens.id, row.id))
    .catch((err) => {
      getLogger().warn({ err, id: row.id }, 'admin-api-token: failed to touch last_used_at');
    });

  return {
    id: row.id,
    name: row.name,
    accessLevel: row.accessLevel,
    scopes: Array.isArray(row.scopes) ? (row.scopes as string[]) : [],
  };
}

/** 列表（脱敏，新创建在前）。 */
export async function listAdminApiTokens(): Promise<AdminApiTokenMeta[]> {
  const db = getDb();
  const rows = await db
    .select({
      id: adminApiTokens.id,
      name: adminApiTokens.name,
      tokenPrefix: adminApiTokens.tokenPrefix,
      accessLevel: adminApiTokens.accessLevel,
      scopes: adminApiTokens.scopes,
      status: adminApiTokens.status,
      lastUsedAt: adminApiTokens.lastUsedAt,
      expiresAt: adminApiTokens.expiresAt,
      createdAt: adminApiTokens.createdAt,
    })
    .from(adminApiTokens)
    .orderBy(desc(adminApiTokens.id));

  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    tokenPrefix: r.tokenPrefix,
    accessLevel: r.accessLevel,
    scopes: Array.isArray(r.scopes) ? (r.scopes as string[]) : [],
    status: r.status,
    lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
    expiresAt: r.expiresAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
  }));
}

/**
 * 创建：明文仅本次返回一次（与 api_keys 创建同口径）。expiresAt 为 JS Date
 * （调用方已校验晚于 now），经 formatUtcDateTime 写 UTC 壁钟字面量（pinned
 * UTC session 约定）。
 */
export async function createAdminApiToken(params: {
  name: string;
  accessLevel: AdminApiTokenAccessLevel;
  scopes: string[];
  expiresAt?: Date | null;
}): Promise<{ token: string; meta: AdminApiTokenMeta }> {
  const db = getDb();
  const { plainText, prefix } = generateAdminApiToken();

  const result = await db.insert(adminApiTokens).values({
    name: params.name,
    tokenPrefix: prefix,
    tokenSecret: plainText,
    accessLevel: params.accessLevel,
    scopes: params.scopes,
    // UTC 墙上钟字面量（pinned UTC session 约定，与 api-keys/borrow-requests 同口径）
    ...(params.expiresAt ? { expiresAt: sql`${formatUtcDateTime(params.expiresAt)}` } : {}),
  });

  const insertId = Array.isArray(result) ? result[0]?.insertId : undefined;
  const id = Number(insertId ?? 0);

  return {
    token: plainText,
    meta: {
      id,
      name: params.name,
      tokenPrefix: prefix,
      accessLevel: params.accessLevel,
      scopes: params.scopes,
      status: 'active',
      lastUsedAt: null,
      expiresAt: params.expiresAt ? params.expiresAt.toISOString() : null,
      createdAt: new Date().toISOString(),
    },
  };
}

/**
 * 撤销（幂等语义由调用方处理）：UPDATE 带 status='active' 条件。返回：
 * 'revoked'=本次撤销；'already'=已是 revoked（幂等）；null=行不存在。
 */
export async function revokeAdminApiToken(id: number): Promise<'revoked' | 'already' | null> {
  const db = getDb();
  const result = await db
    .update(adminApiTokens)
    .set({ status: 'revoked' })
    .where(and(eq(adminApiTokens.id, id), eq(adminApiTokens.status, 'active')));

  const affected = Array.isArray(result) ? result[0]?.affectedRows : undefined;
  if (Number(affected ?? 0) > 0) return 'revoked';

  const [row] = await db
    .select({ id: adminApiTokens.id })
    .from(adminApiTokens)
    .where(eq(adminApiTokens.id, id))
    .limit(1);
  return row ? 'already' : null;
}
