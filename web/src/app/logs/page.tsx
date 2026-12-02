'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { AppLayout } from '@/components/layout';
import { DataTable } from '@/components/data-table';
import { MergeArrowsOverlay } from '@/components/logs-merge-arrows';
import { LogsFilterForm, LogsFilterState } from '@/components/logs-filter-form';
import { StatusBadge } from '@/components/status-badge';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { listLogs, getLogDetail, getLogFilterOptions, listUsers, listApiKeys, listApps, listUserGroups, generateLogSummary } from '@/lib/api';
import { RequestLog, RequestDetail, User, ApiKey, App, UserGroup, ApiError, LogSummaryMeta } from '@/lib/types';
import { useAuth, isScopedViewer } from '@/lib/auth';
import { Loader2, Filter, ChevronDown, ChevronUp, ChevronLeft, ChevronRight } from 'lucide-react';
import { formatDateTime, beijingTodayStart, toBeijingDateTimeLocal } from '@/lib/utils';
import { redactForDisplay, extractImageSrcs } from '@/lib/log-display';

function defaultDates() {
  // Beijing-day boundaries: the backend parses the naive datetime-local
  // string as CST, so defaults must be Beijing wall-clock (not the browser's
  // local time). Window is [today-7d 00:00, today 23:59] CST.
  const today = beijingTodayStart();
  const start = new Date(today.getTime() - 7 * 24 * 60 * 60 * 1000);
  const end = new Date(today.getTime() + 24 * 60 * 60 * 1000 - 1000);
  return { dateFrom: toBeijingDateTimeLocal(start), dateTo: toBeijingDateTimeLocal(end) };
}

