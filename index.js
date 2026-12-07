/**
 * 腾讯 WorkBuddy 供应商插件入口
 *
 * 与 provider-marvis 的关键差异：
 *   - 不需要独立签名进程（workbuddy 无 CFBundle 问题，纯 Node 即可）
 *   - 账户池是核心：多账户、轮替、冷却、粘性全在插件内部
 *   - 账户与 NAS 上的 workbuddy2api 完全隔离（独立目录、独立 state）
 */
'use strict';

const path = require('path');

/* 开发热重载：宿主的 reloadExternalPlugin 只清 index.js 的缓存，
   src/*.js 会残留旧代码。入口每次重新执行时清掉本插件目录下的模块缓存。 */
for (const key of Object.keys(require.cache)) {
  if (key.startsWith(__dirname + path.sep) && key !== __filename) {
    delete require.cache[key];
  }
}

const { Store } = require('./src/store');
const { Pool } = require('./src/pool');
const { WorkbuddyAdapter } = require('./src/adapter');
const { StickyRouter } = require('./src/session');
const login = require('./src/login');
const account = require('./src/account');
const C = require('./src/constants');

const PLUGIN_ID = 'provider-workbuddy';

class WorkbuddyProviderPlugin {
  constructor() {
    this.store = null;
    this.pool = null;
    this.adapter = null;
    this.sticky = null;
    this.api = null;
    /** 进行中的登录会话：state → {realm, at, cancelled} */
    this._loginSessions = new Map();
  }

  async onLoad(api) {
    this.api = api;

    // 数据目录：~/.guada/plugins-data/provider-workbuddy/
    const dataDir = api.getDataDir ? api.getDataDir() : path.join(__dirname, 'data');
    this.store = new Store(dataDir);

    // 加载账户与池状态
    const { accounts, errors } = this.store.loadAccounts();
    if (errors.length) {
      console.warn(`[${PLUGIN_ID}] 部分账户文件读取失败：${errors.join('; ')}`);
    }
    const state = this.store.loadState();

    this.pool = new Pool({ accounts, state, store: this.store });
    this.sticky = new StickyRouter();

    this.adapter = new WorkbuddyAdapter({
      pool: this.pool,
      sticky: this.sticky,
      onAccountUpdated: (uid, acct) => {
        // token 刷新后原子写回账户文件
        try {
          this.store.saveAccount(acct);
        } catch (e) {
          console.warn(`[${PLUGIN_ID}] 账户 ${uid} 落盘失败：${e.message}`);
        }
      },
    });

    // 注册协议适配器
    api.registerProtocolAdapter({
      protocol: 'workbuddy',
      displayName: '腾讯 WorkBuddy',
      capabilities: {
        streaming: true,
        tools: true,
        vision: true,
        reasoning: true,
      },
      adapter: this.adapter,
    });

    this._registerRpc(api);

    // 设置页：账户管理面板
    api.registerSlot({
      name: 'settings',
      component: 'WorkbuddyPanel',
      mode: 'single',
      order: 55,
      loadMode: 'lazy',
      meta: { label: '腾讯 WorkBuddy' },
    });
  }

  async onUnload() {
    try {
      if (this.sticky) this.sticky.close();
    } catch {}
    try {
      if (this.store && this.pool) this.store.close(() => this.pool.snapshotState());
    } catch {}
  }

  /* ---------------------------- RPC ---------------------------- */

