'use client';

import { useState, useEffect } from 'react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Loader2, Zap, X } from 'lucide-react';
import { getEntityRateLimit, setEntityRateLimit, getQuotaStatus, setQuotaTempLimit, clearQuotaTempLimit } from '@/lib/api';
import { tokensToMillions, millionsToTokens, formatDateTime, beijingTodayStart } from '@/lib/utils';
import type { QuotaStatus, QuotaWindowDiagnosis, QuotaTempLimit } from '@/lib/types';

interface QuotaConfigDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  type: 'app' | 'user' | 'api_key';
  id: number;
  label: string;
  /** 密钥登录（role='user'）只读查看：输入禁用、无保存按钮。 */
  readOnly?: boolean;
}

const TYPE_MAP = { app: 'apps', user: 'users', api_key: 'api_keys' } as const;

// 北京今天 + offsetDays 的日期串（'YYYY-MM-DD'，后端按北京时区归一到自然天边界）
function beijingDateStr(offsetDays = 0): string {
  const t = beijingTodayStart().getTime() + offsetDays * 86_400_000 + 8 * 3_600_000;
  return new Date(t).toISOString().slice(0, 10);
}

// 快捷档位：今天起 N 个自然天（含今天），expiresAt = 最后一天的日期（其 24:00 截止）
const TEMP_QUICK_PRESETS = [
  { label: '一天', days: 1 },
  { label: '三天', days: 3 },
  { label: '一周', days: 7 },
  { label: '两周', days: 14 },
  { label: '一个月', days: 30 },
] as const;

// 临时额度横幅的状态样式与文案
const TEMP_STATUS_META: Record<QuotaTempLimit['status'], { label: string; cls: string }> = {
  active: { label: '临时额度生效中', cls: 'border-sky-500/50 bg-sky-50 dark:bg-sky-950/30' },
  scheduled: { label: '临时额度已预约', cls: 'border-amber-500/50 bg-amber-50 dark:bg-amber-950/30' },
  expired: { label: '临时额度已过期（配额已回落）', cls: 'border-muted bg-muted/40' },
};

