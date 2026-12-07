/**
 * 上游请求：头组装 / body 预处理 / SSE 解析
 *
 * 与 workbuddy2api upstream 对齐的要点：
 *   1. 上游**只认流式**（强制 stream:true）
 *   2. max_completion_tokens 必须翻译成 max_tokens（别名会被忽略 → 输出被截断）
 *   3. stream_options.include_usage 不显式带时要补（否则末帧没有 usage）
 *   4. tool_choice 上游只认 string，对象形式会 400
 *   5. image_url 上游只认对象形态
 */
'use strict';

const C = require('./constants');
const account = require('./account');

/* ---------------------------- 请求头 ---------------------------- */

/**
 * 组装 chat 请求头。
 *
 * @param {object} a      账户
 * @param {object} meta   {conversationId, conversationRequestId, messageId, traceId}
 */
function buildChatHeaders(a, meta = {}) {
  const realm = C.realmOf(a);
  const headers = account.buildCommonHeaders(a, realm);

  // 流式 Accept 覆盖 common 的非流式默认
  headers.Accept = 'application/json, text/event-stream';

  if (a.accessToken) {
    headers.Authorization = `Bearer ${a.accessToken}`;
  } else {
    headers['X-No-Authorization'] = '1';
  }

  if (a.uid) headers['X-User-Id'] = a.uid;
  else headers['X-No-User-Id'] = '1';

  // 企业与域头：global 账号显式声明"无企业 + 国际域"
  if (realm === 'global') {
    headers['X-No-Enterprise-Id'] = '1';
    headers['X-Domain'] = 'www.workbuddy.ai';
  } else {
    if (a.enterpriseId) headers['X-Enterprise-Id'] = a.enterpriseId;
    else headers['X-No-Enterprise-Id'] = '1';
    if (a.domain) headers['X-Domain'] = a.domain;
    else headers['X-No-Department-Info'] = '1';
  }

  // 用量归属头：伪造官方桌面端，避免上游统计里 client/agentPurpose 为空
  headers['X-Agent-Purpose'] = 'conversation';
  headers['X-IDE-Name'] = 'WorkBuddy';
  headers['X-IDE-Type'] = 'WorkBuddy';
  headers['X-IDE-Product'] = 'WorkBuddy';
  headers['X-IDE-Version'] = C.CLI_VERSION;

  // 会话头族：上游后台按 X-Conversation-Request-ID 聚合
  const convReqId = meta.conversationRequestId || C.uuid();
  headers['X-Conversation-Request-ID'] = convReqId;
  headers['X-Root-Request-ID'] = convReqId;
  headers['X-Request-ID'] = C.uuid();
  if (meta.conversationId) headers['X-Conversation-ID'] = meta.conversationId;
  if (meta.messageId) headers['X-Conversation-Message-ID'] = meta.messageId;
  headers['X-Trace-ID'] = meta.traceId || convReqId;
  headers['X-B3-TraceId'] = convReqId.replace(/-/g, '').slice(0, 32);
  headers['X-B3-SpanId'] = C.uuid().replace(/-/g, '').slice(0, 16);
  headers['X-B3-Sampled'] = '0';

  return headers;
}

/* ---------------------------- body 预处理 ---------------------------- */

/**
 * 改写发给上游的请求体。
 *
 * @param {object} body       OpenAI 形状的请求体
 * @param {string} uid        用于注入按账号隔离的 prompt_cache_key
 * @param {string} convId     会话 id（缓存键的会话段）
 * @returns {object}
 */
function prepareBody(body, uid, convId) {
  const out = { ...body };

  // 1. 强制流式：上游拒绝非流式
  out.stream = true;

  // 2. max_completion_tokens → max_tokens
  //    显式 max_tokens 存在时保留原值（显式优先，别名只删不译）
  if (out.max_completion_tokens != null && out.max_tokens == null) {
    const v = out.max_completion_tokens;
    if (typeof v === 'number' && v > 0) out.max_tokens = v;
  }
  delete out.max_completion_tokens;

  // 3. stream_options：不显式带时补 include_usage
  if (out.stream_options == null) {
    out.stream_options = { include_usage: true };
  }

  // 4. tool_choice 归一化：上游只认 string
  if (out.tool_choice && typeof out.tool_choice === 'object') {
    const t = out.tool_choice;
    if (t.type === 'function' && t.function?.name) {
      out.tool_choice = t.function.name; // 简化成函数名
    } else if (t.type === 'auto') {
      out.tool_choice = 'auto';
    } else if (t.type === 'none') {
      out.tool_choice = 'none';
    } else if (t.type === 'required' || t.type === 'any') {
      out.tool_choice = 'required';
    } else {
      delete out.tool_choice;
    }
  }

  // 5. image_url 归一化：只认 {type:'image_url', image_url:{url}}
  if (Array.isArray(out.messages)) {
    out.messages = out.messages.map((m) => {
      if (!m || !Array.isArray(m.content)) return m;
      const content = m.content.map((part) => {
        if (!part || typeof part !== 'object') return part;
        // 字符串形态的 image_url → 对象形态
        if (part.type === 'image_url' && typeof part.image_url === 'string') {
          return { type: 'image_url', image_url: { url: part.image_url } };
        }
        // Anthropic 形态的 image → OpenAI 形态
        if (part.type === 'image' && part.source) {
          const s = part.source;
          if (s.type === 'base64' && s.data) {
            return {
              type: 'image_url',
              image_url: { url: `data:${s.media_type || 'image/png'};base64,${s.data}` },
            };
          }
          if (s.type === 'url' && s.url) {
            return { type: 'image_url', image_url: { url: s.url } };
          }
        }
        return part;
      });
      return { ...m, content };
    });
  }

  // 6. prompt_cache_key：按账号隔离的稳定缓存键
  //    上游据此命中前缀缓存，实测能降费用。uid8 是跨账号硬隔离段。
  if (!out.prompt_cache_key) {
    const uid8 = String(uid || '').slice(0, 8);
    const convPart = String(convId || '').slice(0, 16) || 'default';
    out.prompt_cache_key = `wb2a-${uid8}-${convPart}`;
  }

  return out;
}

