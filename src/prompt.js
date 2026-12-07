/**
 * 系统提示词改写：网关自有提示词替换客户端 system。
 *
 * 背景（workbuddy2api issue #36/PR39 的 11-128 误报）：
 * Claude Code / Codex 这类 CLI 会在 system prompt 里注入固定模板句，
 * 上游按逐字精确匹配拦截 —— 这是**合法流量被误杀**。
 *
 * 与 sanitize.js 的分工（两层叠加、互不替代）：
 *   sanitize.js  → 清洗 user/assistant 消息里的指纹串
 *   prompt.js    → **替换** system 消息（从源头消灭 system 来源的误报）
 *
 * 三种模式：
 *   passthrough  原样透传（默认，不干扰客户端行为）
 *   custom       用这里的提示词替换所有 system/developer 消息
 *   degraded     内容审核误报时的极简中性兜底（一次性重试用）
 */
'use strict';

/**
 * 降级提示词：误报处理用，刻意极简中性。
 *
 * 触发场景：请求被上游内容策略拦截（400 + 审核文案），判定为 system
 * 指纹误报后，换最小中性提示词重试一次。
 *
 * 非对抗框架——只用于绕开 system 来源的误报，不改变用户指令的合法性语义。
 */
const DEGRADED =
  "You are a helpful assistant. Respond in the user's language, follow the user's instructions, and be direct and concise.";

/**
 * 默认自定义提示词。
 *
 * 目标是"不带任何厂商指纹"的中性身份描述：不会触发逐字匹配，
 * 也不改变模型的工作方式。
 */
const DEFAULT_CUSTOM = `You are a helpful AI assistant with access to tools.
Respond in the user's language. Follow the user's instructions precisely.
Be direct and concise: no filler, no preamble, no unnecessary summary.
When using tools, make one tool call at a time and wait for the result.
If a request is ambiguous, ask a brief clarifying question instead of guessing.`;

/* ---------------------------- 核心 ---------------------------- */

/**
 * 用给定提示词替换请求体里的 system/developer 消息。
 *
 * 策略（与 workbuddy2api prompt.Rewrite 一致）：
 *   1. 过滤掉所有 system / developer 角色消息
 *   2. 在 messages 头部插入一条自定义 system
 *
 * 为什么 prepend 而不是替换第一条：客户端可能有多条 system（分段注入），
 * 逐条替换会保留其余段落的指纹；整体替换才是"从源头消灭"。
 *
 * @param {object} body     OpenAI 形状的请求体（会被就地修改）
 * @param {string} systemPrompt  替换用的提示词文本
 * @returns {boolean} 是否有改动
 */
function rewrite(body, systemPrompt) {
  if (!body || typeof body !== 'object' || !systemPrompt) return false;

  const msgs = body.messages;
  if (!Array.isArray(msgs)) {
    // 没有 messages：直接塞一条 system
    body.messages = [{ role: 'system', content: systemPrompt }];
    return true;
  }

  const kept = msgs.filter((m) => {
    if (!m || typeof m !== 'object') return true;
    return m.role !== 'system' && m.role !== 'developer';
  });

  body.messages = [{ role: 'system', content: systemPrompt }, ...kept];
  return true;
}

/**
 * 计算实际要用的提示词。
 *
 * @param {object} opts
 * @param {'passthrough'|'custom'|'append'} [opts.mode]
 * @param {string} [opts.text]   custom 模式下用户自定义的文本
 * @param {string} [opts.degraded] 当次请求是否强制用降级提示词
 * @returns {string} 空串表示不改写
 */
function resolveSystemPrompt(opts = {}) {
  if (opts.degraded) return DEGRADED;
  const mode = opts.mode || 'passthrough';
  if (mode === 'custom') return opts.text || DEFAULT_CUSTOM;
  return ''; // passthrough / append：不改写
}

/**
 * 应用提示词策略（在 prepareBody 之后调用）。
 *
 * @param {object} body
 * @param {object} opts  同 resolveSystemPrompt
 * @returns {{ changed: boolean, prompt: string }}
 */
function apply(body, opts = {}) {
  const prompt = resolveSystemPrompt(opts);
  if (!prompt) return { changed: false, prompt: '' };
  const changed = rewrite(body, prompt);
  return { changed, prompt };
}

module.exports = {
  apply,
  rewrite,
  resolveSystemPrompt,
  DEGRADED,
  DEFAULT_CUSTOM,
};
