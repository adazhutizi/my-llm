import { Hono } from 'hono';
import {
  getBorrowRequestById,
  listBorrowRequestsForUser,
  listBorrowTargets,
  createBorrowRequest,
  countPendingByRequester,
  hasPendingDuplicate,
  transitionBorrowRequestStatus,
} from '../../db/repositories/borrow-requests.js';
import {
  getApiKeyById,
  getDedicatedCredentialSnapshot,
  setApiKeyBorrow,
  clearApiKeyBorrow,
} from '../../db/repositories/api-keys.js';
import { isBorrowActive } from '../../services/borrow.js';

// ── 用户自助借调申请（2026-12）─────────────────────────────────────────────
// 密钥登录用户（role='user'）之间自行协商借调，不再依赖管理员配置：
//   1. 申请者选择自己的一对一密钥（target）与他人的一对一密钥（source）发起
//      申请，指定期望的借用时间窗与说明；
//   2. 来源密钥的主人登录后，在 API 密钥页顶部看到申请提示，同意或拒绝；
//   3. 同意 = 复制 source **当前生效**凭证快照写入 target 的借用字段组
//      （borrow_mode='passthrough'，与管理员借调同一机制：可预约开始、到期
//      惰性恢复、原凭证永不覆盖）；拒绝/取消只改申请状态。
//   4. 同意后任一方（借出方收回 / 借入方归还）可经 terminate 提前结束。
//
// 与管理员借调（POST /admin/api-keys/:id/borrow）的关系：生效机制完全共用
// （api_keys.borrowed_* 字段组 + services/borrow.ts 纯函数），差别只在「谁授
// 权」——自助流程的授权人是 source 密钥的主人。跨服务商刻意**不支持**（自助
// 场景用户无法判断协议兼容性，需要协议转换应联系管理员用手动指定方式）。
//
// 权限：路径白名单见 middleware/admin-auth.ts（VIEWER_ALLOWED 的
// /admin/borrow-requests 规则，roles 限定 user——分组管理员名下没有自己的
// 密钥，管理员有直接借调权限，均不适用）。下面的 use 守卫再钉一层：非
// role='user' 上下文一律 403。

export const adminBorrowRequests = new Hono();

adminBorrowRequests.use('*', async (c, next) => {
  const auth = c.get('auth');
  if (!auth || auth.mode !== 'admin' || auth.adminRole !== 'user' || auth.userId == null) {
    return c.json({ error: '自助借调仅限用户密钥登录使用' }, 403);
  }
  await next();
});

// GET / - 我的两张申请列表（收到的=别人借我的密钥；发出的=我发起的借用）
adminBorrowRequests.get('/', async (c) => {
  const userId = c.get('auth').userId!;
  const data = await listBorrowRequestsForUser(userId);
  return c.json({ data });
});

// GET /targets - 可借用目标（其他用户名下的一对一密钥，脱敏无凭证明文）。
// ?providerId= 可选：前端按申请者所选密钥的绑定服务商过滤（同服务商防呆）。
adminBorrowRequests.get('/targets', async (c) => {
  const userId = c.get('auth').userId!;
  const providerIdRaw = c.req.query('providerId');
  const providerId = providerIdRaw ? Number(providerIdRaw) : undefined;
  const data = await listBorrowTargets(
    userId,
    providerId !== undefined && !isNaN(providerId) ? providerId : undefined,
  );
  return c.json({ data });
});

// 单用户待处理申请上限（防轰炸：审批人收件箱不至被同一个人刷屏；正常协商
// 场景远用不到 20 个并发申请）。
const MAX_PENDING_PER_USER = 20;