  _registerRpc(api) {
    api.registerRpc({
      /* ---- 账户列表与状态 ---- */

      /** 账户池快照 + 统计 */
      wb_overview: async () => {
        const accounts = this.pool.snapshot();
        const realms = { cn: 0, global: 0 };
        for (const a of accounts) realms[a.realm] = (realms[a.realm] || 0) + 1;
        return {
          ok: true,
          accounts,
          summary: {
            total: accounts.length,
            healthy: accounts.filter((a) => a.healthy).length,
            cooling: accounts.filter((a) => a.cooling).length,
            disabled: accounts.filter((a) => a.disabled || a.manualDisabled).length,
            realms,
            stickySessions: this.sticky.size,
          },
          stats: this.adapter.statsSnapshot(),
        };
      },

      /* ---- 登录 ---- */

      /**
       * 开始登录：返回授权 URL 并打开浏览器。
       * 前端随后轮询 wb_login_poll。
       */
      wb_login_start: async (args = {}) => {
        const realm = args.realm === 'global' ? 'global' : 'cn';
        const { state, authUrl } = await login.startLogin(realm);

        this._loginSessions.set(state, { realm, at: Date.now(), cancelled: false });

        let opened = false;
        if (args.openBrowser !== false) {
          try {
            await login.openInBrowser(authUrl);
            opened = true;
          } catch {}
        }

        return {
          ok: true,
          state,
          realm,
          authUrl,
          opened,
          hint:
            realm === 'global'
              ? '已打开 WorkBuddy 国际版登录页。扫码/登录完成后本页会自动检测到。'
              : '已打开 CodeBuddy 登录页。扫码/登录完成后本页会自动检测到。',
        };
      },

      /** 轮询登录结果。完成时自动落盘并加入池。 */
      wb_login_poll: async (args = {}) => {
        const state = String(args.state || '');
        if (!state) throw new Error('缺少 state');
        const sess = this._loginSessions.get(state);
        if (!sess) throw new Error('登录会话不存在或已过期，请重新发起');
        if (Date.now() - sess.at > 10 * 60_000) {
          this._loginSessions.delete(state);
          throw new Error('登录会话已超时，请重新发起');
        }

        const tok = await login.pollToken(state, sess.realm);
        if (!tok) return { ok: true, pending: true };

        // 成功：拿账号信息 → 落盘 → 入池
        const info = await login.fetchAccountInfo(state, tok.accessToken, sess.realm);
        const uid = info.uid || login.uidFromJwt(tok.accessToken);
        if (!uid) throw new Error('登录成功但拿不到 uid');

        const now = Date.now();
        const acct = {
          uid,
          enterpriseId: info.enterpriseId || '',
          nickname: info.nickname || '',
          accessToken: tok.accessToken,
          refreshToken: tok.refreshToken,
          expiresAt:
            tok.expiresIn > 0 ? now + tok.expiresIn * 1000 : account.expiresAtFromJwt(tok.accessToken),
          domain: tok.domain || (sess.realm === 'global' ? 'www.workbuddy.ai' : 'www.codebuddy.cn'),
          realm: C.realmOf({ realm: sess.realm, domain: tok.domain }),
          deviceToken: '',
        };

        this.store.saveAccount(acct);
        this.pool.upsertAccount(acct);
        this._loginSessions.delete(state);

        return {
          ok: true,
          pending: false,
          account: {
            uid: acct.uid,
            nickname: acct.nickname,
            realm: acct.realm,
            enterpriseId: acct.enterpriseId,
          },
        };
      },

      /** 取消登录 */
      wb_login_cancel: async (args = {}) => {
        const state = String(args.state || '');
        if (state) this._loginSessions.delete(state);
        return { ok: true };
      },

      /* ---- 手动操作 ---- */

      /** 导入账户文件（粘贴 workbuddy-<uid>.json 内容） */
      wb_import_account: async (args = {}) => {
        const raw = args.content;
        if (!raw) throw new Error('请粘贴账户文件内容');
        const r = this.store.importAccount(raw);
        if (!r.ok) throw new Error(r.error);
        this.pool.upsertAccount(r.account);
        return {
          ok: true,
          account: { uid: r.account.uid, nickname: r.account.nickname, realm: r.account.realm },
        };
      },

      /** 删除账户 */
      wb_remove_account: async (args = {}) => {
        const uid = String(args.uid || '');
        if (!uid) throw new Error('缺少 uid');
        this.store.removeAccount(uid);
        this.pool.removeAccount(uid);
        return { ok: true };
      },

      /** 启用/禁用（手动） */
      wb_set_enabled: async (args = {}) => {
        const uid = String(args.uid || '');
        if (!uid) throw new Error('缺少 uid');
        this.pool.setManualDisabled(uid, !args.enabled);
        return { ok: true };
      },

      /** 恢复一个被系统禁用的账号 */
      wb_revive: async (args = {}) => {
        const uid = String(args.uid || '');
        if (!uid) throw new Error('缺少 uid');
        this.pool.revive(uid);
        return { ok: true };
      },

      /** 手动刷新 token */
      wb_refresh_token: async (args = {}) => {
        const uid = String(args.uid || '');
        if (!uid) throw new Error('缺少 uid');
        const a = this.pool.getAccount(uid);
        if (!a) throw new Error('账户不存在');
        if (!a.refreshToken) throw new Error('该账户没有 refresh token，需重新登录');
        const next = await account.refreshToken(a);
        this.store.saveAccount(next);
        this.pool.upsertAccount(next);
        return {
          ok: true,
          expiresAt: next.expiresAt,
          expiresInMinutes: Math.round((next.expiresAt - Date.now()) / 60000),
        };
      },

      /**
       * 刷新积分余额。
       *
       * 上游 billing 端点在 billing base（CN: www.codebuddy.cn）。
       * 这里用 /v2/plugin/auth/token 之类的账号端点拿不到积分，需要专门的
       * balance 端点。若上游路径变更，此方法会返回错误但不影响对话。
       */
      wb_refresh_credits: async (args = {}) => {
        const uid = String(args.uid || '');
        const targets = uid ? [this.pool.getAccount(uid)].filter(Boolean) : this.pool.listAccounts();
        const results = [];

        for (const a of targets) {
          try {
            const credits = await fetchCredits(a);
            this.pool.setCredits(a.uid, credits.total, credits.expiring);
            results.push({ uid: a.uid, ok: true, ...credits });
          } catch (e) {
            results.push({ uid: a.uid, ok: false, error: C.truncate(e.message, 160) });
          }
        }
        return { ok: true, results };
      },

      /* ---- 模型列表 ---- */

      /** 动态拉取可用模型（按 realm 分组） */
      wb_models: async (args = {}) => {
        const realm = args.realm === 'global' ? 'global' : 'cn';
        const acct = this.pool.pick({ realm });
        if (!acct) return { ok: false, error: `没有可用的 ${realm} 账户` };
        try {
          const models = await fetchModels(acct);
          return { ok: true, realm, models };
        } catch (e) {
          return { ok: false, error: C.truncate(e.message, 200) };
        }
      },

      /* ---- 统计 ---- */

      wb_stats: async () => ({ ok: true, stats: this.adapter.statsSnapshot() }),

      wb_reset_stats: async () => {
        const s = this.adapter.stats;
        Object.assign(s, {
          requests: 0, ok: 0, fail: 0, rotates: 0,
          promptTokens: 0, completionTokens: 0, cachedTokens: 0,
          lastAt: 0, lastOkAt: 0, lastMs: 0,
          lastError: '', lastErrorAt: 0, byAccount: {},
        });
        return { ok: true };
      },
    });
  }
}

