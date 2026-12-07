/**
 * 存储层：账户目录 + 池状态
 *
 * 布局（插件数据目录）：
 *   accounts/workbuddy-<uid>.json   每账户一文件，0600，原子写
 *   state.json                      池运行态（冷却/积分/统计）
 *
 * state.json 只存**运行态**，不存凭据 —— 凭据只在 accounts/ 里，
 * 避免同一份 token 存两处导致不一致。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const account = require('./account');
const C = require('./constants');

class Store {
  /**
   * @param {string} dataDir 插件数据目录（api.getDataDir()）
   */
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.accountsDir = path.join(dataDir, 'accounts');
    this.stateFile = path.join(dataDir, 'state.json');
    this._dirty = false;
    this._flushTimer = null;
    fs.mkdirSync(this.accountsDir, { recursive: true });
  }

  /* ---------------------------- 账户 ---------------------------- */

  /** 读所有账户。坏文件跳过并记入 errors（不因一个坏文件丢掉整个池）。 */
  loadAccounts() {
    const out = [];
    const errors = [];
    let files = [];
    try {
      files = fs.readdirSync(this.accountsDir).filter((f) => f.endsWith('.json'));
    } catch (e) {
      return { accounts: out, errors: [`读取账户目录失败：${e.message}`] };
    }

    for (const f of files) {
      const full = path.join(this.accountsDir, f);
      try {
        const raw = JSON.parse(fs.readFileSync(full, 'utf8'));
        const a = account.parseAccount(raw);
        if (!a) {
          errors.push(`${f}：缺少 uid`);
          continue;
        }
        // auth 文件没写 expiresAt 时，从 JWT 里补
        if (!a.expiresAt && a.accessToken) {
          a.expiresAt = account.expiresAtFromJwt(a.accessToken);
        }
        a.filePath = full;
        out.push(a);
      } catch (e) {
        errors.push(`${f}：${e.message}`);
      }
    }
    return { accounts: out, errors };
  }

  /** 写单个账户（原子） */
  saveAccount(a) {
    const filePath = a.filePath || path.join(this.accountsDir, account.accountFileName(a.uid));
    account.saveAccountFile(filePath, a);
    a.filePath = filePath;
    return filePath;
  }

  /** 删账户文件 */
  removeAccount(uid) {
    const filePath = path.join(this.accountsDir, account.accountFileName(uid));
    try {
      fs.unlinkSync(filePath);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 导入一份 auth 文件内容（JSON 对象或字符串）。
   * @returns {{ok:boolean, account?:object, error?:string}}
   */
  importAccount(raw) {
    let obj = raw;
    if (typeof raw === 'string') {
      try {
        obj = JSON.parse(raw);
      } catch (e) {
        return { ok: false, error: `不是合法 JSON：${e.message}` };
      }
    }
    const a = account.parseAccount(obj);
    if (!a) return { ok: false, error: '缺少 uid 字段' };
    if (!a.accessToken) return { ok: false, error: '缺少 accessToken' };
    if (!a.expiresAt && a.accessToken) a.expiresAt = account.expiresAtFromJwt(a.accessToken);
    this.saveAccount(a);
    return { ok: true, account: a };
  }

  /* ---------------------------- 池状态 ---------------------------- */

  /**
   * 读池状态。
   * 形状：{accounts: {uid: {credits, creditsExpiring, disabled, manualDisabled,
   *        until, coolKind, reason, softStreak, consecutiveFails, degradeUntil,
   *        breakerUntil, breakerFails, modelCooldowns:{model:{until,resetAt,reason}},
   *        modelCosts:{model:{costPer1k,lastSeen,samples}}, lastUsed, usedSeq,
   *        successCount, errTotal}}}
   */
  loadState() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (!raw || typeof raw !== 'object') return { accounts: {} };
      return { accounts: raw.accounts || {} };
    } catch {
      return { accounts: {} };
    }
  }

  /** 立即落盘（供退出时调用） */
  saveStateNow(state) {
    const tmp = `${this.stateFile}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.stateFile);
      this._dirty = false;
    } catch (e) {
      // 落盘失败不能崩：池仍在内存里正常工作，下次再试
      try {
        fs.unlinkSync(tmp);
      } catch {}
      throw e;
    }
  }

  /** 标记脏（由 Pool 在状态变化时调用），5s 内合并落盘 */
  markDirty(getState) {
    this._dirty = true;
    if (this._flushTimer) return;
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      if (!this._dirty) return;
      try {
        this.saveStateNow(getState());
      } catch {
        /* 下次再试 */
      }
    }, 5000);
    if (this._flushTimer.unref) this._flushTimer.unref();
  }

  /** 停止后台刷盘（插件卸载时调用，先落一次） */
  close(getState) {
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    try {
      if (getState) this.saveStateNow(getState());
    } catch {}
  }
}

module.exports = { Store };