export function QuotaConfigDialog({ open, onOpenChange, type, id, label, readOnly = false }: QuotaConfigDialogProps) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({
    rpm: '',
    qps: '',
    dailyTokens: '',
    monthlyTokens: '',
  });
  const [quota, setQuota] = useState<QuotaStatus | null>(null);
  // 临时额度表单（独立于永久额度主表单——两套提交，互不污染）
  const [tempForm, setTempForm] = useState({ dailyTokens: '', monthlyTokens: '', startAt: '', expiresAt: '', note: '' });
  const [tempSaving, setTempSaving] = useState(false);
  const [tempClearing, setTempClearing] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    Promise.all([
      getEntityRateLimit(type, id),
      getQuotaStatus(TYPE_MAP[type], id),
    ])
      .then(([config, status]) => {
        if (cancelled) return;
        if (config) {
          setForm({
            rpm: config.rpm ? String(config.rpm) : '',
            qps: config.qps ? String(config.qps) : '',
            dailyTokens: config.dailyTokens ? tokensToMillions(config.dailyTokens) : '',
            monthlyTokens: config.monthlyTokens ? tokensToMillions(config.monthlyTokens) : '',
          });
        } else {
          setForm({ rpm: '', qps: '', dailyTokens: '', monthlyTokens: '' });
        }
        setQuota(status);
      })
      .catch(() => {
        if (!cancelled) {
          setForm({ rpm: '', qps: '', dailyTokens: '', monthlyTokens: '' });
          setQuota(null);
        }
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open, type, id]);

  // 临时额度设置/解除后只重拉配额状态（limits 已合并临时值、tempLimit 横幅更新；
  // 永久额度编辑表单的数据源是 /admin/rate-limits 原值，不需要重拉）
  async function reloadQuotaStatus() {
    try {
      setQuota(await getQuotaStatus(TYPE_MAP[type], id));
    } catch {
      // 刷新失败保留旧数据（下次打开对话框重新拉取）
    }
  }

  async function handleSetTempLimit(e: React.FormEvent) {
    e.preventDefault();
    const dailyTokens = millionsToTokens(tempForm.dailyTokens);
    const monthlyTokens = millionsToTokens(tempForm.monthlyTokens);
    if (dailyTokens == null && monthlyTokens == null) {
      alert('临时日额度与月额度至少填一项（单位 M）');
      return;
    }
    if (!tempForm.expiresAt) {
      alert('请选择截止日期');
      return;
    }
    setTempSaving(true);
    try {
      await setQuotaTempLimit(type, id, {
        ...(dailyTokens != null ? { dailyTokens } : {}),
        ...(monthlyTokens != null ? { monthlyTokens } : {}),
        ...(tempForm.startAt ? { startAt: tempForm.startAt } : {}),
        expiresAt: tempForm.expiresAt,
        ...(tempForm.note.trim() ? { note: tempForm.note.trim() } : {}),
      });
      setTempForm({ dailyTokens: '', monthlyTokens: '', startAt: '', expiresAt: '', note: '' });
      await reloadQuotaStatus();
    } catch (err) {
      alert(err instanceof Error ? err.message : '设置临时额度失败');
    } finally {
      setTempSaving(false);
    }
  }

  async function handleClearTempLimit() {
    if (!confirm('确定解除临时额度？配额将立即回落到原额度。')) return;
    setTempClearing(true);
    try {
      await clearQuotaTempLimit(type, id);
      await reloadQuotaStatus();
    } catch (err) {
      alert(err instanceof Error ? err.message : '解除临时额度失败');
    } finally {
      setTempClearing(false);
    }
  }

  // 临时额度窗口的显示文案：北京自然天区间（start 为空 = 设置即生效）
  function tempWindowLabel(t: QuotaTempLimit): string {
    const end = formatDateTime(t.expiresAt).slice(0, 16);
    const start = t.startAt ? formatDateTime(t.startAt).slice(0, 16) : null;
    return start ? `${start} ~ ${end}（北京）` : `即日起 ~ ${end}（北京）`;
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const data: Record<string, number | null> = {};
      if (form.rpm) data.rpm = parseInt(form.rpm);
      if (form.qps) data.qps = parseInt(form.qps);
      const dailyTokens = millionsToTokens(form.dailyTokens);
      if (dailyTokens != null) data.dailyTokens = dailyTokens;
      const monthlyTokens = millionsToTokens(form.monthlyTokens);
      if (monthlyTokens != null) data.monthlyTokens = monthlyTokens;
      await setEntityRateLimit(type, id, data);
      onOpenChange(false);
    } catch (err) {
      alert(err instanceof Error ? err.message : '保存配额失败');
    } finally {
      setSaving(false);
    }
  }

  function formatTokens(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
    return String(n);
  }

  // 超限窗口恢复时刻（resetsAt 是 UTC ISO，formatDateTime 按北京时区显示）
  function resetLabel(w: QuotaWindowDiagnosis): string {
    return formatDateTime(w.resetsAt);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{readOnly ? '配额信息' : '配额设置'}</DialogTitle>
          <DialogDescription>{label}</DialogDescription>
        </DialogHeader>

        {loading ? (
          <div className="flex items-center justify-center py-8">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        ) : (
          <form onSubmit={handleSave} className="space-y-4">
            {/* 超限横幅：状态 + 哪个窗口超了 + 恢复时间/指引（「解了又封」的可观测性） */}
            {quota?.status === 'quota_exceeded' && (quota.exceededWindows?.length ?? 0) > 0 && (
              <div className="rounded-lg border border-destructive/50 bg-destructive/10 p-3 space-y-1.5">
                <p className="text-sm font-semibold text-destructive">当前状态：配额超限</p>
                {quota.exceededWindows!.map((w) => (
                  <p key={w.window} className="text-xs text-destructive">
                    {w.window === 'daily' ? '日配额' : '月配额'}已用 {formatTokens(w.used)} / {formatTokens(w.limit)}，将于 {resetLabel(w)} 自动恢复
                  </p>
                ))}
                <p className="text-xs text-muted-foreground">
                  {readOnly
                    ? '恢复前无法调用；如需提前恢复请联系管理员调整配额'
                    : '超限窗口存在期间解封会被立即再次禁用；调高上方限额并保存即可恢复使用'}
                </p>
              </div>
            )}

            {/* 临时额度横幅：状态 + 值 + 自然天窗口 + 备注（设置/解除后即时刷新）。
                永久额度表单的预填值始终来自 /admin/rate-limits 原值，不受临时额度影响。 */}
            {quota?.tempLimit && (
              <div className={`rounded-lg border p-3 space-y-1.5 ${TEMP_STATUS_META[quota.tempLimit.status].cls}`}>
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm font-semibold flex items-center gap-1.5">
                    <Zap className="h-4 w-4" />
                    {TEMP_STATUS_META[quota.tempLimit.status].label}
                  </p>
                  {!readOnly && quota.tempLimit.status !== 'expired' && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs shrink-0"
                      onClick={handleClearTempLimit}
                      disabled={tempClearing}
                    >
                      {tempClearing ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <X className="mr-1 h-3 w-3" />}
                      解除
                    </Button>
                  )}
                </div>
                <p className="text-xs">
                  {quota.tempLimit.dailyTokens != null && `日额度 ${formatTokens(quota.tempLimit.dailyTokens)} `}
                  {quota.tempLimit.monthlyTokens != null && `月额度 ${formatTokens(quota.tempLimit.monthlyTokens)} `}
                  <span className="text-muted-foreground">· {tempWindowLabel(quota.tempLimit)}</span>
                </p>
                {quota.tempLimit.note && (
                  <p className="text-xs text-muted-foreground">备注：{quota.tempLimit.note}</p>
                )}
              </div>
            )}

            {/* Current usage */}
            {quota && (
              <div className="rounded-lg bg-muted p-3 space-y-2">
                <p className="text-xs font-semibold text-muted-foreground">当前用量</p>
                <div className="grid grid-cols-2 gap-2 text-sm">
                  <div>
                    <span className="text-muted-foreground">今日 Tokens：</span>
                    <span className={`font-medium ${quota.exceededWindows?.some((w) => w.window === 'daily') ? 'text-destructive' : ''}`}>
                      {formatTokens(Number(quota.usage.today.tokens))}
                    </span>
                    {quota.usage.today.percentage != null && (
                      <span className="ml-1 text-xs text-muted-foreground">({quota.usage.today.percentage}%)</span>
                    )}
                  </div>
                  <div>
                    <span className="text-muted-foreground">本月 Tokens：</span>
                    <span className={`font-medium ${quota.exceededWindows?.some((w) => w.window === 'monthly') ? 'text-destructive' : ''}`}>
                      {formatTokens(Number(quota.usage.month.tokens))}
                    </span>
                    {quota.usage.month.percentage != null && (
                      <span className="ml-1 text-xs text-muted-foreground">({quota.usage.month.percentage}%)</span>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Rate limits */}
            <div className="space-y-3">
              <p className="text-xs font-semibold text-muted-foreground">频率限制</p>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label className="text-xs">RPM（每分钟请求数）</Label>
                  <Input type="number" min="0" value={form.rpm} onChange={(e) => setForm({ ...form, rpm: e.target.value })} placeholder="不限制" disabled={readOnly} />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">QPS（每秒请求数）</Label>
                  <Input type="number" min="0" value={form.qps} onChange={(e) => setForm({ ...form, qps: e.target.value })} placeholder="不限制" disabled={readOnly} />
                </div>
              </div>
            </div>

            {/* Token limits */}
            <div className="space-y-3">
              <p className="text-xs font-semibold text-muted-foreground">
                Token 上限 <span className="font-normal text-muted-foreground/70">（单位 M，1M = 100万 tokens）</span>
              </p>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label className="text-xs">每日 Tokens</Label>
                  <Input type="number" min="0" step="0.1" value={form.dailyTokens} onChange={(e) => setForm({ ...form, dailyTokens: e.target.value })} placeholder="不限制" disabled={readOnly} />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">每月 Tokens</Label>
                  <Input type="number" min="0" step="0.1" value={form.monthlyTokens} onChange={(e) => setForm({ ...form, monthlyTokens: e.target.value })} placeholder="不限制" disabled={readOnly} />
                </div>
              </div>
            </div>

            {/* 临时额度（quota boost）：不改动上方永久额度，按北京自然天窗口临时
                提高；独立提交（与主表单的「保存」分开，避免误固化临时值） */}
            {!readOnly && (
              <div className="space-y-3 rounded-lg border border-dashed p-3">
                <p className="text-xs font-semibold text-muted-foreground">
                  临时额度 <span className="font-normal text-muted-foreground/70">（不改动永久额度，到期自动回落）</span>
                </p>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs text-muted-foreground">快捷：</span>
                  {TEMP_QUICK_PRESETS.map((p) => (
                    <Button
                      key={p.label}
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 px-2.5 text-xs"
                      onClick={() => setTempForm({ ...tempForm, expiresAt: beijingDateStr(p.days - 1) })}
                    >
                      {p.label}
                    </Button>
                  ))}
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <Label className="text-xs">开始日期（可选）</Label>
                    <Input type="date" value={tempForm.startAt} onChange={(e) => setTempForm({ ...tempForm, startAt: e.target.value })} />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">截止日期（必填）</Label>
                    {/* 刻意不加原生 required：本输入框位于主表单 <form> 内，
                        required 会在点「保存」（永久额度）时被浏览器原生校验
                        阻塞提交——截止日期为空只该拦「设置临时额度」，校验在
                        handleSetTempLimit 里做。 */}
                    <Input type="date" value={tempForm.expiresAt} onChange={(e) => setTempForm({ ...tempForm, expiresAt: e.target.value })} />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <Label className="text-xs">临时日额度（M）</Label>
                    <Input type="number" min="0" step="0.1" value={tempForm.dailyTokens} onChange={(e) => setTempForm({ ...tempForm, dailyTokens: e.target.value })} placeholder="不调整" />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">临时月额度（M）</Label>
                    <Input type="number" min="0" step="0.1" value={tempForm.monthlyTokens} onChange={(e) => setTempForm({ ...tempForm, monthlyTokens: e.target.value })} placeholder="不调整" />
                  </div>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">备注（可选）</Label>
                  <Input value={tempForm.note} onChange={(e) => setTempForm({ ...tempForm, note: e.target.value })} placeholder="如：年底冲量" maxLength={200} />
                </div>
                <Button type="button" variant="secondary" size="sm" onClick={handleSetTempLimit} disabled={tempSaving}>
                  {tempSaving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {tempSaving ? '设置中...' : '设置临时额度'}
                </Button>
              </div>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{readOnly ? '关闭' : '取消'}</Button>
              {!readOnly && (
                <Button type="submit" disabled={saving}>
                  {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {saving ? '保存中...' : '保存'}
                </Button>
              )}
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
