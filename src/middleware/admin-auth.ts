import { Context, Next } from 'hono';
import { eq } from 'drizzle-orm';
import { getDb } from '../db/index.js';
import { users } from '../db/schema.js';

// ── 受限查看者（role='user' 密钥登录 / role='group_admin' 分组管理员）的路径白名单 ──
// 两类受限 JWT 只能查看报表分析、请求日志与 API 密钥列表（只读），其他管理
// 功能一律不可用；差别仅在数据范围（user=钉在自己身上，group_admin=钉在所辖
// 分组成员身上），由各路由收口，这里只管「哪些端点可达」。prefix 精确匹配
// （'/admin/logs' 或 '/admin/logs/...'），避免 '/admin/logs-foo' 这类前缀串
// 路由被误放行；pattern 走 pathMatches（段数精确 + `*`=任意单段）用于带参数
// 段的精确端点；methods 限定允许的 HTTP 方法（缺省 = 全方法）；roles 限定该
// 规则只对哪些受限角色生效（缺省 = 两角色共用）。
const VIEWER_ALLOWED: {
  prefix?: string;
  pattern?: string;
  methods?: string[];
  roles?: ('user' | 'group_admin')[];
}[] = [
  { prefix: '/admin/logs' },
  { prefix: '/admin/reports' },
  // 密钥列表/详情/明文查看对受限查看者开放（select 脱敏；/secret 走行级归属
  // 校验，见 routes/admin/api-keys.ts）。GET-only —— 一切写操作（创建/
  // 编辑/撤销/重新生成/借调等）在中间件层即拒。
  { prefix: '/admin/api-keys', methods: ['GET'] },
  // ── 密钥登录 user 专属：自助轮换自己一对一密钥的上游凭证（2026-12）──
  // pattern 精确匹配 POST /admin/api-keys/:id/upstream-key 这一种形态：
  // 同前缀其余 POST（创建/借调/regenerate/restore）不在段数/末段匹配内，
  // 仍然被拒；归属校验（key.userId=自己）+ mode=dedicated 在路由内收口。
  // group_admin 不放行（名下无自己的密钥，辖内成员凭证轮换须管理员）。
  { pattern: '/admin/api-keys/*/upstream-key', methods: ['POST'], roles: ['user'] },
  // 配额状态（GET /admin/quotas/:type/:id）：api_keys 类型对两类查看者开放
  // （行级归属校验）；users 类型 group_admin=概览页配额卡片的数据源（归属=
  // 目标用户是辖组成员）、user=查自己（侧栏今日配额进度条与「配额信息」
  // 只读对话框的数据源），均路由内收口。同前缀的 restore 写端点挂在
  // /admin/:type/:id/restore（不同前缀），天然不在白名单。
  { prefix: '/admin/quotas', methods: ['GET'] },
  // UA 名单与限流配置查询：仅 targetType=api_key + 归属校验（路由内收口）。
  { prefix: '/admin/ua-policies', methods: ['GET'] },
  { prefix: '/admin/rate-limits', methods: ['GET'] },
  // ── 密钥登录 user 专属：自助借调申请（2026-12）──
  // 用户之间自行协商借用一对一密钥的上游凭证：GET 查两张申请列表（收到/
  // 发出）与可借用目标，POST 发起/同意/拒绝/撤回/提前结束。roles 限定
  // user——分组管理员名下没有自己的密钥（无申请主体），管理员有直接借调
  // 权限，均不放行；归属校验（target 归申请者 / source 归审批人）在路由内。
  { prefix: '/admin/borrow-requests', methods: ['GET', 'POST'], roles: ['user'] },
  // ── 分组管理员专属（概览页数据源；密钥登录 user 无概览，不放行）──
  // /admin/usage 只放行 overview/trends 两个**精确端点**（不使用前缀通配）：
  // 同前缀其余端点（by-app/by-feature/by-app-user/by-model 等）无 groupIds
  // 收口，按前缀放行会越权泄露非辖组成员数据。两端点在路由内注入 groupIds
  // 成员子查询（usage_records.user_id ∈ 辖组成员）。
  { prefix: '/admin/usage/overview', methods: ['GET'], roles: ['group_admin'] },
  { prefix: '/admin/usage/trends', methods: ['GET'], roles: ['group_admin'] },
  // 用户列表（概览页配额卡片的用户来源），路由内注入 groupIds 只列辖组成员。
  { prefix: '/admin/users', methods: ['GET'], roles: ['group_admin'] },
  // 分组列表（概览页分组筛选下拉），路由内过滤为辖管分组。
  { prefix: '/admin/user-groups', methods: ['GET'], roles: ['group_admin'] },
];

