import type { Context } from 'hono';

/**
 * 过滤参数统一读取源（2026-12，WAF 友好查询）：
 * GET 时读 query string；POST 时读 JSON body（字段名与 query 完全同名）。
 * 查询类端点（usage / reports / logs 列表）两种方法共用同一套解析逻辑——
 * 经企业 WAF 的外部系统推荐 POST payload（URL query 中的搜索串/路径/正则
 * 等复杂值易被 WAF 规则误杀），管理后台前端继续用 GET。
 *
 * body 标量值统一 String() 归一（JSON number/boolean → 字符串），让下游
 * Number()/=== 'true' 的 query 解析逻辑原样复用；数组/对象视为未传。
 */
export interface FilterSource {
  get(name: string): string | undefined;
  /** 数组参数：POST body 的 JSON 数组（逐项 String() 归一）；GET 用重复参数
   *  （?ids=a&ids=b）。非数组值视为未传。 */
  getArray(name: string): string[] | undefined;
}

/**
 * 返回 null 表示 POST 但 body 不是合法 JSON 对象——调用方应 400（而非按
 * 「无过滤」处理：空过滤=全表扫描，静默吞掉畸形 body 会放大查询面）。
 */
export async function readFilterSource(c: Context): Promise<FilterSource | null> {
  if (c.req.method !== 'POST') {
    // 显式包装：HonoRequest.query 的重载签名（无参返回全量 map）不能直接
    // bind 成 FilterSource 的 get。
    return {
      get: (name: string) => c.req.query(name),
      getArray: (name: string) => {
        const values = c.req.queries(name);
        return values === undefined || values.length === 0 ? undefined : values;
      },
    };
  }
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return null;
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return null;
  }
  const record = body as Record<string, unknown>;
  return {
    get(name: string): string | undefined {
      const v = record[name];
      if (v === undefined || v === null || typeof v === 'object') return undefined;
      return String(v);
    },
    getArray(name: string): string[] | undefined {
      const v = record[name];
      if (!Array.isArray(v)) return undefined;
      return v.map((item) => String(item));
    },
  };
}
