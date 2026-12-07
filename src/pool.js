/**
 * 账户池：选号 / 冷却 / 熔断 / 降权 / 在途租约 / 持久化
 *
 * 复刻 workbuddy2api internal/pool 的核心语义。每个机制都保留原实现的
 * 设计意图注释，避免后来者"优化"掉踩过坑的边界。
 *
 * 健康判定（缺一不可）：
 *   - 未禁用（disabled / manualDisabled 任一为真即不可用）
 *   - 未在冷却（until 未到）
 *   - 未熔断（breakerUntil 未到）
 *   - 未降权（degradeUntil 未到）
 *   - 在途未满
 *   - 该模型未被单独冷却（模型级 6004 豁免）
 */
'use strict';

const C = require('./constants');
const { ErrKind } = require('./classify');

/** 单个账户的运行态（持久化形状） */
function emptyEntry() {
  return {
    credits: 0,
    creditsExpiring: 0,
    disabled: false,
    disabledReason: '',
    manualDisabled: false,
    until: 0, // 冷却截止（ms）
    coolKind: '', // 'hard_credit' | 'soft_rate' | 'waf' | 'not_found'
    reason: '',
    softStreak: 0, // 连续软冷却次数（指数退避）
    consecutiveFails: 0, // 连续失败（降权）
    degradeUntil: 0,
    breakerFails: 0, // 连续 5xx（熔断）
    breakerUntil: 0,
    sessionDeadFails: 0, // 连续 12153
    modelCooldowns: {}, // model → {until, resetAt, reason}
    modelCosts: {}, // model → {costPer1k, lastSeen, samples}
    lastUsed: 0,
    usedSeq: 0,
    successCount: 0,
    errTotal: 0,
  };
}

class Pool {
  /**
   * @param {object} opts
   * @param {Array} opts.accounts  账户数组（含 filePath）
   * @param {object} opts.state    持久化状态 {accounts:{uid:entry}}
   * @param {object} opts.store    Store 实例（用于落盘）
   * @param {object} [opts.limits] 覆盖在途上限 {cn, global}
   */
  constructor(opts) {
    this.accounts = new Map(); // uid → account
    this.entries = new Map(); // uid → entry
    this.store = opts.store || null;
    this.limits = { ...C.DEFAULT_MAX_IN_FLIGHT, ...(opts.limits || {}) };
    this.inFlight = new Map(); // uid → count
    this.pickSeq = 0;
    this._rng = Math.random;

    const saved = (opts.state && opts.state.accounts) || {};
    for (const a of opts.accounts || []) {
      this.accounts.set(a.uid, a);
      this.entries.set(a.uid, { ...emptyEntry(), ...(saved[a.uid] || {}) });
      this.inFlight.set(a.uid, 0);
    }
    this._pruneStale();
  }

  /** 清理不再存在的账户的运行态（账户文件被删了） */
  _pruneStale() {
    for (const uid of this.entries.keys()) {
      if (!this.accounts.has(uid)) this.entries.delete(uid);
    }
    for (const uid of this.inFlight.keys()) {
      if (!this.accounts.has(uid)) this.inFlight.delete(uid);
    }
  }

  /* ---------------------------- 账户增删 ---------------------------- */

  upsertAccount(a) {
    this.accounts.set(a.uid, a);
    if (!this.entries.has(a.uid)) this.entries.set(a.uid, emptyEntry());
    if (!this.inFlight.has(a.uid)) this.inFlight.set(a.uid, 0);
    this.touch();
    return a;
  }

  removeAccount(uid) {
    this.accounts.delete(uid);
    this.entries.delete(uid);
    this.inFlight.delete(uid);
    this.touch();
  }

  getAccount(uid) {
    return this.accounts.get(uid) || null;
  }

  getEntry(uid) {
    return this.entries.get(uid) || null;
  }

  listAccounts() {
    return [...this.accounts.values()];
  }

  touch() {
    if (this.store) this.store.markDirty(() => this.snapshotState());
  }

  snapshotState() {
    const accounts = {};
    for (const [uid, e] of this.entries) accounts[uid] = e;
    return { accounts };
  }

  /* ---------------------------- 健康判定 ---------------------------- */

