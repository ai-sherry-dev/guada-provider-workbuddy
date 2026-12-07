/**
 * 上游错误分类
 *
 * 判定顺序严格对齐 workbuddy2api 的 upstream.Classify —— 那个顺序每一条都有
 * 踩坑依据，不能凭直觉重排。核心原则：**从最具体的语义到最宽泛的状态码**。
 *
 * 为什么顺序重要（几个真实踩过的坑）：
 *   - 11102（模型不存在）必须在最前：否则会落进通用 4xx，坏号留在池里反复被选中
 *   - 402 是真正的余额耗尽，最不可自愈，先判
 *   - sessionDead / accountFault 必须早于 429：14017 常带 429 状态码，若先判 429
 *     会误归类为"限流可自愈"，但这个账号永远等不来恢复
 *   - 429 必须早于余额关键词：429 body 常含 "quota exceeded"，先判关键词会把
 *     限流误判成余额耗尽，白扔账号 12 小时
 */
'use strict';

const ErrKind = {
  None: 'none',
  HardCredit: 'hard_credit', // 402 / 14018：积分耗尽，冷却到次日 04:00
  SoftRate: 'soft_rate', // 429 / 6004：限流，短冷却可自愈
  SessionDead: 'session_dead', // 12153：登录态失效，需重新登录
  AccountFault: 'account_fault', // 11140 / 14017：账号级故障
  ModelBlocked: 'model_blocked', // 11102：该账号无此模型
  PromptTooLong: 'prompt_too_long', // 11115：上下文超限（请求问题，不罚号）
  NotFound: 'not_found', // 404
  Server: 'server', // 5xx
  WafBlock: 'waf_block', // 403 无业务信封（WAF 拦截页）
  ImageInvalid: 'image_invalid', // 400 + 图片格式错误
  ContentBlocked: 'content_blocked', // 400 + 内容审核
  BadParams: 'bad_params', // 400 + body 解析失败
  Client: 'client', // 其他 4xx
  Transport: 'transport', // 网络层错误（非 HTTP 响应）
};

/* ---------------------------- 关键词表 ---------------------------- */

/** 限流文案（大小写不敏感子串） */
const SOFT_RATE_MARKERS = [
  'rate limit',
  'rate-limiting',
  'rate-limited',
  'too many requests',
  'too many',
  'usage limit',
  '请求过于频繁',
  '限流',
];

/** 登录态失效（精确匹配，避免误伤） */
const SESSION_DEAD_MARKERS = ['Offline user session not found', '12153'];

/** 账号级故障（大小写不敏感） */
const ACCOUNT_FAULT_MARKERS = [
  'request illegal',
  'trial not activated',
  'trial version is not yet activated',
];

/** 余额关键词（非 429 时使用） */
const HARD_CREDIT_MARKERS = [
  'insufficient credit',
  'insufficient balance',
  'credit exhausted',
  'credits exhausted',
  'quota exceeded',
  'balance not enough',
  '积分不足',
  '余额不足',
  '额度不足',
  '积分已用完',
];

/** 内容审核 */
const CONTENT_BLOCKED_MARKERS = [
  'blocked by security policy',
  'unapproved channel',
  'illegal api invocation',
];

/** body 解析失败 */
const BAD_PARAMS_MARKERS = ['Unmarshal chat params failed', '"code":11101'];

/** 图片数据无效 */
const IMAGE_INVALID_MARKERS = [
  'invalid image_url content',
  'invalid_image_data',
  'replace the image',
];

/** prompt 超限 */
const PROMPT_TOO_LONG_MARKERS = ['"code":11115', '"code":"11115"', 'prompt is too long'];

const MODEL_BLOCK_CODE = '11102';
const MODEL_BLOCK_MSG = 'service info not found';
const MODEL_RATE_CODE = '6004';
const HARD_CREDIT_CODE = '14018';

/* ---------------------------- 辅助判定 ---------------------------- */

function hasCode(body, code) {
  // 容忍 JSON 空白：`"code":11102` / `"code": 11102` / `"code":"11102"`
  return new RegExp(`"code"\\s*:\\s*"?${code}"?`).test(body);
}

function hasAny(body, lower, markers) {
  for (const m of markers) {
    if (body.includes(m) || lower.includes(m.toLowerCase())) return true;
  }
  return false;
}

/** 11102：只认 400/404（429+11102 属限流语义） */
function isModelBlocked(status, body, lower) {
  if (status !== 400 && status !== 404) return false;
  if (hasCode(body, MODEL_BLOCK_CODE)) return true;
  return lower.includes(MODEL_BLOCK_MSG);
}

