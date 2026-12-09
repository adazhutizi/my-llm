'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Loader2, ArrowLeftRight, Check, X, Undo2, Inbox, Send } from 'lucide-react';
import { InlineCombobox } from '@/components/inline-combobox';
import {
  listApiKeys,
  listBorrowRequests,
  listBorrowTargets,
  createBorrowRequest,
  approveBorrowRequest,
  rejectBorrowRequest,
  cancelBorrowRequest,
  terminateBorrowRequest,
} from '@/lib/api';
import { formatDateTime, toBeijingDateTimeLocal } from '@/lib/utils';
import { useAuth } from '@/lib/auth';
import type { ApiKey, BorrowRequestItem, BorrowRequestStatus, BorrowTarget } from '@/lib/types';

// ── 自助借调面板（密钥登录 role='user' 专属，挂在 API 密钥页顶部）────────────
// 用户之间自行协商借用一对一密钥的上游凭证：
//   收到的申请（inbox pending）→ 顶部醒目卡片 + 同意/拒绝；
//   发起借用 → 对话框（自己的密钥 → 他人的同服务商密钥 + 借用时间窗）；
//   发出的申请（outbox）→ 状态列表（待对方处理可撤回、已同意可提前归还）。
// 管理员/分组管理员不渲染（前者有管理员借调，后者名下没有自己的密钥）。

const STATUS_LABEL: Record<BorrowRequestStatus, string> = {
  pending: '待对方处理',
  approved: '已同意',
  rejected: '已拒绝',
  cancelled: '已撤回',
  terminated: '已提前结束',
};

/** pending 的 inbox 卡片色调按状态区分；其余状态统一中性 badge。 */
function statusBadge(status: BorrowRequestStatus) {
  const label = STATUS_LABEL[status];
  if (status === 'approved') return <Badge className="bg-emerald-100 text-emerald-800 hover:bg-emerald-100">{label}</Badge>;
  if (status === 'rejected') return <Badge variant="destructive">{label}</Badge>;
  if (status === 'pending') return <Badge className="bg-amber-100 text-amber-800 hover:bg-amber-100">{label}</Badge>;
  return <Badge variant="secondary">{label}</Badge>;
}

/** 到期时间快捷档位：从开始时间（缺省=现在）起算（与管理员借调对话框同款）。 */
const QUICK_DURATIONS: { label: string; ms: number }[] = [
  { label: '1小时', ms: 3_600_000 },
  { label: '2小时', ms: 7_200_000 },
  { label: '4小时', ms: 14_400_000 },
  { label: '8小时', ms: 28_800_000 },
  { label: '1天', ms: 86_400_000 },
  { label: '3天', ms: 259_200_000 },
  { label: '1周', ms: 604_800_000 },
];

function timeWindow(req: BorrowRequestItem): string {
  const start = req.startAt ? `${formatDateTime(req.startAt)} 开始` : '同意后立即开始';
  return `${start}，${formatDateTime(req.expiresAt)} 到期`;
}

export function SelfBorrowPanel() {
  const { user } = useAuth();
  // 仅密钥登录用户（role='user'）渲染：自助借调的申请主体是「我的密钥」
  if (user?.role !== 'user') return null;
  return <SelfBorrowPanelInner />;
}

