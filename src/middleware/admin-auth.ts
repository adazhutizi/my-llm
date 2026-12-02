import { Context, Next } from 'hono';

// ── 密钥登录（role='user'）的路径白名单 ──────────────────────────────────
// 用户标识 + API 密钥登录的 JWT 只能查看自己的报表分析与请求日志，其他管理
// 功能一律不可用。精确匹配前缀（'/admin/logs' 或 '/admin/logs/...'），避免
// '/admin/logs-foo' 这类前缀串路由被误放行。数据范围（userId 强制覆盖、
// 详情归属校验）由各路由收口，这里只管「哪些端点可达」。
const USER_ALLOWED_PREFIXES = ['/admin/logs', '/admin/reports'];
// 白名单前缀下的个例回收：归并是管理员运维操作（触发全库扫描/物理删除），
// 不属于「查看自己的日志」。
const USER_DENIED_EXACT = new Set(['/admin/logs/archive']);

export async function adminAuthMiddleware(c: Context, next: Next) {
  const auth = c.get('auth');
  if (auth.mode !== 'admin') {
    return c.json({ error: 'Admin access required' }, 403);
  }
  if (auth.adminRole === 'user') {
    const path = c.req.path;
    const allowed =
      !USER_DENIED_EXACT.has(path) &&
      USER_ALLOWED_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`));
    if (!allowed) {
      return c.json({ error: '密钥登录账户仅可查看报表分析与请求日志' }, 403);
    }
  }
  await next();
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
