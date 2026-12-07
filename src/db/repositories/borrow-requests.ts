import { getDb } from '../index.js';
import { borrowRequests, apiKeys, users, providers } from '../schema.js';
import { eq, and, ne, isNotNull, sql, count, desc, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/mysql-core';
import { formatUtcDateTime } from './logs.js';

// 申请的两个密钥引用都指向 api_keys，两次 join 用别名区分（同 listApiKeys 的
// borrowedFromKeys 范式）。
const targetKeys = alias(apiKeys, 'br_target_keys');
const sourceKeys = alias(apiKeys, 'br_source_keys');

export type BorrowRequestStatus = 'pending' | 'approved' | 'rejected' | 'cancelled' | 'terminated';

/** 借调申请展示行（GET 列表/详情共用）。不含任何凭证明文。 */
export interface BorrowRequestView {
  id: number;
  requesterUserId: number;
  targetKeyId: number;
  sourceKeyId: number;
  status: BorrowRequestStatus;
  note: string | null;
  replyNote: string | null;
  /** 期望开始时间（null=同意后立即开始）。 */
  startAt: Date | null;
  /** 到期时间（必填：自助借出不宜不限期）。 */
  expiresAt: Date;
  handledAt: Date | null;
  handledBy: number | null;
  createdAt: Date;
  requester: { id: number; username: string; identifier: string } | null;
  /** 申请者的一对一密钥（借调落在它上面）。 */
  targetKey: { id: number; name: string } | null;
  /** 被借用的一对一密钥。userId 供路由做审批归属判定（来源主人=审批人）。 */
  sourceKey: { id: number; name: string; userId: number | null } | null;
}

// ── 查询 ─────────────────────────────────────────────────────────────────────

const requestSelect = {
  id: borrowRequests.id,
  requesterUserId: borrowRequests.requesterUserId,
  targetKeyId: borrowRequests.targetKeyId,
  sourceKeyId: borrowRequests.sourceKeyId,
  status: borrowRequests.status,
  note: borrowRequests.note,
  replyNote: borrowRequests.replyNote,
  startAt: borrowRequests.startAt,
  expiresAt: borrowRequests.expiresAt,
  handledAt: borrowRequests.handledAt,
  handledBy: borrowRequests.handledBy,
  createdAt: borrowRequests.createdAt,
  requester: {
    id: users.id,
    username: users.username,
    identifier: users.identifier,
  },
  targetKey: {
    id: targetKeys.id,
    name: targetKeys.name,
  },
  sourceKey: {
    id: sourceKeys.id,
    name: sourceKeys.name,
    userId: sourceKeys.userId,
  },
};

function requestQuery() {
  const db = getDb();
  return db
    .select(requestSelect)
    .from(borrowRequests)
    .leftJoin(users, eq(borrowRequests.requesterUserId, users.id))
    .leftJoin(targetKeys, eq(borrowRequests.targetKeyId, targetKeys.id))
    .leftJoin(sourceKeys, eq(borrowRequests.sourceKeyId, sourceKeys.id));
}

export async function getBorrowRequestById(id: number): Promise<BorrowRequestView | null> {
  const [row] = await requestQuery().where(eq(borrowRequests.id, id)).limit(1);
  return row ?? null;
}

/**
 * 用户视角的申请双列表：
 * - inbox（收到的）：来源密钥的主人是我 —— 别人想借用我的密钥，待我同意/拒绝；
 * - outbox（发出的）：申请者是我 —— 我向别人发起的借用及其状态。
 * 申请量小（单用户 pending 上限 20，见路由），各取最近 50 条不分页。
 */
export async function listBorrowRequestsForUser(
  userId: number,
): Promise<{ inbox: BorrowRequestView[]; outbox: BorrowRequestView[] }> {
  const db = getDb();
  const [outbox, inbox] = await Promise.all([
    db
      .select(requestSelect)
      .from(borrowRequests)
      .leftJoin(users, eq(borrowRequests.requesterUserId, users.id))
      .leftJoin(targetKeys, eq(borrowRequests.targetKeyId, targetKeys.id))
      .leftJoin(sourceKeys, eq(borrowRequests.sourceKeyId, sourceKeys.id))
      .where(eq(borrowRequests.requesterUserId, userId))
      .orderBy(desc(borrowRequests.createdAt))
      .limit(50),
    db
      .select(requestSelect)
      .from(borrowRequests)
      .innerJoin(sourceKeys, eq(borrowRequests.sourceKeyId, sourceKeys.id))
      .leftJoin(users, eq(borrowRequests.requesterUserId, users.id))
      .leftJoin(targetKeys, eq(borrowRequests.targetKeyId, targetKeys.id))
      .where(eq(sourceKeys.userId, userId))
      .orderBy(desc(borrowRequests.createdAt))
      .limit(50),
  ]);
  return { inbox, outbox };
}

/** 可借用目标（发起申请的下拉数据源）：其他用户名下的一对一密钥。 */
export async function listBorrowTargets(
  userId: number,
  providerId?: number,
): Promise<
  {
    id: number;
    name: string;
    status: 'active' | 'revoked' | 'expired' | 'quota_exceeded';
    provider: { id: number; name: string } | null;
    owner: { id: number; username: string; identifier: string } | null;
  }[]
> {
  const db = getDb();
  const conditions: SQL[] = [
    eq(apiKeys.mode, 'dedicated'),
    // 仅活跃密钥可被借用（revoked/expired 的凭证不该再借出）
    eq(apiKeys.status, 'active'),
    // 必须绑定用户：无主密钥（管理员自建）没有审批人，自助申请无人能处理。
    // innerJoin users 已隐式排除 NULL，isNotNull 是显式的语义声明。
    isNotNull(apiKeys.userId),
    ne(apiKeys.userId, userId),
  ];
  if (providerId !== undefined) {
    conditions.push(eq(apiKeys.providerId, providerId));
  }
  return db
    .select({
      id: apiKeys.id,
      name: apiKeys.name,
      status: apiKeys.status,
      provider: { id: providers.id, name: providers.name },
      owner: { id: users.id, username: users.username, identifier: users.identifier },
    })
    .from(apiKeys)
    .innerJoin(users, eq(apiKeys.userId, users.id))
    .leftJoin(providers, eq(apiKeys.providerId, providers.id))
    .where(and(...conditions))
    .orderBy(desc(apiKeys.createdAt))
    .limit(200);
}

// ── 写入 ─────────────────────────────────────────────────────────────────────

export interface CreateBorrowRequestParams {
  requesterUserId: number;
  targetKeyId: number;
  sourceKeyId: number;
  note: string | null;
  /** null=同意后立即开始。 */
  startAt: Date | null;
  expiresAt: Date;
}

export async function createBorrowRequest(params: CreateBorrowRequestParams): Promise<number> {
  const db = getDb();
  const res = await db.insert(borrowRequests).values({
    requesterUserId: params.requesterUserId,
    targetKeyId: params.targetKeyId,
    sourceKeyId: params.sourceKeyId,
    status: 'pending',
    note: params.note,
    // UTC 墙上钟字面量，与 api_keys.borrow_* 同口径（session 钉死 UTC）。
    startAt: params.startAt === null ? null : sql`${formatUtcDateTime(params.startAt)}`,
    expiresAt: sql`${formatUtcDateTime(params.expiresAt)}`,
  });
  return res[0].insertId;
}

/** 申请者名下待处理申请数（防轰炸上限的数据源）。 */
export async function countPendingByRequester(userId: number): Promise<number> {
  const db = getDb();
  const [row] = await db
    .select({ total: count() })
    .from(borrowRequests)
    .where(and(eq(borrowRequests.requesterUserId, userId), eq(borrowRequests.status, 'pending')));
  return row?.total ?? 0;
}

/** 同一对（target, source）是否已有待处理申请（防重复轰炸审批人）。 */
export async function hasPendingDuplicate(
  targetKeyId: number,
  sourceKeyId: number,
): Promise<boolean> {
  const db = getDb();
  const [row] = await db
    .select({ total: count() })
    .from(borrowRequests)
    .where(
      and(
        eq(borrowRequests.targetKeyId, targetKeyId),
        eq(borrowRequests.sourceKeyId, sourceKeyId),
        eq(borrowRequests.status, 'pending'),
      ),
    );
  return (row?.total ?? 0) > 0;
}

/**
 * 状态流转（条件更新）：WHERE 带 status=from，影响 0 行 = 状态已被并发请求
 * 改变（读检与写入的窗口内被抢先），调用方据此返 409。语义与 regenerateApiKey
 * 的「读检 + 写时原子校验」两步闸一致。handled_at 用 DB 的 UTC_TIMESTAMP()
 * （与 setApiKeyBorrow 的「立即开始」同一时钟源）。replyNote 传 undefined =
 * 不改动；传 null = 清空。
 */
export async function transitionBorrowRequestStatus(
  id: number,
  from: BorrowRequestStatus,
  to: BorrowRequestStatus,
  handledBy: number,
  replyNote?: string | null,
): Promise<boolean> {
  const db = getDb();
  const res = await db
    .update(borrowRequests)
    .set({
      status: to,
      handledAt: sql`UTC_TIMESTAMP()`,
      handledBy,
      ...(replyNote !== undefined ? { replyNote } : {}),
    })
    .where(and(eq(borrowRequests.id, id), eq(borrowRequests.status, from)));
  return res[0].affectedRows > 0;
}