/* ---------------------------- 上游辅助请求 ---------------------------- */

/**
 * 拉取积分余额。
 *
 * 上游：POST {billingBase}/v2/billing/meter/get-user-resource
 * body:  {PageNumber, PageSize, ProductCode:"p_tcaca", Status:[0,3],
 *         PackageEndTimeRangeBegin, PackageEndTimeRangeEnd}
 * resp:  data.Response.Data.Accounts[] 每个是一份积分套餐
 *
 * 聚合口径（与 workbuddy2api ResourceSummary 一致）：
 *   每个套餐有 CapacityRemain / CapacityUsed / CapacitySize（总量）
 *   以及 CycleCapacityRemain / Used / Size（周期量，可能为 0）
 *   取「周期量非 0 时用周期量，否则用总量」的那一组求和。
 */
async function fetchCredits(a) {
  const realm = C.realmOf(a);
  const base = C.BASE[realm].billing;
  // global 无 /v2 前缀，CN 有；404 时回退另一个（对齐 workbuddy2api billingMeterPaths）
  const paths =
    realm === 'global'
      ? ['/billing/meter/get-user-resource', '/v2/billing/meter/get-user-resource']
      : ['/v2/billing/meter/get-user-resource'];

  const headers = account.buildCommonHeaders(a, realm);
  headers.Authorization = `Bearer ${a.accessToken}`;
  headers['X-User-Id'] = a.uid;
  if (a.enterpriseId) headers['X-Enterprise-Id'] = a.enterpriseId;

  const fmt = (d) => d.toISOString().slice(0, 19).replace('T', ' ');
  const now = new Date();
  const body = JSON.stringify({
    PageNumber: 1,
    PageSize: 100,
    ProductCode: 'p_tcaca',
    Status: [0, 3],
    PackageEndTimeRangeBegin: fmt(now),
    PackageEndTimeRangeEnd: fmt(new Date(now.getTime() + 365 * 101 * 86_400_000)),
  });

  let lastErr = null;
  for (const p of paths) {
    try {
      const res = await fetch(base + p, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(20_000),
      });
      if (res.status === 404) {
        lastErr = new Error(`${p} → 404`);
        continue;
      }
      const text = await res.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error(`积分返回非 JSON（${res.status}）：${C.truncate(text, 120)}`);
      }
      if (json.code !== 0) {
        throw new Error(`积分查询失败（code=${json.code}）：${C.truncate(json.msg || '', 100)}`);
      }
      return aggregateCredits(json);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('积分查询失败');
}

