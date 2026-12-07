/**
 * 腾讯 WorkBuddy 设置页
 *
 * 四个区块：
 *   1. 账户列表（昵称 / realm / 积分 / 健康状态 / 冷却剩余 / 最近使用）
 *   2. 添加账户（OAuth 扫码）与导入
 *   3. 本次启动统计
 *   4. 模型列表预览
 *
 * 设置页 slot 只传 props 不注入 host，所以 RPC 走 __GuaDaShared__.pluginApi.call。
 */
(function () {
  'use strict';

  var shared = window.__GuaDaShared__;
  if (!shared || !shared.vue) {
    console.error('[provider-workbuddy] __GuaDaShared__.vue is missing');
    return;
  }

  var h = shared.vue.h;
  var ref = shared.vue.ref;
  var computed = shared.vue.computed;
  var onMounted = shared.vue.onMounted;
  var onUnmounted = shared.vue.onUnmounted || shared.vue.onBeforeUnmount;

  var PLUGIN_ID = 'provider-workbuddy';

  var S = {
    root: {
      fontSize: '13px',
      lineHeight: '1.6',
      color: 'var(--gd-color-text)',
      display: 'flex',
      flexDirection: 'column',
      gap: '14px',
      width: '100%',
    },
    title: { fontSize: '17px', fontWeight: 600, margin: 0 },
    desc: { margin: 0, opacity: 0.75, fontSize: '12.5px' },
    card: {
      border: '1px solid var(--gd-color-border, rgba(127,127,127,.25))',
      borderRadius: '10px',
      padding: '14px 16px',
      display: 'flex',
      flexDirection: 'column',
      gap: '10px',
    },
    label: { fontWeight: 600, fontSize: '13px' },
    row: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
    col: { display: 'flex', flexDirection: 'column', gap: '6px' },
    btn: {
      padding: '6px 14px',
      borderRadius: '8px',
      border: '1px solid var(--gd-color-border, rgba(127,127,127,.35))',
      background: 'var(--gd-color-secondary-surface, transparent)',
      color: 'inherit',
      cursor: 'pointer',
      fontSize: '13px',
    },
    btnPrimary: {
      padding: '6px 14px',
      borderRadius: '8px',
      border: '1px solid transparent',
      background: 'var(--gd-color-primary, #2563eb)',
      color: '#fff',
      cursor: 'pointer',
      fontSize: '13px',
    },
    btnDanger: {
      padding: '4px 10px',
      borderRadius: '7px',
      border: '1px solid var(--gd-color-danger, #dc2626)',
      background: 'transparent',
      color: 'var(--gd-color-danger, #dc2626)',
      cursor: 'pointer',
      fontSize: '11.5px',
    },
    btnSm: {
      padding: '3px 10px',
      borderRadius: '7px',
      fontSize: '11.5px',
      border: '1px solid var(--gd-color-border, rgba(127,127,127,.35))',
      background: 'transparent',
      color: 'inherit',
      cursor: 'pointer',
    },
    input: {
      width: '100%',
      padding: '7px 10px',
      borderRadius: '8px',
      border: '1px solid var(--gd-color-border, rgba(127,127,127,.35))',
      background: 'var(--gd-color-secondary-surface, transparent)',
      color: 'inherit',
      fontFamily: 'inherit',
      fontSize: '12.5px',
      boxSizing: 'border-box',
    },
    textarea: {
      width: '100%',
      minHeight: '80px',
      padding: '7px 10px',
      borderRadius: '8px',
      border: '1px solid var(--gd-color-border, rgba(127,127,127,.35))',
      background: 'var(--gd-color-secondary-surface, transparent)',
      color: 'inherit',
      fontFamily: 'monospace',
      fontSize: '11.5px',
      resize: 'vertical',
      boxSizing: 'border-box',
    },
    ok: { color: '#16a34a', fontWeight: 600 },
    warn: { color: '#d97706' },
    err: { color: 'var(--gd-color-danger, #dc2626)' },
    muted: { opacity: 0.62, fontSize: '12px' },
    dot: { width: '8px', height: '8px', borderRadius: '50%', display: 'inline-block' },
    badge: {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '5px',
      padding: '2px 8px',
      borderRadius: '20px',
      fontSize: '11px',
      background: 'var(--gd-color-surface-subtle, rgba(127,127,127,.12))',
    },
  };

  function fmtNum(n) {
    n = Number(n) || 0;
    if (n >= 1e8) return (n / 1e8).toFixed(2).replace(/\.?0+$/, '') + ' 亿';
    if (n >= 1e4) return (n / 1e4).toFixed(1).replace(/\.0$/, '') + ' 万';
    return String(Math.round(n));
  }

  function fmtDuration(ms) {
    if (!ms || ms <= 0) return '';
    var s = Math.floor(ms / 1000);
    if (s < 60) return s + 's';
    var m = Math.floor(s / 60);
    if (m < 60) return m + 'm';
    var hr = Math.floor(m / 60);
    if (hr < 24) return hr + 'h' + (m % 60 ? (m % 60) + 'm' : '');
    return Math.floor(hr / 24) + 'd' + (hr % 24 ? (hr % 24) + 'h' : '');
  }

  function ago(ts) {
    if (!ts) return '—';
    var d = Date.now() - ts;
    if (d < 0) d = 0;
    var s = Math.floor(d / 1000);
    if (s < 10) return '刚刚';
    if (s < 60) return s + ' 秒前';
    var m = Math.floor(s / 60);
    if (m < 60) return m + ' 分钟前';
    var hr = Math.floor(m / 60);
    if (hr < 24) return hr + ' 小时前';
    return Math.floor(hr / 24) + ' 天前';
  }

  var WorkbuddyPanel = {
    name: 'WorkbuddyPanel',
    props: {
      pluginId: { type: String, default: PLUGIN_ID },
      sessionId: { type: [String, Object], default: null },
      host: { type: Object, default: null },
    },
    setup: function (props) {
      var loading = ref(true);
      var busy = ref(false);
      var error = ref('');
      var info = ref('');
      var overview = ref(null);

      // 登录状态
      var loginState = ref('');
      var loginUrl = ref('');
      var loginRealm = ref('cn');
      var loginPending = ref(false);
      var loginTimer = null;

      // 导入
      var showImport = ref(false);
      var importText = ref('');

      // 模型
      var models = ref(null);
      var modelsRealm = ref('cn');
      var modelsBusy = ref(false);
      var modelsError = ref('');

      var refreshTimer = null;

      var pid = computed(function () {
        return props.pluginId || PLUGIN_ID;
      });

      function call(method, args) {
        if (props.host && typeof props.host.call === 'function') {
          return props.host.call(pid.value, method, args);
        }
        var win = typeof window !== 'undefined' ? window : null;
        var sh = win && win.__GuaDaShared__;
        var api = sh && sh.pluginApi;
        if (api && typeof api.call === 'function') {
          return api.call(pid.value, method, args);
        }
        return Promise.reject(new Error('无法调用插件 RPC（缺少 pluginApi）'));
      }

      async function reload() {
        try {
          overview.value = await call('wb_overview', {});
        } catch (e) {
          error.value = String((e && e.message) || e);
        } finally {
          loading.value = false;
        }
      }

      /* ---- 登录 ---- */

      async function startLogin(realm) {
        busy.value = true;
        error.value = '';
        info.value = '';
        loginRealm.value = realm;
        try {
          var r = await call('wb_login_start', { realm: realm, openBrowser: true });
          loginState.value = r.state;
          loginUrl.value = r.authUrl;
          loginPending.value = true;
          info.value = r.opened
            ? '已打开浏览器，请完成登录。完成后本页会自动检测。'
            : '请手动打开下面的链接完成登录：' + r.authUrl;
          pollLogin();
        } catch (e) {
          error.value = String((e && e.message) || e);
        } finally {
          busy.value = false;
        }
      }

      function pollLogin() {
        if (loginTimer) clearInterval(loginTimer);
        loginTimer = setInterval(async function () {
          if (!loginState.value) return;
          try {
            var r = await call('wb_login_poll', { state: loginState.value });
            if (r && r.pending) return;
            clearInterval(loginTimer);
            loginTimer = null;
            loginPending.value = false;
            loginState.value = '';
            loginUrl.value = '';
            info.value =
              '✅ 已添加账户：' +
              ((r.account && (r.account.nickname || r.account.uid)) || '') +
              (r.account && r.account.realm ? '（' + r.account.realm + '）' : '');
            await reload();
          } catch (e) {
            clearInterval(loginTimer);
            loginTimer = null;
            loginPending.value = false;
            error.value = String((e && e.message) || e);
          }
        }, 2500);
      }

      async function cancelLogin() {
        if (loginState.value) {
          try {
            await call('wb_login_cancel', { state: loginState.value });
          } catch {}
        }
        if (loginTimer) clearInterval(loginTimer);
        loginTimer = null;
        loginState.value = '';
        loginUrl.value = '';
        loginPending.value = false;
        info.value = '已取消登录';
      }

      /* ---- 账户操作 ---- */

      async function toggleEnabled(a) {
        busy.value = true;
        error.value = '';
        try {
          await call('wb_set_enabled', { uid: a.uid, enabled: !!a.manualDisabled });
          await reload();
        } catch (e) {
          error.value = String((e && e.message) || e);
        } finally {
          busy.value = false;
        }
      }

      async function revive(a) {
        busy.value = true;
        error.value = '';
        try {
          await call('wb_revive', { uid: a.uid });
          info.value = '已恢复账户 ' + (a.nickname || a.uid.slice(0, 8));
          await reload();
        } catch (e) {
          error.value = String((e && e.message) || e);
        } finally {
          busy.value = false;
        }
      }

      async function removeAccount(a) {
        if (!window.confirm('确定删除账户 ' + (a.nickname || a.uid) + ' 吗？')) return;
        busy.value = true;
        error.value = '';
        try {
          await call('wb_remove_account', { uid: a.uid });
          info.value = '已删除账户';
          await reload();
        } catch (e) {
          error.value = String((e && e.message) || e);
        } finally {
          busy.value = false;
        }
      }

      async function refreshToken(a) {
        busy.value = true;
        error.value = '';
        try {
          var r = await call('wb_refresh_token', { uid: a.uid });
          info.value = 'token 已续期，剩余 ' + Math.round(r.expiresInMinutes / 60) + ' 小时';
          await reload();
        } catch (e) {
          error.value = String((e && e.message) || e);
        } finally {
          busy.value = false;
        }
      }

      async function refreshCredits() {
        busy.value = true;
        error.value = '';
        info.value = '';
        try {
          var r = await call('wb_refresh_credits', {});
          var okCount = (r.results || []).filter(function (x) {
            return x.ok;
          }).length;
          var failCount = (r.results || []).length - okCount;
          info.value = '积分刷新完成：成功 ' + okCount + '，失败 ' + failCount;
          if (failCount) {
            var firstErr = (r.results || []).find(function (x) {
              return !x.ok;
            });
            if (firstErr) error.value = '部分失败：' + firstErr.error;
          }
          await reload();
        } catch (e) {
          error.value = String((e && e.message) || e);
        } finally {
          busy.value = false;
        }
      }

      async function doImport() {
        var txt = String(importText.value || '').trim();
        if (!txt) {
          error.value = '请粘贴账户文件内容';
          return;
        }
        busy.value = true;
        error.value = '';
        try {
          var r = await call('wb_import_account', { content: txt });
          info.value = '已导入账户：' + (r.account.nickname || r.account.uid);
          importText.value = '';
          showImport.value = false;
          await reload();
        } catch (e) {
          error.value = String((e && e.message) || e);
        } finally {
          busy.value = false;
        }
      }

      /* ---- 模型 ---- */

      async function loadModels(realm) {
        modelsRealm.value = realm || modelsRealm.value;
        modelsBusy.value = true;
        modelsError.value = '';
        try {
          var r = await call('wb_models', { realm: modelsRealm.value });
          if (r && r.ok) models.value = r.models;
          else modelsError.value = (r && r.error) || '获取失败';
        } catch (e) {
          modelsError.value = String((e && e.message) || e);
        } finally {
          modelsBusy.value = false;
        }
      }

      onMounted(function () {
        reload();
        refreshTimer = setInterval(function () {
          if (!busy.value && !loginPending.value) reload();
        }, 15000);
      });

      if (onUnmounted) {
        onUnmounted(function () {
          if (refreshTimer) clearInterval(refreshTimer);
          if (loginTimer) clearInterval(loginTimer);
        });
      }

      /* ---- 渲染片段 ---- */

      function statusBadge(a) {
        if (a.manualDisabled) {
          return h('span', { style: S.badge }, [
            h('span', { style: [S.dot, { background: '#6b7280' }] }),
            '手动停用',
          ]);
        }
        if (a.disabled) {
          return h('span', { style: S.badge }, [
            h('span', { style: [S.dot, { background: '#dc2626' }] }),
            '已禁用',
          ]);
        }
        if (a.tokenExpired) {
          return h('span', { style: S.badge }, [
            h('span', { style: [S.dot, { background: '#dc2626' }] }),
            a.hasRefreshToken ? 'token 过期（可续期）' : 'token 已过期',
          ]);
        }
        if (a.cooling) {
          return h('span', { style: S.badge }, [
            h('span', { style: [S.dot, { background: '#d97706' }] }),
            '冷却 ' + fmtDuration(a.coolRemainingMs),
          ]);
        }
        if (a.inFlight > 0) {
          return h('span', { style: S.badge }, [
            h('span', { style: [S.dot, { background: '#2563eb' }] }),
            '使用中 ' + a.inFlight,
          ]);
        }
        return h('span', { style: S.badge }, [
          h('span', { style: [S.dot, { background: '#16a34a' }] }),
          '可用',
        ]);
      }

      function accountCard(a) {
        var rows = [];

        rows.push(
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } }, [
            h('span', { style: { fontWeight: 600, fontSize: '13.5px' } }, a.nickname || a.uid.slice(0, 12)),
            h('span', {
              style: {
                fontSize: '10.5px',
                padding: '1px 6px',
                borderRadius: '4px',
                background: a.realm === 'global' ? 'rgba(37,99,235,.14)' : 'rgba(22,163,74,.14)',
                color: a.realm === 'global' ? '#2563eb' : '#16a34a',
              },
            }, a.realm === 'global' ? 'GLOBAL' : 'CN'),
            statusBadge(a),
          ]),
        );

        var meta = [];
        meta.push('积分 ' + fmtNum(a.credits));
        if (a.creditsExpiring) meta.push('即将过期 ' + fmtNum(a.creditsExpiring));
        meta.push('成功 ' + a.successCount + ' / 失败 ' + a.errTotal);
        if (a.lastUsed) meta.push('上次使用 ' + ago(a.lastUsed));
        rows.push(h('div', { style: S.muted }, meta.join(' · ')));

        if (a.disabled && a.disabledReason) {
          rows.push(h('div', { style: { fontSize: '11.5px', color: '#dc2626' } }, '禁用原因：' + a.disabledReason));
        }
        if (a.cooling && a.reason) {
          rows.push(h('div', { style: { fontSize: '11.5px', color: '#d97706' } }, '冷却原因：' + a.reason));
        }
        if (a.expiresAt) {
          var mins = Math.round((a.expiresAt - Date.now()) / 60000);
          var txt;
          if (a.tokenExpired) {
            txt = '已过期 ' + Math.abs(Math.round(mins / 1440)) + ' 天';
          } else if (mins <= 0) {
            txt = '已过期';
          } else if (mins > 1440) {
            txt = Math.round(mins / 1440) + ' 天后过期';
          } else {
            txt = mins + ' 分钟后过期';
          }
          rows.push(
            h('div', { style: { fontSize: '11.5px', opacity: 0.7 } }, [
              'token ',
              h('span', { style: a.tokenExpired ? S.err : a.needsRefresh ? S.warn : null }, txt),
            ]),
          );
        }

        var actions = [
          h('button', {
            style: S.btnSm,
            disabled: busy.value,
            onClick: function () { toggleEnabled(a); },
          }, a.manualDisabled ? '启用' : '停用'),
        ];
        if (a.disabled || a.cooling) {
          actions.push(h('button', { style: S.btnSm, disabled: busy.value, onClick: function () { revive(a); } }, '恢复'));
        }
        if (a.hasRefreshToken) {
          actions.push(h('button', { style: S.btnSm, disabled: busy.value, onClick: function () { refreshToken(a); } }, '续期'));
        }
        actions.push(h('button', { style: S.btnDanger, disabled: busy.value, onClick: function () { removeAccount(a); } }, '删除'));
        rows.push(h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '2px' } }, actions));

        return h('div', {
          style: {
            border: '1px solid var(--gd-color-border, rgba(127,127,127,.2))',
            borderRadius: '8px',
            padding: '10px 12px',
            display: 'flex',
            flexDirection: 'column',
            gap: '5px',
            opacity: a.manualDisabled ? 0.55 : 1,
          },
        }, rows);
      }

      function accountsBlock() {
        var ov = overview.value;
        if (!ov) return null;

        var list = ov.accounts || [];
        var sum = ov.summary || {};

        var header = h('div', { style: S.row }, [
          h('span', { style: S.label }, '账户池'),
          h('span', { style: S.muted },
            '共 ' + (sum.total || 0) + ' · 可用 ' + (sum.healthy || 0) +
            ' · 冷却 ' + (sum.cooling || 0) + ' · 停用 ' + (sum.disabled || 0) +
            ' · 粘性会话 ' + (sum.stickySessions || 0)),
          h('button', { style: { ...S.btnSm, marginLeft: 'auto' }, disabled: busy.value, onClick: reload }, '刷新'),
        ]);

        var body;
        if (!list.length) {
          body = h('p', { style: { ...S.muted, margin: 0 } },
            '还没有账户。点击下面的「添加账户」扫码登录，或导入已有的账户文件。');
        } else {
          body = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, list.map(accountCard));
        }

        return h('div', { style: S.card }, [header, body]);
      }

      function addBlock() {
        var children = [
          h('div', { style: S.row }, [
            h('span', { style: S.label }, '添加账户'),
            h('button', {
              style: { ...S.btnPrimary, marginLeft: 'auto' },
              disabled: busy.value || loginPending.value,
              onClick: function () { startLogin('cn'); },
            }, '扫码登录（国内版）'),
            h('button', {
              style: S.btn,
              disabled: busy.value || loginPending.value,
              onClick: function () { startLogin('global'); },
            }, '国际版'),
            h('button', {
              style: S.btn,
              disabled: busy.value,
              onClick: function () { showImport.value = !showImport.value; },
            }, showImport.value ? '收起导入' : '导入文件'),
          ]),
        ];

        if (loginPending.value) {
          children.push(
            h('div', {
              style: {
                padding: '9px 12px',
                borderRadius: '8px',
                background: 'rgba(37,99,235,.08)',
                border: '1px solid rgba(37,99,235,.3)',
                display: 'flex',
                flexDirection: 'column',
                gap: '6px',
              },
            }, [
              h('div', { style: { fontSize: '12.5px' } },
                '等待登录完成（' + (loginRealm.value === 'global' ? '国际版' : '国内版') + '）…'),
              h('a', {
                href: loginUrl.value,
                target: '_blank',
                rel: 'noopener',
                style: { fontSize: '11.5px', wordBreak: 'break-all', color: '#2563eb' },
              }, loginUrl.value),
              h('div', null, [
                h('button', { style: S.btnSm, onClick: cancelLogin }, '取消'),
              ]),
            ]),
          );
        }

        if (showImport.value) {
          children.push(
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } }, [
              h('p', { style: { ...S.muted, margin: 0 } },
                '粘贴 workbuddy-<uid>.json 的完整内容（与 workbuddy2api 的 auths 格式一致）。'),
              h('textarea', {
                style: S.textarea,
                placeholder: '{\n  "account": {"uid": "...", "nickname": "..."},\n  "auth": {"accessToken": "...", "refreshToken": "..."}\n}',
                value: importText.value,
                onInput: function (e) { importText.value = e.target.value; },
              }),
              h('div', null, [
                h('button', { style: S.btnPrimary, disabled: busy.value, onClick: doImport }, '导入'),
              ]),
            ]),
          );
        }

        children.push(
          h('div', { style: S.row }, [
            h('button', { style: S.btnSm, disabled: busy.value, onClick: refreshCredits }, '刷新全部积分'),
          ]),
        );

        return h('div', { style: S.card }, children);
      }

      function statsBlock() {
        var ov = overview.value;
        if (!ov || !ov.stats) return null;
        var s = ov.stats;

        var cells = [
          { k: '请求次数', v: String(s.requests) },
          { k: '成功 / 失败', v: s.ok + ' / ' + s.fail },
          { k: '成功率', v: s.successRate == null ? '—' : s.successRate + '%' },
          { k: '换号次数', v: String(s.rotates) },
          { k: '输入 token', v: fmtNum(s.promptTokens) },
          { k: '输出 token', v: fmtNum(s.completionTokens) },
          { k: '缓存命中', v: fmtNum(s.cachedTokens) },
          { k: '在途', v: String(s.inflight) },
        ];

        var byAcct = s.byAccount || {};
        var hits = Object.keys(byAcct)
          .map(function (uid) {
            var a = (ov.accounts || []).find(function (x) { return x.uid === uid; });
            return { label: (a && a.nickname) || uid.slice(0, 8), n: byAcct[uid] };
          })
          .sort(function (x, y) { return y.n - x.n; });

        return h('div', { style: S.card }, [
          h('div', { style: S.row }, [
            h('span', { style: S.label }, '本次启动统计'),
            h('span', { style: S.muted }, '已运行 ' + fmtDuration(s.uptimeMs)),
          ]),
          h('div', {
            style: {
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(105px, 1fr))',
              gap: '8px',
            },
          }, cells.map(function (c) {
            return h('div', {
              style: {
                padding: '8px 10px',
                borderRadius: '8px',
                background: 'var(--gd-color-surface-subtle, rgba(127,127,127,.09))',
              },
            }, [
              h('div', { style: { fontSize: '11.5px', opacity: 0.7 } }, c.k),
              h('div', { style: { fontSize: '15px', fontWeight: 600, marginTop: '2px' } }, c.v),
            ]);
          })),
          hits.length
            ? h('div', { style: { ...S.muted, marginTop: '2px' } },
                '账户命中：' + hits.map(function (x) { return x.label + ' ×' + x.n; }).join(' · '))
            : null,
          s.lastError
            ? h('div', { style: { fontSize: '11.5px', color: '#dc2626', wordBreak: 'break-word' } },
                '上次错误（' + ago(s.lastErrorAt) + '）：' + s.lastError)
            : null,
          h('div', { style: { fontSize: '11.5px', opacity: 0.7 } },
            '统计仅保留在内存里，重启 guada 后清零。'),
        ]);
      }

      function modelsBlock() {
        var children = [
          h('div', { style: S.row }, [
            h('span', { style: S.label }, '可用模型'),
            h('button', {
              style: S.btnSm,
              disabled: modelsBusy.value,
              onClick: function () { loadModels('cn'); },
            }, modelsBusy.value ? '读取中…' : '国内版'),
            h('button', {
              style: S.btnSm,
              disabled: modelsBusy.value,
              onClick: function () { loadModels('global'); },
            }, '国际版'),
          ]),
        ];

        if (modelsError.value) {
          children.push(h('p', { style: { ...S.muted, margin: 0, color: '#dc2626' } }, modelsError.value));
        } else if (models.value && models.value.length) {
          children.push(
            h('div', {
              style: {
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
                gap: '6px',
                maxHeight: '260px',
                overflowY: 'auto',
              },
            }, models.value.map(function (m) {
              return h('div', {
                style: {
                  padding: '6px 9px',
                  borderRadius: '7px',
                  background: 'var(--gd-color-surface-subtle, rgba(127,127,127,.08))',
                  fontSize: '11.5px',
                },
              }, [
                h('div', { style: { fontWeight: 600 } }, m.id),
                h('div', { style: { opacity: 0.65, fontSize: '10.5px' } },
                  [m.vendor, m.contextWindow ? fmtNum(m.contextWindow) + ' ctx' : '']
                    .filter(Boolean).join(' · ') || '—'),
              ]);
            })),
          );
        } else {
          children.push(
            h('p', { style: { ...S.muted, margin: 0 } }, '点上方按钮拉取模型清单（需要至少一个可用账户）。'),
          );
        }

        return h('div', { style: S.card }, children);
      }

      function disclaimerBlock() {
        return h('div', {
          style: {
            padding: '10px 13px',
            borderRadius: '9px',
            border: '1.5px solid rgba(220,38,38,.5)',
            background: 'rgba(220,38,38,.06)',
            fontSize: '12px',
            lineHeight: '1.7',
            color: 'var(--gd-color-danger, #dc2626)',
          },
        }, [
          h('b', null, '非官方插件 · 与腾讯无关 · 有封号风险 · 仅供学习参考。'),
          h('br'),
          '请使用小号测试。自动化调用可能违反服务条款，后果由使用者自行承担。',
        ]);
      }

      function conflictWarning() {
        return h('div', {
          style: {
            padding: '9px 12px',
            borderRadius: '8px',
            border: '1px solid rgba(217,119,6,.45)',
            background: 'rgba(217,119,6,.07)',
            fontSize: '12px',
            lineHeight: '1.65',
          },
        }, [
          h('b', null, '⚠️ 与其它网关共用账户时注意：'),
          ' refresh_token 是单次性的，每次续期都会换新。同一个账户不要同时交给本插件和 workbuddy2api（或其它网关）使用，否则会互相踢掉。请给本插件分配独立账户。',
        ]);
      }

      return function render() {
        return h('div', { style: S.root }, [
          h('h1', { style: S.title }, '腾讯 WorkBuddy'),
          h('p', { style: S.desc },
            '插件自持账户池：多账户加权轮替、会话粘性、429 冷却与自动换号。API Key 随便填，插件完全忽略它。'),

          disclaimerBlock(),

          loading.value ? h('p', { style: S.muted }, '正在读取账户池…') : null,

          error.value ? h('p', { style: S.err }, '❌ ' + error.value) : null,
          info.value ? h('p', { style: S.ok }, '✅ ' + info.value) : null,

          accountsBlock(),
          addBlock(),
          statsBlock(),
          modelsBlock(),
          conflictWarning(),

          h('div', { style: S.card }, [
            h('span', { style: S.label }, '说明'),
            h('ul', { style: { margin: 0, paddingLeft: '18px', ...S.muted } }, [
              h('li', null, '账户与池状态存在插件数据目录，不会上传。'),
              h('li', null, '选号策略：成本分层 → 积分/闲置加权 → Top5 加权随机 → 防撞号。'),
              h('li', null, '429 冷却优先对齐上游「将在…重置」的墙钟，其次 Retry-After，最后指数退避。'),
              h('li', null, '6004 模型级限流只冷却该模型，其它模型仍可用。'),
              h('li', null, '会话粘性让同一对话固定落在同一账户，命中上游前缀缓存。'),
            ]),
          ]),
        ]);
      };
    },
  };

  if (!window.__GuaDaModuleLoader__) {
    console.error('[provider-workbuddy] __GuaDaModuleLoader__ is missing');
    return;
  }
  window.__GuaDaModuleLoader__.register(PLUGIN_ID + ':WorkbuddyPanel', {
    default: WorkbuddyPanel,
  });
})();
