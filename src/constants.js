/**
 * 常量与平台判定
 *
 * 上游是腾讯 CodeBuddy / WorkBuddy 的 OpenAI 兼容接口。同一套 API 部署在两个域：
 *   cn      https://copilot.tencent.com       （CodeBuddy 国内版）
 *   global  https://www.workbuddy.ai          （WorkBuddy 国际版）
 * 计费/签到域（billing）CN 在 https://www.codebuddy.cn。
 *
 * 没有请求签名：真实性全靠请求头指纹（X-CodeBuddy-Request / X-Machine-ID 等）。
 * 这是与 marvis 最大的区别 —— 不需要独立签名进程，纯 Node 就能跑。
 */
'use strict';

const crypto = require('crypto');

const CHAT_PATH = '/v2/chat/completions';
const REFRESH_PATH = '/v2/plugin/auth/token/refresh';

const BASE = {
  cn: {
    chat: 'https://copilot.tencent.com',
    billing: 'https://www.codebuddy.cn',
  },
  global: {
    chat: 'https://www.workbuddy.ai',
    billing: 'https://www.workbuddy.ai',
  },
};

/** 客户端版本：出站 UA 与 X-IDE-Version 都取这个值（对齐官方 5.8.3 分发包） */
const CLIENT_VERSION = '5.8.3';
const CLI_VERSION = '2.161.0';

/** 业务 ID（签名头用，与 marvis 无关，这里是 workbuddy 自己的） */
const BUSINESS_ID = 'marvis_client';

/** 默认在途上限：cn 3 / global 2（global 域风控更紧） */
const DEFAULT_MAX_IN_FLIGHT = { cn: 3, global: 2 };

/** 软冷却基数与封顶 */
const SOFT_COOLDOWN_BASE_MS = 600_000; // 10min
const SOFT_COOLDOWN_MAX_MS = 7_200_000; // 2h
const WAF_COOLDOWN_BASE_MS = 60_000; // 60s
const NOT_FOUND_COOLDOWN_MS = 60_000;
const BREAKER_THRESHOLD = 3;
const BREAKER_COOLDOWN_MS = 1_800_000; // 30min
const BREAKER_COOLDOWN_MAX_MS = 21_600_000; // 6h
const DEGRADE_THRESHOLD = 5;
const DEGRADE_COOLDOWN_MS = 600_000; // 10min

/** 选号参数 */
const MIN_PICK_GAP_MS = 100; // 防撞号窗口
const PICK_TOP_N = 5; // 短名单长度
const IDLE_WEIGHT_PER_HOUR = 0.5;
const IDLE_WEIGHT_MAX = 5;

/** 会话粘性 */
const STICKY_TTL_MS = 30 * 60_000;

/** token 提前刷新窗口 */
const REFRESH_SKEW_MS = 10 * 60_000;

/** 单请求最大换号次数 */
const MAX_ROTATE = 3;

/* ---------------------------- realm ---------------------------- */

/**
 * 判定账号的 realm。
 *
 * 优先级：显式 realm 字段 → domain 后缀 → cn。
 * 与 workbuddy2api 的 auth.Realm() 保持一致：domain 是 *.workbuddy.ai 即 global。
 */
function realmOf(acct) {
  if (!acct) return 'cn';
  const r = String(acct.realm || acct.auth?.realm || '').toLowerCase();
  if (r === 'global' || r === 'cn') return r;
  const d = String(acct.domain || acct.auth?.domain || '').toLowerCase();
  if (d.includes('workbuddy.ai')) return 'global';
  return 'cn';
}

/**
 * 解析模型名里的 realm 前缀。
 *
 * guada 的 model id 格式是 `<providerInstanceId>:<modelName>`，而我们的
 * modelName 本身可能带 realm 前缀，所以实际到达 adapter 的可能是：
 *   "workbuddy:cn:glm-5.3"        → ('cn',     'glm-5.3')  ← guada 常态
 *   "workbuddy-2:global:gpt-5.6"  → ('global', 'gpt-5.6')
 *   "cn:glm-5.3"                  → ('cn',     'glm-5.3')
 *   "global:gpt-5.6"              → ('global', 'gpt-5.6')
 *   "glm-5.3"                     → ('cn',     'glm-5.3')  ← 裸名默认 cn
 *   "workbuddy/global:gpt-5.6"    → ('global', 'gpt-5.6')  ← workbuddy-suite 风格
 *
 * 关键：**只有 `cn` / `global` 才是 realm 标记**。其它前缀（尤其是 provider
 * instance id）必须剥掉一层后继续解析，否则会把整个字符串当成模型名发给上游。
 */
