/**
 * OAuth 设备授权登录
 *
 * 流程（三步，浏览器扫码）：
 *   1. POST /v2/plugin/auth/state?platform=CLI  → {state, authUrl}
 *   2. 用系统浏览器打开 authUrl，用户登录
 *   3. GET /v2/plugin/auth/token?state=<state>  → {accessToken, refreshToken, expiresIn, domain}
 *   4. GET /v2/plugin/login/account?state=<state> （带 Bearer）→ {uid, enterpriseId, nickname}
 *
 * 注意 state 有时效（通常 5 分钟内完成），且 url 与 poll 必须同一 realm。
 */
'use strict';

const { exec } = require('child_process');

const C = require('./constants');
const account = require('./account');

/**
 * 第一步：申请 state 与授权 URL。
 *
 * @param {'cn'|'global'} realm
 * @returns {Promise<{state:string, authUrl:string, realm:string}>}
 */
async function startLogin(realm = 'cn') {
  const r = realm === 'global' ? 'global' : 'cn';
  const base = C.BASE[r].chat;
  const url = `${base}/v2/plugin/auth/state?platform=CLI`;

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': C.userAgent(r),
    Origin: C.originFor(r),
    Referer: `${C.originFor(r)}/`,
    'X-CodeBuddy-Request': '1',
    'Accept-Language': C.acceptLanguageFor(r),
  };

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: '{}',
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`申请登录态失败（${res.status}）：${C.truncate(text, 160)}`);
  }

  // 上游信封：{code:0, msg:"OK", data:{state, authUrl}}
  const d = json.data || json;
  if (!d.state || !d.authUrl) {
    throw new Error(`申请登录态失败：${C.truncate(text, 200)}`);
  }
  return { state: String(d.state), authUrl: String(d.authUrl), realm: r };
}

/**
 * 第三步：轮询换取 token。
 *
 * @param {string} state
 * @param {'cn'|'global'} realm
 * @returns {Promise<{accessToken, refreshToken, expiresIn, domain}|null>} null = 尚未完成
 */
async function pollToken(state, realm = 'cn') {
  const r = realm === 'global' ? 'global' : 'cn';
  const base = C.BASE[r].chat;
  const url = `${base}/v2/plugin/auth/token?state=${encodeURIComponent(state)}`;

  const headers = {
    Accept: 'application/json',
    'User-Agent': C.userAgent(r),
    Origin: C.originFor(r),
    Referer: `${C.originFor(r)}/`,
    'X-CodeBuddy-Request': '1',
    'Accept-Language': C.acceptLanguageFor(r),
  };

  let res;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    throw new Error(`轮询登录态失败：${e.message}`);
  }

  const text = await res.text();
  if (res.status >= 500) {
    throw new Error(`轮询登录态失败（${res.status}）：${C.truncate(text, 160)}`);
  }
  if (!res.ok) return null; // 4xx：登录尚未完成

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  // 上游信封：{code:0, data:{accessToken, refreshToken, expiresIn, domain}}
  const d = json.data || json;
  if (!d.accessToken) return null;
  return {
    accessToken: String(d.accessToken),
    refreshToken: d.refreshToken ? String(d.refreshToken) : '',
    expiresIn: Number(d.expiresIn || 0),
    domain: d.domain ? String(d.domain) : '',
  };
}

/**
 * 第四步：拿账号信息（uid/nickname）。失败不阻断——uid 可从 JWT 的 sub 取。
 *
 * @returns {Promise<{uid, enterpriseId, nickname}>}
 */
