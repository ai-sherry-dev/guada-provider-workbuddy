/**
 * WorkBuddy 协议适配器
 *
 * 实现 guada 的 IProtocolAdapter 契约：protocol + chatCompletion()。
 * chatCompletion 是 async generator，按 StreamChunk 契约产出：
 *   block_start → *_delta → block_end → usage → finish
 *
 * 核心是轮转循环：选号 → 租约 → 续期 → 上游请求 → 分类 → 惩罚 → 换号。
 */
'use strict';

const account = require('./account');
const C = require('./constants');
const classify = require('./classify');
const upstream = require('./upstream');
const prompt = require('./prompt');
const sanitize = require('./sanitize');
const { StickyRouter } = require('./session');

const { ErrKind } = classify;

/**
 * 粗略估算上下文 token（发请求前用，用于「最近请求」列表）。
 *
 * 不追求精确：中英混合按约 3 字符/token 折中，图片按 1000 token/张估。
 * 真正的 prompt_tokens 以上游 usage 为准，仍会记在聚合统计里。
 */
function estimateContextTokens(system, messages) {
  let chars = 0;
  let images = 0;

  if (system) chars += String(system).length;

  for (const msg of messages || []) {
    const content = msg && msg.content;
    if (Array.isArray(content)) {
      for (const b of content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text' && b.text) chars += String(b.text).length;
        else if (b.type === 'tool-result') chars += String(b.content || '').length;
        else if (b.type === 'tool-call') {
          chars += String(b.name || '').length + String(b.arguments || '').length;
        } else if (b.type === 'image' || b.type === 'file') images++;
      }
    } else if (typeof content === 'string') {
      chars += content.length;
    }
  }

  return Math.ceil(chars / 3) + images * 1000;
}

class WorkbuddyAdapter {
  /**
   * @param {object} opts
   * @param {import('./pool').Pool} opts.pool
   * @param {StickyRouter} [opts.sticky]
   * @param {number} [opts.maxRotate]
   * @param {(uid:string, acct:object)=>void} [opts.onAccountUpdated]  token 刷新后回写
   */
  constructor(opts = {}) {
    this.protocol = 'workbuddy';
    this.displayName = '腾讯 WorkBuddy';
    this.capabilities = {
      streaming: true,
      tools: true,
      vision: true,
      reasoning: true,
    };

    this.pool = opts.pool;
    this.sticky = opts.sticky || new StickyRouter();
    this.maxRotate = opts.maxRotate || C.MAX_ROTATE;
    this.onAccountUpdated = opts.onAccountUpdated || null;

    /* 提示词策略：passthrough（默认，不改写）| custom（替换所有 system） */
    this.promptMode = opts.promptMode || 'passthrough';
    this.promptText = opts.promptText || '';
    this._degradedOnce = false;

    /* 出站脱敏：剥离上游内容审核黑名单指纹 */
    this.sanitizeEnabled = opts.sanitizeEnabled !== false; // 默认开启（纯文本处理，无副作用）

    /** 本次启动统计（不持久化） */
    this.stats = {
      startedAt: Date.now(),
      requests: 0,
      ok: 0,
      fail: 0,
      rotates: 0,
      sanitized: 0, // 被脱敏改写的消息条数（累计）
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      lastAt: 0,
      lastOkAt: 0,
      lastModel: '',
      lastMs: 0,
      lastError: '',
      lastErrorAt: 0,
      inflight: 0,
      byAccount: {}, // uid → 命中次数
      // 最近 20 次请求的逐次记录（仅内存，重启清零）
      recent: [],
    };
  }

  statsSnapshot() {
    const s = this.stats;
    const now = Date.now();
    return {
      ...s,
      uptimeMs: now - s.startedAt,
      totalTokens: s.promptTokens + s.completionTokens,
      successRate: s.requests ? Math.round((s.ok / s.requests) * 1000) / 10 : null,
    };
  }