function resolveModel(model) {
  let m = String(model || '').trim();

  // 循环剥离前缀，直到遇到非 realm 的裸模型名
  // 最多剥 3 层，防御畸形输入导致死循环
  for (let i = 0; i < 3; i += 1) {
    // "workbuddy/global:gpt-5.6" 风格：先按 / 切
    const slash = m.indexOf('/');
    if (slash >= 0) {
      m = m.slice(slash + 1);
      continue;
    }
    const colon = m.indexOf(':');
    if (colon < 0) break; // 无前缀，结束
    const prefix = m.slice(0, colon).toLowerCase();
    const rest = m.slice(colon + 1);
    if (prefix === 'cn' || prefix === 'global') {
      // 找到 realm 标记
      return { realm: prefix, bare: rest };
    }
    // 非 realm 前缀（provider instance id）→ 剥掉继续
    m = rest;
  }

  return { realm: 'cn', bare: m };
}

/* ---------------------------- 指纹头 ---------------------------- */

/**
 * 账号级稳定设备 ID：sha256("wb2a:" + purpose + ":" + uid)[:18]
 *
 * 与 workbuddy2api 的 deriveAccountStableID 完全一致 —— 这是它验证过的形态，
 * 换成别的派生方式可能触发风控。
 */
function deriveAccountStableId(uid, purpose) {
  return crypto
    .createHash('sha256')
    .update(`wb2a:${purpose}:${uid}`, 'utf8')
    .digest('hex')
    .slice(0, 18);
}

/** 出站 User-Agent：三段式 WorkBuddy/<ver> <brand>/<ver> CLI/<cliVer> */
function userAgent(realm) {
  const brand = realm === 'global' ? 'WorkBuddy AI' : 'WorkBuddy';
  return `WorkBuddy/${CLIENT_VERSION} ${brand}/${CLIENT_VERSION} CLI/${CLI_VERSION}`;
}

/** Origin/Referer 按 realm 切换 */
function originFor(realm) {
  return realm === 'global' ? 'https://www.workbuddy.ai' : 'https://www.codebuddy.cn';
}

/** Accept-Language 按 realm 切换 */
function acceptLanguageFor(realm) {
  return realm === 'global' ? 'en-US' : 'zh-CN';
}

/* ---------------------------- 杂项 ---------------------------- */

/** 4 位数字随机串（部分头需要） */
function randomNonce() {
  return String(1000 + Math.floor(Math.random() * 9000));
}

function uuid() {
  return crypto.randomUUID();
}

function truncate(s, n = 200) {
  const str = String(s == null ? '' : s);
  return str.length > n ? `${str.slice(0, n)}…` : str;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 指数退避 + 抖动：base * 2^i，上限 4s，±30% 抖动 */
function backoffDelay(attempt, baseMs = 200) {
  const raw = Math.min(baseMs * 2 ** attempt, 4000);
  const jitter = raw * 0.3 * (Math.random() * 2 - 1);
  return Math.max(0, Math.round(raw + jitter));
}

/** 下一个北京时间次日 04:00（积分恢复时间，签到任务 09/21 点） */
function nextFourAM(now = Date.now()) {
  const CN_OFFSET = 8 * 3600_000;
  const cn = new Date(now + CN_OFFSET);
  const base = Date.UTC(cn.getUTCFullYear(), cn.getUTCMonth(), cn.getUTCDate(), 4, 0, 0) - CN_OFFSET;
  return base <= now ? base + 86_400_000 : base;
}

module.exports = {
  CHAT_PATH,
  REFRESH_PATH,
  BASE,
  CLIENT_VERSION,
  CLI_VERSION,
  BUSINESS_ID,
  DEFAULT_MAX_IN_FLIGHT,
  SOFT_COOLDOWN_BASE_MS,
  SOFT_COOLDOWN_MAX_MS,
  WAF_COOLDOWN_BASE_MS,
  NOT_FOUND_COOLDOWN_MS,
  BREAKER_THRESHOLD,
  BREAKER_COOLDOWN_MS,
  BREAKER_COOLDOWN_MAX_MS,
  DEGRADE_THRESHOLD,
  DEGRADE_COOLDOWN_MS,
  MIN_PICK_GAP_MS,
  PICK_TOP_N,
  IDLE_WEIGHT_PER_HOUR,
  IDLE_WEIGHT_MAX,
  STICKY_TTL_MS,
  REFRESH_SKEW_MS,
  MAX_ROTATE,
  realmOf,
  resolveModel,
  deriveAccountStableId,
  userAgent,
  originFor,
  acceptLanguageFor,
  randomNonce,
  uuid,
  truncate,
  sleep,
  backoffDelay,
  nextFourAM,
};
