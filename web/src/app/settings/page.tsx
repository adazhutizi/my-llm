'use client';

import { useState, useEffect } from 'react';
import { AppLayout } from '@/components/layout';
import { useAuth } from '@/lib/auth';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { InlineCombobox } from '@/components/inline-combobox';
import { Badge } from '@/components/ui/badge';
import { getGlobalRateLimit, updateGlobalRateLimit, getLogRetention, updateLogRetention, getSystemInfo, changePassword, listProviders, getUaPolicy, archiveLogs, listModelRecords, cleanupModelRecords } from '@/lib/api';
import { RateLimitConfig, SystemInfo, Provider, UaPolicy, ApiError, ModelRecordRow } from '@/lib/types';
import { tokensToMillions, millionsToTokens, formatDateTime } from '@/lib/utils';
import { UaPolicyDialog } from '@/components/ua-policy-dialog';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogAction,
  AlertDialogCancel,
} from '@/components/ui/alert-dialog';
import { Loader2, Check, Save, Info, User, KeyRound, ShieldBan, Archive, Trash2 } from 'lucide-react';

export default function SettingsPage() {
  const { user } = useAuth();
  const [form, setForm] = useState({ rpm: 60, qps: 10, dailyTokens: '', monthlyTokens: '' });
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  // Log retention (request_details / request_logs max age in days)
  const [logForm, setLogForm] = useState({ detailsRetentionDays: 30, logsRetentionDays: 180 });
  const [logSaving, setLogSaving] = useState(false);
  const [logSaved, setLogSaved] = useState(false);

  // 手动归并（自 /logs 页过滤器迁来）：与每日定时归档同一逻辑，立即归并
  // agentic loop 会话的冗余前序详情。默认仅处理 1 天前记录；勾选「包含
  // 当天」后归并截止此刻的全部记录。
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [archiveMsg, setArchiveMsg] = useState<{ text: string; kind: 'success' | 'error' } | null>(null);
  const [includeToday, setIncludeToday] = useState(false);

  // 清理模型记录：request_logs 中出现过的模型名（含客户端填错的未登记
  // 名称）按模型名删除三表记录（请求日志/请求详情/用量统计）。
  const [modelRecords, setModelRecords] = useState<ModelRecordRow[] | null>(null);
  const [modelRecordsLoading, setModelRecordsLoading] = useState(false);
  const [unregisteredOnly, setUnregisteredOnly] = useState(true);
  const [modelSearch, setModelSearch] = useState('');
  const [cleanupTarget, setCleanupTarget] = useState<ModelRecordRow | null>(null);
  const [cleaning, setCleaning] = useState(false);
  const [cleanupMsg, setCleanupMsg] = useState<{ text: string; kind: 'success' | 'error' } | null>(null);

  // 过滤条件：未登记开关 + 模型名关键字（大小写不敏感包含匹配）。列表后端
  // 已按请求数降序，这里 filter 保序、不重排。
  const modelSearchQuery = modelSearch.trim().toLowerCase();
  const visibleModelRecords = (modelRecords ?? []).filter(
    (r) =>
      (!unregisteredOnly || !r.isRegistered) &&
      (modelSearchQuery === '' || r.model.toLowerCase().includes(modelSearchQuery)),
  );

  async function loadModelRecords() {
    setModelRecordsLoading(true);
    try {
      setModelRecords(await listModelRecords());
    } catch {
      setModelRecords(null);
    } finally {
      setModelRecordsLoading(false);
    }
  }

  async function handleCleanupModel() {
    if (!cleanupTarget) return;
    setCleaning(true);
    try {
      const res = await cleanupModelRecords([cleanupTarget.model]);
      setCleanupMsg({
        text: `已清理 ${cleanupTarget.model}：请求日志 ${res.requestLogs} 条、请求详情 ${res.requestDetails} 条、用量统计 ${res.usageRecords} 行`,
        kind: 'success',
      });
      setCleanupTarget(null);
      await loadModelRecords();
    } catch (e) {
      setCleanupMsg({ text: `清理失败：${(e as ApiError).message}`, kind: 'error' });
      setCleanupTarget(null);
    } finally {
      setCleaning(false);
    }
  }

  const handleArchive = async () => {
    setArchiving(true);
    try {
      const stats = await archiveLogs(includeToday ? { retentionDays: 0 } : {});
      setArchiveMsg({
        text: `扫描 ${stats.scanned} 条，清理 ${stats.cleaned} 条冗余，保留 ${stats.kept} 条`,
        kind: 'success',
      });
      setConfirmOpen(false);
    } catch (e) {
      setArchiveMsg({ text: `归并失败：${(e as ApiError).message}`, kind: 'error' });
      setConfirmOpen(false);
    } finally {
      setArchiving(false);
    }
  };

  // Log analysis: provider + real model name used by the "AI 小结" feature.
  // Empty until the admin configures it; the summary endpoint refuses with 400.
  const [analysisForm, setAnalysisForm] = useState({ provider: '', model: '' });
  const [analysisSaving, setAnalysisSaving] = useState(false);
  const [analysisSaved, setAnalysisSaved] = useState(false);
  const [providers, setProviders] = useState<Provider[]>([]);

  // Summary template (system prompt) for "AI 小结". promptForm holds the
  // *effective* value (saved custom template, or the built-in default when
  // unset) so the Textarea always shows something editable. "恢复默认" PUTs ''
  // to clear the custom override; the backend then uses the built-in default.
  const [promptForm, setPromptForm] = useState('');
  const [promptSaving, setPromptSaving] = useState(false);
  const [promptSaved, setPromptSaved] = useState(false);

  // 智能分析 Agent config: a TOOL-CAPABLE model that drives the /analysis
  // chat page's server-side tool-calling loop. Separate from analysisModel
  // (a 1M-window summarizer need not support tools). Empty until configured —
  // /analysis/chat refuses with 400.
  const [agentForm, setAgentForm] = useState({ provider: '', model: '' });
  const [agentSaving, setAgentSaving] = useState(false);
  const [agentSaved, setAgentSaved] = useState(false);
  // Agent system prompt — same effective/default pattern as the summary template.
  const [agentPromptForm, setAgentPromptForm] = useState('');
  const [agentPromptSaving, setAgentPromptSaving] = useState(false);
  const [agentPromptSaved, setAgentPromptSaved] = useState(false);
  // Whether reasoning summary streaming is enabled for the analysis agent.
  // Default true; only relevant for reasoning models (o-series / gpt-5).
  const [agentReasoningEnabled, setAgentReasoningEnabled] = useState(true);
  const [agentReasoningSaving, setAgentReasoningSaving] = useState(false);
  const [agentReasoningSaved, setAgentReasoningSaved] = useState(false);

  const [systemInfo, setSystemInfo] = useState<SystemInfo | null>(null);

  // Global UA allow/block list. The card shows a summary and opens the shared
  // UaPolicyDialog for editing (type='global'); the dialog is the single
  // source of editing logic across all four levels.
  const [uaPolicy, setUaPolicy] = useState<UaPolicy | null>(null);
  const [showUaDialog, setShowUaDialog] = useState(false);

  // Password change state
  const [pwForm, setPwForm] = useState({ current: '', newPass: '', confirm: '' });
  const [pwSaving, setPwSaving] = useState(false);
  const [pwError, setPwError] = useState<string | null>(null);
  const [pwSuccess, setPwSuccess] = useState(false);

  useEffect(() => {
    getGlobalRateLimit().then((data) => {
      if (data) {
        setForm({
          rpm: data.rpm ?? 60,
          qps: data.qps ?? 10,
          dailyTokens: data.dailyTokens != null ? tokensToMillions(data.dailyTokens) : '',
          monthlyTokens: data.monthlyTokens != null ? tokensToMillions(data.monthlyTokens) : '',
        });
      }
    });

    getLogRetention()
      .then((data) => {
        setLogForm({
          detailsRetentionDays: data.detailsRetentionDays,
          logsRetentionDays: data.logsRetentionDays,
        });
        setAnalysisForm({ provider: data.analysisProvider, model: data.analysisModel });
        setPromptForm(data.analysisPromptTemplate || data.analysisPromptTemplateDefault);
        setAgentForm({ provider: data.analysisAgentProvider, model: data.analysisAgentModel });
        setAgentPromptForm(data.analysisAgentSystemPrompt || data.analysisAgentSystemPromptDefault);
        setAgentReasoningEnabled(data.analysisAgentReasoningEnabled);
      })
      .catch(() => {
        // keep defaults if settings aren't available yet
      });

    listProviders().then(setProviders).catch(() => {});

    getUaPolicy('global').then(setUaPolicy).catch(() => {});

    void loadModelRecords();

    getSystemInfo().then((info) => {
      setSystemInfo(info);
    });
  }, []);

  async function saveRateLimits() {
    setSaving(true);
    const data: Partial<RateLimitConfig> = {
      rpm: form.rpm,
      qps: form.qps,
      dailyTokens: millionsToTokens(form.dailyTokens),
      monthlyTokens: millionsToTokens(form.monthlyTokens),
    };
    await updateGlobalRateLimit(data);
    setSaving(false);
    setSaved(true);
    setTimeout(() => setSaved(false), 3000);
  }

  async function saveLogRetention() {
    setLogSaving(true);
    try {
      const data = await updateLogRetention({
        detailsRetentionDays: logForm.detailsRetentionDays,
        logsRetentionDays: logForm.logsRetentionDays,
      });
      setLogForm({
        detailsRetentionDays: data.detailsRetentionDays,
        logsRetentionDays: data.logsRetentionDays,
      });
      setLogSaved(true);
      setTimeout(() => setLogSaved(false), 3000);
    } catch (err) {
      alert(err instanceof Error ? err.message : '保存失败');
    } finally {
      setLogSaving(false);
    }
  }

  async function saveAnalysis() {
    setAnalysisSaving(true);
    try {
      const data = await updateLogRetention({
        analysisProvider: analysisForm.provider,
        analysisModel: analysisForm.model,
      });
      setAnalysisForm({ provider: data.analysisProvider, model: data.analysisModel });
      setAnalysisSaved(true);
      setTimeout(() => setAnalysisSaved(false), 3000);
    } catch (err) {
      alert(err instanceof Error ? err.message : '保存失败');
    } finally {
      setAnalysisSaving(false);
    }
  }

  async function savePrompt() {
    setPromptSaving(true);
    try {
      const data = await updateLogRetention({ analysisPromptTemplate: promptForm });
      setPromptForm(data.analysisPromptTemplate || data.analysisPromptTemplateDefault);
      setPromptSaved(true);
      setTimeout(() => setPromptSaved(false), 3000);
    } catch (err) {
      alert(err instanceof Error ? err.message : '保存失败');
    } finally {
      setPromptSaving(false);
    }
  }

  async function resetPrompt() {
    setPromptSaving(true);
    try {
      // PUT '' clears the custom override; the backend falls back to the
      // built-in DEFAULT_SUMMARY_PROMPT. Refresh the Textarea with the default.
      const data = await updateLogRetention({ analysisPromptTemplate: '' });
      setPromptForm(data.analysisPromptTemplateDefault);
      setPromptSaved(true);
      setTimeout(() => setPromptSaved(false), 3000);
    } catch (err) {
      alert(err instanceof Error ? err.message : '恢复默认失败');
    } finally {
      setPromptSaving(false);
    }
  }

  async function saveAgent() {
    setAgentSaving(true);
    try {
      const data = await updateLogRetention({
        analysisAgentProvider: agentForm.provider,
        analysisAgentModel: agentForm.model,
      });
      setAgentForm({ provider: data.analysisAgentProvider, model: data.analysisAgentModel });
      setAgentSaved(true);
      setTimeout(() => setAgentSaved(false), 3000);
    } catch (err) {
      alert(err instanceof Error ? err.message : '保存失败');
    } finally {
      setAgentSaving(false);
    }
  }

  async function saveAgentPrompt() {
    setAgentPromptSaving(true);
    try {
      const data = await updateLogRetention({ analysisAgentSystemPrompt: agentPromptForm });
      setAgentPromptForm(data.analysisAgentSystemPrompt || data.analysisAgentSystemPromptDefault);
      setAgentPromptSaved(true);
      setTimeout(() => setAgentPromptSaved(false), 3000);
    } catch (err) {
      alert(err instanceof Error ? err.message : '保存失败');
    } finally {
      setAgentPromptSaving(false);
    }
  }

  async function resetAgentPrompt() {
    setAgentPromptSaving(true);
    try {
      // PUT '' clears the override; the backend falls back to the built-in
      // DEFAULT_AGENT_SYSTEM_PROMPT. Refresh the Textarea with the default.
      const data = await updateLogRetention({ analysisAgentSystemPrompt: '' });
      setAgentPromptForm(data.analysisAgentSystemPromptDefault);
      setAgentPromptSaved(true);
      setTimeout(() => setAgentPromptSaved(false), 3000);
    } catch (err) {
      alert(err instanceof Error ? err.message : '恢复默认失败');
    } finally {
      setAgentPromptSaving(false);
    }
  }

  async function saveAgentReasoning() {
    setAgentReasoningSaving(true);
    try {
      const data = await updateLogRetention({ analysisAgentReasoningEnabled: agentReasoningEnabled });
      setAgentReasoningEnabled(data.analysisAgentReasoningEnabled);
      setAgentReasoningSaved(true);
      setTimeout(() => setAgentReasoningSaved(false), 3000);
    } catch (err) {
      alert(err instanceof Error ? err.message : '保存失败');
    } finally {
      setAgentReasoningSaving(false);
    }
  }

  async function handleChangePassword() {
    setPwError(null);
    setPwSuccess(false);

    if (pwForm.newPass.length < 8) {
      setPwError('新密码长度不能少于 8 位');
      return;
    }
    if (pwForm.newPass !== pwForm.confirm) {
      setPwError('两次输入的新密码不一致');
      return;
    }

    setPwSaving(true);
    try {
      await changePassword(pwForm.current, pwForm.newPass);
      setPwSuccess(true);
      setPwForm({ current: '', newPass: '', confirm: '' });
      setTimeout(() => setPwSuccess(false), 3000);
    } catch (err) {
      const msg = (err as { message?: string })?.message || '修改密码失败';
      setPwError(msg);
    } finally {
      setPwSaving(false);
    }
  }

  return (
    <AppLayout>
      <div className="max-w-2xl mx-auto space-y-6">
        <Card>
          <CardHeader>
            <CardTitle>全局限流配置</CardTitle>
            <CardDescription>全网关共享的令牌桶限流;未保存前不生效(无配置时全局限流关闭,仅应用/用户/密钥级限流兜底)</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="rpm">每分钟请求数 (RPM)</Label>
                <Input
                  id="rpm"
                  type="number"
                  min={1}
                  value={form.rpm}
                  onChange={(e) => setForm({ ...form, rpm: parseInt(e.target.value) || 1 })}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="qps">每秒查询数 (QPS)</Label>
                <Input
                  id="qps"
                  type="number"
                  min={1}
                  value={form.qps}
                  onChange={(e) => setForm({ ...form, qps: parseInt(e.target.value) || 1 })}
                />
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="dailyTokens">每日 Token 限额（M，1M = 100万）</Label>
              <Input
                id="dailyTokens"
                type="number"
                min={0}
                step={0.1}
                placeholder="不限"
                value={form.dailyTokens}
                onChange={(e) => setForm({ ...form, dailyTokens: e.target.value })}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="monthlyTokens">每月 Token 限额（M）</Label>
              <Input
                id="monthlyTokens"
                type="number"
                min={0}
                step={0.1}
                placeholder="不限"
                value={form.monthlyTokens}
                onChange={(e) => setForm({ ...form, monthlyTokens: e.target.value })}
              />
            </div>

            <div className="flex items-center gap-3">
              <Button onClick={saveRateLimits} disabled={saving}>
                {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
                {saving ? '保存中...' : '保存限流配置'}
              </Button>
              {saved && <span className="text-green-600 text-sm flex items-center gap-1"><Check className="h-4 w-4" /> 已保存！</span>}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>UA 访问控制（全局）</CardTitle>
            <CardDescription>
              按正则匹配 User-Agent 的黑白名单。四级（全局/用户/应用/密钥）叠加判定：黑名单任一级命中即拒绝；配置了白名单的级要求必须匹配（下级不会放宽上级限制）。用户/应用/密钥级名单在各自列表页的「UA 名单」中配置。
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center justify-between gap-4">
              <div className="text-sm">
                {uaPolicy == null ? (
                  <span className="text-muted-foreground">当前状态：未配置（默认放行全部 User-Agent）</span>
                ) : (
                  <span>
                    当前状态：
                    <span className={uaPolicy.mode === 'block' ? 'font-medium text-red-600' : 'font-medium text-green-600'}>
                      {uaPolicy.mode === 'block' ? `黑名单 ${uaPolicy.patterns.length} 条` : `白名单 ${uaPolicy.patterns.length} 条`}
                    </span>
                    <span className="text-muted-foreground">（{uaPolicy.mode === 'block' ? '命中即拒绝' : '仅命中放行'}）</span>
                  </span>
                )}
              </div>
              <Button onClick={() => setShowUaDialog(true)}>
                <ShieldBan className="mr-2 h-4 w-4" />
                配置名单
              </Button>
            </div>
            {showUaDialog && (
              <UaPolicyDialog
                open={showUaDialog}
                onOpenChange={(open) => {
                  setShowUaDialog(open);
                  if (!open) getUaPolicy('global').then(setUaPolicy).catch(() => {});
                }}
                type="global"
                label="全局（系统设置）"
              />
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>日志保留</CardTitle>
            <CardDescription>设置日志的最长保留天数，超期数据在每日归并窗口自动清理。</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="detailsRetentionDays">详情日志保留天数</Label>
                <Input
                  id="detailsRetentionDays"
                  type="number"
                  min={1}
                  value={logForm.detailsRetentionDays}
                  onChange={(e) => setLogForm({ ...logForm, detailsRetentionDays: parseInt(e.target.value) || 1 })}
                />
                <p className="text-xs text-muted-foreground">含请求/响应大字段，建议保留较短（默认 30 天）</p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="logsRetentionDays">列表日志保留天数</Label>
                <Input
                  id="logsRetentionDays"
                  type="number"
                  min={1}
                  value={logForm.logsRetentionDays}
                  onChange={(e) => setLogForm({ ...logForm, logsRetentionDays: parseInt(e.target.value) || 1 })}
                />
                <p className="text-xs text-muted-foreground">轻量列表行，可保留更久（默认 180 天）</p>
              </div>
            </div>

            <div className="flex items-center gap-3">
              <Button onClick={saveLogRetention} disabled={logSaving}>
                {logSaving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
                {logSaving ? '保存中...' : '保存日志配置'}
              </Button>
              {logSaved && <span className="text-green-600 text-sm flex items-center gap-1"><Check className="h-4 w-4" /> 已保存！</span>}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>日志归并</CardTitle>
            <CardDescription>
              立即归并 agentic loop 会话的冗余请求详情（与每日定时归档同一逻辑）：每个会话只保留最完整的请求详情，被包含的前序请求体/响应体将被清空，用量统计不受影响。默认仅归并 1 天前的记录，当天数据保留。
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex items-center gap-3">
              <Button variant="destructive" onClick={() => setConfirmOpen(true)}>
                <Archive className="mr-2 h-4 w-4" />
                立即归并
              </Button>
              <span className="text-xs text-muted-foreground">操作不可撤销，执行前会弹出确认。</span>
            </div>
            {archiveMsg && (
              <p className={`text-sm ${archiveMsg.kind === 'success' ? 'text-green-600' : 'text-red-600'}`}>
                {archiveMsg.text}
              </p>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>清理模型记录</CardTitle>
            <CardDescription>
              请求日志中出现过的全部模型名（含客户端填错、未登记的名称，它们会一直出现在日志/报表的模型过滤器里）。清理将按模型名永久删除其请求日志、请求详情与用量统计，删除后过滤器与报表中不再出现，统计口径相应减少。已登记模型的记录同样可清理（用于下线模型的历史清理）。
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex items-center gap-2">
              <Input
                type="search"
                placeholder="搜索模型名…"
                value={modelSearch}
                onChange={(e) => setModelSearch(e.target.value)}
                className="flex-1"
              />
              <Button variant="outline" size="sm" onClick={() => void loadModelRecords()} disabled={modelRecordsLoading}>
                {modelRecordsLoading && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                刷新
              </Button>
            </div>
            <label className="flex items-center gap-2 text-sm cursor-pointer select-none">
              <input
                type="checkbox"
                checked={unregisteredOnly}
                onChange={(e) => setUnregisteredOnly(e.target.checked)}
                className="h-4 w-4 rounded border-input accent-primary"
              />
              <span>仅显示未登记模型</span>
            </label>

            {modelRecordsLoading ? (
              <p className="text-sm text-muted-foreground py-4 text-center">加载中…</p>
            ) : modelRecords == null ? (
              <p className="text-sm text-muted-foreground py-4 text-center">模型记录不可用，请点击「刷新」重试。</p>
            ) : visibleModelRecords.length === 0 ? (
              <p className="text-sm text-muted-foreground py-4 text-center">
                {modelSearchQuery !== ''
                  ? '没有匹配的模型记录。'
                  : unregisteredOnly
                    ? '没有未登记的模型记录。'
                    : '暂无模型记录。'}
              </p>
            ) : (
              <div className="rounded-md border max-h-80 overflow-y-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b bg-muted/50 text-left text-xs text-muted-foreground">
                      <th className="px-3 py-2 font-medium">模型名</th>
                      <th className="px-3 py-2 font-medium text-right">请求数</th>
                      <th className="px-3 py-2 font-medium text-right">Token</th>
                      <th className="px-3 py-2 font-medium">最后出现</th>
                      <th className="px-3 py-2 w-16" />
                    </tr>
                  </thead>
                  <tbody>
                    {visibleModelRecords
                      .map((r) => (
                        <tr key={r.model} className="border-b last:border-0 align-middle">
                          <td className="px-3 py-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className={`text-xs break-all ${r.model.trim() === '' ? 'italic text-muted-foreground' : 'font-mono'}`}>
                                {displayModelName(r.model)}
                              </span>
                              {r.isRegistered ? (
                                <Badge variant="secondary" className="shrink-0">已登记</Badge>
                              ) : (
                                <Badge variant="destructive" className="shrink-0">未登记</Badge>
                              )}
                            </div>
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums">{r.requestCount}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{formatTokens(r.totalTokens)}</td>
                          <td className="px-3 py-2 whitespace-nowrap text-muted-foreground">
                            {formatDateTime(r.lastSeenAt)}
                          </td>
                          <td className="px-3 py-2 text-right">
                            <Button
                              variant="outline"
                              size="sm"
                              className="text-destructive hover:text-destructive"
                              onClick={() => setCleanupTarget(r)}
                              disabled={cleaning}
                            >
                              <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                              清理
                            </Button>
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            )}

            {cleanupMsg && (
              <p className={`text-sm ${cleanupMsg.kind === 'success' ? 'text-green-600' : 'text-red-600'}`}>
                {cleanupMsg.text}
              </p>
            )}
            <p className="text-xs text-muted-foreground">操作不可撤销，执行前会弹出确认。删除用量统计后，报表与配额展示的 Token 会相应减少。</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>日志分析</CardTitle>
            <CardDescription>
              配置用于「AI 小结」的大模型（建议 1M 窗口小模型，如 Gemini 2.5 Flash / qwen-long / GLM-4-Long）。需先在「服务商」页配置对应上游。
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="analysisProvider">服务商</Label>
                <InlineCombobox
                  options={providers.filter((p) => p.isActive).map((p) => ({ value: p.name, label: p.name }))}
                  value={analysisForm.provider}
                  onChange={(v) => setAnalysisForm({ ...analysisForm, provider: v })}
                  placeholder="未配置"
                  searchPlaceholder="搜索服务商..."
                  emptyText="未找到服务商"
                  allowClear
                  clearLabel="未配置"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="analysisModel">模型名</Label>
                <Input
                  id="analysisModel"
                  placeholder="如 gemini-2.5-flash / qwen-long"
                  value={analysisForm.model}
                  onChange={(e) => setAnalysisForm({ ...analysisForm, model: e.target.value })}
                />
              </div>
            </div>

            <div className="flex items-center gap-3">
              <Button onClick={saveAnalysis} disabled={analysisSaving}>
                {analysisSaving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
                {analysisSaving ? '保存中...' : '保存分析配置'}
              </Button>
              {analysisSaved && <span className="text-green-600 text-sm flex items-center gap-1"><Check className="h-4 w-4" /> 已保存！</span>}
            </div>

            <div className="border-t pt-4 space-y-2">
              <Label htmlFor="analysisPromptTemplate">总结模板（System Prompt）</Label>
              <Textarea
                id="analysisPromptTemplate"
                rows={8}
                value={promptForm}
                onChange={(e) => setPromptForm(e.target.value)}
                className="font-mono text-xs"
              />
              <p className="text-xs text-muted-foreground">
                未自定义时使用系统预制模板。修改模板后，已生成的旧小结需在日志详情页点击「重新生成」以应用新模板。
              </p>
              <div className="flex items-center gap-3">
                <Button onClick={savePrompt} disabled={promptSaving}>
                  {promptSaving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
                  {promptSaving ? '保存中...' : '保存模板'}
                </Button>
                <Button variant="outline" onClick={resetPrompt} disabled={promptSaving}>
                  恢复默认
                </Button>
                {promptSaved && <span className="text-green-600 text-sm flex items-center gap-1"><Check className="h-4 w-4" /> 已保存！</span>}
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>智能分析 Agent</CardTitle>
            <CardDescription>
              配置「智能分析」对话页使用的模型。仅支持 <strong className="font-medium">OpenAI 类型</strong>服务商（DashScope 归属此类），且模型需<strong className="font-medium">支持工具调用（function calling）</strong>（如 gpt-4o / qwen-plus 工具版）。需先在「服务商」页配置对应上游。
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="agentProvider">服务商</Label>
                <InlineCombobox
                  options={providers.filter((p) => p.isActive && p.apiType === 'openai').map((p) => ({ value: p.name, label: p.name }))}
                  value={agentForm.provider}
                  onChange={(v) => setAgentForm({ ...agentForm, provider: v })}
                  placeholder="未配置"
                  searchPlaceholder="搜索服务商..."
                  emptyText="未找到服务商"
                  allowClear
                  clearLabel="未配置"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="agentModel">模型名</Label>
                <Input
                  id="agentModel"
                  placeholder="如 gpt-4o / qwen-plus"
                  value={agentForm.model}
                  onChange={(e) => setAgentForm({ ...agentForm, model: e.target.value })}
                />
              </div>
            </div>

            <div className="flex items-center gap-3">
              <Button onClick={saveAgent} disabled={agentSaving}>
                {agentSaving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
                {agentSaving ? '保存中...' : '保存 Agent 配置'}
              </Button>
              {agentSaved && <span className="text-green-600 text-sm flex items-center gap-1"><Check className="h-4 w-4" /> 已保存！</span>}
            </div>

            <div className="border-t pt-4 space-y-2">
              <div className="flex flex-wrap items-center gap-3">
                <input
                  id="agentReasoning"
                  type="checkbox"
                  checked={agentReasoningEnabled}
                  onChange={(e) => setAgentReasoningEnabled(e.target.checked)}
                  className="h-4 w-4 rounded border-input accent-primary"
                />
                <Label htmlFor="agentReasoning" className="cursor-pointer">流式输出思考过程（reasoning）</Label>
                <Button size="sm" variant="outline" onClick={saveAgentReasoning} disabled={agentReasoningSaving}>
                  {agentReasoningSaving ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Save className="mr-1.5 h-3.5 w-3.5" />}
                  {agentReasoningSaving ? '保存中...' : '保存'}
                </Button>
                {agentReasoningSaved && <span className="text-green-600 text-sm flex items-center gap-1"><Check className="h-4 w-4" /> 已保存！</span>}
              </div>
              <p className="text-xs text-muted-foreground">
                勾选后推理模型（o 系列 / gpt-5）会在回答前流式输出思考摘要。非推理模型（如 gpt-4o）不支持，勾选会导致请求报错。
              </p>
            </div>

            <div className="border-t pt-4 space-y-2">
              <Label htmlFor="agentSystemPrompt">Agent 系统提示（System Prompt）</Label>
              <Textarea
                id="agentSystemPrompt"
                rows={8}
                value={agentPromptForm}
                onChange={(e) => setAgentPromptForm(e.target.value)}
                className="font-mono text-xs"
              />
              <p className="text-xs text-muted-foreground">
                指导 Agent 如何调用工具、组织中文与表格回答的指令。未自定义时使用系统预制模板。
              </p>
              <div className="flex items-center gap-3">
                <Button onClick={saveAgentPrompt} disabled={agentPromptSaving}>
                  {agentPromptSaving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
                  {agentPromptSaving ? '保存中...' : '保存模板'}
                </Button>
                <Button variant="outline" onClick={resetAgentPrompt} disabled={agentPromptSaving}>
                  恢复默认
                </Button>
                {agentPromptSaved && <span className="text-green-600 text-sm flex items-center gap-1"><Check className="h-4 w-4" /> 已保存！</span>}
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><User className="h-5 w-5" /> 当前用户</CardTitle>
            <CardDescription>当前登录的管理员账户信息</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              <div className="flex justify-between">
                <span className="text-muted-foreground">用户名</span>
                <span className="font-medium">{user?.username || '-'}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">角色</span>
                <span className="font-medium">{user?.role === 'super_admin' ? '超级管理员' : '管理员'}</span>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><KeyRound className="h-5 w-5" /> 修改密码</CardTitle>
            <CardDescription>修改当前管理员账户的登录密码</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="currentPassword">当前密码</Label>
              <Input
                id="currentPassword"
                type="password"
                value={pwForm.current}
                onChange={(e) => setPwForm({ ...pwForm, current: e.target.value })}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="newPassword">新密码</Label>
              <Input
                id="newPassword"
                type="password"
                placeholder="至少 8 位"
                value={pwForm.newPass}
                onChange={(e) => setPwForm({ ...pwForm, newPass: e.target.value })}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="confirmPassword">确认新密码</Label>
              <Input
                id="confirmPassword"
                type="password"
                value={pwForm.confirm}
                onChange={(e) => setPwForm({ ...pwForm, confirm: e.target.value })}
              />
            </div>

            {pwError && (
              <p className="text-sm text-destructive">{pwError}</p>
            )}

            <div className="flex items-center gap-3">
              <Button onClick={handleChangePassword} disabled={pwSaving || !pwForm.current || !pwForm.newPass || !pwForm.confirm}>
                {pwSaving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <KeyRound className="mr-2 h-4 w-4" />}
                {pwSaving ? '修改中...' : '修改密码'}
              </Button>
              {pwSuccess && <span className="text-green-600 text-sm flex items-center gap-1"><Check className="h-4 w-4" /> 密码已修改！</span>}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><Info className="h-5 w-5" /> 系统信息</CardTitle>
          </CardHeader>
          <CardContent>
            {systemInfo ? (
              <div className="space-y-2">
                {[
                  ['版本', systemInfo.version],
                  ['运行时间', systemInfo.uptime],
                  ['数据库', systemInfo.database],
                  ['运行环境', systemInfo.nodeEnv],
                ].map(([label, value]) => (
                  <div key={label} className="flex justify-between">
                    <span className="text-muted-foreground">{label}</span>
                    <span className="font-medium">{value}</span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-muted-foreground">系统信息不可用，请确认管理 API 已启动。</p>
            )}
          </CardContent>
        </Card>
      </div>

      {/* 清理模型记录确认对话框（「清理模型记录」卡片触发） */}
      <AlertDialog open={cleanupTarget != null} onOpenChange={(open) => !cleaning && !open && setCleanupTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>清理模型记录？</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">
                <p>
                  将永久删除模型 <code className="font-mono text-xs bg-muted px-1 py-0.5 rounded">{cleanupTarget ? displayModelName(cleanupTarget.model) : ''}</code>{' '}
                  的全部记录：{cleanupTarget?.requestCount} 条请求日志、对应的请求详情与用量统计。
                </p>
                <p>
                  删除后，日志与报表的模型过滤器中将不再出现该模型，报表/配额展示的 Token
                  统计相应减少。已登记的虚拟模型本身不受影响，仅删除历史记录。此操作不可撤销。
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={cleaning}>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                void handleCleanupModel();
              }}
              disabled={cleaning}
            >
              {cleaning && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              确认清理
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 归并确认对话框（「日志归并」卡片触发，Radix Portal 渲染在 body） */}
      <AlertDialog open={confirmOpen} onOpenChange={(open) => !archiving && setConfirmOpen(open)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>归并冗余请求详情？</AlertDialogTitle>
            <AlertDialogDescription>
              将归并较早的 loop 会话：每个会话只保留最完整的请求详情，被包含的前序请求体/响应体将被清空，用量统计不受影响。此操作不可撤销。
              <br />
              {includeToday
                ? '已勾选「包含当天」，将归并截止此刻的全部记录。'
                : '默认仅归并 1 天前的记录，当天数据保留。'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <label className="flex items-center gap-2 text-sm cursor-pointer select-none py-1">
            <input
              id="includeToday"
              type="checkbox"
              checked={includeToday}
              onChange={(e) => setIncludeToday(e.target.checked)}
              disabled={archiving}
              className="h-4 w-4"
            />
            <span>包含当天数据（归并截止此刻的全部记录）</span>
          </label>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={archiving}>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                void handleArchive();
              }}
              disabled={archiving}
            >
              {archiving && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              确认归并
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AppLayout>
  );
}

// 空白模型名（DB 里 model 为空串/纯空格的脏数据）在表格里显示不出内容，
// 统一给一个可见占位，让管理员知道这行清的是什么。
function displayModelName(model: string): string {
  return model.trim() === '' ? '（空名称）' : model;
}

// Token 总量展示（与总览/报表页同款：按百万缩写，<0.01M 显示 '<0.01M'）。
function formatTokens(n: number): string {
  const m = n / 1_000_000;
  if (m >= 100) return `${m.toFixed(0)}M`;
  if (m >= 10) return `${m.toFixed(1)}M`;
  if (m >= 1) return `${m.toFixed(2)}M`;
  if (m >= 0.01) return `${m.toFixed(2)}M`;
  if (n > 0) return '<0.01M';
  return '0';
}