/** WAF 拦截：403 且没有业务信封（HTML 页面 / 空体 / 纯文本） */
function isWafBlocked(status, body) {
  if (status !== 403) return false;
  const t = body.trim();
  if (!t) return true;
  if (t.startsWith('<')) return true; // HTML 拦截页
  // 有业务信封（含 code 字段）说明是应用层拒绝，不是 WAF
  return !/"code"\s*:/.test(t);
}

/** 6004：模型级限流 */
function isModelRateLimit(body) {
  return hasCode(body, MODEL_RATE_CODE);
}

/* ---------------------------- 分类主函数 ---------------------------- */

/**
 * @param {number} status  HTTP 状态码
 * @param {string} body    响应体原文
 * @returns {string} ErrKind
 */
function classify(status, body) {
  const text = String(body || '');
  const lower = text.toLowerCase();

  // 0. 11102 模型不存在（最具体）
  if (isModelBlocked(status, text, lower)) return ErrKind.ModelBlocked;

  // 1. 402 余额耗尽（最不可自愈）
  if (status === 402) return ErrKind.HardCredit;

  // 2. 登录态失效 / 账号故障 —— 必须早于 429
  if (hasAny(text, lower, SESSION_DEAD_MARKERS)) return ErrKind.SessionDead;
  if (hasAny(text, lower, ACCOUNT_FAULT_MARKERS)) return ErrKind.AccountFault;

  // 3. 429 + 14018 明确积分耗尽
  if (status === 429 && hasCode(text, HARD_CREDIT_CODE)) return ErrKind.HardCredit;

  // 4. 429 状态码兜底（早于余额关键词：429 body 常含 quota 措辞）
  if (status === 429) return ErrKind.SoftRate;

  // 5. 非 429 的余额关键词
  if (hasAny(text, lower, HARD_CREDIT_MARKERS)) return ErrKind.HardCredit;

  // 6. 非 429 的限流文案
  if (hasAny(text, lower, SOFT_RATE_MARKERS)) return ErrKind.SoftRate;

  // 7. 11115 prompt 超限（只在请求级 4xx 判）
  if (
    (status === 400 || status === 404 || status === 413) &&
    hasAny(text, lower, PROMPT_TOO_LONG_MARKERS)
  ) {
    return ErrKind.PromptTooLong;
  }

  // 8. 404 / 5xx
  if (status === 404) return ErrKind.NotFound;
  if (status >= 500) return ErrKind.Server;

  // 9. WAF 403（早于通用 4xx）
  if (isWafBlocked(status, text)) return ErrKind.WafBlock;

  // 10. 图片 / 内容 / 参数
  if (status === 400) {
    if (hasAny(text, lower, IMAGE_INVALID_MARKERS) || hasCode(text, '11135')) {
      return ErrKind.ImageInvalid;
    }
    if (hasAny(text, lower, CONTENT_BLOCKED_MARKERS)) return ErrKind.ContentBlocked;
    if (hasAny(text, lower, BAD_PARAMS_MARKERS)) return ErrKind.BadParams;
  }

  // 11. 其他 4xx
  if (status >= 400) return ErrKind.Client;

  return ErrKind.None;
}

/* ---------------------------- 限流重置时间 ---------------------------- */

const CN_RESET_RE = /将在 (.+?) 重置/;
const EN_RESET_RE = /reset at (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/i;

/**
 * 从限流响应体里解析「将在 … 重置」的墙钟时刻（上游文案固定 UTC+8）。
 *
 * @returns {number|null} unix 毫秒；解析失败返回 null（调用方退回指数退避）
 */
function parseRateReset(body) {
  const text = String(body || '');
  let m = CN_RESET_RE.exec(text);
  if (!m) m = EN_RESET_RE.exec(text);
  if (!m) return null;

  const raw = m[1].trim().replace(/\s*UTC\+8$/, '');
  // 按 UTC+8 解释：手动拼成 ISO 再解析
  const iso = raw.replace(' ', 'T') + '+08:00';
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? ts : null;
}

/**
 * 解析 Retry-After 头。
 * @returns {number|null} unix 毫秒
 */
function parseRetryAfter(headers) {
  if (!headers || typeof headers.get !== 'function') return null;
  const v = headers.get('retry-after');
  if (!v) return null;
  const n = Number(v);
  if (Number.isFinite(n)) return Date.now() + n * 1000;
  const ts = Date.parse(v);
  return Number.isFinite(ts) ? ts : null;
}

module.exports = {
  ErrKind,
  classify,
  parseRateReset,
  parseRetryAfter,
  isModelRateLimit,
  isWafBlocked,
  isModelBlocked,
  hasCode,
};