async function fetchAccountInfo(state, accessToken, realm = 'cn') {
  const r = realm === 'global' ? 'global' : 'cn';
  const base = C.BASE[r].chat;
  const url = `${base}/v2/plugin/login/account?state=${encodeURIComponent(state)}`;

  const headers = {
    Accept: 'application/json',
    Authorization: `Bearer ${accessToken}`,
    'User-Agent': C.userAgent(r),
    Origin: C.originFor(r),
    Referer: `${C.originFor(r)}/`,
    'X-CodeBuddy-Request': '1',
    'Accept-Language': C.acceptLanguageFor(r),
  };

  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return { uid: '', enterpriseId: '', nickname: '' };
    const json = await res.json();
    // 上游信封：{code:0, data:{uid, enterpriseId, nickname}}
    const d = json.data || json;
    return {
      uid: String(d.uid || ''),
      enterpriseId: String(d.enterpriseId || ''),
      nickname: String(d.nickname || ''),
    };
  } catch {
    return { uid: '', enterpriseId: '', nickname: '' };
  }
}

/** 从 accessToken 的 JWT payload 里取 uid（sub 字段） */
function uidFromJwt(token) {
  try {
    const parts = String(token).split('.');
    if (parts.length < 2) return '';
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return String(payload.sub || '');
  } catch {
    return '';
  }
}

/**
 * 完整登录：申请 → 打开浏览器 → 轮询 → 组装账户。
 *
 * @param {'cn'|'global'} realm
 * @param {object} [opts]
 * @param {boolean} [opts.openBrowser=true]
 * @param {number} [opts.timeoutMs=300000]  最长等待 5 分钟
 * @param {(state:string, url:string)=>void} [opts.onUrl]  拿到 URL 的回调（UI 显示）
 * @param {()=>boolean} [opts.isCancelled]
 * @returns {Promise<object>} Account
 */
async function login(realm = 'cn', opts = {}) {
  const { state, authUrl } = await startLogin(realm);
  const openBrowser = opts.openBrowser !== false;

  if (opts.onUrl) {
    try {
      opts.onUrl(state, authUrl);
    } catch {}
  }

  if (openBrowser) {
    try {
      await openInBrowser(authUrl);
    } catch {
      /* 打不开就让用户手动点，UI 上有 URL */
    }
  }

  const timeoutMs = opts.timeoutMs || 300_000;
  const deadline = Date.now() + timeoutMs;
  let interval = 2000;

  while (Date.now() < deadline) {
    if (opts.isCancelled && opts.isCancelled()) {
      throw new Error('登录已取消');
    }
    await C.sleep(interval);
    // 逐步拉长轮询间隔（2s → 5s），减少无谓请求
    interval = Math.min(interval + 500, 5000);

    const tok = await pollToken(state, realm);
    if (!tok) continue;

    const info = await fetchAccountInfo(state, tok.accessToken, realm);
    const uid = info.uid || uidFromJwt(tok.accessToken);
    if (!uid) throw new Error('登录成功但拿不到账号 uid，请重试');

    const now = Date.now();
    const expiresIn = tok.expiresIn;
    return {
      uid,
      enterpriseId: info.enterpriseId || '',
      nickname: info.nickname || '',
      accessToken: tok.accessToken,
      refreshToken: tok.refreshToken,
      expiresAt: expiresIn > 0 ? now + expiresIn * 1000 : account.expiresAtFromJwt(tok.accessToken),
      domain: tok.domain || (realm === 'global' ? 'www.workbuddy.ai' : 'www.codebuddy.cn'),
      realm: C.realmOf({ realm, domain: tok.domain }),
      deviceToken: '',
    };
  }

  throw new Error('登录超时（5 分钟未完成）。请重新发起登录。');
}

/** 用系统默认浏览器打开 URL */
function openInBrowser(url) {
  const cmd =
    process.platform === 'darwin'
      ? `open "${url}"`
      : process.platform === 'win32'
        ? `start "" "${url}"`
        : `xdg-open "${url}"`;
  return new Promise((resolve, reject) => {
    exec(cmd, (err) => (err ? reject(err) : resolve()));
  });
}

module.exports = {
  startLogin,
  pollToken,
  fetchAccountInfo,
  uidFromJwt,
  login,
  openInBrowser,
};