// 白名单前缀下的个例回收。支持 `*` 匹配任意单段。`/admin/logs/archive`
// 是管理员运维操作（触发全库扫描/物理删除），不属于「查看自己的日志」；
// `/admin/users/*` 把 group_admin 的用户访问收窄到列表端点（/:id 详情带
// 用量汇总，概览页用不到，最小放行面）。
const VIEWER_DENIED = ['/admin/logs/archive', '/admin/users/*'];

/** Pattern match with `*` = any single path segment. A pattern without `*`
 *  degrades to exact equality. */
function pathMatches(pattern: string, path: string): boolean {
  const pat = pattern.split('/');
  const seg = path.split('/');
  if (pat.length !== seg.length) return false;
  return pat.every((p, i) => p === '*' || p === seg[i]);
}

/** 受限查看者角色（密钥登录 user / 分组管理员 group_admin）。 */
export function isScopedViewerRole(role: string | undefined): boolean {
  return role === 'user' || role === 'group_admin';
}

/**
 * POST 查询端点清单（2026-12，WAF 友好查询）：查询类端点同时支持 POST +
 * JSON body 传过滤条件（URL query 中的复杂值易被 WAF 误杀），这些 POST 与
 * GET 同为**查询语义**，readonly 对接密钥也放行。精确路径匹配（全部为固定
 * 路径、无参数段）——写语义的 POST（创建/归并/AI 小结/配额恢复等）不在
 * 清单内，readonly 仍然拒绝。VIEWER_ALLOWED（user/group_admin）不受此清单
 * 影响，仍按各自 GET-only 白名单。
 */
const QUERY_POST_ENDPOINTS: ReadonlySet<string> = new Set([
  '/admin/usage/overview',
  '/admin/usage/trends',
  '/admin/usage/by-key',
  '/admin/usage/by-app',
  '/admin/usage/by-user',
  '/admin/usage/by-model',
  '/admin/usage/by-users',
  '/admin/usage/by-app-user',
  '/admin/usage/by-feature',
  '/admin/reports/overview',
  '/admin/reports/trends',
  '/admin/reports/by-model',
  '/admin/reports/by-provider',
  '/admin/reports/by-status',
  '/admin/reports/cost',
  '/admin/logs',
]);

