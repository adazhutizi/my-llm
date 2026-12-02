import { Context, Next } from 'hono';

// ── 密钥登录（role='user'）的路径白名单 ──────────────────────────────────
// 用户标识 + API 密钥登录的 JWT 只能查看自己的报表分析、请求日志与密钥列表
// （只读），其他管理功能一律不可用。prefix 精确匹配（'/admin/logs' 或
// '/admin/logs/...'），避免 '/admin/logs-foo' 这类前缀串路由被误放行；
// methods 限定该前缀下允许的 HTTP 方法（缺省 = 全方法）。数据范围（userId
// 强制覆盖、详情归属校验）由各路由收口，这里只管「哪些端点可达」。
const USER_ALLOWED: { prefix: string; methods?: string[] }[] = [
  { prefix: '/admin/logs' },
  { prefix: '/admin/reports' },
  // 密钥列表/详情/明文查看对 user 开放（select 脱敏；/secret 走行级归属
  // 校验，见 routes/admin/api-keys.ts）。GET-only —— 一切写操作（创建/
  // 编辑/撤销/重新生成/借调等）在中间件层即拒。
  { prefix: '/admin/api-keys', methods: ['GET'] },
  // 配额状态（GET /admin/quotas/:type/:id）：user 仅 api_keys 类型 + 归属
  // 校验（路由内收口）。同前缀的 restore 写端点挂在 /admin/:type/:id/
  // restore（不同前缀），天然不在白名单。
  { prefix: '/admin/quotas', methods: ['GET'] },
  // UA 名单与限流配置查询：user 仅 targetType=api_key + 归属校验（路由内收口）。
  { prefix: '/admin/ua-policies', methods: ['GET'] },
  { prefix: '/admin/rate-limits', methods: ['GET'] },
];

// 白名单前缀下的个例回收。支持 `*` 匹配任意单段。`/admin/logs/archive`
// 是管理员运维操作（触发全库扫描/物理删除），不属于「查看自己的日志」。
const USER_DENIED = ['/admin/logs/archive'];

/** Pattern match with `*` = any single path segment. A pattern without `*`
 *  degrades to exact equality. */
function pathMatches(pattern: string, path: string): boolean {
  const pat = pattern.split('/');
  const seg = path.split('/');
  if (pat.length !== seg.length) return false;
  return pat.every((p, i) => p === '*' || p === seg[i]);
}

export async function adminAuthMiddleware(c: Context, next: Next) {
  const auth = c.get('auth');
  if (auth.mode !== 'admin') {
    return c.json({ error: 'Admin access required' }, 403);
  }
  if (auth.adminRole === 'user') {
    const path = c.req.path;
    const allowed =
      !USER_DENIED.some((p) => pathMatches(p, path)) &&
      USER_ALLOWED.some(
        (rule) =>
          (path === rule.prefix || path.startsWith(`${rule.prefix}/`)) &&
          (rule.methods === undefined || rule.methods.includes(c.req.method)),
      );
    if (!allowed) {
      return c.json({ error: '密钥登录账户仅可查看自己的报表、日志与密钥配置' }, 403);
    }
  }
  await next();
}

/**
 * Ownership gate for role='user' (key login) against an api_keys row: does the
 * scoped user own this key? Admin tokens always pass (their access is not
 * ownership-scoped). Callers treat false as 404 — never reveal that the row
 * exists for someone else.
 */
export function scopedUserOwnsKey(
  auth: { adminRole?: string; userId?: number } | undefined,
  keyUserId: number | null,
): boolean {
  if (auth?.adminRole !== 'user') return true;
  return keyUserId === auth.userId;
}

/** Restrict a route to super_admin only (e.g. managing admin accounts). Must
 *  run after authMiddleware so c.get('auth').adminRole is populated from the
 *  JWT payload. */
export async function superAdminGuard(c: Context, next: Next) {
  const auth = c.get('auth');
  if (auth.adminRole !== 'super_admin') {
    return c.json({ error: '需要超级管理员权限' }, 403);
  }
  await next();
}