  /**
   * 账号级健康：未禁用、未冷却、未熔断、未降权、**token 未过期**。
   *
   * token 检查是必须的：过期的 access token 会被上游直接 401，而
   * 401 走 AccountFault 会误把账号永久禁用。这里提前排除，让选号跳过它
   * （如果它有 refresh token，adapter 会在选中后自动续期；但完全过期的
   * access token 连续期都不该先发请求）。
   *
   * 例外：有 refresh token 且已过期的账号仍算「可修」，但选号时优先选
   * 真能直接用的。所以这里返回 false，由 adapter 的续期路径处理——
   * 实际上 better 的做法是：过期的跳过，除非池里没有别的选择。
   */
  healthy(uid, now = Date.now()) {
    const e = this.entries.get(uid);
    if (!e) return false;
    if (e.disabled || e.manualDisabled) return false;
    if (e.until > now) return false;
    if (e.breakerUntil > now) return false;
    if (e.degradeUntil > now) return false;
    // token 已过期且无法续期 → 不可用
    const a = this.accounts.get(uid);
    if (a && a.expiresAt && a.expiresAt < now && !a.refreshToken) return false;
    return true;
  }

  /**
   * 强制可用性：token 已过期但有 refresh token 的账号算「可修」，
   * 供全冷却兜底时使用（adapter 选中后会先续期）。
   */
  repairable(uid, now = Date.now()) {
    const e = this.entries.get(uid);
    if (!e) return false;
    if (e.disabled || e.manualDisabled) return false;
    if (e.until > now || e.breakerUntil > now || e.degradeUntil > now) return false;
    return true;
  }

  /** 模型级健康：账号级健康 + 该模型未被单独冷却 */
  healthyForModel(uid, model, now = Date.now()) {
    if (!this.healthy(uid, now)) return false;
    const e = this.entries.get(uid);
    const mc = e.modelCooldowns && e.modelCooldowns[model];
    if (mc && mc.until > now) return false;
    return true;
  }

  /** 在途是否已满 */
  inFlightFull(uid) {
    const a = this.accounts.get(uid);
    if (!a) return true;
    const limit = this.limits[C.realmOf(a)] || C.DEFAULT_MAX_IN_FLIGHT.cn;
    return (this.inFlight.get(uid) || 0) >= limit;
  }

  /**
   * 是否需要先续期才能用（token 已过期）。
   *
   * 选号时把它当作**软降级**：优先选不需要续期的账户，只有在没有别的
   * 选择时才选它（它会先续期再发请求，多一次往返）。
   *
   * 为什么不直接排除：如果池里只剩这种账户，排除会导致完全不可用；
   * 而续期可能仍然成功（比如长时间没请求但 refresh token 还有效）。
   */
  needsRepairFirst(uid, now = Date.now()) {
    const a = this.accounts.get(uid);
    if (!a) return false;
    return !!(a.expiresAt && a.expiresAt < now);
  }

  /* ---------------------------- 在途租约 ---------------------------- */

  /** 占一个名额。满额返回 false（调用方换号）。 */
  acquire(uid) {
    const a = this.accounts.get(uid);
    if (!a) return false;
    const limit = this.limits[C.realmOf(a)] || C.DEFAULT_MAX_IN_FLIGHT.cn;
    const cur = this.inFlight.get(uid) || 0;
    if (cur >= limit) return false;
    this.inFlight.set(uid, cur + 1);
    return true;
  }

  /** 释放名额（幂等，不会扣成负数） */
  release(uid) {
    const cur = this.inFlight.get(uid) || 0;
    if (cur > 0) this.inFlight.set(uid, cur - 1);
  }

  getInFlight(uid) {
    return this.inFlight.get(uid) || 0;
  }

  /* ---------------------------- 选号 ---------------------------- */

