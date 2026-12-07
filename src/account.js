/**
 * 账户模型：凭据、token 续期、原子落盘
 *
 * 文件格式与 workbuddy2api 的 auths/workbuddy-<uid>.json **完全一致**，
 * 这样两边可以互相导入账户文件。区别只在于：这里不写 FilePath 字段，
 * 由 store 层管理路径。
 *
 * ⚠ refresh_token 是单次性的：每次续期上游都会 rotate 一对新 token。
 * 如果同一个账户同时被两个服务（比如 NAS 上的 workbuddy2api + 这个插件）
 * 续期，先续的那个的 refresh_token 会被后一个用掉，导致前一个失效。
 * README 里会明确写这个坑。
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const C = require('./constants');

/**
 * 内部账户形状（扁平，便于使用）
 * @typedef {{
 *   uid: string, enterpriseId: string, nickname: string,
 *   accessToken: string, refreshToken: string, expiresAt: number,
 *   domain: string, realm: string, deviceToken: string,
 * }} Account
 */

/**
 * 把磁盘上的 auth 文件（嵌套或扁平两种形态）解析成内部 Account。
 *
 * 嵌套形态（官方插件 / workbuddy2api 写出的）：
 *   {"account":{"uid","enterpriseId","nickname"},
 *    "auth":{"accessToken","refreshToken","expiresAt","domain","realm"},
 *    "device_token":"..."}
 * 扁平形态（手写的）：
 *   {"accessToken","refreshToken","expiresAt","domain","realm","uid",...}
 *
 * @returns {Account|null}
 */
function parseAccount(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const nested = raw.account || raw.auth ? raw : null;
  const acct = nested ? raw.account || {} : raw;
  const auth = nested ? raw.auth || {} : raw;

  const uid = String(acct.uid || raw.uid || '').trim();
  if (!uid) return null;

  const accessToken = String(auth.accessToken || auth.access_token || '').trim();
  const refreshToken = String(auth.refreshToken || auth.refresh_token || '').trim();

  let expiresAt = Number(auth.expiresAt || auth.expires_at || 0);
  // 兼容秒/毫秒：< 1e12 视为秒
  if (expiresAt > 0 && expiresAt < 1e12) expiresAt *= 1000;

  const domain = String(auth.domain || '').trim();
  const realm = C.realmOf({ realm: auth.realm || raw.realm, domain });

  return {
    uid,
    enterpriseId: String(acct.enterpriseId || acct.enterprise_id || '').trim(),
    nickname: String(acct.nickname || '').trim(),
    accessToken,
    refreshToken,
    expiresAt,
    domain,
    realm,
    deviceToken: String(raw.device_token || raw.deviceToken || '').trim(),
  };
}

/** 内部 Account → 磁盘嵌套形态（与 workbuddy2api 一致） */
function serializeAccount(a) {
  const out = {
    account: {
      enterpriseId: a.enterpriseId || '',
      nickname: a.nickname || '',
      uid: a.uid,
    },
    auth: {
      accessToken: a.accessToken || '',
      refreshToken: a.refreshToken || '',
      expiresAt: a.expiresAt ? Math.floor(a.expiresAt / 1000) : 0,
      domain: a.domain || '',
      realm: a.realm || 'cn',
    },
  };
  if (a.deviceToken) out.device_token = a.deviceToken;
  return out;
}

/** token 是否即将过期（默认提前 10 分钟） */
function needsRefresh(a, skewMs = C.REFRESH_SKEW_MS) {
  if (!a.refreshToken) return false; // 没有 refresh token 就只能等它自然过期
  if (!a.expiresAt) return false; // 没有过期时间信息，不主动刷
  return a.expiresAt - Date.now() < skewMs;
}

/**
 * 续期 token。
 *
 * 上游：POST {chatBase}/v2/plugin/auth/token/refresh
 *   headers: X-Refresh-Token / X-Auth-Refresh-Source: plugin
 *   resp:    {accessToken, refreshToken, expiresIn, domain}
 *
 * 并发安全：同一账户的续期必须串行（refresh_token 单次性）。
 * 这里用 per-uid 的 Promise 链做进程内串行化。
 */
const refreshChains = new Map();

