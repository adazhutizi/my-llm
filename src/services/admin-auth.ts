import bcrypt from 'bcrypt';
import { sign, verify } from 'hono/jwt';
import { getDb } from '../db/index.js';
import { adminUsers, adminGroupAssignments, userGroups, users } from '../db/schema.js';
import { eq, and, inArray, notInArray, like, sql, count } from 'drizzle-orm';
import { formatUtcDateTime } from '../db/repositories/logs.js';
import { likePattern } from '../db/repositories/like.js';
import { getConfig } from '../config/index.js';
import { createLogger } from '../utils/logger.js';
import { validateApiKey } from './api-key.js';
import crypto from 'crypto';

const SALT_ROUNDS = 10;
let _logger: ReturnType<typeof createLogger> | null = null;
function getLogger() {
  if (!_logger) _logger = createLogger('admin-auth');
  return _logger;
}

export interface AdminUser {
  id: number;
  username: string;
  role: 'admin' | 'super_admin' | 'group_admin' | 'user';
  /** 密钥登录（role='user'）时的网关用户标识（users.identifier，唯一锚点）。 */
  identifier?: string;
  /** 分组管理员（role='group_admin'）辖管的分组 id 列表（登录时写入 JWT）。 */
  groupIds?: number[];
}

export interface LoginResult {
  token: string;
  user: AdminUser;
}

export type AdminRole = 'admin' | 'super_admin' | 'group_admin';

// ── 分组管理员 ↔ 用户分组 分配（admin_group_assignments）─────────────────────
// 管理域数据（同 admin_users 不进 query_table 白名单）。分配集合在登录时快照进
// JWT groupIds claim（无状态）；**成员归属是动态的**——受限路由按 users.group_id
// IN (分配组) 实时判定，用户换组即时生效，只有「管理员自己的分配集合」在旧
// token 到期前可能 stale（与角色降级同一 trade-off，默认 24h）。

/** 某分组管理员当前辖管的分组 id 列表（按 id 升序，稳定入 JWT）。 */
export async function getAdminGroupIds(adminUserId: number): Promise<number[]> {
  const db = getDb();
  const rows = await db
    .select({ groupId: adminGroupAssignments.groupId })
    .from(adminGroupAssignments)
    .where(eq(adminGroupAssignments.adminUserId, adminUserId))
    .orderBy(adminGroupAssignments.groupId);
  return rows.map((r) => r.groupId);
}

/** 批量取多个管理员的分组分配（列表页一次附加，免 N+1 点查）。 */
export async function getGroupIdsForAdmins(
  adminUserIds: number[],
): Promise<Map<number, number[]>> {
  const map = new Map<number, number[]>();
  if (adminUserIds.length === 0) return map;
  const db = getDb();
  const rows = await db
    .select({
      adminUserId: adminGroupAssignments.adminUserId,
      groupId: adminGroupAssignments.groupId,
    })
    .from(adminGroupAssignments)
    .where(inArray(adminGroupAssignments.adminUserId, adminUserIds));
  for (const row of rows) {
    const list = map.get(row.adminUserId) ?? [];
    list.push(row.groupId);
    map.set(row.adminUserId, list);
  }
  return map;
}

/** 校验分组 id 全部存在，返回缺失的 id（空数组 = 全部存在）。路由层前置校验用。 */
export async function missingGroupIds(groupIds: number[]): Promise<number[]> {
  const unique = [...new Set(groupIds)];
  if (unique.length === 0) return [];
  const db = getDb();
  const rows = await db
    .select({ id: userGroups.id })
    .from(userGroups)
    .where(inArray(userGroups.id, unique));
  const found = new Set(rows.map((r) => r.id));
  return unique.filter((id) => !found.has(id));
}

/**
 * 替换式写入某管理员的分组分配（全量覆盖语义，与 permissions 整体替换一致）。
 * 校验全部分组 id 存在（防拼错 id 静默落空——分配不存在的组 = 管理员永远看
 * 不到该组，属管理意图丢失），不存在即 throw（路由转 400）。路由层已有前置
 * 校验（missingGroupIds），这里是写库前的第二道闸（防绕过路由直接调服务）。
 */
