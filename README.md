# provider-workbuddy

> **非官方插件。** WorkBuddy / CodeBuddy 是腾讯的产品，本插件只是把它的模型接口接到 guada 上，
> **与腾讯无关**，也未获得腾讯的授权、认可或支持。
> **有封号风险 · 仅供学习参考 · 请勿用于商业用途。**

腾讯 WorkBuddy（国内版 CodeBuddy / 国际版 WorkBuddy）的 guada 供应商包。

**核心能力：插件自持账户池，多账户加权轮替。** 纯 Node 实现，无原生依赖、无子进程。

## 🚫 风险声明 · 使用前必读

> **⚠️ 使用本插件存在账号被封禁的风险，可能导致账号永久不可用。
> 请务必仅用小号测试，不要在主账号上使用。**

- **非官方**：与腾讯无关，未获授权/认可/支持。上游随时可能改协议或收紧风控。
- **仅供学习参考**：仅供学习、研究与技术交流，请勿用于商业用途或生产环境。
- **封号风险自负**：自动化调用可能违反服务条款，存在限流、冻结或永久封禁的风险，**后果由使用者自行承担**。
- **建议用法**：优先小号；单号低频率；避免并发轰炸。
- **作者免责**：上游变更或账号受罚，作者不承担任何责任。
- **视为同意**：使用即表示已阅读并同意上述声明。

## ⚠️ 与其它网关共用账户的坑

`refresh_token` 是**单次性**的：每次续期上游都会 rotate 一对新 token。

**同一个账户不要同时交给本插件和 workbuddy2api（或任何其它网关）使用** ——
两边都会续期，先续的那方拿到的 refresh_token 会被后一方用掉，导致前者失效、
账户被踢下线。请给本插件分配独立账户。

## 架构

```
guada 后端 (Electron Node)
└─ provider-workbuddy
     ├─ index.js           注册 workbuddy 协议适配器 + RPC + 设置页 slot
     ├─ src/adapter.js     IProtocolAdapter：轮转循环 + SSE → StreamChunk
     ├─ src/pool.js        账户池：选号 / 冷却 / 熔断 / 降权 / 租约 / 持久化
     ├─ src/classify.js    错误分类（14 类，对齐 workbuddy2api）
     ├─ src/account.js     账户模型 + token 续期 + 原子落盘
     ├─ src/upstream.js    请求头指纹 / body 预处理 / SSE 解析
     ├─ src/session.js     会话粘性
     ├─ src/login.js       OAuth 设备授权
     ├─ src/store.js       账户与池状态存储
     └─ frontend/dist/WorkbuddyPanel.js   设置页 UI
```

## 上游协议

| 项 | 值 |
|---|---|
| CN chat | `https://copilot.tencent.com/v2/chat/completions` |
| CN billing | `https://www.codebuddy.cn` |
| Global chat | `https://www.workbuddy.ai/v2/chat/completions` |
| 登录 | `POST /v2/plugin/auth/state?platform=CLI` → `GET /v2/plugin/auth/token?state=` |
| 续期 | `POST /v2/plugin/auth/token/refresh`（`X-Refresh-Token` 头） |
| 认证 | `Authorization: Bearer <accessToken>` |

**没有请求签名。** 真实性全靠请求头指纹：

- `X-CodeBuddy-Request: 1`（官方客户端风控闸门头）
- `X-Machine-ID` / `X-Session-ID` = `sha256("wb2a:"+purpose+":"+uid)[:18]`（账号级稳定设备 ID）
- `X-Agent-Purpose` / `X-IDE-Name/Type/Product/Version`（用量归属）
- `X-Conversation-*` / `X-Request-ID` / `X-B3-*`（会话头族）
- `Origin` / `Referer` / `User-Agent` / `Accept-Language`（按 realm 切换）

这是与 marvis 最大的区别：**不需要独立签名进程**，纯 Node 就能跑。

## 账户池

### 选号策略

```
过滤（realm / 健康 / 模型级冷却 / 在途未满 / 未试过）
  → 成本分层（tier 0 实测免费 > tier 1 未知 > tier 2 实测付费）
  → 权重 = 1 + credits/max*10 + 闲置加成
  → 排序取 Top5
  → 加权随机
  → 防撞号（100ms 内刚用过则跳过，全刚用过则 LRU 兜底）
  → 无健康候选时从冷却账户取最早恢复的（硬冷却不参与兜底）
```

### 错误分类与惩罚

| 类别 | 触发 | 处理 |
|---|---|---|
| `model_blocked` | 11102（400/404） | 该 (账号,模型) 负缓存 6h |
| `hard_credit` | 402 / 429+14018 | 冷却到次日 04:00 |
| `session_dead` | 12153 | 连续 3 次才禁用 |
| `account_fault` | 11140 / 14017 | 立即禁用（需重登） |
| `soft_rate` | 429 / 6004 | 优先上游重置墙钟 → Retry-After → 指数退避（封顶 2h）；6004 只冷却该模型 |
| `prompt_too_long` | 11115 | 不罚号，直接返回 |
| `not_found` | 404 | 固定 60s |
| `server` | 5xx | 熔断 3 次 → 30min 起指数到 6h |
| `waf_block` | 403 无信封 | 60s ± 25% 抖动 |
| `content_blocked` / `bad_params` / `image_invalid` | 400 + 对应文案 | 不罚号（请求本身的问题） |
| `client` / `transport` | 其他 | 连败 5 次 → 降权 10min |

### 会话粘性

同一会话固定落在同一账户，命中上游前缀缓存（省钱）。

粘性键优先级：`conversation_id` → `prompt_cache_key` → `sha256(首条 user 消息)`。
TTL 30 分钟滚动续期。

**关键**：命中后必须用当前模型重新校验可用性 —— 否则账号被 6004 模型级限流后，
会话会被钉在这个号上反复失败（其他模型明明还能用）。

### 在途租约

每账户并发上限：CN 3 / Global 2（global 域风控更紧）。
选号时跳过满额账户，Acquire 时 CAS 兜底并发竞态。

## 安装

```
# guada 插件页 → 安装插件
local:../guada_plugins/provider-workbuddy
```

然后「设置 → 腾讯 WorkBuddy」扫码添加账户。

在「设置 → 模型供应商」添加腾讯 WorkBuddy 时，**API Key 随便填** —— 插件完全忽略它。

## 添加账户的三种方式

1. **扫码登录**（推荐）：设置页点「扫码登录（国内版）」→ 浏览器打开授权页 → 登录完成自动检测
2. **导入文件**：粘贴 `workbuddy-<uid>.json`（与 workbuddy2api 的 `auths/` 格式完全一致）
3. **国际版**：点「国际版」走 `www.workbuddy.ai` 的授权流程

## 数据存储

```
~/.guada/plugins-data/provider-workbuddy/
├── accounts/workbuddy-<uid>.json   每账户一文件（0600，原子写）
└── state.json                      池运行态（冷却/积分/统计）
```

账户文件格式与 workbuddy2api **完全一致**，两边可以互相导入（但不要同时续期，见上面的坑）。

## 模型

`types/workbuddy.yaml` 声明了常用模型（`cn:` / `global:` 前缀区分域）。
模型清单可动态拉取（设置页「可用模型」按钮），失败时用静态表兜底。

裸名默认走 CN。指定域用 `cn:glm-5.3` / `global:gpt-5.6-terra`。

## 支持平台

| 平台 | 状态 |
|---|---|
| macOS | ✅ |
| Windows | ✅（纯 Node，无原生依赖） |
| Linux | ✅ |

## 许可

MIT