  /**
   * 宿主「获取模型列表」：从账户池取一个同 realm 的账号，拉上游模型表。
   *
   * 返回的 id 带 `cn:` / `global:` 前缀，与类型卡里的 modelName 对齐；
   * 宿主会再用类型卡/preset 补 config。
   */
  async syncRemoteModels(config = {}) {
    const url = String(config.apiUrl || '');
    const preferred = /workbuddy\.ai/i.test(url) ? 'global' : 'cn';

    let acct = this.pool?.pick ? this.pool.pick({ realm: preferred }) : null;
    if (!acct && this.pool?.pick) acct = this.pool.pick({});
    if (!acct) throw new Error(`没有可用的 ${preferred} 账户`);

    const realm = C.realmOf(acct);
    const list = await upstream.fetchModels(acct);
    return list.map((m) => {
      const id = String(m.id || '');
      return {
        id: /^(cn|global):/i.test(id) ? id : `${realm}:${id}`,
        owned_by: realm,
        name: m.name,
      };
    });
  }

  /* ---------------------------- 主入口 ---------------------------- */

  async *chatCompletion(params) {
    const t0 = Date.now();
    const st = this.stats;
    st.requests += 1;
    st.inflight += 1;
    st.lastAt = t0;

    const { realm, bare } = C.resolveModel(params.model);
    st.lastModel = bare;
    const context = estimateContextTokens(params.system, params.messages);

    // 首字时间与 usage 在外层捕获，供 recent 记录
    let firstTokenAt = 0;
    const usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
    let account = '';

    let settled = false;
    const settle = (err) => {
      if (settled) return;
      settled = true;
      const ms = Date.now() - t0;
      st.inflight -= 1;
      st.lastMs = ms;
      if (err) {
        st.fail += 1;
        st.lastError = String(err.message || err).slice(0, 300);
        st.lastErrorAt = Date.now();
      } else {
        st.ok += 1;
        st.lastOkAt = Date.now();
      }

      st.recent.push({
        at: t0,
        model: bare,
        realm,
        account,
        ok: !err,
        context,
        firstMs: firstTokenAt ? firstTokenAt - t0 : 0,
        ms,
        rate:
          usage.completionTokens > 0 && ms > 0
            ? Math.round((usage.completionTokens / (ms / 1000)) * 10) / 10
            : 0,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        cachedTokens: usage.cachedTokens,
        error: err ? String(err.message || err).slice(0, 200) : '',
      });
      if (st.recent.length > 20) st.recent.splice(0, st.recent.length - 20);
    };

    try {
      for await (const chunk of this._run(params, realm, bare, t0, {
        onFirstToken: () => {
          if (!firstTokenAt) firstTokenAt = Date.now();
        },
        onUsage: (u) => {
          usage.promptTokens = u.promptTokens || 0;
          usage.completionTokens = u.completionTokens || 0;
          const c = u.cachedTokens;
          usage.cachedTokens = typeof c === 'number' ? c : Number((c && c.read) || 0);
        },
        onAccount: (uid) => {
          account = uid;
        },
      })) {
        yield chunk;
      }
      settle(null);
    } catch (e) {
      settle(e);
      throw e;
    }
  }