export async function replaceAdminGroupAssignments(
  adminUserId: number,
  groupIds: number[],
): Promise<void> {
  const db = getDb();
  const unique = [...new Set(groupIds)];
  if (unique.length > 0) {
    const missing = await missingGroupIds(unique);
    if (missing.length > 0) {
      throw new Error(`分组不存在：${missing.map((id) => `#${id}`).join('、')}`);
    }
    await db
      .insert(adminGroupAssignments)
      .values(unique.map((groupId) => ({ adminUserId, groupId })))
      // 幂等兜底：并发替换/重复提交撞 UNIQUE(admin_user_id, group_id) 时按
      // 「更新 admin_user_id 为自身」吸收（MySQL 无 INSERT IGNORE 的 drizzle
      // API，等值 SET 是标准无操作 upsert 写法）。
      .onDuplicateKeyUpdate({ set: { adminUserId } });
  }
  // 删除不再属于分配集合的旧行（含 unique 为空 = 清空全部分配）。
  await db
    .delete(adminGroupAssignments)
    .where(
      and(
        eq(adminGroupAssignments.adminUserId, adminUserId),
        ...(unique.length > 0
          ? [notInArray(adminGroupAssignments.groupId, unique)]
          : []),
      ),
    );
}

/** 清空某管理员的分组分配（角色降级/转出 group_admin 时调用）。 */
export async function clearAdminGroupAssignments(adminUserId: number): Promise<void> {
  const db = getDb();
  await db
    .delete(adminGroupAssignments)
    .where(eq(adminGroupAssignments.adminUserId, adminUserId));
}

// ── Password verification + JWT issuance ──────────────────────────────────

export async function verifyPassword(
  username: string,
  password: string,
): Promise<LoginResult | null> {
  const db = getDb();

  const [user] = await db
    .select()
    .from(adminUsers)
    .where(and(eq(adminUsers.username, username), eq(adminUsers.status, 'active')))
    .limit(1);

  if (!user) return null;

  const match = await bcrypt.compare(password, user.passwordHash);
  if (!match) return null;

  // Update last login time
  await db
    .update(adminUsers)
    // UTC wall-clock literal: the connection session is pinned to UTC
    // (db/index.ts), so bind UTC to match. See formatUtcDateTime.
    .set({ lastLoginAt: sql`${formatUtcDateTime(new Date())}` })
    .where(eq(adminUsers.id, user.id));

  const config = getConfig();
  const now = Math.floor(Date.now() / 1000);

  // 分组管理员：分配的分组 id 快照进 JWT groupIds claim（滑动续期 spread
  // payload 自动保留）。authMiddleware 据此设置 adminGroupIds，受限路由以
  // users.group_id IN (该集合) 实时判定成员归属（成员换组即时生效；只有分配
  // 集合本身随 token 生命周期可能 stale，与角色降级同一 trade-off）。
  const groupIds = user.role === 'group_admin' ? await getAdminGroupIds(user.id) : undefined;

  const token = await sign(
    {
      sub: String(user.id),
      username: user.username,
      role: user.role,
      ...(groupIds ? { groupIds } : {}),
      iat: now,
      exp: now + config.jwt.expiresIn,
    },
    config.jwt.secret,
    'HS256',
  );

  return {
    token,
    user: {
      id: user.id,
      username: user.username,
      role: user.role,
      ...(groupIds ? { groupIds } : {}),
    },
  };
}

// ── 密钥登录（用户标识 + 关联 API 密钥 → role='user' JWT）─────────────────
//
// 面向网关用户（users 表）的自助查看入口：登录后仅可查看自己的报表分析与
// 请求日志（范围强制限定在该用户标识，见 adminAuthMiddleware 白名单 +
// logs/reports 路由的 userId 覆盖）。验证语义：
//   - identifier 按 users.identifier 唯一锚点查（username 可重名，不作凭据）；
//   - 密钥是该用户关联的**任意** api_key（keyRecord.userId === user.id），
//     不要求是某个特定 key——查询范围也限定在整个用户而非单 key；
//   - 密钥有效性复用 validateApiKey（明文匹配 + status ∈ active/quota_exceeded
//     + 过期拒绝），revoked/expired 密钥不能用于登录；
//   - 用户 disabled 拒绝（quota_exceeded 只是额度用完，允许登录看日志）。
// JWT 与管理员共用密钥/过期配置，但 role='user'、sub=users.id、附 identifier。
export async function verifyUserKeyLogin(
  identifier: string,
  apiKey: string,
): Promise<LoginResult | null> {
  const db = getDb();

  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.identifier, identifier))
    .limit(1);

  if (!user || user.status === 'disabled') return null;

  const keyRecord = await validateApiKey(apiKey);
  if (!keyRecord || keyRecord.userId !== user.id) return null;

  const config = getConfig();
  const now = Math.floor(Date.now() / 1000);

  const token = await sign(
    {
      sub: String(user.id),
      username: user.username,
      role: 'user',
      identifier: user.identifier,
      iat: now,
      exp: now + config.jwt.expiresIn,
    },
    config.jwt.secret,
    'HS256',
  );

  return {
    token,
    user: {
      id: user.id,
      username: user.username,
      role: 'user',
      identifier: user.identifier,
    },
  };
}

