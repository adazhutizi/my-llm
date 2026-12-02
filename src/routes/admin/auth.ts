import { Hono } from 'hono';
import {
  verifyPassword,
  verifyUserKeyLogin,
  verifyJwtToken,
  changePassword,
} from '../../services/admin-auth.js';
import { detectKeyMode } from '../../services/api-key.js';

export const adminAuth = new Hono();

// POST /admin/auth/login
// 单一入口、智能识别凭证类型：password 带网关密钥前缀（usr_sk_/app_sk_/
// adm_sk_/ded_sk_，即 detectKeyMode 命中）→ 用户密钥登录（username=用户标识
// users.identifier，password=该用户关联的任意 API 密钥明文），签发 role='user'
// 的受限 JWT（仅可查看自己的日志/报表）；否则 → 管理员账号密码登录。显式
// loginType='key' 仍生效（API 调用方兜底）。密钥前缀是机器生成的无歧义信号，
// 管理员人设密码实际不可能撞上；万一撞上，按密钥登录失败返回 401，不会静默
// 放行。
adminAuth.post('/login', async (c) => {
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: { message: 'Invalid JSON body' } }, 400);
  }

  const username = body.username as string | undefined;
  const password = body.password as string | undefined;
  const loginType = body.loginType as string | undefined;

  if (!username || !password) {
    return c.json({ error: { message: 'Username and password are required' } }, 400);
  }

  const keyShaped = detectKeyMode(password) !== null;
  if (loginType === 'key' || (loginType === undefined && keyShaped)) {
    const result = await verifyUserKeyLogin(username, password);
    if (!result) {
      return c.json({ error: { message: '用户标识或密钥错误，或密钥未关联该用户' } }, 401);
    }
    return c.json({ data: result });
  }

  const result = await verifyPassword(username, password);
  if (!result) {
    return c.json({ error: { message: 'Invalid username or password' } }, 401);
  }

  return c.json({ data: result });
});

// POST /admin/auth/change-password — requires valid JWT
adminAuth.post('/change-password', async (c) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return c.json({ error: { message: 'Not authenticated' } }, 401);
  }

  const payload = await verifyJwtToken(authHeader.slice(7));
  if (!payload) {
    return c.json({ error: { message: 'Invalid or expired token' } }, 401);
  }

  // 密钥登录的 role='user' token 没有 admin_users 账户（sub=users.id），
  // 走下面的 changePassword 会错误地按 id 操作 admin_users 表。网关用户
  // 本就没有后台密码，直接拒绝。
  if (payload.role === 'user') {
    return c.json({ error: { message: '密钥登录账户无密码，无需修改' } }, 403);
  }

  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: { message: 'Invalid JSON body' } }, 400);
  }

  const currentPassword = body.currentPassword as string | undefined;
  const newPassword = body.newPassword as string | undefined;

  if (!currentPassword || !newPassword) {
    return c.json({ error: { message: '当前密码和新密码不能为空' } }, 400);
  }

  if (newPassword.length < 8) {
    return c.json({ error: { message: '新密码长度不能少于 8 位' } }, 400);
  }

  const result = await changePassword(Number(payload.sub), currentPassword, newPassword);
  if (!result.success) {
    return c.json({ error: { message: result.error } }, 400);
  }

  return c.json({ data: { success: true } });
});

// GET /admin/auth/me — requires valid JWT in Authorization header
adminAuth.get('/me', async (c) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return c.json({ error: { message: 'Not authenticated' } }, 401);
  }

  const payload = await verifyJwtToken(authHeader.slice(7));
  if (!payload) {
    return c.json({ error: { message: 'Invalid or expired token' } }, 401);
  }

  return c.json({
    data: {
      id: Number(payload.sub),
      username: payload.username,
      role: payload.role,
      identifier: payload.identifier,
    },
  });
});