// POST / - 发起借用申请
// { targetKeyId, sourceKeyId, startAt?, expiresAt, note? }
adminBorrowRequests.post('/', async (c) => {
  const userId = c.get('auth').userId!;

  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const targetKeyId = Number(body.targetKeyId);
  const sourceKeyId = Number(body.sourceKeyId);
  if (!targetKeyId || !sourceKeyId) {
    return c.json({ error: '请选择自己的密钥与要借用的一对一密钥' }, 400);
  }

  const target = await getApiKeyById(targetKeyId);
  if (!target || target.mode !== 'dedicated') {
    return c.json({ error: '所选密钥不存在，或不是一对一转发密钥' }, 404);
  }
  if (target.userId !== userId) {
    // 不透露他人密钥的存在性
    return c.json({ error: '所选密钥不存在，或不是一对一转发密钥' }, 404);
  }

  const source = await getApiKeyById(sourceKeyId);
  if (!source || source.mode !== 'dedicated') {
    return c.json({ error: '要借用的密钥不存在，或不是一对一转发密钥' }, 404);
  }
  if (source.userId == null) {
    return c.json(
      { error: '该密钥不属于任何用户，无法自助借用（请与管理员联系改用管理员借调）' },
      400,
    );
  }
  if (source.userId === userId) {
    return c.json({ error: '不能借用自己的一对一密钥' }, 400);
  }
  // 同服务商限制（防呆，同管理员借调的默认口径）：跨服务商透传的协议兼容性
  // （如 OpenAI 协议请求打到 Anthropic 端点直接 4xx）默认不由网关把关，须
  // 申请方显式确认——body.allowCrossProvider===true 时放行并把标志随申请落库
  // （approve 据此跳过「生效快照与服务商一致」校验）；需要网关协议转换的
  // 场景仍应联系管理员用手动指定服务商方式借调。
  const allowCrossProvider = body.allowCrossProvider === true;
  if (!allowCrossProvider && source.providerId !== target.providerId) {
    return c.json(
      {
        error:
          '只能借用与服务商相同的一对一密钥；如确认客户端调用方式与借来上游兼容，请勾选「允许选择不同服务商的密钥」后重试；需网关自动协议转换请与管理员联系',
      },
      400,
    );
  }

  // 时间窗校验（口径同管理员借调）：startAt 可空（=同意后立即开始）；
  // expiresAt 必填——自助借出不宜不限期，到期自动回退，借出方无需惦记回收。
  const startAtRaw = body.startAt as string | null | undefined;
  let startAt = startAtRaw ? new Date(startAtRaw) : null;
  if (startAt && isNaN(startAt.getTime())) {
    return c.json({ error: '借用开始时间格式不合法' }, 400);
  }
  // 已过的开始时间归一化为「同意后立即开始」而非报错：用户从填写到提交存在
  // 时间差（选好「现在」再选目标密钥/到期档位，几分钟后提交就成了过去时刻），
  // 拒绝对刚填完表单的用户不合理；过去的开始时刻语义上等价于立即开始
  // （isBorrowActive 对已过开始时间本就判 active，approve 侧照传原值亦同）。
  if (startAt && startAt.getTime() < Date.now() - 60_000) startAt = null;
  const expiresAtRaw = body.expiresAt as string | undefined;
  const expiresAt = expiresAtRaw ? new Date(expiresAtRaw) : null;
  if (!expiresAt || isNaN(expiresAt.getTime())) {
    return c.json({ error: '请填写借用到期时间' }, 400);
  }
  if (expiresAt.getTime() <= Date.now()) {
    return c.json({ error: '借用到期时间必须晚于当前时间' }, 400);
  }
  if (startAt && expiresAt.getTime() <= startAt.getTime()) {
    return c.json({ error: '借用到期时间必须晚于开始时间' }, 400);
  }

  const noteRaw = body.note as string | undefined;
  const note = typeof noteRaw === 'string' && noteRaw.trim() ? noteRaw.trim().slice(0, 200) : null;

  if (await hasPendingDuplicate(targetKeyId, sourceKeyId)) {
    return c.json({ error: '这对密钥已有待处理的申请，请等待对方处理' }, 400);
  }
  if ((await countPendingByRequester(userId)) >= MAX_PENDING_PER_USER) {
    return c.json(
      { error: `待处理申请过多（上限 ${MAX_PENDING_PER_USER} 条），请先取消部分申请` },
      400,
    );
  }

  const id = await createBorrowRequest({
    requesterUserId: userId,
    targetKeyId,
    sourceKeyId,
    note,
    startAt,
    expiresAt,
    crossProvider: allowCrossProvider,
  });
  const created = await getBorrowRequestById(id);
  return c.json({ data: created }, 201);
});

/** 读取申请并校验审批人（来源密钥主人）归属：不存在、或来源主人不是调用者
 *  时返回 null —— 调用方统一 404（不透露他人申请的存在性）。 */
async function loadRequestForSourceOwner(
  requestId: number,
  handlerUserId: number,
): Promise<Awaited<ReturnType<typeof getBorrowRequestById>>> {
  const req = await getBorrowRequestById(requestId);
  if (!req) return null;
  // 来源密钥的主人即审批人（行 join 出的 sourceKey.userId）
  if (req.sourceKey?.userId !== handlerUserId) return null;
  return req;
}