  /**
   * 选一个账户。
   *
   * 策略（对齐 workbuddy2api Pool.pick）：
   *   1. 过滤：realm 匹配、健康（模型级）、未在途满、未被 tried 排除
   *   2. 成本分层：tier 0（实测免费）> tier 1（未知）> tier 2（实测付费）
   *   3. 权重 = 1 + credits/maxCredits*10 + 闲置加成
   *   4. 排序取 Top5，在 Top5 内加权随机
   *   5. 防撞号：跳过 100ms 内刚被选中的（除非 Top5 全刚用过 → LRU 兜底）
   *   6. 无健康候选 → 从冷却账户里取最早恢复的（禁用的永不参与兜底）
   *
   * @param {object} opts
   * @param {string} opts.realm
   * @param {string} [opts.model]
   * @param {Set<string>} [opts.tried]  本次请求已试过的 uid
   * @returns {object|null} account
   */
  pick(opts = {}) {
    const now = Date.now();
    const realm = opts.realm || 'cn';
    const model = opts.model || '';
    const tried = opts.tried || null;

    // 惰性清理过期条目
    for (const e of this.entries.values()) this._pruneExpired(e, now);

    const candidates = [];
    const needRepair = []; // token 已过期、需要先续期的
    for (const [uid, a] of this.accounts) {
      if (tried && tried.has(uid)) continue;
      if (C.realmOf(a) !== realm) continue;
      const ok = model ? this.healthyForModel(uid, model, now) : this.healthy(uid, now);
      if (!ok) continue;
      if (this.inFlightFull(uid)) continue;
      const c = { uid, a, e: this.entries.get(uid) };
      // 软降级：token 已过期的排后面（会多一次续期往返）
      if (this.needsRepairFirst(uid, now)) needRepair.push(c);
      else candidates.push(c);
    }

    // 有可直接用的账户就不用需要续期的
    if (!candidates.length && needRepair.length) {
      candidates.push(...needRepair);
    }

    if (!candidates.length) {
      return this._pickFallback(tried, realm, now);
    }

    // 成本分层：优先实测免费的
    const tiered = this._applyCostTier(candidates, model);
    const pool = tiered.length ? tiered : candidates;

    // 权重计算
    const maxCredits = Math.max(1, ...pool.map((c) => c.e.credits || 0));
    for (const c of pool) {
      c.weight = this._weightOf(c.e, maxCredits, now);
    }

    // 排序取 Top5
    pool.sort((x, y) => y.weight - x.weight);
    const top = pool.slice(0, C.PICK_TOP_N);

    // 防撞号：优先选 100ms 内没被用过的
    const fresh = top.filter((c) => now - (c.e.lastUsed || 0) >= C.MIN_PICK_GAP_MS);
    const finalists = fresh.length ? fresh : top;

    // 加权随机
    const chosen = fresh.length
      ? this._pickWeighted(finalists)
      : // Top5 全刚用过 → 取 LRU（usedSeq 最小，避免时钟精度问题）
        finalists.reduce((min, c) => ((c.e.usedSeq || 0) < (min.e.usedSeq || 0) ? c : min), finalists[0]);

    this._markUsed(chosen.uid, chosen.e);
    return chosen.a;
  }

  /** 按成本分层过滤：tier 0（免费）> tier 1（未知）> tier 2（付费） */
  _applyCostTier(candidates, model) {
    if (!model) return candidates;
    const now = Date.now();
    const buckets = { 0: [], 1: [], 2: [] };
    for (const c of candidates) {
      const mc = c.e.modelCosts && c.e.modelCosts[model];
      let tier = 1; // 未知
      if (mc && now - (mc.lastSeen || 0) < 3600_000) {
        tier = (mc.costPer1k || 0) <= 0 ? 0 : 2;
      }
      buckets[tier].push(c);
    }
    if (buckets[0].length) return buckets[0];
    if (buckets[1].length) return buckets[1];
    // tier 2 按单价升序（便宜的优先）
    buckets[2].sort((x, y) => {
      const cx = (x.e.modelCosts?.[model]?.costPer1k || 0);
      const cy = (y.e.modelCosts?.[model]?.costPer1k || 0);
      return cx - cy;
    });
    return buckets[2];
  }

  /** 三因子权重：基础 1 + 积分占比 * 10 + 闲置加成 */
  _weightOf(e, maxCredits, now) {
    const creditFactor = maxCredits > 0 ? ((e.credits || 0) / maxCredits) * 10 : 0;
    const idleHours = e.lastUsed ? (now - e.lastUsed) / 3600_000 : 24;
    const idleFactor = Math.min(idleHours * C.IDLE_WEIGHT_PER_HOUR, C.IDLE_WEIGHT_MAX);
    return 1 + creditFactor + idleFactor;
  }