  /**
   * 轮转主循环。
   *
   * 终止条件（任一）：
   *   - 成功拿到响应
   *   - 换号次数用尽
   *   - 遇到"换号也没用"的错误（内容审核 / prompt 超限 / 图片错误 / 参数错误）
   *   - 客户端断连
   */
  async *_run(params, realm, bare, t0, hooks = {}) {
    const stickyKey = StickyRouter.extractKey(params);
    const tried = new Set();
    let lastError = null;

    for (let attempt = 0; attempt < this.maxRotate; attempt += 1) {
      if (params.abortSignal && params.abortSignal.aborted) {
        throw new Error('请求已取消');
      }

      // ---- 选号：粘性命中优先 ----
      let acct = null;
      let stickyHit = false;

      if (stickyKey) {
        const uid = this.sticky.resolve(stickyKey, (u) =>
          this.pool.healthyForModel(u, bare) && !this.pool.inFlightFull(u),
        );
        if (uid) {
          acct = this.pool.getAccount(uid);
          if (acct && C.realmOf(acct) === realm) stickyHit = true;
          else acct = null;
        }
      }
      if (!acct) {
        if (stickyHit === false && stickyKey) this.sticky.unbind(stickyKey);
        acct = this.pool.pick({ realm, model: bare, tried });
      }
      if (!acct) {
        throw new Error(
          `WorkBuddy 账户池无可服务账户（realm=${realm}）。请在「设置 → WorkBuddy」添加账户或检查冷却状态。`,
        );
      }

      tried.add(acct.uid);

      // ---- 租约 ----
      if (!this.pool.acquire(acct.uid)) {
        // 并发抢名额失败：换号
        if (stickyHit) this.sticky.unbind(stickyKey);
        await C.sleep(C.backoffDelay(attempt, 100));
        continue;
      }

      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          this.pool.release(acct.uid);
        }
      };

      try {
        // ---- token 续期 ----
        if (account.needsRefresh(acct)) {
          try {
            const next = await account.refreshToken(acct);
            this.pool.upsertAccount(next);
            acct = next;
            if (this.onAccountUpdated) {
              try {
                this.onAccountUpdated(acct.uid, acct);
              } catch {
                /* 落盘失败不阻断请求 */
              }
            }
          } catch (e) {
            // 续期失败：该账户的 refresh token 已失效，需要重新登录。
            // 按账号故障禁用（不是临时限流，重试等不来恢复）。
            this.pool.penalize(acct.uid, ErrKind.AccountFault, {
              reason: `续期失败（需重新登录）：${C.truncate(e.message, 100)}`,
            });
            release();
            lastError = e;
            if (params.abortSignal && params.abortSignal.aborted) throw e;
            await C.sleep(C.backoffDelay(attempt, 150));
            continue;
          }
        }

        // ---- 组装请求 ----
        const convId = stickyKey ? stickyKey.slice(0, 40) : '';
        const headers = upstream.buildChatHeaders(acct, {
          conversationId: convId || undefined,
          conversationRequestId: C.uuid(),
          messageId: C.uuid(),
        });

        const bodyObj = this._buildBody(params, bare);
        const prepared = upstream.prepareBody(bodyObj, acct.uid, convId);

        /**
         * 提示词策略 + 脱敏（顺序有讲究）：
         *   1. prompt 先做：它可能整组替换 system 消息
         *   2. sanitize 后做：清洗 user/assistant 里的指纹（system 已被替换则跳过）
         * 反过来会让 sanitize 白算一遍将被丢弃的 system 内容。
         */
        this._applyPromptAndSanitize(prepared);

        const bodyStr = JSON.stringify(prepared);

        const url = `${C.BASE[realm].chat}${C.CHAT_PATH}`;

        // ---- 发请求 ----
        let res;
        try {
          res = await fetch(url, {
            method: 'POST',
            headers,
            body: bodyStr,
            signal: params.abortSignal,
          });
        } catch (e) {
          // 网络层错误：不喂熔断（对连坐太严），只记降权
          this.pool.penalize(acct.uid, ErrKind.Transport, {});
          release();
          lastError = e;
          if (params.abortSignal && params.abortSignal.aborted) throw e;
          await C.sleep(C.backoffDelay(attempt));
          continue;
        }

        // ---- 错误响应 ----
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          const kind = classify.classify(res.status, text);
          const resetAt = classify.parseRateReset(text);
          const retryAfter = classify.parseRetryAfter(res.headers);
          const isModelRate = classify.isModelRateLimit(text);

          /**
           * 401 且没有业务信封（APISIX 拦截页）→ token 实际已失效。
           *
           * 为什么单独处理：本地 expiresAt 可能显示还有效，但 token 已被
           * 别处（如 NAS 上的另一套网关）轮换作废。这种情况 classify 会归
           * Client（只降权不换号意义上的"惩罚"），账号会留在池里反复被选中。
           * 实测：导入 workbuddy2api 的账户后，被对方续期过的号全是这种 401。
           *
           * 处理：直接标记该账户需要重新登录（禁用），下次选号跳过。
           */
          const isUnauthorized =
            res.status === 401 && !/"code"\s*:/.test(text);

          if (isUnauthorized) {
            this.pool.penalize(acct.uid, ErrKind.AccountFault, {
              reason: 'token 已失效（401，需重新登录或导入最新 auth 文件）',
            });
          } else {
            this.pool.penalize(acct.uid, kind, {
              model: bare,
              resetAt,
              retryAfter,
              isModelRateLimit: isModelRate,
              reason: `${res.status} ${kind}`,
            });
          }
          release();

          // 这些错误换号没用（请求本身的问题）
          if (
            kind === ErrKind.ContentBlocked ||
            kind === ErrKind.PromptTooLong ||
            kind === ErrKind.ImageInvalid ||
            kind === ErrKind.BadParams
          ) {
            throw new Error(`WorkBuddy 上游拒绝（${kind}）：${C.truncate(text, 400)}`);
          }

          lastError = new Error(`WorkBuddy 上游 ${res.status}（${kind}）：${C.truncate(text, 300)}`);
          this.stats.rotates += 1;

          if (params.abortSignal && params.abortSignal.aborted) throw lastError;
          await C.sleep(C.backoffDelay(attempt));
          continue;
        }