/** 可选请求体里的处理回复（trim、截断 200；缺失/空白 → null）。 */
function parseReplyNote(body: Record<string, unknown>): string | null {
  const raw = body.replyNote as string | undefined;
  return typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 200) : null;
}

// POST /:id/approve - 同意借用（来源密钥主人）
// 把申请的时间窗与 source 当前生效凭证快照写入 target 的借用字段组。
adminBorrowRequests.post('/:id/approve', async (c) => {
  const userId = c.get('auth').userId!;
  const id = Number(c.req.param('id'));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid request ID' }, 400);
  }

  let body: Record<string, unknown> = {};
  try {
    body = await c.req.json();
  } catch {
    // body 可选（不带回复直接同意）
  }
  const replyNote = parseReplyNote(body);

  const req = await loadRequestForSourceOwner(id, userId);
  if (!req) {
    return c.json({ error: '申请不存在' }, 404);
  }
  if (req.status !== 'pending') {
    return c.json({ error: '该申请已处理过，请刷新查看最新状态' }, 409);
  }

  // 到期时间已过（申请挂太久没人处理）：不能同意——写进去的借调会立即被
  // 惰性恢复机制清掉，等于「同意了个寂寞」。让申请方重新发起。
  if (req.expiresAt.getTime() <= Date.now()) {
    return c.json({ error: '该申请的借用期限已过，无法同意（请申请方重新发起）' }, 400);
  }

  // 两把密钥此刻仍须可用（申请之后可能被撤销/删除）
  const target = await getApiKeyById(req.targetKeyId);
  if (!target || target.mode !== 'dedicated' || target.userId !== req.requesterUserId) {
    return c.json({ error: '申请方的密钥已不可用，无法借调' }, 400);
  }
  const source = await getApiKeyById(req.sourceKeyId);
  if (!source || source.mode !== 'dedicated') {
    return c.json({ error: '您的密钥已不可用，无法借出' }, 400);
  }

  // 借出 source「当前生效」的凭证快照（来源自身借调中就借它正用的那个）——
  // 与管理员借调同一语义。快照落在审批时刻，审批后来源换绑不影响进行中的
  // 借用（换绑即解除也只清来源自己的 borrowed_*，不碰借出方的）。
  const snapshot = await getDedicatedCredentialSnapshot(req.sourceKeyId);
  if (!snapshot) {
    return c.json({ error: '您的密钥已不可用，无法借出' }, 400);
  }
  const srcBorrowing = isBorrowActive({
    hasBorrowedKey: !!snapshot.borrowedUpstreamKey,
    borrowedProviderId: snapshot.borrowedProviderId,
    borrowStartAt: snapshot.borrowStartedAt,
    borrowExpiresAt: snapshot.borrowExpiresAt,
  });
  const effectiveProviderId = srcBorrowing ? snapshot.borrowedProviderId! : snapshot.providerId!;
  const effectiveKey = srcBorrowing ? snapshot.borrowedUpstreamKey! : snapshot.upstreamApiKey!;
  if (!effectiveProviderId || !effectiveKey) {
    return c.json({ error: '您的密钥未配置上游凭证，无法借出' }, 400);
  }
  // 批准时刻再按「生效凭证」校验同服务商：申请时按绑定服务商校验过，但来源
  // 此刻可能正处于跨服务商借调中（生效凭证=别家）。申请方发起时已显式确认
  // 跨服务商（crossProvider=true）的申请放行——透传兼容性由申请方自担（同
  // 管理员借调的 allowCrossProvider 语义）；未确认的申请仍拒，提示先还原或
  // 拒绝并让申请方重新发起跨服务商申请。
  if (!req.crossProvider && effectiveProviderId !== target.providerId) {
    return c.json(
      {
        error:
          '您的密钥当前生效的凭证属于另一家服务商，与申请方密钥不匹配，无法透传借用（请先还原自己的借调，或拒绝该申请；对方可重新发起并勾选跨服务商确认）',
      },
      400,
    );
  }

  // 写借调（覆盖语义，同管理员借调）：申请者此前经其他申请/管理员设置的借调
  // 被覆盖——申请人自己发起即视为知情。startAt 为过去的时刻照传 = 立即生效
  // （isBorrowActive 对「开始时间已过」天然判 active）。
  await setApiKeyBorrow(req.targetKeyId, {
    borrowedUpstreamKey: effectiveKey,
    borrowedProviderId: effectiveProviderId,
    borrowStartAt: req.startAt,
    borrowExpiresAt: req.expiresAt,
    borrowNote: req.note,
    borrowMode: 'passthrough',
    borrowedFromKeyId: req.sourceKeyId,
  });

  // 条件流转抢占（pending→approved）：并发双击/与拒绝竞争时只有一个成功。
  // 写借调在前、抢状态在后——抢失败的那次会重复 setApiKeyBorrow，但参数幂等
  // （同一申请同一快照口径），无害；反序则抢占成功后写借调失败会留下「已同意
  // 却没生效」且不可重试的申请。
  const ok = await transitionBorrowRequestStatus(id, 'pending', 'approved', userId, replyNote ?? undefined);
  if (!ok) {
    return c.json({ error: '该申请已处理过，请刷新查看最新状态' }, 409);
  }

  const updated = await getBorrowRequestById(id);
  return c.json({ data: updated });
});