  /** 加权随机（轮盘赌） */
  _pickWeighted(list) {
    const total = list.reduce((s, c) => s + (c.weight || 0), 0);
    if (total <= 0) return list[0];
    let r = this._rng() * total;
    for (const c of list) {
      r -= c.weight || 0;
      if (r <= 0) return c;
    }
    return list[list.length - 1];
  }

  /** 全冷却兜底：取最早恢复的（禁用/手动禁用的永不参与） */
  _pickFallback(tried, realm, now) {
    let best = null;
    for (const [uid, a] of this.accounts) {
      if (tried && tried.has(uid)) continue;
      if (C.realmOf(a) !== realm) continue;
      const e = this.entries.get(uid);
      if (!e) continue;
      if (e.disabled || e.manualDisabled) continue;
      // 硬冷却（余额耗尽）不参与兜底 —— 它等不到自愈
      if (e.coolKind === ErrKind.HardCredit && e.until > now) continue;
      const until = Math.max(e.until || 0, e.breakerUntil || 0, e.degradeUntil || 0);
      if (!best || until < best.until) best = { uid, a, e, until };
    }
    if (!best) return null;
    this._markUsed(best.uid, best.e);
    return best.a;
  }

  /** 记录选中（lastUsed + 单调序号，后者用于 LRU 兜底，避免时钟精度问题） */
  _markUsed(uid, e) {
    e.lastUsed = Date.now();
    this.pickSeq += 1;
    e.usedSeq = this.pickSeq;
    this.touch();
  }

  /** 清理过期的模型级冷却与成本台账（map 不无限膨胀） */
  _pruneExpired(e, now) {
    if (e.modelCooldowns) {
      for (const [m, v] of Object.entries(e.modelCooldowns)) {
        if (!v || v.until <= now) delete e.modelCooldowns[m];
      }
    }
    if (e.modelCosts) {
      for (const [m, v] of Object.entries(e.modelCosts)) {
        if (!v || now - (v.lastSeen || 0) > 86_400_000) delete e.modelCosts[m];
      }
    }
  }

  /* ---------------------------- 惩罚 ---------------------------- */