// ── JWT verification ──────────────────────────────────────────────────────

export async function verifyJwtToken(
  token: string,
): Promise<Record<string, unknown> | null> {
  try {
    const config = getConfig();
    const payload = await verify(token, config.jwt.secret, 'HS256');
    return payload as Record<string, unknown>;
  } catch {
    return null;
  }
}

// ── Bootstrap default admin on first startup ──────────────────────────────

const PASSWORD_CHARS = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!@#$%';

function generatePassword(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let result = '';
  for (let i = 0; i < length; i++) {
    result += PASSWORD_CHARS[bytes[i] % PASSWORD_CHARS.length];
  }
  return result;
}

export async function bootstrapDefaultAdmin(): Promise<void> {
  const db = getDb();
  const existing = await db.select({ id: adminUsers.id }).from(adminUsers).limit(1);

  if (existing.length > 0) {
    getLogger().info('Admin user(s) already exist, skipping bootstrap');
    return;
  }

  const username = 'admin';
  const password = generatePassword(16);
  const passwordHash = bcrypt.hashSync(password, SALT_ROUNDS);

  await db.insert(adminUsers).values({
    username,
    passwordHash,
    role: 'super_admin',
    status: 'active',
  });

  // eslint-disable-next-line no-console
  console.log('');
  // eslint-disable-next-line no-console
  console.log('══════════════════════════════════════════════════════');
  // eslint-disable-next-line no-console
  console.log('  Default Admin Account Created');
  // eslint-disable-next-line no-console
  console.log('══════════════════════════════════════════════════════');
  // eslint-disable-next-line no-console
  console.log(`  Username: ${username}`);
  // eslint-disable-next-line no-console
  console.log(`  Password: ${password}`);
  // eslint-disable-next-line no-console
  console.log('');
  // eslint-disable-next-line no-console
  console.log('  ⚠  Please change this password after first login!');
  // eslint-disable-next-line no-console
  console.log('══════════════════════════════════════════════════════');
  // eslint-disable-next-line no-console
  console.log('');
}

// ── Change password ────────────────────────────────────────────────────────

export async function changePassword(
  userId: number,
  currentPassword: string,
  newPassword: string,
): Promise<{ success: boolean; error?: string }> {
  const db = getDb();

  const [user] = await db
    .select()
    .from(adminUsers)
    .where(eq(adminUsers.id, userId))
    .limit(1);

  if (!user) return { success: false, error: '用户不存在' };

  const match = await bcrypt.compare(currentPassword, user.passwordHash);
  if (!match) return { success: false, error: '当前密码不正确' };

  const newPasswordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
  await db
    .update(adminUsers)
    // updated_at has ON UPDATE CURRENT_TIMESTAMP, so omitting it lets MySQL
    // set it in session tz (correct). Setting it explicitly via drizzle would
    // serialize to a UTC literal and skew 8h.
    .set({ passwordHash: newPasswordHash })
    .where(eq(adminUsers.id, user.id));

  return { success: true };
}

// ── Admin account management (super_admin only) ────────────────────────────
// This module is already the service+db+bcrypt home for admin_users (no
// separate repository), so the CRUD lives here alongside verifyPassword etc.

const adminPublicColumns = {
  id: adminUsers.id,
  username: adminUsers.username,
  role: adminUsers.role,
  status: adminUsers.status,
  lastLoginAt: adminUsers.lastLoginAt,
  createdAt: adminUsers.createdAt,
};

export async function listAdmins(
  pagination: { page: number; pageSize: number },
  search?: string,
) {
  const db = getDb();
  const where = search ? like(adminUsers.username, likePattern(search)) : undefined;

  const [totalResult] = await db
    .select({ total: count() })
    .from(adminUsers)
    .where(where);

  const offset = (pagination.page - 1) * pagination.pageSize;
  const items = await db
    .select(adminPublicColumns)
    .from(adminUsers)
    .where(where)
    .orderBy(sql`${adminUsers.createdAt} DESC`)
    .limit(pagination.pageSize)
    .offset(offset);

  // 分组管理员行附上辖管分组（id+名称）——列表一次批量查，免 N+1。
  const groupMap = await getGroupIdsForAdmins(items.map((i) => i.id));
  const groupNames = await getGroupNamesByIds([...new Set([...groupMap.values()].flat())]);
  const withGroups = items.map((item) => ({
    ...item,
    ...(item.role === 'group_admin'
      ? {
          groupIds: groupMap.get(item.id) ?? [],
          groups: (groupMap.get(item.id) ?? []).map((gid) => ({
            id: gid,
            name: groupNames.get(gid) ?? `#${gid}`,
          })),
        }
      : {}),
  }));

  return { items: withGroups, total: Number(totalResult?.total ?? 0) };
}