export async function adminAuthMiddleware(c: Context, next: Next) {
  const auth = c.get('auth');
  if (auth.mode !== 'admin') {
    return c.json({ error: 'Admin access required' }, 403);
  }
  if (isScopedViewerRole(auth.adminRole)) {
    const path = c.req.path;
    const allowed =
      !VIEWER_DENIED.some((p) => pathMatches(p, path)) &&
      VIEWER_ALLOWED.some(
        (rule) =>
          (rule.pattern !== undefined
            ? pathMatches(rule.pattern, path)
            : path === rule.prefix || path.startsWith(`${rule.prefix}/`)) &&
          (rule.methods === undefined || rule.methods.includes(c.req.method)) &&
          (rule.roles === undefined || rule.roles.includes(auth.adminRole as 'user' | 'group_admin')),
      );
    if (!allowed) {
      const hint =
        auth.adminRole === 'user'
          ? '密钥登录账户仅可查看自己的报表、日志、密钥配置，以及使用自助借调与轮换自己密钥的上游凭证'
          : '分组管理员仅可查看概览与所辖分组成员的报表、日志与密钥配置';
      return c.json({ error: hint }, 403);
    }
  }
  // ── 外部系统对接静态密钥（sys_sk_）的权限收口 ──
  // 两层判定（authMiddleware 已完成身份校验）：① access_level=readonly 拒绝
  // 一切写方法（GET/HEAD 之外，POST 查询端点清单除外——见 QUERY_POST_ENDPOINTS）；
  // ② scope 资源白名单——/admin/<第一段> 的资源名必须显式在密钥的 scopes 里
  // （admins/auth/analysis/borrow-requests/api-tokens 不在可选清单，天然永远
  // 403：静态密钥不能管理管理员账户、不能自我复制）。错误消息带资源名，
  // 方便对接方自查配置。
  if (auth.adminTokenId != null) {
    const level = auth.adminTokenLevel ?? 'readonly';
    const method = c.req.method;
    const path = c.req.path;
    if (
      level === 'readonly' &&
      method !== 'GET' &&
      method !== 'HEAD' &&
      !(method === 'POST' && QUERY_POST_ENDPOINTS.has(path))
    ) {
      return c.json({ error: `对接密钥为只读权限，不允许 ${method} 请求` }, 403);
    }
    const resource = path.split('/')[2] ?? '';
    const scopes = auth.adminTokenScopes ?? [];
    if (!scopes.includes(resource)) {
      return c.json({ error: `对接密钥未授权访问资源「${resource}」` }, 403);
    }
  }
  await next();
}

/**
 * 某网关用户是否属于给定分组集合（users.group_id ∈ groupIds）。分组管理员
 * 归属判定的唯一真相源：主键点查该用户的 group_id 再在 JS 判成员——成员换组
 * 即时生效（无缓存）。groupIds 为空 = 不辖任何组 → 恒 false（分组被删除后
 * JWT 残留旧 id 也匹配不到任何成员，天然收敛）。
 */
export async function userInGroups(
  userId: number,
  groupIds: number[],
): Promise<boolean> {
  if (groupIds.length === 0) return false;
  const db = getDb();
  const [row] = await db
    .select({ groupId: users.groupId })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row?.groupId != null && groupIds.includes(row.groupId);
}

/**
 * Ownership gate for scoped viewers (role='user' key login / role='group_admin'
 * group admin) against an api_keys row: does the viewer's scope own this key?
 * user = key.userId 必须是自己；group_admin = key.userId 必须是所辖分组成员
 * （DB 点查）。Admin tokens always pass (their access is not ownership-
 * scoped). Callers treat false as 404 — never reveal that the row exists for
 * someone else. Async：group_admin 判定要查 users.group_id（同步版无法回答）。
 */
export async function scopedViewerOwnsKey(
  auth: { adminRole?: string; userId?: number; adminGroupIds?: number[] } | undefined,
  keyUserId: number | null,
): Promise<boolean> {
  if (!isScopedViewerRole(auth?.adminRole)) return true;
  if (keyUserId == null) return false; // 无主密钥（app/admin/dedicated 无绑定用户）
  if (auth!.adminRole === 'user') return keyUserId === auth!.userId;
  return userInGroups(keyUserId, auth!.adminGroupIds ?? []);
}

/** Restrict a route to super_admin only (e.g. managing admin accounts). Must
 *  run after authMiddleware so c.get('auth').adminRole is populated from the
 *  JWT payload. */
export async function superAdminGuard(c: Context, next: Next) {
  const auth = c.get('auth');
  if (auth?.adminRole !== 'super_admin') {
    return c.json({ error: '需要超级管理员权限' }, 403);
  }
  await next();
}