  /**
   * 按错误类别施加惩罚。
   *
   * 与 workbuddy2api applyErrorPolicy 逐条对齐：
   *   hard_credit    → 冷却到次日 04:00（等签到恢复）
   *   soft_rate      → 优先 body 重置墙钟；其次 Retry-After；最后指数退避
   *   model 6004     → 只冷却该模型（切模型可用）
   *   session_dead   → 连续 3 次才禁用（单次可能是临时触发）
   *   account_fault  → 立即禁用（需重新登录）
   *   model_blocked  → 该 (账号,模型) 负缓存 6h
   *   not_found      → 固定 60s
   *   server         → 熔断计数
   *   waf_block      → 60s ± 25% 抖动
   *   client/transport → 连败降权
   *   内容/参数/超限/图片 → 不罚号（请求本身的问题）
   *
   * @param {string} uid
   * @param {string} kind    ErrKind
   * @param {object} ctx     {model, resetAt, retryAfter, reason}
   */
  penalize(uid, kind, ctx = {}) {
    const e = this.entries.get(uid);
    if (!e) return;
    const now = Date.now();
    const model = ctx.model || '';

    switch (kind) {
      case ErrKind.HardCredit:
        // 积分耗尽：冷却到次日 04:00。这是硬冷却，兜底也不该选它
        e.until = C.nextFourAM(now);
        e.coolKind = ErrKind.HardCredit;
        e.reason = ctx.reason || '余额不足';
        e.softStreak = 0;
        break;

      case ErrKind.SoftRate: {
        // 模型级 6004：只冷却该模型，账号整体仍可用
        if (model && ctx.isModelRateLimit) {
          const until = this._cappedSoftUntil(now, ctx.resetAt);
          e.modelCooldowns[model] = {
            until,
            resetAt: ctx.resetAt || 0,
            reason: ctx.reason || '6004 model rate limit',
          };
          break;
        }
        // 账号级限流：重置墙钟优先 → Retry-After → 指数退避
        if (ctx.resetAt) {
          e.until = this._cappedSoftUntil(now, ctx.resetAt);
          e.reason = ctx.reason || '429 rate limit';
          // 有明确重置时间时不推进 streak（不指数堆加）
        } else if (ctx.retryAfter) {
          e.until = this._cappedSoftUntil(now, ctx.retryAfter);
          e.reason = ctx.reason || '429 rate limit (retry-after)';
        } else {
          // 已在软冷却中的兜底探测不翻倍 —— 否则重试会把冷却越堆越厚
          if (e.coolKind !== ErrKind.SoftRate || e.until <= now) {
            const d = this._softDuration(C.SOFT_COOLDOWN_BASE_MS, e.softStreak + 1);
            e.softStreak += 1;
            e.until = now + d;
          }
          e.reason = ctx.reason || '429 rate limit';
        }
        e.coolKind = ErrKind.SoftRate;
        e.modelCooldowns = {}; // 账号级冷却：清空模型豁免
        break;
      }

      case ErrKind.WafBlock: {
        const base = C.WAF_COOLDOWN_BASE_MS * (0.75 + Math.random() * 0.5); // ±25%
        e.until = ctx.retryAfter
          ? this._cappedSoftUntil(now, ctx.retryAfter)
          : now + base;
        e.coolKind = ErrKind.WafBlock;
        e.reason = ctx.reason || 'waf 403 block';
        break;
      }

      case ErrKind.SessionDead:
        // 单次不杀号（可能是临时触发），连续 3 次才禁用
        e.sessionDeadFails = (e.sessionDeadFails || 0) + 1;
        if (e.sessionDeadFails >= 3) {
          e.disabled = true;
          e.disabledReason = '12153 session dead（连续 3 次）';
        }
        e.errTotal = (e.errTotal || 0) + 1;
        break;

      case ErrKind.AccountFault:
        e.disabled = true;
        e.disabledReason = ctx.reason || '账号级故障（11140/14017），需重新登录';
        break;

      case ErrKind.ModelBlocked:
        if (model) {
          e.modelCooldowns[model] = {
            until: now + 6 * 3600_000,
            resetAt: 0,
            reason: ctx.reason || '11102 model not available',
          };
        }
        break;

      case ErrKind.NotFound:
        e.until = now + C.NOT_FOUND_COOLDOWN_MS;
        e.coolKind = ErrKind.NotFound;
        e.reason = '404 not found';
        break;

      case ErrKind.Server: {
        // 熔断：3 次连败 → 30min 起，指数到 6h
        e.breakerFails = (e.breakerFails || 0) + 1;
        e.errTotal = (e.errTotal || 0) + 1;
        if (e.breakerFails >= C.BREAKER_THRESHOLD) {
          const shift = Math.min(e.breakerFails - C.BREAKER_THRESHOLD, 4);
          const d = Math.min(C.BREAKER_COOLDOWN_MS << shift, C.BREAKER_COOLDOWN_MAX_MS);
          e.breakerUntil = now + d;
          e.reason = `5xx 熔断 ${Math.round(d / 60000)}min`;
        }
        break;
      }

      case ErrKind.Client:
      case ErrKind.Transport:
        // 连败降权：5 次 → 10min 出池
        e.consecutiveFails = (e.consecutiveFails || 0) + 1;
        e.errTotal = (e.errTotal || 0) + 1;
        if (e.consecutiveFails >= C.DEGRADE_THRESHOLD) {
          e.degradeUntil = now + C.DEGRADE_COOLDOWN_MS;
          e.reason = 'consecutive failures';
        }
        break;

      // 请求本身的问题：不罚号
      case ErrKind.ContentBlocked:
      case ErrKind.PromptTooLong:
      case ErrKind.ImageInvalid:
      case ErrKind.BadParams:
      case ErrKind.None:
      default:
        return;
    }

    this.touch();
  }

  /** 成功：清连败计数、恢复冷却 */
  noteSuccess(uid) {
    const e = this.entries.get(uid);
    if (!e) return;
    e.successCount = (e.successCount || 0) + 1;
    e.consecutiveFails = 0;
    e.breakerFails = 0;
    e.sessionDeadFails = 0;
    e.softStreak = 0;
    if (e.until && e.coolKind !== ErrKind.HardCredit) {
      e.until = 0;
      e.coolKind = '';
      e.reason = '';
    }
    this.touch();
  }

