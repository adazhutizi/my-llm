'use client';

import { useEffect, useState } from 'react';
import { AppLayout } from '@/components/layout';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogCancel,
  AlertDialogAction,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { InlineMultiCombobox } from '@/components/inline-multi-combobox';
import type { ComboboxOption } from '@/components/inline-combobox';
import { listAdminApiTokens, createAdminApiToken, revokeAdminApiToken } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import type { AdminApiToken, CreateAdminApiTokenResponse } from '@/lib/types';
import { formatDateTime, toBeijingDateTimeLocal } from '@/lib/utils';
import { Loader2, Plus, Trash2, Check, Copy } from 'lucide-react';

// scope 资源 → 中文标签（与后端 ADMIN_API_TOKEN_SCOPES 同清单）。
// 管理员账户/登录/智能分析/自助借调/对接密钥自身刻意不开放（见后端注释）。
const SCOPE_LABELS: Record<string, string> = {
  users: '用户管理',
  'user-groups': '用户分组',
  apps: '应用管理',
  'api-keys': 'API 密钥',
  providers: '服务商',
  models: '虚拟模型',
  usage: '用量统计',
  reports: '报表分析',
  logs: '请求日志',
  quotas: '配额管理',
  'rate-limits': '限流配置',
  'ua-policies': 'UA 名单',
};

const SCOPE_OPTIONS: ComboboxOption[] = Object.entries(SCOPE_LABELS).map(([value, label]) => ({
  value,
  label,
}));

