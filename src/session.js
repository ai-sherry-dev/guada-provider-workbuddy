/**
 * 会话粘性：同一会话尽量绑定同一账户
 *
 * 为什么需要：上游按账号做前缀缓存（prompt_cache_key），同一会话换号会
 * 丢掉缓存、成本翻倍。粘性把"同一对话"钉在同一个账号上。
 *
 * 粘性键的优先级（对齐 workbuddy2api session.ExtractKey）：
 *   1. conversation_id / conversationId（metadata 或顶层）
 *   2. prompt_cache_key
 *   3. sha256(首条 user 消息) —— 兜底，适合没有会话 id 的客户端
 *
 * 关键设计：绑定只记 uid，命中后**必须**用当前模型重新校验可用性。
 * 否则账号被 6004 模型级限流后，会话会被钉在这个号上反复失败
 * （其他模型明明还能用）。
 */
'use strict';

const crypto = require('crypto');
const C = require('./constants');

class StickyRouter {
  constructor(opts = {}) {
    this.ttl = opts.ttl || C.STICKY_TTL_MS;
    this.entries = new Map(); // key → {uid, lastActive}
    this._gcTimer = setInterval(() => this.gc(), 60_000);
    if (this._gcTimer.unref) this._gcTimer.unref();
  }

  /**
   * 从请求参数里提取会话键。
   * @param {object} params guada 的 LLMCompletionParams
   * @returns {string} 空串表示无会话标识（不启用粘性）
   */
  static extractKey(params) {
    const p = params || {};
    const extra = p.extraBody || {};
    const usage = p.usageContext || {};

    const cand =
      extra.conversation_id ||
      extra.conversationId ||
      p.conversationId ||
      p.conversation_id ||
      usage.conversationId ||
      usage.conversation_id ||
      extra.prompt_cache_key ||
      extra.promptCacheKey;
    if (cand) return `conv:${String(cand)}`;

    // 兜底：首条 user 消息的 hash。没有 user_id 时才用（有 user_id 说明
    // 客户端自己会带会话标识，hash 反而可能把不同会话粘到一起）
    if (!extra.user_id && !extra.userId) {
      const msgs = Array.isArray(p.messages) ? p.messages : [];
      const firstUser = msgs.find((m) => m && m.role === 'user');
      if (firstUser) {
        const text = typeof firstUser.content === 'string'
          ? firstUser.content
          : JSON.stringify(firstUser.content || '');
        if (text) {
          const h = crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
          return `msg:${h}`;
        }
      }
    }
    return '';
  }

  /**
   * 解析绑定，并在校验失败时解绑。
   *
   * @param {string} key
   * @param {(uid:string)=>boolean} isValid  该 uid 对当前模型是否仍可用
   * @returns {string} 命中的 uid，空串表示未命中
   */
  resolve(key, isValid) {
    if (!key) return '';
    const e = this.entries.get(key);
    if (!e) return '';
    const now = Date.now();
    if (now - e.lastActive > this.ttl) {
      this.entries.delete(key);
      return '';
    }
    if (!isValid(e.uid)) {
      // 绑定失效：解绑，让请求走正常选号
      this.entries.delete(key);
      return '';
    }
    e.lastActive = now; // 滚动续期
    return e.uid;
  }

  /** 绑定/改绑 */
  bind(key, uid) {
    if (!key || !uid) return;
    this.entries.set(key, { uid, lastActive: Date.now() });
  }

  unbind(key) {
    if (key) this.entries.delete(key);
  }

  /** 清理过期绑定 */
  gc() {
    const now = Date.now();
    for (const [k, e] of this.entries) {
      if (now - e.lastActive > this.ttl) this.entries.delete(k);
    }
  }

  get size() {
    return this.entries.size;
  }

  close() {
    if (this._gcTimer) clearInterval(this._gcTimer);
  }
}

module.exports = { StickyRouter };