/** 聚合多份积分套餐 */
function aggregateCredits(json) {
  const accounts = json?.data?.Response?.Data?.Accounts || [];
  let remain = 0;
  let used = 0;
  let size = 0;
  let expiring = 0;
  const now = Date.now();

  for (const pkg of accounts) {
    const num = (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : 0;
    };
    // 周期量非 0 时优先（周期套餐会有独立配额）
    const cRemain = num(pkg.CycleCapacityRemain);
    const cUsed = num(pkg.CycleCapacityUsed);
    const cSize = num(pkg.CycleCapacitySize);
    const gRemain = num(pkg.CapacityRemain);
    const gUsed = num(pkg.CapacityUsed);
    const gSize = num(pkg.CapacitySize);

    if (cSize > 0) {
      remain += cRemain;
      used += cUsed;
      size += cSize;
    } else {
      remain += gRemain;
      used += gUsed;
      size += gSize;
    }

    // 即将过期：7 天内到期的套餐的剩余量
    const end = num(pkg.DeductionEndTime) || num(pkg.CycleEndTime);
    if (end > 0 && end < 1e12) {
      // 秒 → 毫秒
      const endMs = end * 1000;
      if (endMs > now && endMs - now < 7 * 86_400_000) {
        expiring += cSize > 0 ? cRemain : gRemain;
      }
    } else if (end > 0 && end - now < 7 * 86_400_000) {
      expiring += cSize > 0 ? cRemain : gRemain;
    }
  }

  return {
    total: remain, // 剩余（UI 里叫"积分"）
    remaining: remain,
    used,
    size,
    expiring,
    packages: accounts.length,
  };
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

  // agents 形态：把每个 agent 的 models 摊平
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

module.exports = WorkbuddyProviderPlugin;
module.exports.WorkbuddyProviderPlugin = WorkbuddyProviderPlugin;
module.exports.WorkbuddyAdapter = WorkbuddyAdapter;
