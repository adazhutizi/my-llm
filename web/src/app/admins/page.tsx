'use client';

import { useState, useEffect, useCallback } from 'react';
import { AppLayout } from '@/components/layout';
import { DataTable } from '@/components/data-table';
import { StatusBadge } from '@/components/status-badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { listAdmins, createAdmin, updateAdmin, resetAdminPassword, deleteAdmin, listUserGroups } from '@/lib/api';
import type { AdminUser, UserGroup } from '@/lib/types';
import { useAuth } from '@/lib/auth';
import { InlineMultiCombobox } from '@/components/inline-multi-combobox';
import { Loader2, Copy, Check, Search, KeyRound, Trash2, UserCog, Ban, Users } from 'lucide-react';
import { formatDate } from '@/lib/utils';

const ROLE_LABELS: Record<AdminUser['role'], string> = {
  admin: '管理员',
  super_admin: '超级管理员',
  group_admin: '分组管理员',
};

export default function AdminsPage() {
  const { user } = useAuth();
  const [admins, setAdmins] = useState<AdminUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');

  // Create dialog
  const [showCreate, setShowCreate] = useState(false);
  const [form, setForm] = useState({
    username: '',
    password: '',
    role: 'admin' as 'admin' | 'super_admin' | 'group_admin',
    // role='group_admin' 时的辖管分组（多选，id 字符串形式）。
    groupIds: [] as string[],
  });
  const [saving, setSaving] = useState(false);
  // 分组名单（创建/编辑分组分配对话框共用；超管打开对话框时加载）。
  const [groups, setGroups] = useState<UserGroup[]>([]);

  // 分组分配编辑（分组管理员行「分组」按钮）：目标行 + 编辑中的选中集合。
  const [groupTarget, setGroupTarget] = useState<AdminUser | null>(null);
  const [groupEditIds, setGroupEditIds] = useState<string[]>([]);
  const [savingGroups, setSavingGroups] = useState(false);

  // Credential reveal (shown once after create / reset)
  const [credential, setCredential] = useState<{ title: string; username?: string; password: string } | null>(null);
  const [copied, setCopied] = useState(false);

  // Confirmations
  const [roleTarget, setRoleTarget] = useState<AdminUser | null>(null);
  const [resetTarget, setResetTarget] = useState<AdminUser | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AdminUser | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await listAdmins({ page, pageSize: 20, search: debouncedSearch || undefined });
      setAdmins(res.data);
      setTotal(res.total);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载管理员列表失败');
    } finally {
      setLoading(false);
    }
  }, [page, debouncedSearch]);

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(search.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => { load(); }, [load]);

  // 创建/编辑分组对话框打开时加载分组名单（懒加载，管理员页打开即拉也可，
  // 这里保持与其它页一致按需拉取）。
  useEffect(() => {
    if (showCreate || groupTarget) {
      listUserGroups().then(setGroups).catch(() => {});
    }
  }, [showCreate, groupTarget]);

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (form.role === 'group_admin' && form.groupIds.length === 0) {
      alert('分组管理员必须分配至少一个用户分组');
      return;
    }
    setSaving(true);
    try {
      const res = await createAdmin({
        username: form.username,
        password: form.password || undefined,
        role: form.role,
        ...(form.role === 'group_admin' ? { groupIds: form.groupIds.map(Number) } : {}),
      });
      setShowCreate(false);
      setForm({ username: '', password: '', role: 'admin', groupIds: [] });
      setCredential({
        title: '管理员已创建',
        username: res.username,
        password: res.plainPassword ?? '（您设置的密码）',
      });
      load();
    } catch (err) {
      alert(err instanceof Error ? err.message : '创建失败');
    } finally {
      setSaving(false);
    }
  }

  // 保存分组分配（全量替换语义；至少一个分组——清空请改用「升为管理员」）。
  async function handleSaveGroups() {
    if (!groupTarget) return;
    if (groupEditIds.length === 0) {
      alert('分组管理员必须分配至少一个用户分组；如需移除分组管理员身份，请使用「升为管理员」');
      return;
    }
    setSavingGroups(true);
    try {
      await updateAdmin(groupTarget.id, { groupIds: groupEditIds.map(Number) });
      setGroupTarget(null);
      load();
    } catch (err) {
      alert(err instanceof Error ? err.message : '保存分组失败');
    } finally {
      setSavingGroups(false);
    }
  }

  async function handleToggleStatus(admin: AdminUser) {
    setBusyId(admin.id);
    try {
      await updateAdmin(admin.id, { status: admin.status === 'active' ? 'disabled' : 'active' });
      load();
    } catch (err) {
      alert(err instanceof Error ? err.message : '操作失败');
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggleRole() {
    if (!roleTarget) return;
    // 超管↔管理员互切；分组管理员 → 管理员是**升级**（权限扩大：从辖组只读变
    // 全量读写），后端顺带清空分组分配（该分配仅对 group_admin 角色有意义）；
    // 反向「管理员 → 分组管理员」需在创建时指定分组，或由超管另行处理。
    const newRole = roleTarget.role === 'admin' ? 'super_admin' : 'admin';
    setBusyId(roleTarget.id);
    try {
      await updateAdmin(roleTarget.id, { role: newRole });
      setRoleTarget(null);
      load();
    } catch (err) {
      alert(err instanceof Error ? err.message : '操作失败');
    } finally {
      setBusyId(null);
    }
  }

  async function handleReset() {
    if (!resetTarget) return;
    setBusyId(resetTarget.id);
    try {
      const res = await resetAdminPassword(resetTarget.id);
      setResetTarget(null);
      setCredential({ title: '密码已重置', username: resetTarget.username, password: res.plainPassword });
    } catch (err) {
      alert(err instanceof Error ? err.message : '重置失败');
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete() {
    if (!deleteTarget) return;
    setBusyId(deleteTarget.id);
    try {
      await deleteAdmin(deleteTarget.id);
      setDeleteTarget(null);
      load();
    } catch (err) {
      alert(err instanceof Error ? err.message : '删除失败');
    } finally {
      setBusyId(null);
    }
  }

  function handleCopyCredential() {
    if (credential) {
      navigator.clipboard.writeText(credential.password);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  }

  const columns = [
    {
      key: 'username',
      header: '用户名',
      render: (a: AdminUser) => (
        <div>
          <p className="font-medium">
            {a.username}
            {a.id === user?.id && <span className="ml-2 text-xs text-muted-foreground">（当前登录）</span>}
          </p>
        </div>
      ),
    },
    {
      key: 'role',
      header: '角色',
      render: (a: AdminUser) => (
        <div>
          <span className={`inline-flex items-center rounded-md px-2 py-1 text-xs font-medium ring-1 ring-inset ${
            a.role === 'super_admin'
              ? 'bg-purple-50 text-purple-700 ring-purple-600/20'
              : a.role === 'group_admin'
                ? 'bg-sky-50 text-sky-700 ring-sky-600/20'
                : 'bg-gray-50 text-gray-600 ring-gray-500/20'
          }`}>
            {ROLE_LABELS[a.role]}
          </span>
          {/* 分组管理员：附辖管分组名（点名细，折叠 chip 列表） */}
          {a.role === 'group_admin' && (
            <div className="mt-1 flex flex-wrap gap-1">
              {(a.groups ?? []).length > 0 ? (
                (a.groups ?? []).map((g) => (
                  <span key={g.id} className="inline-flex items-center rounded bg-sky-50 px-1.5 py-0.5 text-[11px] text-sky-700 ring-1 ring-inset ring-sky-600/20">
                    {g.name}
                  </span>
                ))
              ) : (
                <span className="text-[11px] text-muted-foreground">（未分配分组）</span>
              )}
            </div>
          )}
        </div>
      ),
    },
    {
      key: 'status',
      header: '状态',
      render: (a: AdminUser) => <StatusBadge status={a.status} />,
    },
    {
      key: 'lastLoginAt',
      header: '最后登录',
      render: (a: AdminUser) => (a.lastLoginAt ? formatDate(a.lastLoginAt) : <span className="text-muted-foreground">从未登录</span>),
    },
    {
      key: 'createdAt',
      header: '创建时间',
      render: (a: AdminUser) => formatDate(a.createdAt),
    },
    {
      key: 'actions',
      header: '',
      render: (a: AdminUser) => {
        const isSelf = a.id === user?.id;
        return (
          <div className="flex items-center gap-3">
            <Button
              variant="ghost"
              size="sm"
              disabled={isSelf || busyId === a.id}
              title={isSelf ? '不能操作当前登录账号' : undefined}
              onClick={(e) => { e.stopPropagation(); handleToggleStatus(a); }}
            >
              {a.status === 'active' ? <><Ban className="mr-1 h-4 w-4" />禁用</> : <><Check className="mr-1 h-4 w-4" />启用</>}
            </Button>
            {a.role === 'group_admin' && (
              <Button
                variant="ghost"
                size="sm"
                disabled={isSelf || busyId === a.id}
                onClick={(e) => {
                  e.stopPropagation();
                  setGroupEditIds((a.groupIds ?? []).map(String));
                  setGroupTarget(a);
                }}
              >
                <Users className="mr-1 h-4 w-4" />
                分组
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              disabled={isSelf || busyId === a.id}
              title={isSelf ? '不能操作当前登录账号' : undefined}
              onClick={(e) => { e.stopPropagation(); setRoleTarget(a); }}
            >
              <UserCog className="mr-1 h-4 w-4" />
              {a.role === 'super_admin' ? '降为管理员' : a.role === 'group_admin' ? '升为管理员' : '升为超管'}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={isSelf || busyId === a.id}
              title={isSelf ? '不能操作当前登录账号' : undefined}
              onClick={(e) => { e.stopPropagation(); setResetTarget(a); }}
            >
              <KeyRound className="mr-1 h-4 w-4" />
              重置密码
            </Button>
            {a.status === 'disabled' && (
              <Button
                variant="ghost"
                size="sm"
                className="text-destructive hover:text-destructive"
                disabled={isSelf || busyId === a.id}
                title={isSelf ? '不能操作当前登录账号' : undefined}
                onClick={(e) => { e.stopPropagation(); setDeleteTarget(a); }}
              >
                <Trash2 className="mr-1 h-4 w-4" />
                删除
              </Button>
            )}
          </div>
        );
      },
    },
  ];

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

  return (
    <AppLayout>
      <div className="space-y-6">
        <div className="flex justify-end">
          <Button onClick={() => setShowCreate(true)}>添加管理员</Button>
        </div>

        {error && (
          <div className="rounded-lg border border-destructive/50 bg-destructive/10 p-4">
            <p className="text-sm text-destructive">{error}</p>
          </div>
        )}

        <div className="relative max-w-sm">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索用户名..."
            className="pl-9"
          />
        </div>

        <DataTable
          columns={columns}
          data={admins}
          loading={loading}
          emptyMessage="暂无管理员。"
          page={page}
          pageSize={20}
          total={total}
          onPageChange={setPage}
          keyExtractor={(item) => item.id}
        />

        {/* Create dialog */}
        <Dialog open={showCreate} onOpenChange={setShowCreate}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>添加管理员</DialogTitle>
              <DialogDescription>创建一个新的后台管理员账号。密码留空将自动生成。</DialogDescription>
            </DialogHeader>
            <form onSubmit={handleCreate} className="space-y-4">
              <div className="space-y-2">
                <Label>用户名 *</Label>
                <Input required value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} placeholder="例如：admin2" />
              </div>
              <div className="space-y-2">
                <Label>角色</Label>
                <Select value={form.role} onValueChange={(v) => setForm({ ...form, role: v as 'admin' | 'super_admin' | 'group_admin' })}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="admin">管理员</SelectItem>
                    <SelectItem value="super_admin">超级管理员</SelectItem>
                    <SelectItem value="group_admin">分组管理员</SelectItem>
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  超级管理员可管理其他管理员；普通管理员无法访问本页；分组管理员仅可只读查看所辖分组成员的密钥、报表与日志。
                </p>
              </div>
              {form.role === 'group_admin' && (
                <div className="space-y-2">
                  <Label>辖管分组 *（可多选）</Label>
                  <InlineMultiCombobox
                    options={groups.map((g) => ({ value: String(g.id), label: g.name, suffix: `#${g.id}` }))}
                    values={form.groupIds}
                    onChange={(values) => setForm({ ...form, groupIds: values })}
                    placeholder="选择分组..."
                    searchPlaceholder="搜索分组名..."
                    emptyText="未找到分组"
                  />
                  <p className="text-xs text-muted-foreground">
                    分组管理员登录后可查看这些分组内全体成员名下的 API 密钥（含明文）、报表分析、请求日志与配额，均为只读。
                  </p>
                </div>
              )}
              <div className="space-y-2">
                <Label>密码（可选）</Label>
                <Input type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} placeholder="留空自动生成" />
                <p className="text-xs text-muted-foreground">留空将在创建后生成随机密码并显示一次。</p>
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setShowCreate(false)}>取消</Button>
                <Button type="submit" disabled={saving || !form.username}>
                  {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {saving ? '创建中...' : '创建'}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>

        {/* Credential reveal (after create / reset) */}
        <Dialog open={!!credential} onOpenChange={() => setCredential(null)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{credential?.title}</DialogTitle>
              <DialogDescription>请立即复制并妥善保存，关闭后将不再显示。</DialogDescription>
            </DialogHeader>
            <div className="space-y-3">
              {credential?.username && (
                <div>
                  <p className="text-xs text-muted-foreground">用户名</p>
                  <p className="font-medium">{credential.username}</p>
                </div>
              )}
              <div>
                <p className="text-xs text-muted-foreground">密码</p>
                <div className="mt-1 flex items-center gap-2">
                  <code className="flex-1 break-all rounded bg-muted px-2 py-1.5 text-sm">{credential?.password}</code>
                  <Button variant="outline" size="sm" onClick={handleCopyCredential}>
                    {copied ? <Check className="h-4 w-4 text-green-600" /> : <Copy className="h-4 w-4" />}
                  </Button>
                </div>
              </div>
            </div>
            <DialogFooter>
              <Button onClick={() => setCredential(null)}>已完成</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Role switch confirmation */}
        <AlertDialog open={!!roleTarget} onOpenChange={() => setRoleTarget(null)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {roleTarget?.role === 'admin'
                  ? '升为超级管理员'
                  : roleTarget?.role === 'group_admin'
                    ? '升为管理员'
                    : '降为普通管理员'}
              </AlertDialogTitle>
              <AlertDialogDescription>
                确定要将 &quot;{roleTarget?.username}&quot;{' '}
                {roleTarget?.role === 'admin'
                  ? '升为超级管理员'
                  : roleTarget?.role === 'group_admin'
                    ? '升为管理员（获得全部管理权限）'
                    : '降为普通管理员'}
                吗？
                {roleTarget?.role === 'group_admin' ? '升级后将同时清空其辖管分组分配（分组分配仅对分组管理员角色有意义）。' : ''}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>取消</AlertDialogCancel>
              <AlertDialogAction onClick={handleToggleRole}>确认</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {/* Group assignment editor (group_admin rows) */}
        <Dialog open={!!groupTarget} onOpenChange={(open) => { if (!open) setGroupTarget(null); }}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>编辑辖管分组</DialogTitle>
              <DialogDescription>
                调整分组管理员 &quot;{groupTarget?.username}&quot; 可查看的分组（保存后全量替换；其已登录的会话在令牌过期前仍按旧分组集合访问）。
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4">
              <div className="space-y-2">
                <Label>辖管分组 *（可多选）</Label>
                <InlineMultiCombobox
                  options={groups.map((g) => ({ value: String(g.id), label: g.name, suffix: `#${g.id}` }))}
                  values={groupEditIds}
                  onChange={setGroupEditIds}
                  placeholder="选择分组..."
                  searchPlaceholder="搜索分组名..."
                  emptyText="未找到分组"
                />
                <p className="text-xs text-muted-foreground">
                  至少保留一个分组；如需彻底移除分组管理员身份，请改用「升为管理员」。
                </p>
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setGroupTarget(null)}>取消</Button>
                <Button onClick={handleSaveGroups} disabled={savingGroups}>
                  {savingGroups && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {savingGroups ? '保存中...' : '保存'}
                </Button>
              </DialogFooter>
            </div>
          </DialogContent>
        </Dialog>

        {/* Reset password confirmation */}
        <AlertDialog open={!!resetTarget} onOpenChange={() => setResetTarget(null)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>重置密码</AlertDialogTitle>
              <AlertDialogDescription>
                确定要重置 &quot;{resetTarget?.username}&quot; 的密码吗？将生成新的随机密码，原密码立即失效。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>取消</AlertDialogCancel>
              <AlertDialogAction onClick={handleReset}>重置</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {/* Delete confirmation */}
        <AlertDialog open={!!deleteTarget} onOpenChange={() => setDeleteTarget(null)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>删除管理员</AlertDialogTitle>
              <AlertDialogDescription>
                确定要删除 &quot;{deleteTarget?.username}&quot; 吗？此操作不可撤销。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>取消</AlertDialogCancel>
              <AlertDialogAction onClick={handleDelete} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
                删除
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </AppLayout>
  );
}
