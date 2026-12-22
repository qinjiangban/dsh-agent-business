# dsh-agent-business · 项目长期记忆

## 定位（2026-12-15 用户明确，最高优先）

- **AgentBus（agentbus.top）是主产品**：面向中国市场的开放式智能体商家发现与商业互联网络。
- **dsh-agent-business 只是 AgentBus 的其中一个技术方案**（DSH 技术栈的商家侧实现）——
  不是唯一实现，也不是产品本体。同级方案：OpenClaw / 自研 Node.js / Python Agent。
- 两句话的关系：插件**不能依赖** agentbus.top（市场可选、不配照常营业）；
  但产品主从上是 AgentBus 网络 > 插件。
- 战略全文：`docs/strategy/agentbus-product-strategy.md`（六层架构、身份结构、协议优先级、
  12 个月路线图、KPI、冷启动场景、三原则）。核心口径：**商家的 DNS + 搜索引擎 + API 连接层**。

## 战略红线（来自 2026-12-15 战略文档）

- 不强制商家用 DSH；不冒充国家身份颁发机构；不维护所有商家真实库存；不托管商家资金/Agent。
- `agentbus_id` ≠ 国家智能体身份码；国标正式实施前只能做关联/查询，不能自称发放。
- 《人工智能 智能体身份标识码》强制国标 2026-12-02 公示、2027-01-01 截止 —— 未正式实施。
- 目录信息与交易信息分离：目录只存发现信息，订单/库存/履约以商家系统为准。
- 第一阶段不做 Agent 自主付款（只做查询/报价/建单/支付状态核验）。
- 方向：给插件加**独立的 `agentbus connector`**，注册逻辑不塞进业务交易逻辑。

## 契约与工具（specs/ · scripts/）

- `specs/merchant-endpoint-contract.md` — Runtime 无关商家接入契约 1.0（MUST/SHOULD/MAY）。
- `specs/directory-extension/0.3.md` — 目录扩展契约，URI 走中立命名空间：
  `https://github.com/qinjiangban/dsh-agent-business/specs/directory-extension/0.3`
- `scripts/verify-merchant.mjs`（`npm run verify <url>`）— 合规检查 PASS/PARTIAL/FAIL。
- 目录四字段：identity_code / attestation / snapshot_streak / delivery_receipt_url。
  纪律：只索引声明、不解析凭证、**snapshot_streak 不进排序、不当信任分数**。

## 约定

- 包管理器用 pnpm（网站仓库）；pnpm 改名目录后必须修 node_modules 绝对链接。
- 不得自动 git commit / push 到 GitHub，须用户同意；**Vercel 生产部署同样须用户明确同意**（2026-12-19 用户强调：没允许不能动，改完先本地预览等确认）。
- 起本地 dev server 必须给预览链接并打开浏览器。
- 网站仓库已改名 `agentbus.top`（GitHub qinjiangban/agentbus.top），本地 `github-code/agentbus.top`。

## GB/Z 185 对齐（2026-12-17 落地，P0–P2）

- 适配层 `lib/gbz185.js`：从 merchant.json 投影，不改账本/UTP 核心。
- 身份：`dsh.identity.{code,issuer,issued_at,verification(unverified|pending|verified),credential_ref(env://)}`；
  只关联展示，**不发放、不验校验码**；`dsh.auth.require_agent_identity` / `require_agent_credential` 可选开启写接口校验。
- 新端点：`/.well-known/agent-description.json`（185.4 描述投影 + 修订记录 `lib/description-history.js`）、
  `/.well-known/acs.json`（AIP/ACPs ACS 投影，`aic` 不伪造）。
- 工具清单：`lib/tool-catalog.js`（39 营业 + 2 引导）→ `dist/tools.json`（185.7）；新增 `get_agent_description` 工具（ALL_TOOLS 34）。
- 审计：每条带 `merchant_id`/`merchant_agent_id`，订单动作带 `counterparty.{national_agent_id,agentbus_id}`，不含 PII。
- 自检：`npm run selfcheck [-- --url ...]`（**非官方评测，不构成认证**）；官方评测走"求索"。
- 文档：`docs/references/17-gbz185-alignment.md`、`18-china-compliance.md`；specs 新增 agent-description/1.0、tool-manifest/1.0。
- 网站（agentbus.top）：目录扩展/检索/MCP 输出带 `identity_verification`，详情页展示，目录协议文档同步。
- 红线：不发放身份码；不宣称"通过 GB/Z 185 认证"；不为国标重写核心；AIP 的 ATR/CA/mTLS 不代劳。

## 文档口径（2026-12-22 用户明确）

- **插件 README/文档以插件能力为主体**，不塞 agentbus.top 的战略与市场资料；
  目录相关一律写「目录服务 / 发现目录」，agentbus.top 只作举例。
- **网站文档是同步产物**：`agentbus.top/content/docs/` 里 plugin 仓库那几篇由
  `npm run sync:docs`（默认从同级目录 `../dsh-agent-business` 复制）覆盖。
  改文档先改插件仓库，再跑同步；网站自有的只有 `directory-protocol.md`、
  `agent-interconnection-standards.md`、legal 两篇与 `manifest.json`。
- 写文档必须**先核代码事实**再落笔：工具数（核心 35 / 目录 40 / 引导 4）、端点、鉴权、限流数字
  都以 `lib/` 实现为准；此前 14 号文档曾把「购物卡下单需 Bearer key」写错（实际用卡令牌）。
- 现行口径：写面凭**卡令牌**（`card_token`，绑定商品、2 小时）；`DSH_MERCHANT_API_KEY` 可选；
  `DSH_ADMIN_TOKEN` 公网/反代必配；限流按 `X-Forwarded-For` 第一跳分桶（240/120/20/60 每分钟）。

## 已知落差（2026-12-22 核对）

- **目录注册契约**：插件连接器实现 0.3（`manage_token`）；agentbus.top 已升 0.5
  （`agent_endpoint_url` + `protocols` 必填、域名/站点控制权验证、下架改账号登录）——待更新连接器。
- 网站 `/dsh-agent-business` 页与 `content/docs/overview.md` 仍是旧工具数/测试数，待同步。