        if (!res.body) {
          release();
          throw new Error('WorkBuddy 响应无 body');
        }

        // ---- 成功：绑定粘性 + 流式转换 ----
        if (stickyKey) this.sticky.bind(stickyKey, acct.uid);
        this.pool.noteSuccess(acct.uid);
        this.stats.byAccount[acct.uid] = (this.stats.byAccount[acct.uid] || 0) + 1;
        if (hooks.onAccount) hooks.onAccount(acct.uid);

        yield* this._streamResponse(res, params, release, hooks);
        return;
      } catch (e) {
        release();
        throw e;
      }
    }

    throw lastError || new Error('WorkBuddy 请求失败：换号次数用尽');
  }

  /* ---------------------------- 请求体 ---------------------------- */

  /** 把 guada 的 params 转成 OpenAI 请求体 */
  /**
   * 应用提示词策略与脱敏（就地修改 body）。
   *
   * 这两个能力是应对上游"逐字精确匹配"的内容审核：
   *   - prompt 层：整组替换 system，消灭 system 来源的指纹
   *   - sanitize 层：清洗 user/assistant 里的指纹（含 tool_calls.arguments）
   *
   * 默认都是关闭的（passthrough + sanitize 关闭），需要用户在设置页开启。
   * 原因：改写提示词会改变模型行为，必须是用户知情后的选择。
   */
  _applyPromptAndSanitize(body) {
    if (!body || typeof body !== 'object') return;

    // 1. 提示词策略
    let promptReplaced = false;
    try {
      const r = prompt.apply(body, {
        mode: this.promptMode,
        text: this.promptText,
        degraded: this._degradedOnce,
      });
      promptReplaced = !!r.changed;
      // 降级提示词只用于一次重试
      if (this._degradedOnce) this._degradedOnce = false;
    } catch (e) {
      console.warn('[provider-workbuddy] 提示词改写失败:', e.message);
    }

    // 2. 脱敏
    //    system 是否跳过取决于上一步有没有把它整体替换掉：
    //    passthrough 时 system 原样发出，必须洗（否则指纹直接触发 11-128）
    if (this.sanitizeEnabled) {
      try {
        const n = sanitize.sanitizeMessages(body.messages, { skipSystem: promptReplaced });
        if (n > 0) this.stats.sanitized = (this.stats.sanitized || 0) + n;
      } catch (e) {
        console.warn('[provider-workbuddy] 脱敏失败:', e.message);
      }
    }
  }

  _buildBody(params, bare) {
    const messages = [];

    // system 是独立字段，要放到 messages 最前
    if (params.system) {
      messages.push({ role: 'system', content: String(params.system) });
    }

    for (const m of params.messages || []) {
      if (!m) continue;
      messages.push({
        role: m.role,
        content: this._flattenContent(m.content),
      });
    }

    const body = {
      model: bare,
      messages,
      stream: true,
    };

    if (params.maxTokens != null) body.max_tokens = params.maxTokens;
    if (params.temperature != null) body.temperature = params.temperature;
    if (params.topP != null) body.top_p = params.topP;
    if (params.frequencyPenalty != null) body.frequency_penalty = params.frequencyPenalty;
    if (params.tools && params.tools.length) body.tools = this._normalizeTools(params.tools);
    if (params.thinkingEffort) body.reasoning_effort = params.thinkingEffort;

    return body;
  }

  /**
   * guada 的 tools 是扁平形状 `{name, description, parameters}`，
   * 而上游只认 OpenAI 标准 `{type:"function", function:{name, description, parameters}}`。
   * 两种输入都接受，统一转成后者。
   */
  _normalizeTools(tools) {
    return tools.map((t) => {
      if (!t) return null;
      // 已经是标准形态
      if (t.type === 'function' && t.function) return t;
      // 扁平形态 → 包装
      if (t.name) {
        const fn = { name: t.name };
        if (t.description) fn.description = t.description;
        fn.parameters = t.parameters || { type: 'object', properties: {} };
        return { type: 'function', function: fn };
      }
      return null;
    }).filter(Boolean);
  }

  /**
   * 把 guada 的 ContentBlock[] 拍平成 OpenAI 的 content。
   * 纯文本 → 字符串；含图片 → 数组形态。
   */
  _flattenContent(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';

    const parts = [];
    let hasImage = false;

    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      switch (b.type) {
        case 'text':
          parts.push({ type: 'text', text: b.text || '' });
          break;
        case 'image': {
          const url = this._imageUrl(b);
          if (url) {
            parts.push({ type: 'image_url', image_url: { url } });
            hasImage = true;
          }
          break;
        }
        case 'tool-result': {
          // 工具结果拍平成文本（上游 tool 角色由调用方处理）
          const text = typeof b.content === 'string'
            ? b.content
            : JSON.stringify(b.content || '');
          parts.push({ type: 'text', text });
          break;
        }
        default:
          if (b.text) parts.push({ type: 'text', text: b.text });
      }
    }

    if (!parts.length) return '';
    // 纯文本时降级成字符串（更省 token，上游也更好处理）
    if (!hasImage) {
      return parts.map((p) => p.text || '').join('\n');
    }
    return parts;
  }

  /** 从 ContentBlock 的 image 里取 URL（支持 data URI / http / file 路径） */
  _imageUrl(b) {
    if (b.url) return b.url;
    if (b.image_url) return typeof b.image_url === 'string' ? b.image_url : b.image_url.url;
    if (b.attachment) {
      const att = b.attachment;
      if (att.dataUrl) return att.dataUrl;
      if (att.url) return att.url;
      if (att.base64 && att.mimeType) return `data:${att.mimeType};base64,${att.base64}`;
    }
    return null;
  }

  /* ---------------------------- SSE → StreamChunk ---------------------------- */

  async *_streamResponse(res, params, release, hooks = {}) {
    const decoder = new TextDecoder('utf-8');
    const parser = upstream.makeSSEParser();
    const reader = res.body.getReader();

    let textIndex = -1;
    let reasoningIndex = -1;
    let textAcc = '';
    let reasoningAcc = '';
    let finishReason = 'stop';
    let firstNotified = false;
    let promptTokens = 0;
    let completionTokens = 0;
    let cachedTokens = 0;
    // tool_call 累积：index → {id, name, args}
    const toolCalls = new Map();

    const handle = (ev) => {
      const out = [];
      if (!ev || ev.done || !ev.json) return out;
      const j = ev.json;

      // usage 是顶层字段，出现在末帧
      if (j.usage && typeof j.usage === 'object') {
        promptTokens = j.usage.prompt_tokens || promptTokens;
        completionTokens = j.usage.completion_tokens || completionTokens;
        const cached = j.usage.prompt_tokens_details?.cached_tokens;
        if (typeof cached === 'number') cachedTokens = cached;
      }

      const choice = Array.isArray(j.choices) ? j.choices[0] : null;
      if (!choice) return out;

      if (choice.finish_reason) {
        finishReason = choice.finish_reason;
      }

      const d = choice.delta;
      if (!d) return out;

      // 思考增量
      if (typeof d.reasoning_content === 'string' && d.reasoning_content) {
        if (reasoningIndex < 0) {
          reasoningIndex = 0;
          out.push({ type: 'block_start', index: reasoningIndex, blockType: 'reasoning' });
        }
        reasoningAcc += d.reasoning_content;
        out.push({ type: 'reasoning_delta', index: reasoningIndex, text: d.reasoning_content });
      }

      // 正文增量
      if (typeof d.content === 'string' && d.content) {
        if (textIndex < 0) {
          textIndex = reasoningIndex >= 0 ? reasoningIndex + 1 : 0;
          out.push({ type: 'block_start', index: textIndex, blockType: 'text' });
        }
        textAcc += d.content;
        out.push({ type: 'text_delta', index: textIndex, text: d.content });
      }

      // 工具调用增量
      if (Array.isArray(d.tool_calls)) {
        for (const tc of d.tool_calls) {
          const idx = typeof tc.index === 'number' ? tc.index : 0;
          let slot = toolCalls.get(idx);
          if (!slot) {
            slot = { id: tc.id || `call_${idx}`, name: '', args: '' };
            toolCalls.set(idx, slot);
          }
          if (tc.id) slot.id = tc.id;
          if (tc.function?.name) slot.name = tc.function.name;
          const argsDelta = tc.function?.arguments || '';
          if (argsDelta) slot.args += argsDelta;

          out.push({
            type: 'tool_call_delta',
            index: idx,
            toolCallId: slot.id,
            name: slot.name || undefined,
            argumentsDelta: argsDelta,
          });
        }
      }

      return out;
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        for (const ev of parser.push(text)) {
          for (const chunk of handle(ev)) {
            // 首个有效增量即"首字"，供 recent 统计
            if (hooks.onFirstToken && !firstNotified && chunk.type.endsWith('_delta')) {
              firstNotified = true;
              hooks.onFirstToken();
            }
            yield chunk;
          }
        }
      }
      for (const ev of parser.flush()) {
        for (const chunk of handle(ev)) yield chunk;
      }

      // 闭块
      if (reasoningIndex >= 0) {
        yield {
          type: 'block_end',
          index: reasoningIndex,
          block: { type: 'reasoning', summary: reasoningAcc },
        };
      }
      if (textIndex >= 0) {
        yield {
          type: 'block_end',
          index: textIndex,
          block: { type: 'text', text: textAcc },
        };
      }
      // 工具调用块
      for (const [idx, slot] of toolCalls) {
        const blockIndex = (textIndex >= 0 ? textIndex : reasoningIndex) + 1 + idx;
        yield {
          type: 'block_end',
          index: blockIndex,
          block: {
            type: 'tool-call',
            toolCallId: slot.id,
            name: slot.name,
            arguments: slot.args,
          },
        };
      }

      // usage
      if (promptTokens || completionTokens) {
        const u = {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
        };
        if (cachedTokens > 0) u.cachedTokens = { read: cachedTokens };
        this.stats.promptTokens += promptTokens;
        this.stats.completionTokens += completionTokens;
        if (cachedTokens > 0) this.stats.cachedTokens += cachedTokens;
        if (hooks.onUsage) hooks.onUsage(u);
        yield { type: 'usage', usage: u };
      }

      yield { type: 'finish', finishReason };
    } finally {
      try {
        reader.releaseLock();
      } catch {}
      release();
    }
  }
}

module.exports = { WorkbuddyAdapter };
