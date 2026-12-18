import { getDb } from '../index.js';
import { users } from '../schema.js';
import { eq, like, or, and, inArray, sql, count, type SQL } from 'drizzle-orm';
import { likePattern } from './like.js';

export interface Pagination {
  page: number;
  pageSize: number;
}

export async function listUsers(
  pagination: Pagination,
  search?: string,
  groupId?: number,
  /**
   * 分组管理员（role='group_admin'）的范围钉死：只列属于这批分组的用户
   * （路由强制注入，与 search/groupId AND 交集）。空数组 = 不辖任何组 →
   * 恒空（drizzle 的 inArray(col, []) 版本相关不可靠，显式短路成 false）。
   */
  groupIds?: number[],
) {
  const db = getDb();

  // and() filters out undefined args, so combining the optional search and
  // group conditions yields the right WHERE (or undefined when neither is set).
  const searchCond = search
    ? or(like(users.username, likePattern(search)), like(users.identifier, likePattern(search)))
    : undefined;
  const groupCond = groupId != null ? eq(users.groupId, groupId) : undefined;
  const groupsCond =
    groupIds === undefined
      ? undefined
      : groupIds.length === 0
        ? sql`false`
        : inArray(users.groupId, groupIds);
  const where: SQL | undefined = and(searchCond, groupCond, groupsCond);

  const [totalResult] = await db
    .select({ total: count() })
    .from(users)
    .where(where);

  const offset = (pagination.page - 1) * pagination.pageSize;

  const items = await db
    .select()
    .from(users)
    .where(where)
    .orderBy(sql`${users.createdAt} DESC`)
    .limit(pagination.pageSize)
    .offset(offset);

  return { items, total: totalResult?.total ?? 0 };
}

export async function getUserById(id: number) {
  const db = getDb();

  const results = await db
    .select()
    .from(users)
    .where(eq(users.id, id))
    .limit(1);

  return results[0] ?? null;
}

export async function createUser(data: { username: string; identifier: string; groupId?: number | null }) {
  const db = getDb();

  // username 已允许重名（唯一性由 identifier 保证），不能按 username 查回
  // ——重名时会拿到旧行。$returningId() 直接取本次插入的 autoincrement id
  // （MySQL 侧就是 insertId），并发创建同名用户也各归各行。
  const inserted = await db
    .insert(users)
    .values({
      username: data.username,
      identifier: data.identifier,
      groupId: data.groupId ?? null,
    })
    .$returningId();

  const id = inserted[0]?.id;
  if (id == null) return null;

  const results = await db
    .select()
    .from(users)
    .where(eq(users.id, id))
    .limit(1);

  return results[0] ?? null;
}

export async function updateUser(
  id: number,
  updates: {
    username?: string;
    identifier?: string;
    status?: 'active' | 'disabled';
    groupId?: number | null;
  },
) {
  const db = getDb();

  const setFields: Record<string, unknown> = {};
  if (updates.username !== undefined) setFields.username = updates.username;
  if (updates.identifier !== undefined) setFields.identifier = updates.identifier;
  if (updates.status !== undefined) setFields.status = updates.status;
  // null is meaningful here (ungroup the user), so guard on undefined — not truthiness.
  if (updates.groupId !== undefined) setFields.groupId = updates.groupId;

  if (Object.keys(setFields).length === 0) return;

  await db.update(users).set(setFields).where(eq(users.id, id));
}

export async function deleteUser(id: number) {
  const db = getDb();
  await db.delete(users).where(eq(users.id, id));
}

/**
 * 按用户标识精确点查内部 id（外部系统对接用，2026-12）：identifier 是对
 * 外唯一锚点（username 可重名、内部 id 对外不可见），统计/日志类接口的
 * identifier 过滤参数都经此换算。找不到返回 null —— 调用方以「过滤无匹配
 * = 空结果」的统计语义处理（恒空哨兵 userId=0，见路由层注释），不 404。
 */
export async function getUserIdByIdentifier(identifier: string): Promise<number | null> {
  const db = getDb();
  const [row] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.identifier, identifier))
    .limit(1);
  return row?.id ?? null;
}
