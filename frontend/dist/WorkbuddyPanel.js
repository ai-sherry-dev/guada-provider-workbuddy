/* provider-workbuddy — 设置页
 *
 * 挂载点：settings slot（设置 → 腾讯 WorkBuddy）
 *
 * 风格：直接使用宿主已注册的 Gd* 组件与设置页版式，不自绘按钮/输入框/警示卡。
 *
 * 区块：
 *   1. 账户池（列表 + 状态 + 单账户操作）
 *   2. 添加账户（OAuth 扫码 / 导入文件）
 *   3. 本次启动统计（聚合数字 + 最近 20 次请求明细）
 *   4. 可用模型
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

  var CARD =
    'rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden';
  var SECTION_TITLE = 'text-sm font-semibold text-gray-900 dark:text-[#e8e9ed]';
  var MUTED = 'text-xs text-gray-500 dark:text-[#8b8d95]';
  var TINY = 'text-[11px] text-gray-400 dark:text-[#777982]';

  var WorkbuddyPanel = {
    name: 'WorkbuddyPanel',
    props: {
      pluginId: { type: String, default: PLUGIN_ID },
      sessionId: { type: [String, Object], default: null },
      host: { type: Object, default: null },
    },
    setup: function (props) {
      /* 宿主全局注册的 UI 原语 */
      function ui(name) {
        var c = shared.vue.resolveComponent ? shared.vue.resolveComponent(name) : name;
        return typeof c === 'string' ? name : c;
      }
      var GdButton = ui('GdButton');
      var GdInput = ui('GdInput');
      var GdAlert = ui('GdAlert');
      var GdTag = ui('GdTag');
      var GdSegmented = ui('GdSegmented');
      var GdFormField = ui('GdFormField');
      var GdDialog = ui('GdDialog');

      var loading = ref(true);
      var busy = ref(false);
      var error = ref('');
      var info = ref('');
      var overview = ref(null);

      // 登录
      var loginState = ref('');
      var loginUrl = ref('');
      var loginRealm = ref('cn');
      var loginPending = ref(false);
      var loginTimer = null;

      // 导入
      var showImport = ref(false);
      var importText = ref('');

      // 删除确认（用 GdDialog，不用 window.confirm）
      var confirmOpen = ref(false);
      var confirmTarget = ref(null);

      // 提示词 / 脱敏
      var transform = ref(null);
      var transformBusy = ref(false);
      var promptMode = ref('passthrough');
      var promptText = ref('');
      var sanitizeEnabled = ref(true);
      var previewText = ref('');
      var previewOut = ref(null);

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
        return Promise.reject(new Error('无法调用插件 RPC（宿主 API 未就绪）'));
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
            ? '已用系统浏览器打开授权页，请完成登录。完成后本页会自动检测。'
            : '请手动打开下方链接完成登录。';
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
              '已添加账户：' +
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
          } catch (e) {}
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

      /** 点"删除"：先弹 GdDialog 确认 */
      function askRemove(a) {
        confirmTarget.value = a;
        confirmOpen.value = true;
      }

      /** 确认后真正删除 */
      async function confirmRemove() {
        var a = confirmTarget.value;
        if (!a) return;
        confirmOpen.value = false;
        confirmTarget.value = null;
        busy.value = true;
        error.value = '';
        try {
          await call('wb_remove_account', { uid: a.uid });
          info.value = '已删除账户 ' + (a.nickname || a.uid.slice(0, 8));
          await reload();
        } catch (e) {
          error.value = String((e && e.message) || e);
        } finally {
          busy.value = false;
        }
      }

      async function refreshTokenOne(a) {
        busy.value = true;
        error.value = '';
        try {
          var r = await call('wb_refresh_token', { uid: a.uid });
          info.value =
            'token 已续期，剩余 ' + Math.round((r.expiresInMinutes || 0) / 60) + ' 小时';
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
          var results = r.results || [];
          var okCount = results.filter(function (x) {
            return x.ok;
          }).length;
          var failCount = results.length - okCount;
          info.value = '积分刷新完成：成功 ' + okCount + '，失败 ' + failCount;
          if (failCount) {
            var firstErr = results.find(function (x) {
              return !x.ok;
            });
            if (firstErr) error.value = '部分账户失败：' + firstErr.error;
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

      async function loadTransform() {
        try {
          var r = await call('wb_get_transform', {});
          if (r && r.ok) {
            transform.value = r;
            promptMode.value = r.promptMode || 'passthrough';
            promptText.value = r.promptText || '';
            sanitizeEnabled.value = r.sanitizeEnabled !== false;
            if (!promptText.value) promptText.value = r.defaultCustomPrompt || '';
          }
        } catch (e) {
          /* 设置读取失败不阻断主流程 */
        }
      }

      async function saveTransform() {
        transformBusy.value = true;
        error.value = '';
        info.value = '';
        try {
          var r = await call('wb_set_transform', {
            promptMode: promptMode.value,
            promptText: promptMode.value === 'custom' ? promptText.value : '',
            sanitizeEnabled: sanitizeEnabled.value,
          });
          info.value = '设置已保存（立即生效）';
          await loadTransform();
        } catch (e) {
          error.value = String((e && e.message) || e);
        } finally {
          transformBusy.value = false;
        }
      }

      async function runPreview() {
        var txt = String(previewText.value || '').trim();
        if (!txt) return;
        try {
          previewOut.value = await call('wb_preview_sanitize', { text: txt });
        } catch (e) {
          error.value = String((e && e.message) || e);
        }
      }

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
        loadTransform();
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

      /* ---------------- 小工具 ---------------- */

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

      function fmtMs(ms) {
        if (!ms || ms <= 0) return '—';
        if (ms < 1000) return Math.round(ms) + 'ms';
        return (ms / 1000).toFixed(2) + 's';
      }

      function fmtClock(ts) {
        if (!ts) return '—';
        try {
          return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
        } catch (e) {
          return '—';
        }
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

      function sectionHeader(title, right) {
        return h('div', { class: 'flex items-center justify-between gap-4 mb-3' }, [
          h('h3', { class: SECTION_TITLE }, title),
          right || null,
        ]);
      }

      /* 组件插槽用函数形式，避免 Vue 的 "Non-function value for default slot" 告警 */
      function slotText(text) {
        return { default: function () { return text; } };
      }
      function slotNodes(nodes) {
        return { default: function () { return nodes; } };
      }

      /* ---------------- 区块 ---------------- */

      function accountStatusTag(a) {
        if (a.manualDisabled) {
          return h(GdTag, { type: 'info', effect: 'plain', size: 'small' }, slotText('手动停用'));
        }
        if (a.disabled) {
          return h(GdTag, { type: 'danger', effect: 'plain', size: 'small' }, slotText('已禁用'));
        }
        if (a.tokenExpired) {
          return h(GdTag, { type: 'danger', effect: 'plain', size: 'small' },
            slotText(a.hasRefreshToken ? 'token 过期' : '已完成'));
        }
        if (a.cooling) {
          return h(GdTag, { type: 'warning', effect: 'plain', size: 'small' },
            slotText('冷却 ' + fmtDuration(a.coolRemainingMs)));
        }
        if (a.inFlight > 0) {
          return h(GdTag, { type: 'info', effect: 'plain', size: 'small' },
            slotText('使用中 ' + a.inFlight));
        }
        return h(GdTag, { type: 'success', effect: 'plain', size: 'small' }, slotText('可用'));
      }

      function accountCard(a) {
        var metaParts = [];
        metaParts.push('积分 ' + fmtNum(a.credits));
        if (a.creditsExpiring) metaParts.push('将过期 ' + fmtNum(a.creditsExpiring));
        metaParts.push('成功 ' + a.successCount + ' / 失败 ' + a.errTotal);
        if (a.lastUsed) metaParts.push('上次 ' + ago(a.lastUsed));

        var tokenLine = null;
        if (a.expiresAt) {
          var mins = Math.round((a.expiresAt - Date.now()) / 60000);
          var txt;
          if (a.tokenExpired) {
            txt = 'token 已过期 ' + Math.abs(Math.round(mins / 1440)) + ' 天';
          } else if (mins > 1440) {
            txt = 'token ' + Math.round(mins / 1440) + ' 天后过期';
          } else {
            txt = 'token ' + mins + ' 分钟后过期';
          }
          tokenLine = h('span', {
            class: a.tokenExpired
              ? 'text-red-600 dark:text-red-400'
              : a.needsRefresh
                ? 'text-amber-600 dark:text-amber-500'
                : '',
          }, txt);
        }

        var actions = [
          h(GdButton, { size: 'small', disabled: busy.value, onClick: function () { toggleEnabled(a); } },
            slotText(a.manualDisabled ? '启用' : '停用')),
        ];
        if (a.disabled || a.cooling || a.tokenExpired) {
          actions.push(
            h(GdButton, { size: 'small', disabled: busy.value, onClick: function () { revive(a); } }, slotText('恢复')),
          );
        }
        if (a.hasRefreshToken) {
          actions.push(
            h(GdButton, { size: 'small', disabled: busy.value, onClick: function () { refreshTokenOne(a); } },
              slotText('续期')),
          );
        }
        actions.push(
          h(GdButton, { size: 'small', type: 'danger', plain: true, disabled: busy.value, onClick: function () { askRemove(a); } },
            slotText('删除')),
        );

        return h(
          'div',
          {
            class:
              'px-4 py-3.5 border-t border-gray-100 dark:border-[#2e3035] first:border-t-0' +
              (a.manualDisabled ? ' opacity-55' : ''),
          },
          [
            h('div', { class: 'flex items-center gap-2 flex-wrap' }, [
              h('span', { class: 'text-sm font-medium text-gray-900 dark:text-[#e8e9ed]' },
                a.nickname || a.uid.slice(0, 12)),
              h('span', {
                class:
                  'text-[10px] px-1.5 py-0.5 rounded ' +
                  (a.realm === 'global'
                    ? 'bg-blue-50 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300'
                    : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'),
              }, a.realm === 'global' ? 'GLOBAL' : 'CN'),
              accountStatusTag(a),
            ]),
            h('div', { class: 'mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 ' + MUTED }, [
              h('span', null, metaParts.join(' · ')),
              tokenLine,
            ]),
            a.disabled && a.disabledReason
              ? h('div', { class: 'mt-1 text-xs text-red-600 dark:text-red-400 break-all' },
                  '禁用：' + a.disabledReason)
              : null,
            a.cooling && a.reason
              ? h('div', { class: 'mt-1 text-xs text-amber-600 dark:text-amber-500' },
                  '冷却：' + a.reason)
              : null,
            h('div', { class: 'mt-2 flex flex-wrap gap-2' }, actions),
          ],
        );
      }

      function accountsSection() {
        var ov = overview.value;
        if (!ov) return null;

        var list = ov.accounts || [];
        var sum = ov.summary || {};

        var header = sectionHeader(
          '账户池',
          h('div', { class: 'flex items-center gap-2' }, [
            h('span', { class: MUTED },
              '共 ' + (sum.total || 0) + ' · 可用 ' + (sum.healthy || 0) +
              ' · 冷却 ' + (sum.cooling || 0) + ' · 停用 ' + (sum.disabled || 0) +
              ' · 粘性 ' + (sum.stickySessions || 0)),
            h(GdButton, { size: 'small', disabled: busy.value, onClick: reload }, slotText('刷新')),
          ]),
        );

        var body;
        if (!list.length) {
          body = h('div', { class: 'px-4 py-6 text-center ' + MUTED },
            '还没有账户。在下面的「添加账户」里扫码登录，或导入已有的账户文件。');
        } else {
          body = h('div', null, list.map(accountCard));
        }

        return h('section', null, [header, h('div', { class: CARD }, [body])]);
      }

      function addSection() {
        var children = [
          h('div', { class: 'px-4 py-3.5 flex flex-wrap items-center gap-3' }, [
            h('button', {
              class:
                'inline-flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm font-medium ' +
                'bg-(--gd-color-primary) text-white disabled:opacity-50',
              disabled: busy.value || loginPending.value,
              onClick: function () { startLogin('cn'); },
            }, '扫码登录（国内版）'),
            h(GdButton, {
              disabled: busy.value || loginPending.value,
              onClick: function () { startLogin('global'); },
            }, slotText('国际版')),
            h(GdButton, {
              disabled: busy.value,
              onClick: function () { showImport.value = !showImport.value; },
            }, slotText(showImport.value ? '收起导入' : '导入文件')),
            h(GdButton, {
              disabled: busy.value,
              onClick: refreshCredits,
            }, slotText('刷新全部积分')),
          ]),
        ];

        if (loginPending.value) {
          children.push(
            h('div', { class: 'px-4 py-3.5 border-t border-gray-100 dark:border-[#2e3035] flex flex-col gap-2' }, [
              h('div', { class: 'text-xs text-gray-600 dark:text-[#8b8d95]' },
                '等待登录完成（' + (loginRealm.value === 'global' ? '国际版' : '国内版') + '）…'),
              h('a', {
                href: loginUrl.value,
                target: '_blank',
                rel: 'noopener',
                class: 'text-[11.5px] break-all text-blue-600 dark:text-blue-400',
              }, loginUrl.value),
              h('div', null, [
                h(GdButton, { size: 'small', onClick: cancelLogin }, slotText('取消')),
              ]),
            ]),
          );
        }

        if (showImport.value) {
          children.push(
            h('div', { class: 'px-4 py-3.5 border-t border-gray-100 dark:border-[#2e3035] flex flex-col gap-3' }, [
              h('p', { class: 'm-0 ' + MUTED },
                '粘贴 workbuddy-<uid>.json 的完整内容（与 workbuddy2api 的 auths 格式一致）。'),
              h(GdFormField, { label: '账户文件内容' }, slotNodes([
                h(GdInput, {
                  type: 'textarea',
                  rows: 6,
                  modelValue: importText.value,
                  'onUpdate:modelValue': function (v) { importText.value = v; },
                  placeholder: '{\n  "account": {"uid": "...", "nickname": "..."},\n  "auth": {"accessToken": "...", "refreshToken": "..."}\n}',
                }),
              ])),
              h('div', null, [
                h(GdButton, { type: 'primary', loading: busy.value, onClick: doImport }, slotText('导入')),
              ]),
            ]),
          );
        }

        return h('section', null, [sectionHeader('添加账户'), h('div', { class: CARD }, children)]);
      }

      function statsSection() {
        var ov = overview.value;
        if (!ov || !ov.stats) return null;
        var s = ov.stats;

        var cells = [
          { k: '成功 / 失败', v: s.ok + ' / ' + s.fail },
          { k: '换号次数', v: String(s.rotates) },
          {
            k: '输入 / 输出 token',
            v: fmtNum(s.promptTokens) + ' / ' + fmtNum(s.completionTokens),
          },
          { k: '缓存命中', v: fmtNum(s.cachedTokens) },
        ];

        var recent = Array.isArray(s.recent) ? s.recent.slice().reverse() : [];
        var gridStyle = {
          display: 'grid',
          gridTemplateColumns:
            '76px minmax(60px, 1fr) minmax(56px, 1fr) minmax(56px, 1fr) minmax(76px, 1fr)',
          gap: '8px',
          alignItems: 'center',
        };

        var table = null;
        if (recent.length) {
          var header = h('div', {
            style: {
              ...gridStyle,
              padding: '8px 12px',
              background: 'var(--gd-color-surface-subtle)',
              fontSize: '11px',
              color: 'var(--gd-color-text-gray)',
            },
          }, ['时间', '上下文', '首字', '耗时', '速率'].map(function (label) {
            // 每个表头必须是独立 grid item；直接传字符串会被合并成一个匿名文本项
            return h('span', null, label);
          }));

          var rows = recent.map(function (r) {
            return h('div', {
              style: {
                ...gridStyle,
                padding: '8px 12px',
                borderTop: '1px solid var(--gd-color-border)',
                fontSize: '12px',
              },
              title: [r.model, r.realm, r.error].filter(Boolean).join(' · '),
            }, [
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } }, [
                h('span', {
                  style: {
                    width: '6px',
                    height: '6px',
                    borderRadius: '50%',
                    flexShrink: 0,
                    background: r.ok ? 'var(--gd-color-success)' : 'var(--gd-color-danger)',
                  },
                }),
                h('span', { style: { fontVariantNumeric: 'tabular-nums' } }, fmtClock(r.at)),
              ]),
              h('div', { title: r.model || '' }, r.context ? '≈ ' + fmtNum(r.context) : '—'),
              h('div', null, fmtMs(r.firstMs)),
              h('div', null, fmtMs(r.ms)),
              h('div', null, r.rate ? r.rate.toFixed(1) + ' tok/s' : '—'),
            ]);
          });

          table = h('div', {
            class: 'mt-4 rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) overflow-hidden',
          }, [
            h('div', { style: { overflowX: 'auto' } }, [
              h('div', { style: { minWidth: '440px' } }, [header].concat(rows)),
            ]),
          ]);
        }

        var byAcct = s.byAccount || {};
        var hits = Object.keys(byAcct)
          .map(function (uid) {
            var a = (ov.accounts || []).find(function (x) { return x.uid === uid; });
            return { label: (a && a.nickname) || uid.slice(0, 8), n: byAcct[uid] };
          })
          .sort(function (x, y) { return y.n - x.n; });

        return h('section', null, [
          sectionHeader('本次启动统计',
            h('div', { class: 'flex items-center gap-2' }, [
              h('span', { class: MUTED }, '已运行 ' + fmtDuration(s.uptimeMs)),
              h(GdButton, { size: 'small', onClick: function () { reload(); } }, slotText('刷新')),
            ])),
          h('div', {
            style: {
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))',
              gap: '12px',
            },
          }, cells.map(function (c) {
            return h('div', {
              class: 'rounded-xl border border-gray-200 dark:border-[#2e3035] bg-(--gd-color-surface) px-4 py-3',
            }, [
              h('div', { class: MUTED }, c.k),
              h('div', { class: 'mt-1 text-xl font-semibold text-gray-900 dark:text-[#e8e9ed]' }, c.v),
            ]);
          })),
          hits.length
            ? h('div', { class: 'mt-3 ' + MUTED },
                '账户命中：' + hits.map(function (x) { return x.label + ' ×' + x.n; }).join(' · '))
            : null,
          table,
          h('div', { class: 'mt-2 ' + TINY },
            recent.length ? '最近 20 次请求（仅内存，重启清零）' : '暂无请求记录'),
          s.lastError
            ? h('div', { class: 'mt-2 text-xs text-red-700 dark:text-red-300 break-all' },
                '上次错误：' + s.lastError)
            : null,
        ]);
      }

      function modelsSection() {
        var children = [
          h('div', { class: 'px-4 py-3.5 flex flex-wrap items-center gap-3' }, [
            h(GdButton, {
              size: 'small',
              loading: modelsBusy.value,
              onClick: function () { loadModels('cn'); },
            }, slotText('国内版')),
            h(GdButton, {
              size: 'small',
              loading: modelsBusy.value,
              onClick: function () { loadModels('global'); },
            }, slotText('国际版')),
            models.value && models.value.length
              ? h('span', { class: MUTED }, '已加载 ' + models.value.length + ' 个（' + modelsRealm.value + '）')
              : null,
          ]),
        ];

        if (modelsError.value) {
          children.push(
            h('div', { class: 'px-4 py-3.5 border-t border-gray-100 dark:border-[#2e3035]' }, [
              h(GdAlert, { type: 'error', showIcon: true, title: '模型列表读取失败' }, slotNodes([
                h('p', { class: 'm-0 break-all' }, modelsError.value),
              ])),
            ]),
          );
        } else if (models.value && models.value.length) {
          children.push(
            h('div', { class: 'px-4 py-3.5 border-t border-gray-100 dark:border-[#2e3035]' }, [
              h('div', {
                style: {
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                  gap: '6px',
                  maxHeight: '280px',
                  overflowY: 'auto',
                },
              }, models.value.map(function (m) {
                return h('div', {
                  class: 'px-2.5 py-1.5 rounded-lg text-[11.5px]',
                  style: { background: 'var(--gd-color-surface-subtle)' },
                }, [
                  h('div', { class: 'font-medium truncate', title: m.id }, m.id),
                  h('div', { class: 'opacity-65 text-[10.5px] truncate' },
                    [m.vendor, m.contextWindow ? fmtNum(m.contextWindow) + ' ctx' : '']
                      .filter(Boolean).join(' · ') || '—'),
                ]);
              })),
            ]),
          );
        } else {
          children.push(
            h('div', { class: 'px-4 py-3.5 border-t border-gray-100 dark:border-[#2e3035] ' + MUTED },
              '点上方按钮拉取模型清单（需要至少一个可用账户）。'),
          );
        }

        return h('section', null, [sectionHeader('可用模型'), h('div', { class: CARD }, children)]);
      }

      /**
       * 提示词策略 + 脱敏设置。
       *
       * 两个能力都默认关闭/开启有讲究：
       *   - 提示词改写会改变模型行为 → 默认 passthrough，用户主动开
       *   - 脱敏只是删除客户端的元数据指纹 → 默认开启，无副作用
       */
      function transformSection() {
        var t = transform.value;
        var children = [];

        // 提示词模式
        children.push(
          h('div', { class: 'px-4 py-3.5 flex flex-col gap-3' }, [
            h('div', { class: 'flex flex-wrap items-center gap-3' }, [
              h('span', { class: 'text-sm text-gray-700 dark:text-[#c9cad0]' }, '系统提示词'),
              h(GdSegmented, {
                options: [
                  { label: '原样透传', value: 'passthrough' },
                  { label: '替换为自定义', value: 'custom' },
                ],
                modelValue: promptMode.value,
                'onUpdate:modelValue': function (v) { promptMode.value = v; },
              }),
            ]),
            h('p', { class: 'm-0 ' + MUTED },
              '上游按逐字精确匹配审核 system 提示词，Claude Code / Codex 的模板句会被误判拦截。' +
              '「替换为自定义」会删掉所有 system/developer 消息，换成本插件的中性提示词。'),

            promptMode.value === 'custom'
              ? h(GdFormField, { label: '自定义提示词' }, slotNodes([
                  h(GdInput, {
                    type: 'textarea',
                    rows: 8,
                    modelValue: promptText.value,
                    'onUpdate:modelValue': function (v) { promptText.value = v; },
                  }),
                ]))
              : null,
          ]),
        );

        // 脱敏开关
        children.push(
          h('div', { class: 'px-4 py-3.5 border-t border-gray-100 dark:border-[#2e3035] flex flex-col gap-2' }, [
            h('div', { class: 'flex items-center justify-between gap-3' }, [
              h('span', { class: 'text-sm text-gray-700 dark:text-[#c9cad0]' }, '出站脱敏'),
              h(GdTag, {
                type: sanitizeEnabled.value ? 'success' : 'info',
                effect: 'plain',
                size: 'small',
              }, slotText(sanitizeEnabled.value ? '已开启' : '已关闭')),
            ]),
            h('p', { class: 'm-0 ' + MUTED },
              '剥离历史消息里会被上游拦截的客户端指纹：Claude Code / Codex 的模板句（每句只改一个词，语义不变）、' +
              'x-anthropic-billing-* 头信息、裸数字错误码 11-128。只动 user/assistant 消息，图片不动。'),
            h('div', { class: 'flex flex-wrap items-center gap-2' }, [
              h(GdButton, {
                size: 'small',
                type: sanitizeEnabled.value ? 'danger' : 'primary',
                plain: true,
                disabled: transformBusy.value,
                onClick: function () {
                  sanitizeEnabled.value = !sanitizeEnabled.value;
                  saveTransform();
                },
              }, slotText(sanitizeEnabled.value ? '关闭脱敏' : '开启脱敏')),
              t && t.sanitizedCount
                ? h('span', { class: 'text-[11px] text-gray-400 dark:text-[#777982]' },
                    '本次启动已改写 ' + t.sanitizedCount + ' 条消息')
                : null,
            ]),
          ]),
        );

        // 试跑
        children.push(
          h('div', { class: 'px-4 py-3.5 border-t border-gray-100 dark:border-[#2e3035] flex flex-col gap-2' }, [
            h('div', { class: 'text-sm text-gray-700 dark:text-[#c9cad0]' }, '脱敏效果试跑'),
            h(GdInput, {
              type: 'textarea',
              rows: 3,
              modelValue: previewText.value,
              'onUpdate:modelValue': function (v) { previewText.value = v; },
              placeholder: '粘贴一段提示词，看看会被改成什么样…',
            }),
            h('div', { class: 'flex items-center gap-2' }, [
              h(GdButton, { size: 'small', onClick: runPreview }, slotText('试跑')),
            ]),
            previewOut.value
              ? h('div', { class: 'flex flex-col gap-2' }, [
                  h(GdTag, {
                    type: previewOut.value.changed ? 'warning' : 'success',
                    effect: 'plain',
                    size: 'small',
                  }, slotText(
                    previewOut.value.changed
                      ? '会改写（命中 ' + (previewOut.value.hasFingerprint ? '指纹' : '规则') + '）'
                      : '不会改写',
                  )),
                  previewOut.value.changed
                    ? h('pre', {
                        style: {
                          margin: 0,
                          padding: '10px 12px',
                          borderRadius: '8px',
                          border: '1px solid var(--gd-color-border)',
                          background: 'var(--gd-color-surface-subtle)',
                          fontSize: '11.5px',
                          lineHeight: '1.65',
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-word',
                          maxHeight: '220px',
                          overflow: 'auto',
                        },
                      }, previewOut.value.output)
                    : null,
                ])
              : null,
          ]),
        );

        // 保存按钮
        children.push(
          h('div', { class: 'px-4 py-3.5 border-t border-gray-100 dark:border-[#2e3035] flex justify-end gap-2' }, [
            h(GdButton, { size: 'small', loading: transformBusy.value, type: 'primary', onClick: saveTransform },
              slotText('保存设置')),
          ]),
        );

        return h('section', null, [sectionHeader('提示词与脱敏'), h('div', { class: CARD }, children)]);
      }

      function noticeSection() {
        return h(GdAlert, {
          type: 'warning',
          showIcon: true,
          title: '与其它网关共用账户时注意',
        }, slotNodes([
          h('p', { class: 'm-0 text-xs leading-relaxed' },
            'refresh_token 是单次性的，每次续期都会换新。同一个账户不要同时交给本插件和 workbuddy2api（或其它网关）使用，否则会互相踢掉。建议给本插件分配独立账户。'),
        ]));
      }

      function footerNote() {
        return h('p', { class: 'm-0 text-xs text-gray-400 dark:text-[#777982] leading-relaxed' }, [
          '非官方插件，与腾讯无关，仅供学习参考；建议使用小号并自行承担使用风险。',
          h('br'),
          '在「设置 → 模型供应商」添加腾讯 WorkBuddy 时 API Key 随便填即可，插件完全忽略它，只使用这里的账户池。',
        ]);
      }

      return function render() {
        return h('div', { class: 'space-y-8' }, [
          h('div', null, [
            h('h1', { class: 'text-xl font-bold text-gray-900 dark:text-[#e8e9ed]' }, '腾讯 WorkBuddy'),
            h('p', { class: 'mt-1 text-sm text-gray-500 dark:text-[#8b8d95]' },
              '插件自持账户池：多账户加权轮替、会话粘性、429 冷却与自动换号。'),
          ]),

          loading.value
            ? h('p', { class: 'm-0 ' + MUTED }, '正在读取账户池…')
            : null,

          error.value ? h(GdAlert, { type: 'error', showIcon: true }, slotText(error.value)) : null,
          info.value ? h(GdAlert, { type: 'success', showIcon: true }, slotText(info.value)) : null,

          accountsSection(),
          addSection(),
          statsSection(),
          modelsSection(),
          transformSection(),
          noticeSection(),
          footerNote(),

          /* 删除确认：用宿主 GdDialog，与主界面风格一致 */
          h(GdDialog, {
            modelValue: confirmOpen.value,
            'onUpdate:modelValue': function (v) { confirmOpen.value = v; },
            title: '删除账户',
            size: 'sm',
            onClosed: function () { confirmTarget.value = null; },
          }, {
            default: function () {
              var a = confirmTarget.value;
              if (!a) return null;
              return h('div', { class: 'flex flex-col gap-2' }, [
                h('p', { class: 'm-0 text-sm' },
                  '确定要删除账户 ' + (a.nickname || a.uid.slice(0, 12)) + ' 吗？'),
                h('p', { class: 'm-0 text-xs text-gray-500 dark:text-[#8b8d95]' },
                  '这会删除本机保存的凭据文件。如果该账户在别处仍在使用，不影响其它服务；' +
                  '如需恢复，重新扫码或导入 auth 文件即可。'),
                a.credits
                  ? h('p', { class: 'm-0 text-xs text-amber-600 dark:text-amber-500' },
                      '注意：该账户还有 ' + fmtNum(a.credits) + ' 积分。')
                  : null,
              ]);
            },
            footer: function () {
              return h('div', { class: 'flex justify-end gap-2' }, [
                h(GdButton, { onClick: function () { confirmOpen.value = false; } }, slotText('取消')),
                h(GdButton, {
                  type: 'danger',
                  onClick: confirmRemove,
                }, slotText('确认删除')),
              ]);
            },
          }),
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