/** 批量取分组名称（列表/详情附加展示用）。 */
async function getGroupNamesByIds(ids: number[]): Promise<Map<number, string>> {
  const map = new Map<number, string>();
  if (ids.length === 0) return map;
  const db = getDb();
  const rows = await db
    .select({ id: userGroups.id, name: userGroups.name })
    .from(userGroups)
    .where(inArray(userGroups.id, ids));
  for (const row of rows) map.set(row.id, row.name);
  return map;
}

export async function getAdminById(id: number) {
  const db = getDb();
  const [row] = await db
    .select(adminPublicColumns)
    .from(adminUsers)
    .where(eq(adminUsers.id, id))
    .limit(1);
  if (!row) return null;
  if (row.role !== 'group_admin') return row;
  const groupIds = await getAdminGroupIds(id);
  const groupNames = await getGroupNamesByIds(groupIds);
  return {
    ...row,
    groupIds,
    groups: groupIds.map((gid) => ({ id: gid, name: groupNames.get(gid) ?? `#${gid}` })),
  };
}

export async function createAdmin(params: {
  username: string;
  password?: string;
  role: AdminRole;
  /** role='group_admin' 时的辖管分组（必填非空，路由层已校验）。 */
  groupIds?: number[];
}) {
  const db = getDb();
  // Empty/omitted password → generate a random one (returned once to the caller).
  const plainPassword = params.password || generatePassword(16);
  const passwordHash = bcrypt.hashSync(plainPassword, SALT_ROUNDS);

  try {
    await db.insert(adminUsers).values({
      username: params.username,
      passwordHash,
      role: params.role,
      status: 'active',
    });
  } catch (err) {
    if ((err as { code?: string }).code === 'ER_DUP_ENTRY') {
      throw new Error('用户名已存在');
    }
    throw err;
  }

  const [inserted] = await db
    .select(adminPublicColumns)
    .from(adminUsers)
    .where(eq(adminUsers.username, params.username))
    .limit(1);
  // Just inserted — must exist.
  const record = inserted!;

  if (params.role === 'group_admin' && params.groupIds && params.groupIds.length > 0) {
    // 分组不存在时 throw（账号已建好但无辖管分组=登录后看不到任何数据；
    // 路由层前置校验下通常不会到这里，错误浮出交路由转 400 提示）。
    await replaceAdminGroupAssignments(record.id, params.groupIds);
  }

  return { record, plainPassword };
}

export async function updateAdmin(
  id: number,
  updates: {
    role?: AdminRole;
    status?: 'active' | 'disabled';
    /** 仅 role='group_admin' 有意义：全量替换辖管分组。 */
    groupIds?: number[];
  },
) {
  const db = getDb();
  const setFields: Record<string, unknown> = {};
  if (updates.role !== undefined) setFields.role = updates.role;
  if (updates.status !== undefined) setFields.status = updates.status;
  if (Object.keys(setFields).length > 0) {
    await db.update(adminUsers).set(setFields).where(eq(adminUsers.id, id));
  }

  // 分组分配维护：转出 group_admin 一律清空（降级/转角色后分配即失去意义，
  // 留着会在将来再转回时静默复活旧集合）；group_admin 显式带 groupIds 时全量
  // 替换（不带 = 保持现状，支持只改 status 的部分更新语义）。
  const [current] = await db
    .select({ role: adminUsers.role })
    .from(adminUsers)
    .where(eq(adminUsers.id, id))
    .limit(1);
  if (!current) return;

  if (updates.role !== undefined && updates.role !== 'group_admin') {
    await clearAdminGroupAssignments(id);
  } else if (current.role === 'group_admin' && updates.groupIds !== undefined) {
    await replaceAdminGroupAssignments(id, updates.groupIds);
  }
}

export async function resetAdminPassword(id: number): Promise<string> {
  const db = getDb();
  const plainPassword = generatePassword(16);
  const passwordHash = bcrypt.hashSync(plainPassword, SALT_ROUNDS);
  await db.update(adminUsers).set({ passwordHash }).where(eq(adminUsers.id, id));
  return plainPassword;
}

export async function deleteAdmin(id: number) {
  const db = getDb();
  await db.delete(adminUsers).where(eq(adminUsers.id, id));
}

/** Count of super_admin rows — used to refuse demoting/deleting the last one. */
export async function countSuperAdmins(): Promise<number> {
  const db = getDb();
  const [row] = await db
    .select({ total: count() })
    .from(adminUsers)
    .where(eq(adminUsers.role, 'super_admin'));
  return Number(row?.total ?? 0);
}