function LogsPageContent() {
  // Read preset filters from the URL (?userId / ?apiKeyId / ?from / ?to) so
  // deep links from other pages land on a pre-filtered view. useSearchParams
  // forces this route to render client-side under static export, hence the
  // <Suspense> boundary in the default export below.
  const searchParams = useSearchParams();
  const router = useRouter();
  // 密钥登录（role='user'）：查询范围被后端强制钉在自己身上，实体过滤器与
  // 实体选项加载全部关闭（选项接口对其 403）。
  const { user } = useAuth();
  const isUserViewer = isScopedViewer(user?.role); // 受限查看者（密钥登录 user / 分组管理员 group_admin），只读口径相同
  const defaults = defaultDates();
  const [logs, setLogs] = useState<RequestLog[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState<LogsFilterState>({
    model: searchParams.get('model') ?? '',
    provider: searchParams.get('provider') ?? '',
    statusCode: '',
    requestPath: '',
    userAgent: '',
    featureId: searchParams.get('featureId') ?? '',
    appUserId: searchParams.get('appUserId') ?? '',
    userId: searchParams.get('userId') ?? '',
    apiKeyId: searchParams.get('apiKeyId') ?? '',
    appId: searchParams.get('appId') ?? '',
    groupId: '',
    hideArchived: false,
  });
  const [dateFrom, setDateFrom] = useState(searchParams.get('from') ?? defaults.dateFrom);
  const [dateTo, setDateTo] = useState(searchParams.get('to') ?? defaults.dateTo);
  const [selectedLog, setSelectedLog] = useState<RequestLog | null>(null);
  const [detail, setDetail] = useState<RequestDetail | null>(null);
  // images 生成响应里的图片（b64_json/url）——命中时详情对话框渲染缩略图网格
  const imageSrcs = useMemo(() => extractImageSrcs(detail?.responseBody), [detail]);
  // 页内放大预览：当前放大第几张（null=未打开）。索引基于 imageSrcs；
  // 详情关闭时置 null，open 判定同时校验索引越界兜底 imageSrcs 清空的瞬间。
  const [imagePreviewIndex, setImagePreviewIndex] = useState<number | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  // 详情加载失败（绝大多数是 404 — dedicated 日志的 request_details 未持久化，
  // 或已超过详情保留期被清理）。非空时对话框改展示列表行概要 + 不可用提示，
  // 而非空白/抛 unhandledRejection。见 CLAUDE.md「请求日志」的孤儿 logs 说明。
  const [detailError, setDetailError] = useState<string | null>(null);
  // AI summary state — seeded from detail.aiSummary (cache) on open, updated on
  // generate/regenerate. Null until the admin generates one for this request.
  const [summary, setSummary] = useState<string | null>(null);
  const [summaryMeta, setSummaryMeta] = useState<LogSummaryMeta | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [filterOptions, setFilterOptions] = useState<{ models: string[]; providers: string[] }>({ models: [], providers: [] });
  const [users, setUsers] = useState<User[]>([]);
  const [apiKeys, setApiKeys] = useState<ApiKey[]>([]);
  const [apps, setApps] = useState<App[]>([]);
  const [groups, setGroups] = useState<UserGroup[]>([]);

  // —— 滚动固定过滤器（sticky 折叠条）——
  // 浏览下方日志时过滤器滚出视口，回顶改条件太慢：过滤器滚出后，在列表上方
  // 显示一条 sticky 折叠条（当前条件摘要 + 展开完整过滤器）。IO 观察原过滤器
  // 区，`top < 0 && !isIntersecting` = 已向上滚出视口（滚到页面底部以下时
  // top > 0，不弹条）。滚动容器是 AppLayout 的 <main>（overflow-y-auto），
  // sticky top-0 恰好贴在页头下方。
  const filterSectionRef = useRef<HTMLDivElement>(null);
  const [filterStuck, setFilterStuck] = useState(false);
  const [stickyExpanded, setStickyExpanded] = useState(false);

  useEffect(() => {
    const el = filterSectionRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      ([entry]) => setFilterStuck(!entry.isIntersecting && entry.boundingClientRect.top < 0),
      { threshold: 0 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  // 滚回顶部、折叠条消失时重置展开态，下次弹出仍是折叠摘要。
  useEffect(() => {
    if (!filterStuck) setStickyExpanded(false);
  }, [filterStuck]);

  // 折叠条上的条件摘要（时间 + 各维度 chips），实体类维度解析成名称显示。
  const filterChips = useMemo(() => {
    const chips: string[] = [];
    const fmtDT = (v: string) => (v ? v.replace('T', ' ').slice(5, 16) : '');
    if (dateFrom || dateTo) chips.push(`${fmtDT(dateFrom) || '…'} ~ ${fmtDT(dateTo) || '…'}`);
    if (filters.model) chips.push(`模型：${filters.model}`);
    if (filters.provider) chips.push(`服务商：${filters.provider}`);
    // 实体维度在密钥登录下不可用（后端强制钉 userId、选项为空），不出 chip。
    if (!isUserViewer) {
      if (filters.groupId) chips.push(`分组：${groups.find((g) => String(g.id) === filters.groupId)?.name ?? `#${filters.groupId}`}`);
      if (filters.userId) chips.push(`用户：${users.find((u) => String(u.id) === filters.userId)?.username ?? `#${filters.userId}`}`);
      if (filters.apiKeyId) chips.push(`密钥：${apiKeys.find((k) => String(k.id) === filters.apiKeyId)?.name ?? `#${filters.apiKeyId}`}`);
      if (filters.appId) chips.push(`应用：${apps.find((a) => String(a.id) === filters.appId)?.name ?? `#${filters.appId}`}`);
    }
    if (filters.statusCode) chips.push(`状态：${filters.statusCode}`);
    if (filters.requestPath) chips.push(`路径：${filters.requestPath}`);
    if (filters.userAgent) chips.push(`UA：${filters.userAgent}`);
    if (filters.appUserId) chips.push(`用户标识：${filters.appUserId}`);
    if (filters.featureId) chips.push(`功能：${filters.featureId}`);
    if (filters.hideArchived) chips.push('仅未归并');
    return chips;
  }, [filters, dateFrom, dateTo, groups, users, apiKeys, apps, isUserViewer]);

  useEffect(() => {
    getLogFilterOptions().then(setFilterOptions).catch(() => {});
    // 密钥登录只加载模型/服务商名单（对 user 角色开放的唯一选项接口），
    // 实体选项接口（应用/分组/用户/密钥）对其 403，直接不发。
    if (isUserViewer) return;
    // pageSize is generous so the searchable combobox covers the common case;
    // entities beyond this are simply not listed (admin can still filter from
    // the entity's own page). Users and API keys are loaded separately (scoped
    // by the selected group/user — see the dedicated effects below).
    listApps({ pageSize: 200 }).then((res) => setApps(res.data)).catch(() => {});
    listUserGroups().then(setGroups).catch(() => {});
  }, [isUserViewer]);

  // User options are scoped by the selected group: when a group is picked, only
  // its members are fetched so the combobox can't offer an out-of-group user
  // (and picking a group clears any prior user — see the Select's onValueChange
  // below). Runs on mount (no group → all users) and again on group change.
  useEffect(() => {
    if (isUserViewer) return;
    const groupId = filters.groupId ? Number(filters.groupId) : undefined;
    listUsers({ pageSize: 200, groupId })
      .then((res) => setUsers(res.data))
      .catch(() => setUsers([]));
  }, [filters.groupId, isUserViewer]);

  // API key options are scoped by the selected group/user: a user lists only
  // that user's keys, a group lists only that group's members' keys (user takes
  // precedence as the more specific filter). The backend's userId/groupId
  // filter excludes app/admin keys (no user_id) — they don't belong to any
  // user group. Switching group/user also clears any previously picked key
  // (handled in the Select/Combobox onChange handlers below).
  useEffect(() => {
    if (isUserViewer) return;
    const params: { pageSize: number; userId?: number; groupId?: number } = { pageSize: 200 };
    if (filters.userId) {
      params.userId = Number(filters.userId);
    } else if (filters.groupId) {
      params.groupId = Number(filters.groupId);
    }
    listApiKeys(params).then((res) => setApiKeys(res.data)).catch(() => setApiKeys([]));
  }, [filters.groupId, filters.userId, isUserViewer]);

  // Keep filters in sync when the URL query changes (e.g. jumping here from
  // /reports with a different ?userId or ?from/?to window). Resets to page 1
  // so the new filter shows results from the top.
  useEffect(() => {
    const userId = searchParams.get('userId') ?? '';
    const apiKeyId = searchParams.get('apiKeyId') ?? '';
    const appUserId = searchParams.get('appUserId') ?? '';
    const featureId = searchParams.get('featureId') ?? '';
    const model = searchParams.get('model') ?? '';
    const appId = searchParams.get('appId') ?? '';
    const provider = searchParams.get('provider') ?? '';
    setFilters((prev) =>
      prev.userId === userId && prev.apiKeyId === apiKeyId && prev.appUserId === appUserId && prev.featureId === featureId && prev.model === model && prev.appId === appId && prev.provider === provider
        ? prev
        : { ...prev, userId, apiKeyId, appUserId, featureId, model, appId, provider },
    );
    const from = searchParams.get('from');
    const to = searchParams.get('to');
    if (from) setDateFrom((prev) => (prev === from ? prev : from));
    if (to) setDateTo((prev) => (prev === to ? prev : to));
    setPage(1);
  }, [searchParams]);

  const load = useCallback(async () => {
    const params: { page: number; pageSize: number; model?: string; provider?: string; statusCode?: number; featureId?: string; appUserId?: string; userId?: number; apiKeyId?: number; appId?: number; groupId?: number; requestPath?: string; userAgent?: string; from?: string; to?: string; hideArchived?: boolean } = { page, pageSize: 50 };
    if (filters.model) params.model = filters.model;
    if (filters.provider) params.provider = filters.provider;
    if (filters.statusCode) params.statusCode = parseInt(filters.statusCode);
    if (filters.featureId) params.featureId = filters.featureId;
    if (filters.appUserId) params.appUserId = filters.appUserId;
    // 密钥登录：实体维度（用户/密钥/应用/分组）不外发——后端强制覆盖 userId，
    // 不发实体参数可免掉「URL 预设了别人的 id」的无效请求。
    if (!isUserViewer) {
      if (filters.userId) params.userId = parseInt(filters.userId);
      if (filters.apiKeyId) params.apiKeyId = parseInt(filters.apiKeyId);
      if (filters.appId) params.appId = parseInt(filters.appId);
      if (filters.groupId) params.groupId = parseInt(filters.groupId);
    }
    if (filters.requestPath) params.requestPath = filters.requestPath;
    if (filters.userAgent) params.userAgent = filters.userAgent;
    if (filters.hideArchived) params.hideArchived = true;
    if (dateFrom) params.from = dateFrom;
    if (dateTo) params.to = dateTo;
    const res = await listLogs(params);
    setLogs(res.data);
    setTotal(res.total);
  }, [page, filters, dateFrom, dateTo, isUserViewer]);

  useEffect(() => {
    load();
  }, [load]);

  const handleFilter = () => {
    setPage(1);
    load();
  };

  // Deep-link to /reports carrying the fields /reports reads from the URL —
  // the mirror of /reports's buildLogQuery. Entity filters travel both ways;
  // the date window travels as ?from/?to (datetime-local, parsed as CST by
  // both pages) so the report aggregates exactly the rows this list shows.
  // status/groupId/path/UA/hideArchived are NOT read by /reports's URL preset,
  // so omitting them matches what /reports would actually apply.
  const handleGoReport = () => {
    const p: Record<string, string> = {};
    if (filters.model) p.model = filters.model;
    if (filters.provider) p.provider = filters.provider;
    // 密钥登录不带实体字段（后端强制钉 userId，带了也会被覆盖）。
    if (!isUserViewer) {
      if (filters.userId) p.userId = filters.userId;
      if (filters.apiKeyId) p.apiKeyId = filters.apiKeyId;
      if (filters.appId) p.appId = filters.appId;
    }
    if (filters.appUserId) p.appUserId = filters.appUserId;
    if (filters.featureId) p.featureId = filters.featureId;
    if (dateFrom) p.from = dateFrom;
    if (dateTo) p.to = dateTo;
    const query = new URLSearchParams(p).toString();
    router.push(query ? `/reports?${query}` : '/reports');
  };

  const openDetail = async (log: RequestLog) => {
    setSelectedLog(log);
    setDetail(null);
    setDetailError(null);
    setSummary(null);
    setSummaryMeta(null);
    setDetailLoading(true);
    try {
      const data = await getLogDetail(log.requestId);
      setDetail(data);
      setSummary(data.aiSummary?.summary ?? null);
      setSummaryMeta(data.aiSummary?.meta ?? null);
    } catch (err) {
      // ApiError is an interface (thrown as a plain object), so duck-type it.
      const apiErr = err as { message?: string; status?: number };
      setDetail(null);
      setDetailError(
        apiErr?.status === 404 ? '该日志的完整详情不可用' : apiErr?.message ?? '无法加载该日志的详情',
      );
    } finally {
      setDetailLoading(false);
    }
  };

  // Jump from a merged (mid-session) row to its complete successor without
  // changing the parent list row the dialog is anchored to.
  const jumpToDetail = async (requestId: string) => {
    setDetail(null);
    setDetailError(null);
    setSummary(null);
    setSummaryMeta(null);
    setDetailLoading(true);
    try {
      let current = await getLogDetail(requestId);
      // Follow mergedInto to the chain tail (the complete record). Each
      // archived row points to its immediate successor; after multiple archive
      // runs the chain can be several hops long, so walk it to the end in one
      // go. Cap hops defensively against a (theoretically impossible) cycle.
      let hops = 0;
      while (current.mergedInto && hops < 50) {
        let next: RequestDetail | null = null;
        try {
          next = await getLogDetail(current.mergedInto);
        } catch {
          break; // 跳转目标详情不可用 — 停在当前最完整的记录
        }
        if (!next) break;  // dangling pointer — show the last good row
        current = next;
        hops++;
      }
      setDetail(current);
      setSummary(current.aiSummary?.summary ?? null);
      setSummaryMeta(current.aiSummary?.meta ?? null);
    } catch (err) {
      const apiErr = err as { message?: string; status?: number };
      setDetail(null);
      setDetailError(
        apiErr?.status === 404 ? '该日志的完整详情不可用' : apiErr?.message ?? '无法加载该日志的详情',
      );
    } finally {
      setDetailLoading(false);
    }
  };

  // Generate or regenerate the AI summary for the open request. force=true when
  // a summary already exists (the button reads "重新生成"), bypassing the cache.
  const handleGenerateSummary = async (force: boolean) => {
    if (!selectedLog) return;
    setSummaryLoading(true);
    try {
      const result = await generateLogSummary(selectedLog.requestId, force);
      setSummary(result.summary);
      setSummaryMeta(result.meta);
    } catch (e) {
      alert((e as ApiError).message);
    } finally {
      setSummaryLoading(false);
    }
  };

  const columns = [
    {
      key: 'requestId',
      header: '请求 ID',
      render: (log: RequestLog) => (
        <span className="font-mono text-xs">
          {log.requestId.length > 16 ? log.requestId.slice(0, 16) + '...' : log.requestId}
        </span>
      ),
    },
    { key: 'model', header: '模型', render: (log: RequestLog) => log.model || '-' },
    { key: 'provider', header: '服务商', render: (log: RequestLog) => log.provider || '-' },
    {
      key: 'requestPath',
      header: '请求路径',
      render: (log: RequestLog) =>
        log.requestPath ? (
          <span className="font-mono text-xs break-all">{log.requestPath}</span>
        ) : '-',
    },
    {
      key: 'userAgent',
      header: 'UA',
      className: 'max-w-[200px]',
      render: (log: RequestLog) =>
        log.userAgent ? (
          <span className="font-mono text-xs block truncate" title={log.userAgent}>
            {log.userAgent}
          </span>
        ) : '-',
    },
    {
      key: 'statusCode',
      header: '状态',
      render: (log: RequestLog) =>
        log.statusCode != null ? <StatusBadge status={String(log.statusCode)} /> : '-',
    },
    {
      key: 'latencyMs',
      header: '延迟',
      render: (log: RequestLog) => (log.latencyMs != null ? `${log.latencyMs}ms` : '-'),
    },
    {
      key: 'tokens',
      header: 'Token 数',
      render: (log: RequestLog) => {
        const total =
          (log.promptTokens ?? 0) +
          (log.completionTokens ?? 0) +
          (log.cacheReadTokens ?? 0) +
          (log.cacheCreationTokens ?? 0);
        return total > 0 ? total.toLocaleString() : '-';
      },
    },
    {
      key: 'cacheTokens',
      header: '缓存',
      render: (log: RequestLog) => {
        const cache = (log.cacheReadTokens ?? 0) + (log.cacheCreationTokens ?? 0);
        return cache > 0 ? (
          <span className="text-amber-600 font-medium">{cache.toLocaleString()}</span>
        ) : (
          '-'
        );
      },
    },
    {
      key: 'isStream',
      header: '类型',
      render: (log: RequestLog) => (log.isStream ? '流式' : '普通'),
    },
    {
      key: 'archived',
      header: '归档',
      render: (log: RequestLog) => (
        // data-merge-anchor wraps the badge on every row (invisible placeholder
        // when not archived) so the arrow trunk x is identical across source
        // and target rows — both anchor to the badge's right edge.
        <span data-merge-anchor className="inline-flex">
          <Badge variant="secondary" className={`text-xs ${log.archivedAt ? '' : 'invisible'}`}>
            已归并
          </Badge>
        </span>
      ),
    },
    {
      key: 'createdAt',
      header: '时间',
      render: (log: RequestLog) => formatDateTime(log.createdAt),
    },
  ];

  return (
    <div className="space-y-4">
        <div ref={filterSectionRef}>
          <LogsFilterForm
            filters={filters}
            onFiltersChange={setFilters}
            dateFrom={dateFrom}
            dateTo={dateTo}
            onDateFromChange={setDateFrom}
            onDateToChange={setDateTo}
            filterOptions={filterOptions}
            users={users}
            apiKeys={apiKeys}
            apps={apps}
            groups={groups}
            onFilter={handleFilter}
            onReport={handleGoReport}
            onHideArchivedChange={() => setPage(1)}
            hideEntityFilters={isUserViewer}
          />
        </div>
        {filterStuck && (
          // z-20：盖住表格滚动内容，同时低于移动端 sidebar 遮罩（z-30）/侧栏
          //（z-40）；表单内 Radix 弹层（z-50）仍在最上，下拉正常弹出。
          <div className="sticky top-0 z-20 rounded-lg border bg-background/95 p-2 shadow-md backdrop-blur">
            {stickyExpanded ? (
              <div>
                <div className="mb-2 flex items-center justify-between">
                  <span className="flex items-center gap-2 text-sm font-medium">
                    <Filter className="h-4 w-4 text-muted-foreground" />
                    过滤条件
                  </span>
                  <Button size="sm" variant="ghost" onClick={() => setStickyExpanded(false)}>
                    <ChevronUp className="h-4 w-4" />
                    收起
                  </Button>
                </div>
                <div className="max-h-[55vh] overflow-y-auto pr-1">
                  <LogsFilterForm
                    filters={filters}
                    onFiltersChange={setFilters}
                    dateFrom={dateFrom}
                    dateTo={dateTo}
                    onDateFromChange={setDateFrom}
                    onDateToChange={setDateTo}
                    filterOptions={filterOptions}
                    users={users}
                    apiKeys={apiKeys}
                    apps={apps}
                    groups={groups}
                    onFilter={() => {
                      // 应用后收起，让出视野直接看过滤结果。
                      handleFilter();
                      setStickyExpanded(false);
                    }}
                    onReport={handleGoReport}
                    onHideArchivedChange={() => setPage(1)}
                    hideEntityFilters={isUserViewer}
                  />
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <Filter className="h-4 w-4 shrink-0 text-muted-foreground" />
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                  {filterChips.length === 0 ? (
                    <span className="text-sm text-muted-foreground">未设置过滤条件</span>
                  ) : (
                    <>
                      {filterChips.slice(0, 5).map((chip) => (
                        <Badge key={chip} variant="secondary" className="max-w-[260px] truncate font-normal">
                          {chip}
                        </Badge>
                      ))}
                      {filterChips.length > 5 && (
                        <Badge variant="outline">+{filterChips.length - 5}</Badge>
                      )}
                    </>
                  )}
                </div>
                <Button size="sm" variant="outline" className="shrink-0" onClick={() => setStickyExpanded(true)}>
                  展开过滤器
                  <ChevronDown className="ml-1 h-4 w-4" />
                </Button>
              </div>
            )}
          </div>
        )}
        <MergeArrowsOverlay logs={logs}>
          <DataTable
            columns={columns}
            data={logs}
            page={page}
            pageSize={50}
            total={total}
            onPageChange={setPage}
            onRowClick={openDetail}
            keyExtractor={(log) => log.id}
            compact
          />
        </MergeArrowsOverlay>

        <Dialog open={!!selectedLog} onOpenChange={(open) => { if (!open) { setSelectedLog(null); setImagePreviewIndex(null); } }}>
          <DialogContent className="max-w-2xl max-h-[85vh] flex flex-col">
            <DialogHeader>
              <DialogTitle>请求详情</DialogTitle>
              <DialogDescription>请求日志详情</DialogDescription>
            </DialogHeader>
            {detailLoading ? (
              <div className="flex justify-center py-8">
                <Loader2 className="h-6 w-6 animate-spin" />
              </div>
            ) : detail ? (
              <div className="space-y-4 overflow-y-auto flex-1 min-h-0">
                {detail.mergedInto && (
                  <div className="rounded border border-yellow-300 bg-yellow-50 p-3 text-sm text-yellow-800 flex items-center justify-between gap-3">
                    <span>
                      本请求为会话中间步骤，完整记录见{' '}
                      <span className="font-mono">{detail.mergedInto.slice(0, 8)}...</span>
                    </span>
                    <Button variant="outline" onClick={() => jumpToDetail(detail.mergedInto!)}>
                      查看完整记录
                    </Button>
                  </div>
                )}
                <div className="grid grid-cols-2 gap-4">
                  <div><span className="font-medium">请求 ID：</span> {detail.requestId}</div>
                  <div><span className="font-medium">请求方法：</span> {detail.requestMethod}</div>
                  <div><span className="font-medium">路径：</span> {detail.requestPath}</div>
                  <div><span className="font-medium">状态：</span> {detail.responseStatus}</div>
                  <div><span className="font-medium">延迟：</span> {detail.latencyMs}ms</div>
                  <div><span className="font-medium">客户端 IP：</span> {detail.clientIp}</div>
                  <div className="col-span-2 flex flex-wrap gap-x-6 gap-y-1">
                    <span><span className="font-medium">功能标识：</span> {selectedLog?.featureId || '-'}</span>
                    <span><span className="font-medium">用户标识：</span> {selectedLog?.appUserId || '-'}</span>
                    <span>
                      <span className="font-medium">API 密钥：</span>{' '}
                      {selectedLog
                        ? apiKeys.find((k) => k.id === selectedLog.apiKeyId)?.name ?? `密钥 #${selectedLog.apiKeyId}`
                        : '-'}
                    </span>
                  </div>
                </div>
                {detail.requestBody != null && (
                  <div className="rounded border p-4 space-y-2">
                    <div className="flex items-center justify-between">
                      <h4 className="font-medium">AI 小结</h4>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => handleGenerateSummary(!!summary)}
                        disabled={summaryLoading}
                      >
                        {summaryLoading && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
                        {summary ? '重新生成' : '生成小结'}
                      </Button>
                    </div>
                    {summary ? (
                      <>
                        <div className="text-sm whitespace-pre-wrap">{summary}</div>
                        {summaryMeta && (
                          <div className="text-xs text-muted-foreground flex flex-wrap gap-x-3 gap-y-1">
                            <span>模型：{summaryMeta.model}</span>
                            <span>
                              Token：{(summaryMeta.promptTokens + summaryMeta.completionTokens).toLocaleString()}
                            </span>
                            {summaryMeta.sharded && <span>分片：{summaryMeta.shardCount} 片</span>}
                            <span>{formatDateTime(summaryMeta.generatedAt)}</span>
                          </div>
                        )}
                      </>
                    ) : (
                      <div className="text-sm text-muted-foreground">
                        点击「生成小结」用大模型分析这条请求在做什么。小结按需生成并缓存 30 天，重复打开不会重复消耗 token。
                      </div>
                    )}
                  </div>
                )}
                <div>
                  <h4 className="font-medium mb-2">请求内容</h4>
                  <pre className="rounded bg-muted p-4 max-h-60 overflow-auto text-xs break-all">
                    {JSON.stringify(redactForDisplay(detail.requestBody), null, 2)}
                  </pre>
                </div>
                <div>
                  <h4 className="font-medium mb-2">
                    响应内容
                    {!detail.responseBody && detail.streamChunks && (
                      <span className="ml-2 text-xs font-normal text-muted-foreground">
                        （流式 chunks，{detail.streamChunkCount ?? 0} 段）
                      </span>
                    )}
                  </h4>
                  {/* images 响应：先渲染缩略图网格（点击页内放大），
                      JSON 文本里的 b64_json 已被 redactForDisplay 替换为占位，
                      避免几 MB base64 塞进 <pre break-all> 冻结页面 */}
                  {imageSrcs.length > 0 && (
                    <div className="mb-2 flex flex-wrap gap-2">
                      {imageSrcs.map((src, i) => (
                        <button
                          key={i}
                          type="button"
                          onClick={() => setImagePreviewIndex(i)}
                          title="点击放大查看"
                          className="block cursor-zoom-in rounded border bg-muted p-1 transition-shadow hover:shadow-md focus:outline-none focus:ring-2 focus:ring-ring"
                        >
                          <img src={src} alt={`生成图片 ${i + 1}`} className="max-h-40 max-w-full object-contain" />
                        </button>
                      ))}
                    </div>
                  )}
                  <pre className="rounded bg-muted p-4 max-h-60 overflow-auto text-xs break-all">
                    {detail.responseBody
                      ? JSON.stringify(redactForDisplay(detail.responseBody), null, 2)
                      : typeof detail.streamChunks === 'string'
                        ? (redactForDisplay(detail.streamChunks) as string)
                        : 'null'}
                  </pre>
                </div>
                <div>
                  <h4 className="font-medium mb-2">请求头</h4>
                  <pre className="rounded bg-muted p-4 max-h-60 overflow-auto text-xs break-all">
                    {detail.requestHeaders && Object.keys(detail.requestHeaders).length > 0
                      ? JSON.stringify(detail.requestHeaders, null, 2)
                      : '无'}
                  </pre>
                </div>
                <div>
                  <h4 className="font-medium mb-2">响应头</h4>
                  <pre className="rounded bg-muted p-4 max-h-60 overflow-auto text-xs break-all">
                    {detail.responseHeaders && Object.keys(detail.responseHeaders).length > 0
                      ? JSON.stringify(detail.responseHeaders, null, 2)
                      : '无'}
                  </pre>
                </div>
                {selectedLog?.errorMessage && (
                  <div className="rounded border border-destructive p-4 text-destructive">
                    {selectedLog.errorMessage}
                  </div>
                )}
              </div>
            ) : detailError ? (
              <div className="space-y-4 overflow-y-auto flex-1 min-h-0">
                <div className="rounded border border-yellow-300 bg-yellow-50 p-3 text-sm text-yellow-800">
                  <div className="font-medium mb-1">{detailError}</div>
                  <div className="text-xs leading-relaxed">
                    专用密钥（dedicated）日志的请求/响应大字段可能因请求体过大在写入时失败，或已超过详情保留期被清理。下方为列表行保留的概要信息。
                  </div>
                </div>
                {selectedLog && (
                  <div className="grid grid-cols-2 gap-4 text-sm">
                    <div className="col-span-2"><span className="font-medium">请求 ID：</span> <span className="font-mono text-xs break-all">{selectedLog.requestId}</span></div>
                    <div><span className="font-medium">模型：</span> {selectedLog.model ?? '-'}</div>
                    <div><span className="font-medium">服务商：</span> {selectedLog.provider ?? '-'}</div>
                    <div><span className="font-medium">状态码：</span> {selectedLog.statusCode ?? '-'}</div>
                    <div><span className="font-medium">延迟：</span> {selectedLog.latencyMs != null ? `${selectedLog.latencyMs}ms` : '-'}</div>
                    <div><span className="font-medium">流式：</span> {selectedLog.isStream ? '是' : '否'}</div>
                    <div><span className="font-medium">输入 Token：</span> {selectedLog.promptTokens ?? '-'}</div>
                    <div><span className="font-medium">输出 Token：</span> {selectedLog.completionTokens ?? '-'}</div>
                    {(selectedLog.cacheReadTokens != null || selectedLog.cacheCreationTokens != null) && (
                      <div><span className="font-medium">缓存读取 Token：</span> {selectedLog.cacheReadTokens ?? 0}</div>
                    )}
                    <div className="col-span-2"><span className="font-medium">创建时间：</span> {formatDateTime(selectedLog.createdAt)}</div>
                    <div className="col-span-2 flex flex-wrap gap-x-6 gap-y-1">
                      <span><span className="font-medium">功能标识：</span> {selectedLog.featureId || '-'}</span>
                      <span><span className="font-medium">用户标识：</span> {selectedLog.appUserId || '-'}</span>
                      <span>
                        <span className="font-medium">API 密钥：</span>{' '}
                        {apiKeys.find((k) => k.id === selectedLog.apiKeyId)?.name ?? `密钥 #${selectedLog.apiKeyId}`}
                      </span>
                    </div>
                  </div>
                )}
                {selectedLog?.errorMessage && (
                  <div className="rounded border border-destructive p-4 text-destructive">
                    {selectedLog.errorMessage}
                  </div>
                )}
              </div>
            ) : null}
          </DialogContent>
        </Dialog>

        {/* 图片页内放大预览（与详情 Dialog 平级，避免嵌套焦点管理）。
            透明背景贴黑色遮罩，DialogContent 内置的右上角 X 用任意变体染白。
            多图时支持左右切换（按钮 + 键盘方向键），并保留新标签页打开兜底。 */}
        <Dialog
          open={imagePreviewIndex !== null && imagePreviewIndex < imageSrcs.length}
          onOpenChange={(open) => !open && setImagePreviewIndex(null)}
        >
          <DialogContent
            className="w-fit max-w-[92vw] gap-2 border-0 bg-transparent p-2 shadow-none [&>button]:text-white [&>button]:opacity-80 [&>button]:hover:opacity-100"
            onKeyDown={(e) => {
              if (imagePreviewIndex === null) return;
              if (e.key === 'ArrowLeft' && imagePreviewIndex > 0) setImagePreviewIndex(imagePreviewIndex - 1);
              if (e.key === 'ArrowRight' && imagePreviewIndex < imageSrcs.length - 1) setImagePreviewIndex(imagePreviewIndex + 1);
            }}
          >
            <DialogTitle className="sr-only">图片预览</DialogTitle>
            <DialogDescription className="sr-only">生成图片放大预览</DialogDescription>
            <div className="flex items-center gap-2">
              {imagePreviewIndex !== null && imagePreviewIndex > 0 && (
                <Button
                  variant="ghost"
                  size="icon"
                  className="shrink-0 rounded-full text-white hover:bg-black/50 hover:text-white"
                  onClick={() => setImagePreviewIndex((imagePreviewIndex ?? 0) - 1)}
                >
                  <ChevronLeft className="h-6 w-6" />
                </Button>
              )}
              {imagePreviewIndex !== null && (
                <img
                  src={imageSrcs[imagePreviewIndex]}
                  alt={`生成图片 ${imagePreviewIndex + 1}`}
                  className="max-h-[80vh] max-w-[86vw] rounded object-contain"
                />
              )}
              {imagePreviewIndex !== null && imagePreviewIndex < imageSrcs.length - 1 && (
                <Button
                  variant="ghost"
                  size="icon"
                  className="shrink-0 rounded-full text-white hover:bg-black/50 hover:text-white"
                  onClick={() => setImagePreviewIndex((imagePreviewIndex ?? 0) + 1)}
                >
                  <ChevronRight className="h-6 w-6" />
                </Button>
              )}
            </div>
            <div className="text-center text-xs text-white/80">
              {imagePreviewIndex !== null && imageSrcs.length > 1 && (
                <span className="mr-3">第 {imagePreviewIndex + 1} / {imageSrcs.length} 张（方向键切换）</span>
              )}
              {imagePreviewIndex !== null && (
                <a href={imageSrcs[imagePreviewIndex]} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-white">
                  在新标签页打开原图
                </a>
              )}
            </div>
          </DialogContent>
        </Dialog>
      </div>
  );
}

export default function LogsPage() {
  return (
    <AppLayout>
      <Suspense
        fallback={
          <div className="flex items-center justify-center py-8">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        }
      >
        <LogsPageContent />
      </Suspense>
    </AppLayout>
  );
}
