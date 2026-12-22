'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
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
import { InlineCombobox } from '@/components/inline-combobox';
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
import { listModels, createModel, updateModel, deleteModel, listProviders } from '@/lib/api';
import type { VirtualModel, Provider, ModelPricing, PricingMode, PricingCurrency } from '@/lib/types';
import { Loader2, Search, ScrollText, PieChart } from 'lucide-react';
import { useRouter } from 'next/navigation';

const emptyForm = {
  modelId: '',
  displayName: '',
  provider: '',
  realModel: '',
  fallbacks: '',
  isActive: true,
};

// 价格表单:输入框一律字符串(空串=未填),提交时归一为数字/0。
const emptyPricingForm = {
  enabled: false,
  mode: 'token' as PricingMode,
  currency: 'CNY' as PricingCurrency,
  input: '',
  output: '',
  cache: '',
  perImage: '',
};

function pricingToForm(pricing: ModelPricing | null) {
  if (!pricing) return { ...emptyPricingForm };
  return {
    enabled: true,
    mode: pricing.mode,
    currency: pricing.currency,
    input: pricing.input ? String(pricing.input) : '',
    output: pricing.output ? String(pricing.output) : '',
    cache: pricing.cache ? String(pricing.cache) : '',
    perImage: pricing.perImage ? String(pricing.perImage) : '',
  };
}