// POST /:id/reject - 拒绝借用（来源密钥主人）
adminBorrowRequests.post('/:id/reject', async (c) => {
  const userId = c.get('auth').userId!;
  const id = Number(c.req.param('id'));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid request ID' }, 400);
  }

  let body: Record<string, unknown> = {};
  try {
    body = await c.req.json();
  } catch {
    // body 可选
  }
  const replyNote = parseReplyNote(body);

  const req = await loadRequestForSourceOwner(id, userId);
  if (!req) {
    return c.json({ error: '申请不存在' }, 404);
  }
  if (req.status !== 'pending') {
    return c.json({ error: '该申请已处理过，请刷新查看最新状态' }, 409);
  }

  const ok = await transitionBorrowRequestStatus(id, 'pending', 'rejected', userId, replyNote ?? undefined);
  if (!ok) {
    return c.json({ error: '该申请已处理过，请刷新查看最新状态' }, 409);
  }
  const updated = await getBorrowRequestById(id);
  return c.json({ data: updated });
});

// POST /:id/cancel - 申请者撤回自己的待处理申请
adminBorrowRequests.post('/:id/cancel', async (c) => {
  const userId = c.get('auth').userId!;
  const id = Number(c.req.param('id'));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid request ID' }, 400);
  }

  const req = await getBorrowRequestById(id);
  if (!req || req.requesterUserId !== userId) {
    return c.json({ error: '申请不存在' }, 404);
  }
  if (req.status !== 'pending') {
    return c.json({ error: '仅待处理的申请可撤回' }, 409);
  }

  const ok = await transitionBorrowRequestStatus(id, 'pending', 'cancelled', userId);
  if (!ok) {
    return c.json({ error: '该申请已处理过，请刷新查看最新状态' }, 409);
  }
  const updated = await getBorrowRequestById(id);
  return c.json({ data: updated });
});

// POST /:id/terminate - 提前结束已同意的借用（借出方收回 / 借入方归还）
// 只清「本申请写入的」借调：target 上借用字段仍在且 borrowedFromKeyId 等于
// 本申请的 source 时才 clearApiKeyBorrow——若借调已被管理员覆盖/换绑清除，
// 仅流转申请状态（status=terminated），不动密钥上的现行借调。
adminBorrowRequests.post('/:id/terminate', async (c) => {
  const userId = c.get('auth').userId!;
  const id = Number(c.req.param('id'));
  if (isNaN(id)) {
    return c.json({ error: 'Invalid request ID' }, 400);
  }

  const req = await getBorrowRequestById(id);
  if (!req) {
    return c.json({ error: '申请不存在' }, 404);
  }
  if (req.status !== 'approved') {
    return c.json({ error: '仅已同意的申请可提前结束' }, 409);
  }
  // 参与方限定：申请者（归还）或来源密钥主人（收回），其他人 404 不透露存在性
  const source = await getApiKeyById(req.sourceKeyId);
  const isRequester = req.requesterUserId === userId;
  const isSourceOwner = source?.userId === userId;
  if (!isRequester && !isSourceOwner) {
    return c.json({ error: '申请不存在' }, 404);
  }

  const target = await getApiKeyById(req.targetKeyId);
  if (
    target &&
    target.borrowedFromKeyId === req.sourceKeyId &&
    target.borrow != null // 借用字段仍在（IS NOT NULL 哨兵，见 buildBorrowView）
  ) {
    await clearApiKeyBorrow(req.targetKeyId);
  }

  const ok = await transitionBorrowRequestStatus(id, 'approved', 'terminated', userId);
  if (!ok) {
    return c.json({ error: '该申请已被处理，请刷新查看最新状态' }, 409);
  }
  const updated = await getBorrowRequestById(id);
  return c.json({ data: updated });
});
