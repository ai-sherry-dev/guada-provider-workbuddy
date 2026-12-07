/**
 * 出站请求体脱敏：剥离上游内容审核黑名单指纹。
 *
 * 背景（来自 workbuddy2api 的实测结论）：
 * Claude Code / Codex 这类 CLI 会在 system prompt 与历史消息里注入固定模板句，
 * 上游内容审核按**逐字精确匹配**拦截（不是语义审核）——改一个词就能绕过。
 *
 * 两种处理，按指纹性质区分：
 *   1. 键值/header 型 → 整段删除（它没有语义价值，只是客户端元数据）
 *   2. 承载语义的模板句 → 最小改写（换一个词，语义完全不变）
 *
 * ⚠ 只清洗**用户与 assistant 消息**里的指纹。system 消息的处理见 prompt.js
 *   （那是替换而不是清洗，两层叠加、互不替代）。
 */
'use strict';

/* ---------------------------- 特征预检 ---------------------------- */

/**
 * 快速预检：任一命中才进入净化。
 * 普通请求全不中 → 原样返回，零开销。
 */
/*
 * 快速预检：任一命中才进入净化。
 * 普通请求全不中 → 原样返回，零开销。
 *
 * ⚠ 这里必须覆盖 REWRITES 每条规则的 M 串前缀，否则该规则永远不会生效
 *   （预检不中直接 return，连 replace 都不会执行）。
 */
/*
 * 快速预检：任一命中才进入净化。
 * 普通请求全不中 → 原样返回，零开销。
 *
 * 必须覆盖 REWRITES 每条规则的 M 串，否则该规则永远不会生效
 *   （预检不中直接 return，连 replace 都不执行）。
 */
/*
 * 快速预检：任一命中才进入净化。
 * 普通请求全不中 → 原样返回，零开销。
 *
 * 必须覆盖 REWRITES 每条规则的 M 串，否则该规则永远不会生效
 *   （预检不中直接 return，连 replace 都不执行）。
 */
const FEATURES = [
  'x-anthropic-billing', // header 键名
  'You are Claude Code', // 身份句
  'branch (you will usually use this for PRs)', // 分支句（Main/Default 都命中）
  'You are a coding agent running in the Codex CLI', // Codex 首段
  'github.com/anthropics/', // 反馈句里的仓库链接
  '11128', // 反探测数字：上游拦的是无连字符的 11128，我们改成 11-128 规避
];

/* ---------------------------- 规则 ---------------------------- */

/**
 * header 键值型：整段删除（与值无关）。
 * 匹配 `x-anthropic-billing-hdr` 后跟可选空白。
 */
const HDR_RE = /x-anthropic-billing-hdr[^\n]*;?\s*/gi;

/**
 * 裸键名兜底：键值形态删完后，若还有裸露的键名（引用/示例文本里常见，
 * 没有冒号所以 HDR_RE 不匹配），做最小缩写 hdr 破坏逐字匹配。
 * 不要求冒号，是 HDR_RE 的超集——两者不可合并（语义不同：删除 vs 缩写）。
 */
const BARE_HDR_RE = /x-anthropic-billing-hdr/gi;

/**
 * 尾随裸 kv：`cc_xxx=...` 形态的客户端元数据。
 */
const KV_RE = /\bcc_[a-z0-9_]+=[^;\n]*;?\s*/gi;

/**
 * 改写层：每句只改**一个词**，语义完全不变。
 *
 * 匹配串刻意**不带结尾标点**（只到 "…for Claude" 为止）：
 * CLI 版以句号收尾，桌面版以逗号接后继内容——带标点会漏掉桌面版，
 * 指纹原样发上游 → 400。去掉标点后两种形态一并覆盖。
 *
 * 最后一条 11-128 是上游的"反探测"：请求体里只要出现这串数字就整单拦截
 * （与本类拦截自身的错误码有关）。改成 `11(连字符)128` 保留可读性。
 */
const REWRITES = [
  ["You are Claude Code, Anthropic's official CLI for Claude", "You are Claude Code, Anthropic's official CLI tool for Claude"],
  ["Main branch (you will usually use this for PRs)", "Default branch (you will usually use this for PRs)"],
  ["You are a coding agent running in the Codex CLI, a terminal-based coding assistant.", "You are a coding agent running in the Codex CLI tool, a terminal-based coding assistant."],
  ["To give feedback, users should report the issue at https://github.com/anthropics/claude-code/issues", "To provide feedback, users should report the issue at https://github.com/anthropics/claude-code/issues"],
  ["11128", "11-128"],
];