function refreshToken(a) {
  const prev = refreshChains.get(a.uid) || Promise.resolve();
  const next = prev.then(() => doRefresh(a)).finally(() => {
    // 链尾清理：避免 Map 无限增长（只在自己仍是链尾时删）
    if (refreshChains.get(a.uid) === next) refreshChains.delete(a.uid);
  });
  refreshChains.set(a.uid, next);
  return next;
}

async function doRefresh(a) {
  if (!a.refreshToken) throw new Error('没有 refresh token，无法续期');

  const realm = C.realmOf(a);
  const base = C.BASE[realm].chat;
  const url = `${base}${C.REFRESH_PATH}`;

  const headers = buildCommonHeaders(a, realm);
  headers['X-Refresh-Token'] = a.refreshToken;
  headers['X-Auth-Refresh-Source'] = 'plugin';
  if (a.enterpriseId) headers['X-Enterprise-Id'] = a.enterpriseId;

  const res = await fetch(url, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(30_000),
  });

  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`续期返回非 JSON（${res.status}）：${C.truncate(text, 160)}`);
  }

  // 上游信封：{code:0, data:{accessToken,...}}；也见过裸对象
  const d = json.data || json;
  if (!d.accessToken) {
    throw new Error(
      `续期失败（${res.status}）：${C.truncate(json.msg || json.message || text, 160)}`,
    );
  }

  const now = Date.now();
  const expiresIn = Number(d.expiresIn || 0);
  const next = {
    ...a,
    accessToken: String(d.accessToken),
    // 上游总会一起 rotate；空值时保留旧值（防御）
    refreshToken: d.refreshToken ? String(d.refreshToken) : a.refreshToken,
    domain: d.domain ? String(d.domain) : a.domain,
  };

  if (expiresIn > 0 && expiresIn < 10 * 365 * 86_400) {
    next.expiresAt = now + expiresIn * 1000;
  } else {
    next.expiresAt = a.expiresAt; // 脏值/缺省：保留旧值，避免把过期时间推到荒谬未来
  }
  next.realm = C.realmOf(next);

  return next;
}

/**
 * 组装公共请求头（指纹组）。
 *
 * 这些头是 workbuddy2api 验证过的形态，逐项都有依据：
 *   X-CodeBuddy-Request  官方客户端风控闸门头，所有 API 请求必带
 *   X-Machine-ID / X-Session-ID  按 uid 稳定派生的账号级设备头
 *   Origin/Referer/UA/Accept-Language  按 realm 切换
 */
function buildCommonHeaders(a, realm) {
  const uid = a.uid || '';
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    Origin: C.originFor(realm),
    Referer: `${C.originFor(realm)}/`,
    'User-Agent': C.userAgent(realm),
    'X-CodeBuddy-Request': '1',
    'Accept-Language': C.acceptLanguageFor(realm),
    'X-Machine-ID': C.deriveAccountStableId(uid, 'machine'),
    'X-Session-ID': C.deriveAccountStableId(uid, 'session'),
  };
  if (a.deviceToken) headers['X-Device-Token'] = a.deviceToken;
  return headers;
}

/**
 * 原子写账户文件（tmp + rename，0600）。
 * 与 workbuddy2api 的 SaveAtomic 同语义：中途崩溃不会留下半个文件。
 */
function saveAccountFile(filePath, a) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  const data = JSON.stringify(serializeAccount(a), null, 2);
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    /* Windows 上 chmod 可能失败，忽略 */
  }
}

/** 生成账户文件名（与 workbuddy2api 命名一致） */
function accountFileName(uid) {
  const safe = String(uid).replace(/[^A-Za-z0-9._-]/g, '_');
  return `workbuddy-${safe}.json`;
}

/** 从 JWT 里读过期时间（auth 文件缺 expiresAt 时的兜底） */
function expiresAtFromJwt(token) {
  try {
    const parts = String(token).split('.');
    if (parts.length < 2) return 0;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return payload.exp ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

module.exports = {
  parseAccount,
  serializeAccount,
  needsRefresh,
  refreshToken,
  buildCommonHeaders,
  saveAccountFile,
  accountFileName,
  expiresAtFromJwt,
};