  /** 软冷却封顶：不超过 now + SOFT_COOLDOWN_MAX_MS */
  _cappedSoftUntil(now, target) {
    const cap = now + C.SOFT_COOLDOWN_MAX_MS;
    if (!target) return now + C.SOFT_COOLDOWN_BASE_MS;
    if (target > cap) return cap;
    if (target > now) return target;
    return now + 1; // 已过期 → 立即恢复
  }

  /** 指数退避：base << (streak-1)，封顶 SOFT_COOLDOWN_MAX_MS */
  _softDuration(base, streak) {
    if (streak <= 1) return base;
    const shift = Math.min(streak - 1, 6);
    const d = base << shift;
    return d > 0 && d < C.SOFT_COOLDOWN_MAX_MS ? d : C.SOFT_COOLDOWN_MAX_MS;
  }

  /* ---------------------------- 手动操作 ---------------------------- */

  setCredits(uid, credits, expiring = 0) {
    const e = this.entries.get(uid);
    if (!e) return;
    e.credits = Number(credits) || 0;
    e.creditsExpiring = Number(expiring) || 0;
    this.touch();
  }

  setManualDisabled(uid, disabled) {
    const e = this.entries.get(uid);
    if (!e) return;
    e.manualDisabled = !!disabled;
    if (!disabled) {
      // 手动启用时清掉系统判定的禁用，让它真的能用
      e.disabled = false;
      e.disabledReason = '';
      e.sessionDeadFails = 0;
    }
    this.touch();
  }

  /** 恢复一个被系统禁用的账号（保留 manualDisabled） */
  revive(uid) {
    const e = this.entries.get(uid);
    if (!e) return;
    e.disabled = false;
    e.disabledReason = '';
    e.until = 0;
    e.breakerUntil = 0;
    e.degradeUntil = 0;
    e.softStreak = 0;
    e.breakerFails = 0;
    e.consecutiveFails = 0;
    e.sessionDeadFails = 0;
    e.modelCooldowns = {};
    this.touch();
  }

  /** 记录模型成本（costPer1k 为 0 表示实测免费） */
  noteModelCost(uid, model, costPer1k) {
    const e = this.entries.get(uid);
    if (!e || !model) return;
    const prev = e.modelCosts[model] || { costPer1k: 0, lastSeen: 0, samples: 0 };
    const samples = (prev.samples || 0) + 1;
    // 滑动平均，避免单次异常值主导
    const avg = prev.samples ? (prev.costPer1k * prev.samples + costPer1k) / samples : costPer1k;
    e.modelCosts[model] = { costPer1k: avg, lastSeen: Date.now(), samples };
    this.touch();
  }

  /* ---------------------------- 快照（UI 用） ---------------------------- */

  snapshot() {
    const now = Date.now();
    return this.listAccounts().map((a) => {
      const e = this.entries.get(a.uid) || emptyEntry();
      const until = Math.max(e.until || 0, e.breakerUntil || 0, e.degradeUntil || 0);
      return {
        uid: a.uid,
        nickname: a.nickname || '',
        realm: C.realmOf(a),
        enterpriseId: a.enterpriseId || '',
        credits: e.credits || 0,
        creditsExpiring: e.creditsExpiring || 0,
        healthy: this.healthy(a.uid, now),
        inFlight: this.getInFlight(a.uid),
        disabled: !!e.disabled,
        disabledReason: e.disabledReason || '',
        manualDisabled: !!e.manualDisabled,
        cooling: until > now,
        coolKind: e.coolKind || '',
        coolRemainingMs: Math.max(0, until - now),
        reason: e.reason || '',
        lastUsed: e.lastUsed || 0,
        successCount: e.successCount || 0,
        errTotal: e.errTotal || 0,
        expiresAt: a.expiresAt || 0,
        needsRefresh: require('./account').needsRefresh(a),
        hasRefreshToken: !!a.refreshToken,
        // token 已过期（且无 refresh token 可修）→ UI 显示"token 已过期"
        tokenExpired: !!(a.expiresAt && a.expiresAt < now),
        repairable: this.repairable(a.uid, now),
      };
    });
  }

  /** 可服务账户数（供健康检查） */
  servableCount(realm) {
    let n = 0;
    for (const uid of this.accounts.keys()) {
      if (realm && C.realmOf(this.accounts.get(uid)) !== realm) continue;
      if (this.healthy(uid)) n += 1;
    }
    return n;
  }
}

module.exports = { Pool, emptyEntry };
