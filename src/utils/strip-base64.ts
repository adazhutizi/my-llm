// ─── 落库前剥离内联 base64 二进制 ───────────────────────────────────────────
//
// 背景:带 vision 的 agentic 会话(CC 类客户端)每轮把全部历史原样重发,内联
// 图片以 base64 存在 request_body 里,多轮累积后单行可达几十 MB(生产实测
// 54 张图 = 49MB)。base64 在日志里不可读、AI 小结不需要像素、归档扫描会
// 整页拉堆——落库前统一替换为占位符(保留 mime + 解码字节数)。
//
// ⚠️ 只作用于"落库副本",绝不能改共享缓存对象:requestLogMiddleware 的 body
// 缓存还被 passthrough 透传(转发上游必须携带原图)、quotaCheck、modelPolicy
// 消费,原地剥离 = 上游丢图。因此实现走 stringify→replace→parse 产生新对象,
// 入参保持不动(测试钉死)。
//
// 覆盖两种内联形态(缺一不可,客户端协议决定):
//  1. data URL(CC image_url.url / Responses input_image):"data:image/png;base64,…"
//  2. 裸 base64(Anthropic source.data / OpenAI input_audio.data):
//     "data":"iVBORw0…"——字段名恰好是 data,靠 ≥1024 长度的 base64 字母表
//     启发式判定,短值(小 icon/普通字符串)不碰,宁漏勿误伤。
//
// 快速路径:序列化后不含 'base64' 子串直接返回原引用(普通 JSON 请求零开销,
// 不 stringify→parse 往返)。任何失败(stringify/parse)fail-open 返回原值
// ——剥离故障不能丢日志。
//
// 归并兼容:同会话两轮里同一张图 base64 相同→占位符相同,planArchive 的
// 前缀指纹判定不受影响;跨版本时刻(旧行未剥/新行已剥)最多一次归并不命中,
// 无损害。log-summary 读到的是剥离后 body,分片数大幅下降。

/** 裸 base64 判定的最小长度(字符数)。真实图片/音频 base64 至少数百字符;
 * 阈值挡住偶发与 "data" 同名且值恰为 base64 字母表的普通短字符串。 */
export const RAW_BASE64_MIN_LEN = 1024;

// data:<mime>[;params];base64,<payload> —— 整条 JSON 字符串值。
// base64 字母表 [A-Za-z0-9+/=] 在 JSON 字符串里无需转义,正则安全。
// 中间参数 = 非分号非引号非反斜杠的普通字符 + 转义序列(\\.)——视频 data URL 常带
// codecs 声明(;codecs=\"avc1.42E01E,mp4a.40.2\",含点/逗号/引号,2026-12 补:窄字符类
// [a-zA-Z0-9=+-] 会让整条漏剥)。**裸引号必须是参数段终点**:JSON 字符串边界,放任吞越
// (如 [^;]+)会让单次贪婪匹配横跨相邻两条 url 之间的整个 JSON 结构,替换后静默丢字段。
// ";base64," 尾锚保证参数段不吞 payload。
const DATA_URL_PARAM = '((?:;(?:[^;"\\\\]|\\\\.)+)*)';
const DATA_URL_RE = new RegExp(
  `"data:([a-zA-Z0-9.+-]+\\/[a-zA-Z0-9.+-]+)${DATA_URL_PARAM};base64,([A-Za-z0-9+/=]+)"`,
  'g',
);

// "data":"<payload>" —— Anthropic source.data / OpenAI input_audio.data。
// JSON.stringify 输出无空格,\s* 仅防御手工构造的字符串。
const RAW_DATA_RE = new RegExp(
  `"data"\\s*:\\s*"([A-Za-z0-9+/=]{${RAW_BASE64_MIN_LEN},})"`,
  'g',
);

const decodedBytes = (b64Len: number) => Math.floor((b64Len * 3) / 4);

/**
 * 返回剥离内联 base64 后的新值;无 base64 或任何失败时原样返回(可能是同一
 * 引用)。纯函数,不修改入参。
 */
export function stripInlineBase64(value: unknown): unknown {
  if (value == null || typeof value !== 'object') return value;

  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return value;
  }
  // 快速路径:绝大多数请求体既无 data URL 也无 "data" 字段,两个字面量子串
  // 扫描后原引用直返(裸 base64 的 body 里可以没有 'base64' 字样,判据必须
  // 同时覆盖两种形态,否则纯 Anthropic 裸形态会整 body 漏剥)。
  if (!serialized.includes('base64') && !serialized.includes('"data":"')) {
    return value;
  }

  const stripped = serialized
    .replace(
      DATA_URL_RE,
      (_m, mime: string, params: string, b64: string) =>
        `"data:${mime}${params};base64,<omitted ${decodedBytes(b64.length)}B>"`,
    )
    .replace(RAW_DATA_RE, (_m, b64: string) => `"data":"<omitted ${decodedBytes(b64.length)}B base64>"`);

  if (stripped === serialized) return value;

  try {
    return JSON.parse(stripped);
  } catch {
    // 理论上不可达(replace 只动字符串值内部);防御性 fail-open。
    return value;
  }
}