/* ---------------------------- SSE 解析 ---------------------------- */

/**
 * 增量 SSE 解析器。
 *
 * 上游帧形状（OpenAI 兼容）：
 *   data: {"id":..,"choices":[{"delta":{"content":".."},"finish_reason":null}],"usage":null}
 *   data: [DONE]
 *
 * 注意：上游可能把一帧拆成多个 TCP 包，也可能一包里有多个帧，
 * 所以必须按 \n\n 边界缓冲。
 */
function makeSSEParser() {
  let buf = '';
  const out = [];

  return {
    push(chunk) {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const ev = parseFrame(raw);
        if (ev) out.push(ev);
      }
      const drained = out.splice(0, out.length);
      return drained;
    },
    flush() {
      if (!buf.trim()) return [];
      const raw = buf;
      buf = '';
      const ev = parseFrame(raw);
      return ev ? [ev] : [];
    },
  };
}

function parseFrame(raw) {
  const lines = raw.split('\n');
  const dataLines = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith(':')) continue; // 注释行（keep-alive）
    if (t.startsWith('data:')) dataLines.push(t.slice(5).trim());
  }
  if (!dataLines.length) return null;

  const data = dataLines.join('\n');
  if (data === '[DONE]') return { done: true };

  try {
    return { json: JSON.parse(data) };
  } catch {
    return null; // 半截帧：丢弃（下一次 push 会拿到完整的）
  }
}

/**
 * 拉取模型清单。
 *
 * CN 主端点是 /v3/config（含完整模型表 + credits 倍率）；
 * global 走 /v2/enterprises/personal/models。
 */
async function fetchModels(a) {
  const realm = C.realmOf(a);
  const base = C.BASE[realm].chat;
  const headers = account.buildCommonHeaders(a, realm);
  headers.Authorization = `Bearer ${a.accessToken}`;
  headers['X-User-Id'] = a.uid;
  if (a.enterpriseId) headers['X-Enterprise-Id'] = a.enterpriseId;

  const candidates =
    realm === 'global'
      ? [`${base}/v2/enterprises/personal/models`, `${base}/v3/config`]
      : [`${base}/v3/config`, `${base}/v2/enterprises/personal/models`];

  let lastErr = null;
  for (const url of candidates) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
      if (!res.ok) {
        lastErr = new Error(`${url} → ${res.status}`);
        continue;
      }
      const json = await res.json();
      const list = extractModelList(json);
      if (list.length) return list;
      lastErr = new Error(`${url} → 响应里没有模型列表`);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('无法获取模型列表');
}

/** 从各种响应形状里提取模型数组 */
function extractModelList(json) {
  const d = json?.data || json || {};

  // /v3/config 的真实形状：data.agents[] 里每个 agent 有 models
  // （一个 agent 是一套模型组合，取并集）
  const buckets = [
    d.models, // 直接给模型表
    d.modelList,
    d.list,
    d.enterprises?.personal?.models,
  ];

  if (Array.isArray(d.agents)) {
    for (const ag of d.agents) {
      if (Array.isArray(ag.models)) buckets.push(ag.models);
      if (Array.isArray(ag.modelList)) buckets.push(ag.modelList);
    }
  }

  const seen = new Set();
  const out = [];
  for (const b of buckets) {
    if (!Array.isArray(b)) continue;
    for (const m of b) {
      if (!m || typeof m !== 'object') continue;
      const id = String(m.id || m.modelId || m.model || m.name || '');
      if (!id || seen.has(id)) continue;
      // 只收文本模型（embedding/image 由别的供应商处理）
      const type = String(m.modelType || m.type || 'text').toLowerCase();
      if (type && type !== 'text' && type !== 'llm') continue;
      seen.add(id);
      out.push({
        id,
        name: String(m.name || m.displayName || m.descriptionZh || id),
        contextWindow: Number(m.maxInputTokens || m.contextWindow || m.maxAllowedSize || 0),
        maxTokens: Number(m.maxOutputTokens || m.maxTokens || 0),
        supportsImages: !!(m.supportsImages || m.capabilities?.vision),
        supportsReasoning: !!(m.supportsReasoning || m.reasoning?.supportedEfforts?.length),
        supportsToolCall: !!(m.supportsToolCall || m.capabilities?.toolCall),
        vendor: String(m.vendor || ''),
        credits: String(m.credits || ''),
      });
    }
  }
  return out;
}

module.exports = {
  buildChatHeaders,
  prepareBody,
  makeSSEParser,
  fetchModels,
};