// 空/非法输入归 0(后端也做同样归一,这里为了提交 payload 干净)。
function priceField(s: string): number {
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function buildPricingPayload(form: typeof emptyPricingForm): ModelPricing | null {
  if (!form.enabled) return null;
  if (form.mode === 'per_image') {
    return {
      mode: 'per_image',
      currency: form.currency,
      input: 0,
      output: 0,
      cache: 0,
      perImage: priceField(form.perImage),
    };
  }
  return {
    mode: 'token',
    currency: form.currency,
    input: priceField(form.input),
    output: priceField(form.output),
    cache: priceField(form.cache),
    perImage: 0,
  };
}

const CURRENCY_SYMBOL: Record<PricingCurrency, string> = { CNY: '¥', USD: '$' };

// 列表「价格」列的紧凑摘要。
function formatPricingSummary(pricing: ModelPricing | null): string {
  if (!pricing) return '—';
  const sym = CURRENCY_SYMBOL[pricing.currency];
  if (pricing.mode === 'per_image') {
    return `${sym}${pricing.perImage} / 张`;
  }
  return `${sym}${pricing.input}${pricing.cache ? `（缓存 ${sym}${pricing.cache}）` : ''} → ${sym}${pricing.output} /1M`;
}

export default function ModelsPage() {
  const router = useRouter();
  const [models, setModels] = useState<VirtualModel[]>([]);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [filterProvider, setFilterProvider] = useState<string | null>(null);
  const [filterStatus, setFilterStatus] = useState<'active' | 'disabled' | null>(null);

  // Dialog state
  const [showDialog, setShowDialog] = useState(false);
  const [editing, setEditing] = useState<VirtualModel | null>(null);
  const [form, setForm] = useState(emptyForm);
  const [pricingForm, setPricingForm] = useState(emptyPricingForm);
  const [saving, setSaving] = useState(false);

  // Delete confirmation
  const [deleteTarget, setDeleteTarget] = useState<VirtualModel | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [modelData, providerData] = await Promise.all([
        listModels(),
        listProviders(),
      ]);
      setModels(modelData);
      setProviders(providerData.filter((p) => p.isActive));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载模型列表失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  // 服务商过滤选项从模型数据派生（而非 providers 列表）：已停用/已删除的
  // 服务商名下仍有模型行，选项必须覆盖数据里实际出现的值才能筛出来。
  const providerOptions = useMemo(() => {
    const names = new Set(models.map((m) => m.provider).filter(Boolean));
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [models]);

  // Front-end filter: models are loaded in full (no pagination), so filter the
  // in-memory list directly. Matching is case-insensitive across the visible text fields.
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return models.filter((m) => {
      if (filterProvider && m.provider !== filterProvider) return false;
      if (filterStatus && (m.isActive ? 'active' : 'disabled') !== filterStatus) return false;
      if (!q) return true;
      return (
        m.modelId.toLowerCase().includes(q) ||
        m.displayName.toLowerCase().includes(q) ||
        m.realModel.toLowerCase().includes(q) ||
        m.provider.toLowerCase().includes(q)
      );
    });
  }, [models, search, filterProvider, filterStatus]);

  function openCreate() {
    setEditing(null);
    setForm(emptyForm);
    setPricingForm(emptyPricingForm);
    setShowDialog(true);
  }

  function openEdit(model: VirtualModel) {
    setEditing(model);
    setForm({
      modelId: model.modelId,
      displayName: model.displayName,
      provider: model.provider,
      realModel: model.realModel,
      fallbacks: model.fallbacks?.join(', ') ?? '',
      isActive: model.isActive,
    });
    setPricingForm(pricingToForm(model.pricing ?? null));
    setShowDialog(true);
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const fallbacks = form.fallbacks
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      const payload = {
        modelId: form.modelId,
        displayName: form.displayName,
        provider: form.provider,
        realModel: form.realModel,
        fallbacks: fallbacks.length > 0 ? fallbacks : null,
        pricing: buildPricingPayload(pricingForm),
        isActive: form.isActive,
      };

      if (editing) {
        await updateModel(editing.id, payload);
      } else {
        await createModel(payload);
      }

      setShowDialog(false);
      setEditing(null);
      setForm(emptyForm);
      load();
    } catch (err) {
      alert(err instanceof Error ? err.message : '保存模型失败');
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!deleteTarget) return;
    try {
      await deleteModel(deleteTarget.id);
      setDeleteTarget(null);
      load();
    } catch (err) {
      alert(err instanceof Error ? err.message : '删除模型失败');
    }
  }

  async function toggleActive(model: VirtualModel) {
    try {
      await updateModel(model.id, { isActive: !model.isActive });
      load();
    } catch (err) {
      alert(err instanceof Error ? err.message : '切换模型状态失败');
    }
  }

  const columns = [
    {
      key: 'modelId',
      header: '模型 ID',
      render: (m: VirtualModel) => <span className="font-mono">{m.modelId}</span>,
    },
    {
      key: 'displayName',
      header: '显示名称',
    },
    {
      key: 'provider',
      header: '服务商',
      render: (m: VirtualModel) => <span className="font-medium">{m.provider}</span>,
    },
    {
      key: 'realModel',
      header: '实际模型',
      render: (m: VirtualModel) => <span className="font-mono text-sm">{m.realModel}</span>,
    },
    {
      key: 'pricing',
      header: '价格',
      render: (m: VirtualModel) => {
        const summary = formatPricingSummary(m.pricing ?? null);
        if (summary === '—') return <span className="text-muted-foreground">—</span>;
        return (
          <span
            className="text-sm"
            title={
              m.pricing?.mode === 'per_image'
                ? `按张计费:${CURRENCY_SYMBOL[m.pricing.currency]}${m.pricing.perImage}/张`
                : `每 1M tokens:输入 ${CURRENCY_SYMBOL[m.pricing!.currency]}${m.pricing!.input}${m.pricing!.cache ? `（缓存 ${CURRENCY_SYMBOL[m.pricing!.currency]}${m.pricing!.cache}）` : ''}、输出 ${CURRENCY_SYMBOL[m.pricing!.currency]}${m.pricing!.output}`
            }
          >
            {summary}
          </span>
        );
      },
    },
    {
      key: 'status',
      header: '状态',
      render: (m: VirtualModel) => (
        <StatusBadge status={m.isActive ? 'active' : 'disabled'} />
      ),
    },
    {
      key: 'actions',
      header: '',
      render: (m: VirtualModel) => (
        <div className="flex items-center gap-3">
          <Button
            variant="ghost"
            size="sm"
            onClick={(e) => { e.stopPropagation(); openEdit(m); }}
          >
            编辑
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={(e) => { e.stopPropagation(); router.push(`/reports?model=${encodeURIComponent(m.modelId)}&provider=${encodeURIComponent(m.provider)}`); }}
          >
            <PieChart className="mr-1 h-4 w-4" />
            报表
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={(e) => { e.stopPropagation(); router.push(`/logs?model=${encodeURIComponent(m.modelId)}&provider=${encodeURIComponent(m.provider)}`); }}
          >
            <ScrollText className="mr-1 h-4 w-4" />
            日志
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className={m.isActive ? 'text-destructive hover:text-destructive' : 'text-green-600 hover:text-green-700'}
            onClick={(e) => { e.stopPropagation(); toggleActive(m); }}
          >
            {m.isActive ? '禁用' : '启用'}
          </Button>
          {!m.isActive && (
            <Button
              variant="ghost"
              size="sm"
              className="text-destructive hover:text-destructive"
              onClick={(e) => { e.stopPropagation(); setDeleteTarget(m); }}
            >
              删除
            </Button>
          )}
        </div>
      ),
    },
  ];

  return (
    <AppLayout>
      <div className="space-y-6">
        <div className="flex justify-end">
          <Button onClick={openCreate}>添加模型</Button>
        </div>

        {error && (
          <div className="rounded-lg border border-destructive/50 bg-destructive/10 p-4">
            <p className="text-sm text-destructive">{error}</p>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative max-w-sm flex-1 min-w-[200px]">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索模型 ID、名称、实际模型或服务商..."
              className="pl-9"
            />
          </div>
          <div className="w-[200px]">
            <InlineCombobox
              options={providerOptions.map((name) => ({ value: name, label: name }))}
              value={filterProvider ?? ''}
              onChange={(v) => setFilterProvider(v || null)}
              placeholder="全部服务商"
              searchPlaceholder="搜索服务商..."
              emptyText="未找到服务商"
              allowClear
              clearLabel="全部服务商"
            />
          </div>
          <Select
            value={filterStatus ?? 'all'}
            onValueChange={(v) => setFilterStatus(v === 'all' ? null : v as 'active' | 'disabled')}
          >
            <SelectTrigger className="w-[130px]">
              <SelectValue placeholder="全部状态" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部状态</SelectItem>
              <SelectItem value="active">启用</SelectItem>
              <SelectItem value="disabled">禁用</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <DataTable
          columns={columns}
          data={filtered}
          loading={loading}
          emptyMessage="暂无虚拟模型配置。"
          keyExtractor={(item) => item.id}
        />

        {/* Create / Edit dialog */}
        <Dialog open={showDialog} onOpenChange={setShowDialog}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{editing ? '编辑模型' : '添加模型'}</DialogTitle>
              <DialogDescription>
                {editing ? '更新虚拟模型配置。' : '添加新的虚拟模型映射。'}
              </DialogDescription>
            </DialogHeader>
            <form onSubmit={handleSave} className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="modelId">模型 ID</Label>
                <Input
                  id="modelId"
                  required
                  disabled={!!editing}
                  value={form.modelId}
                  onChange={(e) => setForm({ ...form, modelId: e.target.value })}
                  placeholder="gpt-4o"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="displayName">显示名称</Label>
                <Input
                  id="displayName"
                  required
                  value={form.displayName}
                  onChange={(e) => setForm({ ...form, displayName: e.target.value })}
                  placeholder="GPT-4o"
                />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="provider">服务商</Label>
                  <InlineCombobox
                    options={providers.map((p) => ({
                      value: p.name,
                      label: p.name,
                      suffix: p.apiType === 'anthropic' ? 'Anthropic' : 'OpenAI',
                    }))}
                    value={form.provider}
                    onChange={(v) => setForm({ ...form, provider: v })}
                    placeholder="选择服务商"
                    searchPlaceholder="搜索服务商..."
                    emptyText="未找到服务商"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="realModel">实际模型</Label>
                  <Input
                    id="realModel"
                    required
                    value={form.realModel}
                    onChange={(e) => setForm({ ...form, realModel: e.target.value })}
                    placeholder="gpt-4o-2024-05-13"
                  />
                </div>
              </div>
              <div className="space-y-2">
                <Label htmlFor="fallbacks">备选模型（逗号分隔）</Label>
                <Input
                  id="fallbacks"
                  value={form.fallbacks}
                  onChange={(e) => setForm({ ...form, fallbacks: e.target.value })}
                  placeholder="claude-3-sonnet, gemini-pro"
                />
                <p className="text-xs text-muted-foreground">备选模型 ID 列表，用逗号分隔</p>
              </div>
              <div className="space-y-3 rounded-lg border p-4">
                <div className="flex items-center space-x-2">
                  <input
                    type="checkbox"
                    id="pricingEnabled"
                    checked={pricingForm.enabled}
                    onChange={(e) => setPricingForm({ ...pricingForm, enabled: e.target.checked })}
                    className="h-4 w-4 rounded border-gray-300"
                  />
                  <Label htmlFor="pricingEnabled">价格配置（用于报表费用估算）</Label>
                </div>
                {pricingForm.enabled && (
                  <div className="space-y-3">
                    <div className="grid grid-cols-2 gap-4">
                      <div className="space-y-2">
                        <Label>计费模式</Label>
                        <Select
                          value={pricingForm.mode}
                          onValueChange={(v) => setPricingForm({ ...pricingForm, mode: v as PricingMode })}
                        >
                          <SelectTrigger>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="token">按 Token（对话 / Embedding / gpt-image 系列生图）</SelectItem>
                            <SelectItem value="per_image">按张计费（DALL·E 系列生图）</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="space-y-2">
                        <Label>币种</Label>
                        <Select
                          value={pricingForm.currency}
                          onValueChange={(v) =>
                            setPricingForm({ ...pricingForm, currency: v as PricingCurrency })
                          }
                        >
                          <SelectTrigger>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="CNY">人民币（¥）</SelectItem>
                            <SelectItem value="USD">美元（$）</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                    {pricingForm.mode === 'token' ? (
                      <div className="grid grid-cols-3 gap-4">
                        <div className="space-y-2">
                          <Label htmlFor="priceInput">输入 / 1M</Label>
                          <Input
                            id="priceInput"
                            type="number"
                            min="0"
                            step="any"
                            inputMode="decimal"
                            value={pricingForm.input}
                            onChange={(e) => setPricingForm({ ...pricingForm, input: e.target.value })}
                            placeholder="0"
                          />
                        </div>
                        <div className="space-y-2">
                          <Label htmlFor="priceOutput">输出 / 1M</Label>
                          <Input
                            id="priceOutput"
                            type="number"
                            min="0"
                            step="any"
                            inputMode="decimal"
                            value={pricingForm.output}
                            onChange={(e) => setPricingForm({ ...pricingForm, output: e.target.value })}
                            placeholder="0"
                          />
                        </div>
                        <div className="space-y-2">
                          <Label htmlFor="priceCache">缓存 / 1M</Label>
                          <Input
                            id="priceCache"
                            type="number"
                            min="0"
                            step="any"
                            inputMode="decimal"
                            value={pricingForm.cache}
                            onChange={(e) => setPricingForm({ ...pricingForm, cache: e.target.value })}
                            placeholder="0"
                          />
                        </div>
                        <p className="col-span-3 text-xs text-muted-foreground">
                          单价为每 100 万 tokens；embedding 模型只需填「输入」；按 token
                          计费的生图模型（gpt-image 系列）同样用本模式——「输入」填文本输入单价、「输出」填图片输出单价（图片输入单价无处单列，并入输入价近似）；缓存价同时作用于缓存读与缓存写（Claude
                          官方读写异价，此处按单一价近似）。
                        </p>
                      </div>
                    ) : (
                      <div className="space-y-2">
                        <Label htmlFor="pricePerImage">每张图片单价</Label>
                        <Input
                          id="pricePerImage"
                          type="number"
                          min="0"
                          step="any"
                          inputMode="decimal"
                          value={pricingForm.perImage}
                          onChange={(e) => setPricingForm({ ...pricingForm, perImage: e.target.value })}
                          placeholder="0"
                        />
                        <p className="text-xs text-muted-foreground">
                          报表按请求中的生成张数（n，默认 1）× 单价估算；历史请求无张数记录时按 1 张/请求估。
                        </p>
                      </div>
                    )}
                  </div>
                )}
              </div>
              <div className="flex items-center space-x-2">
                <input
                  type="checkbox"
                  id="isActive"
                  checked={form.isActive}
                  onChange={(e) => setForm({ ...form, isActive: e.target.checked })}
                  className="h-4 w-4 rounded border-gray-300"
                />
                <Label htmlFor="isActive">启用</Label>
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setShowDialog(false)}>取消</Button>
                <Button type="submit" disabled={saving || !form.modelId || !form.displayName || !form.provider || !form.realModel}>
                  {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {editing ? '更新' : '创建'}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>

        {/* Delete confirmation */}
        <AlertDialog open={!!deleteTarget} onOpenChange={() => setDeleteTarget(null)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>删除模型</AlertDialogTitle>
              <AlertDialogDescription>
                确定要删除此虚拟模型吗？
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