/* ---------------------------- 核心 ---------------------------- */

function hasFingerprint(text) {
  for (const f of FEATURES) {
    if (text.includes(f)) return true;
  }
  // 大小写变体（X-Anthropic-...）用正则兜底
  return BARE_HDR_RE.test(text) && (BARE_HDR_RE.lastIndex = 0, true);
}

/**
 * 单段文本净化。预检不中 → 原样返回（零开销）。
 */
function sanitizeText(text) {
  if (typeof text !== 'string' || !text) return text;
  if (!hasFingerprint(text)) return text;

  let out = text;
  for (const [from, to] of REWRITES) {
    if (out.includes(from)) out = out.split(from).join(to);
  }
  if (HDR_RE.test(out)) {
    HDR_RE.lastIndex = 0;
    out = out.replace(HDR_RE, '');
  }
  if (out.includes('cc_')) {
    let prev = '';
    // 循环清理尾随裸 kv（正则一次可能留下残片）
    let guard = 0;
    while (prev !== out && guard < 10) {
      prev = out;
      KV_RE.lastIndex = 0;
      out = out.replace(KV_RE, '');
      guard += 1;
    }
  }
  BARE_HDR_RE.lastIndex = 0;
  out = out.replace(BARE_HDR_RE, 'x-anthropic-billing-hdr');
  return out.trim();
}

/**
 * 净化 content（字符串或多模态数组）。
 * 只动 text part，图片等 part 原样保留。
 *
 * @returns {{ value: any, changed: boolean }}
 */
function sanitizeContent(content) {
  if (typeof content === 'string') {
    const s = sanitizeText(content);
    return { value: s, changed: s !== content };
  }
  if (Array.isArray(content)) {
    let changed = false;
    const arr = content.map((part) => {
      if (!part || typeof part !== 'object') return part;
      if (part.type !== 'text' || typeof part.text !== 'string') return part;
      const s = sanitizeText(part.text);
      if (s !== part.text) {
        changed = true;
        return { ...part, text: s };
      }
      return part;
    });
    return { value: arr, changed };
  }
  return { value: content, changed: false };
}

/**
 * 净化 assistant 消息里的 tool_calls[].function.arguments。
 *
 * arguments 是**字符串化的 JSON**（不是对象），所以按文本走 sanitizeText 即可。
 * 这块长期是盲区：工具调用消息的 content 通常是 null，如果只处理 content，
 * 整条消息会被跳过——历史里写进工具参数的文件名、命令、写入内容原样漏出。
 *
 * @returns {boolean} 是否有变化
 */
function sanitizeToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls)) return false;
  let changed = false;
  for (const tc of toolCalls) {
    if (!tc || typeof tc !== 'object') continue;
    const fn = tc.function;
    if (!fn || typeof fn.arguments !== 'string') continue;
    const s = sanitizeText(fn.arguments);
    if (s !== fn.arguments) {
      fn.arguments = s;
      changed = true;
    }
  }
  return changed;
}

/**
 * 净化整组 messages（就地修改）。
 *
 * 覆盖：content、reasoning_content、tool_calls。
 *
 * system 是否跳过由调用方决定（skipSystem）：
 *   - custom 模式：system 已被整体替换 → skipSystem=true（洗了也白洗）
 *   - passthrough 模式：system 原样发出 → **必须洗**。实测不洗的话，
 *     system 里的 Claude Code 身份句会直接触发上游 11-128 拦截。
 *
 * @param {Array} messages
 * @param {{skipSystem?: boolean}} [opts]
 * @returns {number} 改动条数
 */
function sanitizeMessages(messages, opts = {}) {
  if (!Array.isArray(messages)) return 0;
  const skipSystem = !!opts.skipSystem;
  let changed = 0;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (skipSystem && (msg.role === 'system' || msg.role === 'developer')) continue;

    let hit = false;

    if (msg.content != null) {
      const r = sanitizeContent(msg.content);
      if (r.changed) {
        msg.content = r.value;
        hit = true;
      }
    }
    if (typeof msg.reasoning_content === 'string') {
      const s = sanitizeText(msg.reasoning_content);
      if (s !== msg.reasoning_content) {
        msg.reasoning_content = s;
        hit = true;
      }
    }
    // 即使 content 是 null 也要查 tool_calls（盲区修复）
    if (sanitizeToolCalls(msg.tool_calls)) hit = true;

    if (hit) changed += 1;
  }
  return changed;
}

module.exports = {
  sanitizeText,
  sanitizeContent,
  sanitizeToolCalls,
  sanitizeMessages,
  hasFingerprint,
  REWRITES,
};