function SelfBorrowPanelInner() {
  const [inbox, setInbox] = useState<BorrowRequestItem[]>([]);
  const [outbox, setOutbox] = useState<BorrowRequestItem[]>([]);
  const [loading, setLoading] = useState(true);

  const [showCreate, setShowCreate] = useState(false);
  const [approveTarget, setApproveTarget] = useState<BorrowRequestItem | null>(null);
  const [actingId, setActingId] = useState<number | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await listBorrowRequests();
      setInbox(data.inbox);
      setOutbox(data.outbox);
    } catch {
      // 面板加载失败不阻塞页面其余部分；操作时会再次触发加载
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  async function handleReject(req: BorrowRequestItem) {
    setActingId(req.id);
    try {
      await rejectBorrowRequest(req.id);
      await load();
    } catch (err) {
      alert(err instanceof Error ? err.message : '操作失败');
    } finally {
      setActingId(null);
    }
  }

  async function handleApprove() {
    if (!approveTarget) return;
    setActingId(approveTarget.id);
    try {
      await approveBorrowRequest(approveTarget.id);
      setApproveTarget(null);
      await load();
    } catch (err) {
      alert(err instanceof Error ? err.message : '操作失败');
    } finally {
      setActingId(null);
    }
  }

  async function handleCancel(req: BorrowRequestItem) {
    setActingId(req.id);
    try {
      await cancelBorrowRequest(req.id);
      await load();
    } catch (err) {
      alert(err instanceof Error ? err.message : '操作失败');
    } finally {
      setActingId(null);
    }
  }

  async function handleTerminate(req: BorrowRequestItem) {
    setActingId(req.id);
    try {
      await terminateBorrowRequest(req.id);
      await load();
    } catch (err) {
      alert(err instanceof Error ? err.message : '操作失败');
    } finally {
      setActingId(null);
    }
  }

  const pendingInbox = inbox.filter((r) => r.status === 'pending');
  const handledInbox = inbox.filter((r) => r.status !== 'pending');

  return (
    <section className="mb-6 space-y-3">
      {/* ── 收到的待处理申请（醒目提示）── */}
      {pendingInbox.length > 0 && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 space-y-3">
          <div className="flex items-center gap-2 text-sm font-medium text-amber-900">
            <Inbox className="h-4 w-4" />
            有 {pendingInbox.length} 条借调申请待你处理
          </div>
          {pendingInbox.map((req) => (
            <div key={req.id} className="rounded-md border border-amber-200 bg-white p-3 space-y-2">
              <p className="text-sm">
                <span className="font-medium">{req.requester?.username ?? `用户 #${req.requesterUserId}`}</span>
                {' '}申请借用你的一对一密钥{' '}
                <span className="font-medium">{req.sourceKey?.name ?? `#${req.sourceKeyId}`}</span>
                （落在 TA 的密钥 {req.targetKey?.name ?? `#${req.targetKeyId}`} 上）
              </p>
              <p className="text-xs text-muted-foreground">{timeWindow(req)}</p>
              {req.note && <p className="text-xs text-muted-foreground">备注：{req.note}</p>}
              <div className="flex gap-2 pt-1">
                <Button size="sm" disabled={actingId === req.id} onClick={() => setApproveTarget(req)}>
                  {actingId === req.id ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Check className="mr-1 h-3.5 w-3.5" />}
                  同意
                </Button>
                <Button size="sm" variant="outline" disabled={actingId === req.id} onClick={() => handleReject(req)}>
                  <X className="mr-1 h-3.5 w-3.5" />
                  拒绝
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ── 面板头 + 发起入口 ── */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="text-sm text-muted-foreground">
          <span className="font-medium text-foreground">自助借调</span>
          {' '}· 与其他用户协商临时借用一对一密钥的上游凭证，对方同意后生效，到期自动还原
        </div>
        <Button size="sm" variant="outline" onClick={() => setShowCreate(true)}>
          <Send className="mr-1 h-4 w-4" />
          发起借用申请
        </Button>
      </div>

      {/* ── 发出的申请 ── */}
      {!loading && outbox.length > 0 && (
        <div className="rounded-lg border divide-y">
          {outbox.map((req) => (
            <div key={req.id} className="flex items-center gap-3 p-3 text-sm flex-wrap">
              {statusBadge(req.status)}
              <span>
                向 <span className="font-medium">{req.sourceKey?.name ?? `密钥 #${req.sourceKeyId}`}</span> 借用
                （落在 <span className="font-medium">{req.targetKey?.name ?? `密钥 #${req.targetKeyId}`}</span>）
                {req.crossProvider && <Badge variant="outline" className="ml-1 text-xs">跨服务商</Badge>}
              </span>
              <span className="text-xs text-muted-foreground">{timeWindow(req)}</span>
              {req.replyNote && (
                <span className="text-xs text-muted-foreground">对方回复：{req.replyNote}</span>
              )}
              <span className="ml-auto flex gap-2">
                {req.status === 'pending' && (
                  <Button size="sm" variant="ghost" disabled={actingId === req.id} onClick={() => handleCancel(req)}>
                    撤回
                  </Button>
                )}
                {req.status === 'approved' && (
                  <Button size="sm" variant="ghost" disabled={actingId === req.id} onClick={() => handleTerminate(req)}>
                    <Undo2 className="mr-1 h-3.5 w-3.5" />
                    提前归还
                  </Button>
                )}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* ── 我已处理过的收到的申请（留痕）── */}
      {!loading && handledInbox.length > 0 && (
        <details className="rounded-lg border px-3 py-2">
          <summary className="cursor-pointer text-sm text-muted-foreground select-none">
            我处理过的借调申请（{handledInbox.length}）
          </summary>
          <div className="mt-2 space-y-2">
            {handledInbox.map((req) => (
              <div key={req.id} className="flex items-center gap-3 text-sm flex-wrap">
                {statusBadge(req.status)}
                <span>
                  <span className="font-medium">{req.requester?.username ?? `用户 #${req.requesterUserId}`}</span>
                  {' '}借用了 <span className="font-medium">{req.sourceKey?.name ?? `#${req.sourceKeyId}`}</span>
                </span>
                <span className="text-xs text-muted-foreground">{timeWindow(req)}</span>
                {req.status === 'approved' && (
                  <Button size="sm" variant="ghost" className="ml-auto" disabled={actingId === req.id} onClick={() => handleTerminate(req)}>
                    收回借出
                  </Button>
                )}
              </div>
            ))}
          </div>
        </details>
      )}

      {/* ── 同意确认 ── */}
      <AlertDialog open={!!approveTarget} onOpenChange={(open) => { if (!open) setApproveTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>同意该借调申请？</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-1.5">
                <p>
                  同意后，{approveTarget?.requester?.username ?? '对方'}的密钥
                  「{approveTarget?.targetKey?.name ?? '—'}」将在借用期内改用你的密钥
                  「{approveTarget?.sourceKey?.name ?? '—'}」当前生效的上游凭证（原样透传），
                  到期后自动还原；你的密钥本身不受影响，随时可收回。
                </p>
                {approveTarget && <p className="text-xs">{timeWindow(approveTarget)}</p>}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>再想想</AlertDialogCancel>
            <AlertDialogAction onClick={handleApprove} disabled={actingId === approveTarget?.id}>
              {actingId === approveTarget?.id && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              同意借出
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* ── 发起申请对话框 ── */}
      {showCreate && (
        <CreateBorrowRequestDialog
          open={showCreate}
          onOpenChange={(open) => { if (!open) setShowCreate(false); }}
          onCreated={load}
        />
      )}
    </section>
  );
}

// ── 发起申请对话框 ───────────────────────────────────────────────────────────

function CreateBorrowRequestDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [myKeys, setMyKeys] = useState<ApiKey[]>([]);
  const [targets, setTargets] = useState<BorrowTarget[]>([]);
  const [targetKeyId, setTargetKeyId] = useState('');
  const [sourceKeyId, setSourceKeyId] = useState('');
  const [startAt, setStartAt] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [note, setNote] = useState('');
  const [allowCross, setAllowCross] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setTargetKeyId('');
    setSourceKeyId('');
    setStartAt('');
    setExpiresAt('');
    setNote('');
    setAllowCross(false);
    // 我的密钥：user 视角列表被后端强制限定为本人名下；可借用目标先全量拉取，
    // 对话框内按所选密钥的服务商过滤（同服务商防呆）。
    Promise.all([
      listApiKeys({ mode: 'dedicated', pageSize: 100 }),
      listBorrowTargets(),
    ])
      .then(([keysRes, targetList]) => {
        if (cancelled) return;
        const usable = keysRes.data.filter((k) => k.status === 'active');
        setMyKeys(usable);
        setTargets(targetList);
      })
      .catch(() => {
        if (cancelled) return;
        setMyKeys([]);
        setTargets([]);
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open]);

  const selectedKey = myKeys.find((k) => String(k.id) === targetKeyId);
  // 默认只列与所选密钥同服务商的目标（后端也会校验；前端先过滤防呆）；
  // 勾选「允许跨服务商」后显示全部（同管理员借调对话框）。
  const visibleTargets = selectedKey
    ? allowCross
      ? targets
      : targets.filter((t) => t.provider?.id === selectedKey.providerId)
    : [];

  /** 快捷档位基准 = 开始时间与现在中较晚者：开始时间若已过（填写到点击的
   *  时间差），按它起算的到期时间也会在过去，会被后端「到期必须晚于当前
   *  时间」拒绝——以较晚者为基准保证填充的到期时间始终在未来。 */
  function applyQuickDuration(ms: number) {
    const start = startAt ? new Date(startAt + '+08:00') : new Date();
    const base = start.getTime() > Date.now() ? start : new Date();
    setExpiresAt(toBeijingDateTimeLocal(new Date(base.getTime() + ms)));
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!targetKeyId) {
      alert('请选择要用哪个自己的一对一密钥接收借用');
      return;
    }
    if (!sourceKeyId) {
      alert('请选择要借用的一对一密钥');
      return;
    }
    if (!expiresAt) {
      alert('请填写借用到期时间（到期后自动还原，无需惦记）');
      return;
    }
    // 已过的开始时间不发送（=同意后立即开始）：后端同样会归一化，这里先截
    // 断让两端口径一致，也避免「刚填的现在」因填写耗时变成过去时刻被拒。
    const startEffective =
      startAt && new Date(startAt + '+08:00').getTime() > Date.now() - 60_000 ? startAt + '+08:00' : undefined;
    setSaving(true);
    try {
      await createBorrowRequest({
        targetKeyId: parseInt(targetKeyId),
        sourceKeyId: parseInt(sourceKeyId),
        // datetime-local 按北京时间提交（与创建密钥/管理员借调同口径）
        ...(startEffective ? { startAt: startEffective } : {}),
        expiresAt: expiresAt + '+08:00',
        ...(note.trim() ? { note: note.trim() } : {}),
        ...(allowCross ? { allowCrossProvider: true } : {}),
      });
      onCreated();
      onOpenChange(false);
    } catch (err) {
      alert(err instanceof Error ? err.message : '发起申请失败');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>发起借用申请</DialogTitle>
          <DialogDescription>
            向其他用户协商借用他人一对一密钥的上游凭证：对方同意后，所选的你的密钥在借用期内
            改用对方的凭证原样透传，到期自动还原；仅支持同服务商密钥。
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <Label>你的密钥 *</Label>
            <Select value={targetKeyId} onValueChange={(v) => { setTargetKeyId(v); setSourceKeyId(''); }}>
              <SelectTrigger><SelectValue placeholder="选择接收借用的一对一密钥..." /></SelectTrigger>
              <SelectContent>
                {myKeys.map((k) => (
                  <SelectItem key={k.id} value={String(k.id)}>
                    {k.name}（{k.provider?.name ?? '未绑定服务商'}）
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {myKeys.length === 0 && !loading && (
              <p className="text-xs text-muted-foreground">你名下没有可用的一对一密钥，无法发起借用</p>
            )}
          </div>

          <div className="space-y-2">
            <Label>要借用的密钥 *</Label>
            <InlineCombobox
              options={visibleTargets.map((t) => ({
                value: String(t.id),
                label: t.name,
                suffix: `#${t.id} · ${t.owner?.username ?? '未知用户'} · ${t.provider?.name ?? '未绑定'}`,
              }))}
              value={sourceKeyId}
              onChange={setSourceKeyId}
              placeholder={selectedKey ? '选择要借用的一对一密钥...' : '请先选择你的密钥'}
              searchPlaceholder="搜索密钥名 / 用户..."
              emptyText={selectedKey ? (allowCross ? '没有可借用的一对一密钥' : '没有同服务商的可借用密钥，可勾选下方跨服务商') : '请先选择你的密钥'}
            />
            <p className="text-xs text-muted-foreground">
              {allowCross ? '已列出其他用户名下的全部一对一密钥' : '仅列其他用户名下、与你所选密钥同服务商的一对一密钥'}
              ；借用的是对方密钥当前生效的凭证，申请提交后需等对方登录后台同意
            </p>
            <div className="flex items-center gap-2 pt-1">
              <input
                id="selfBorrowAllowCross"
                type="checkbox"
                checked={allowCross}
                onChange={(e) => {
                  setAllowCross(e.target.checked);
                  // 关闭开关时清掉已选的跨服务商来源，避免提交被后端 400
                  if (!e.target.checked && sourceKeyId) {
                    const sel = targets.find((t) => t.id === parseInt(sourceKeyId));
                    if (sel?.provider?.id !== selectedKey?.providerId) setSourceKeyId('');
                  }
                }}
                className="h-4 w-4 rounded border-input accent-primary"
              />
              <Label htmlFor="selfBorrowAllowCross" className="cursor-pointer text-sm font-normal">
                允许选择不同服务商的密钥
              </Label>
            </div>
            {allowCross && (
              <p className="text-xs text-amber-700">
                跨服务商借用仍走原样透传（一对一模式不变）：按你的客户端实际调用方式原样转发，
                与借来上游的协议不兼容时会被上游拒绝（如 OpenAI 协议请求打到 Anthropic 端点返回 4xx），
                兼容性需自行确认；如需网关自动协议转换，请与管理员联系
              </p>
            )}
          </div>

          <div className="space-y-2">
            <Label>开始时间（可选，不填则对方同意后立即开始）</Label>
            <Input
              type="datetime-local"
              value={startAt}
              onChange={(e) => setStartAt(e.target.value)}
            />
          </div>

          <div className="space-y-2">
            <Label>到期时间 *</Label>
            <div className="flex flex-wrap gap-1.5">
              {QUICK_DURATIONS.map((d) => (
                <Button
                  key={d.label}
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 px-2.5 text-xs"
                  onClick={() => applyQuickDuration(d.ms)}
                >
                  {d.label}
                </Button>
              ))}
            </div>
            <Input
              type="datetime-local"
              value={expiresAt}
              onChange={(e) => setExpiresAt(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              快捷档位按开始时间起算；到期后自动还原为你的原上游凭证，无需手动归还
            </p>
          </div>

          <div className="space-y-2">
            <Label>备注（可选，给对方看的申请说明）</Label>
            <Input
              value={note}
              maxLength={200}
              onChange={(e) => setNote(e.target.value)}
              placeholder="如：今晚跑批借用 2 小时"
            />
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>取消</Button>
            <Button type="submit" disabled={saving || loading || !targetKeyId || !sourceKeyId}>
              {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <ArrowLeftRight className="mr-2 h-4 w-4" />}
              提交申请
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