export default function AdminApiTokensPage() {
  const [tokens, setTokens] = useState<AdminApiToken[] | null>(null);
  const [loading, setLoading] = useState(false);

  // 创建对话框
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [accessLevel, setAccessLevel] = useState<'readonly' | 'readwrite'>('readonly');
  const [scopes, setScopes] = useState<string[]>([]);
  const [expiresAt, setExpiresAt] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  // 明文一次性弹窗
  const [revealed, setRevealed] = useState<CreateAdminApiTokenResponse | null>(null);
  const [copied, setCopied] = useState(false);

  // 撤销确认
  const [revokeTarget, setRevokeTarget] = useState<AdminApiToken | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    try {
      setTokens(await listAdminApiTokens());
    } catch {
      setTokens(null);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  // 仅超级管理员可管理对接密钥（后端 superAdminGuard 同口径；与 admins 页
  // 同款防御——菜单已隐藏，此处兜住手输 URL / 旧标签页的情况）。
  const { user } = useAuth();
  if (user?.role !== 'super_admin') {
    return (
      <AppLayout>
        <div className="flex items-center justify-center min-h-[60vh]">
          <div className="text-center">
            <p className="text-lg font-semibold">无权限</p>
            <p className="mt-1 text-sm text-muted-foreground">仅超级管理员可访问此页面。</p>
          </div>
        </div>
      </AppLayout>
    );
  }

  async function handleCreate() {
    setCreateError(null);
    if (!name.trim()) {
      setCreateError('请填写备注名');
      return;
    }
    if (scopes.length === 0) {
      setCreateError('请至少选择一个授权资源');
      return;
    }
    // datetime-local 是 naive 串，必须补 +08:00 显式声明北京时区（与其他
    // 三个对话框同款：api-keys / borrow-dialog / self-borrow-panel）——否则
    // 后端 new Date() 按进程本地时区解析，过期时间会偏移。
    setCreating(true);
    try {
      const res = await createAdminApiToken({
        name: name.trim(),
        accessLevel,
        scopes,
        expiresAt: expiresAt ? `${expiresAt}+08:00` : null,
      });
      setRevealed(res);
      setCreateOpen(false);
      setName('');
      setAccessLevel('readonly');
      setScopes([]);
      setExpiresAt('');
      await load();
    } catch (e) {
      setCreateError((e as Error).message || '创建失败');
    } finally {
      setCreating(false);
    }
  }

  async function handleRevoke() {
    if (!revokeTarget) return;
    setRevoking(true);
    setRevokeError(null);
    try {
      await revokeAdminApiToken(revokeTarget.id);
      setRevokeTarget(null);
      await load();
    } catch {
      // 撤销失败保持对话框打开并提示——静默关闭会让管理员误以为密钥已失效
      // （撤销泄露密钥是安全相关操作，失败必须可见）。
      setRevokeError('撤销失败，请重试；若持续失败请检查网络或稍后再试。');
    } finally {
      setRevoking(false);
    }
  }

  async function copyToken() {
    if (!revealed) return;
    try {
      await navigator.clipboard.writeText(revealed.token);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // 剪贴板不可用时用户手动选择复制
    }
  }

  return (
    <AppLayout>
      <div className="max-w-4xl mx-auto space-y-6">
        <Card>
          <CardHeader>
            <CardTitle>对接密钥</CardTitle>
            <CardDescription>
              供外部系统调用管理接口的静态密钥（无需账号密码登录、无过期续期）。两档权限：只读（仅 GET 查询）与读写；并可按资源白名单收窄到最小范围（如仅「用量统计 + 报表分析」）。用法：请求头 Authorization: Bearer
              sys_sk_… 直接调对应 /admin 接口；撤销即时生效。管理员账户、登录、智能分析与对接密钥自身不可授权。
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center justify-between">
              <p className="text-sm text-muted-foreground">
                {tokens == null ? '加载中…' : `共 ${tokens.length} 个密钥`}
              </p>
              <Button onClick={() => setCreateOpen(true)}>
                <Plus className="mr-2 h-4 w-4" />
                创建对接密钥
              </Button>
            </div>

            {loading && tokens == null ? (
              <p className="text-sm text-muted-foreground py-8 text-center">加载中…</p>
            ) : tokens == null ? (
              <p className="text-sm text-muted-foreground py-8 text-center">加载失败，请刷新重试。</p>
            ) : tokens.length === 0 ? (
              <p className="text-sm text-muted-foreground py-8 text-center">暂无对接密钥。</p>
            ) : (
              <div className="rounded-md border overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b bg-muted/50 text-left text-xs text-muted-foreground">
                      <th className="px-3 py-2 font-medium">备注名</th>
                      <th className="px-3 py-2 font-medium">前缀</th>
                      <th className="px-3 py-2 font-medium">权限</th>
                      <th className="px-3 py-2 font-medium">授权范围</th>
                      <th className="px-3 py-2 font-medium">状态</th>
                      <th className="px-3 py-2 font-medium">最后使用</th>
                      <th className="px-3 py-2 font-medium">过期时间</th>
                      <th className="px-3 py-2 w-20" />
                    </tr>
                  </thead>
                  <tbody>
                    {tokens.map((t) => (
                      <tr key={t.id} className="border-b last:border-0 align-middle">
                        <td className="px-3 py-2 font-medium">{t.name}</td>
                        <td className="px-3 py-2 font-mono text-xs text-muted-foreground">{t.tokenPrefix}…</td>
                        <td className="px-3 py-2">
                          {t.accessLevel === 'readonly' ? (
                            <Badge variant="secondary">只读</Badge>
                          ) : (
                            <Badge variant="default">读写</Badge>
                          )}
                        </td>
                        <td className="px-3 py-2">
                          <div className="flex flex-wrap gap-1 max-w-72">
                            {t.scopes.map((s) => (
                              <Badge key={s} variant="outline" className="font-normal">
                                {SCOPE_LABELS[s] ?? s}
                              </Badge>
                            ))}
                          </div>
                        </td>
                        <td className="px-3 py-2">
                          {t.status === 'active' ? (
                            t.expiresAt && new Date(t.expiresAt).getTime() <= Date.now() ? (
                              <Badge variant="destructive">已过期</Badge>
                            ) : (
                              <Badge variant="outline">生效中</Badge>
                            )
                          ) : (
                            <Badge variant="destructive">已撤销</Badge>
                          )}
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap text-muted-foreground">{formatDateTime(t.lastUsedAt)}</td>
                        <td className="px-3 py-2 whitespace-nowrap text-muted-foreground">
                          {t.expiresAt ? formatDateTime(t.expiresAt) : '永不过期'}
                        </td>
                        <td className="px-3 py-2 text-right">
                          {t.status === 'active' && (
                            <Button
                              variant="outline"
                              size="sm"
                              className="text-destructive hover:text-destructive"
                              onClick={() => {
                                setRevokeError(null);
                                setRevokeTarget(t);
                              }}
                            >
                              <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                              撤销
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* 创建对话框 */}
      <Dialog open={createOpen} onOpenChange={(open) => !creating && setCreateOpen(open)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>创建对接密钥</DialogTitle>
            <DialogDescription>
              创建后明文仅显示一次，请立即复制保存。只读=仅 GET 查询；读写=可创建/修改/删除（撤销密钥、删除用户等），请谨慎分配。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="tokenName">备注名</Label>
              <Input
                id="tokenName"
                placeholder="如：运维平台 / 计费系统"
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={100}
              />
            </div>
            <div className="space-y-2">
              <Label>权限</Label>
              <Select value={accessLevel} onValueChange={(v) => setAccessLevel(v as 'readonly' | 'readwrite')}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="readonly">只读（仅查询）</SelectItem>
                  <SelectItem value="readwrite">读写（可创建 / 修改 / 删除）</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>授权范围（最小权限）</Label>
              <InlineMultiCombobox
                options={SCOPE_OPTIONS}
                values={scopes}
                onChange={setScopes}
                placeholder="选择资源..."
                searchPlaceholder="搜索资源..."
                emptyText="未找到资源"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="tokenExpires">过期时间（可选，留空 = 永不过期）</Label>
              <Input
                id="tokenExpires"
                type="datetime-local"
                value={expiresAt}
                min={toBeijingDateTimeLocal(new Date(Date.now() + 60_000))}
                onChange={(e) => setExpiresAt(e.target.value)}
              />
            </div>
            {createError && <p className="text-sm text-destructive">{createError}</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)} disabled={creating}>
              取消
            </Button>
            <Button onClick={() => void handleCreate()} disabled={creating || !name.trim() || scopes.length === 0}>
              {creating && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              创建
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 明文一次性弹窗 */}
      <AlertDialog open={revealed != null} onOpenChange={(open) => !open && setRevealed(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>对接密钥已创建</AlertDialogTitle>
            <AlertDialogDescription>
              以下明文仅显示一次，关闭后无法再次查看（列表只保留前缀）。请立即复制并安全保存。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="flex items-center gap-2">
            <code className="flex-1 font-mono text-xs bg-muted px-3 py-2 rounded break-all">
              {revealed?.token}
            </code>
            <Button variant="outline" size="sm" onClick={() => void copyToken()}>
              {copied ? <Check className="mr-1.5 h-3.5 w-3.5 text-green-600" /> : <Copy className="mr-1.5 h-3.5 w-3.5" />}
              {copied ? '已复制' : '复制'}
            </Button>
          </div>
          <AlertDialogFooter>
            <AlertDialogAction onClick={() => setRevealed(null)}>我已保存，关闭</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 撤销确认 */}
      <AlertDialog open={revokeTarget != null} onOpenChange={(open) => !revoking && !open && setRevokeTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>撤销对接密钥？</AlertDialogTitle>
            <AlertDialogDescription>
              将撤销「{revokeTarget?.name}」（{revokeTarget?.tokenPrefix}…）。使用该密钥的外部系统会立即收到
              401，此操作不可撤销。
            </AlertDialogDescription>
          </AlertDialogHeader>
          {revokeError && <p className="text-sm text-destructive">{revokeError}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revoking}>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                void handleRevoke();
              }}
              disabled={revoking}
            >
              {revoking && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              确认撤销
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AppLayout>
  );
}
