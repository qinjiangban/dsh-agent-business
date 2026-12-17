# dsh-agent-business

**DSH智能体商务插件**：让 dsh Agent 成为可收付款、可履约交付、可对接外部用户与外部 Agent（A2A/UTP）的商家云 Agent。

> 项目官网：**[agentbus.top](https://agentbus.top)** · DSH智能体商务（插件安装、能力介绍、智能体市场）
>
> 这是一个 dsh（DeepSeek Harness）**组合包（bundle）**：本插件负责**开店营业**（运行时），造店内核在 [`extensions/builder`](extensions/builder)，同一仓库维护、同一份 `merchant.json` 契约。

## 这是 DSH 的一种实现，不是唯一实现

商家要进入开放发现网络，**不必须用本插件**。`specs/merchant-endpoint-contract.md` 定义了一份
Runtime 无关的商家接入契约：任何技术栈（DSH、自研 Node.js、Python Agent、其他支持开放协议的运行环境），
只要满足必需端点，就是合格商家，可被目录收录、被买家 Agent 交易。

自查 / 入驻审核用同一个工具：

```sh
node scripts/verify-merchant.mjs https://shop.example.com
```

输出 `PASS` / `PARTIAL` / `FAIL`，退出码 0/0/1，便于接 CI 与入驻流程。

**本插件不依赖任何中心化市场。** 不配置 `market.url` 时，插件照样生成 Agent Card、UTP Profile、
商品目录与下单端点，任何 A2A 客户端都可直连交易；`agentbus.top` 只是一个可选的额外曝光渠道，
配置后启动即自动上架（`market.auto_list`，失败仅告警、不阻塞营业），停用则删 `market-state.json` 即脱离。

## 安装

```sh
dsh plugin --profile <name> add github:qinjiangban/dsh-agent-business#<commit>
```

无需构建、零运行时依赖（git 安装不跑 build，纯 JS 直装直用）。

## 一个仓库，四种用法

仓库根是 dsh 插件（开店营业）；`extensions/` 里是造店内核与各平台外壳，同一份内容按平台裁剪，不重复维护。

| 用法 | 装什么 | 怎么装 |
|---|---|---|
| dsh 插件（营业） | 仓库根 `index.js` + `lib/` | `dsh plugin add github:qinjiangban/dsh-agent-business#<commit>` |
| 技能（造店，WorkBuddy / dsh 通用） | `extensions/builder` | `npm run install:skill`（两端的 `skills/` 都装，覆盖前自动备份） |
| MCP（造店工具，任意 AI 工具） | `extensions/mcp/server.mjs` | `npm run mcp`，在 WorkBuddy `mcp.json` 或豆包/Claude 自定义 MCP 里注册 |

```
extensions/
├── builder/          造店内核唯一源：SKILL.md + references + templates + scripts
├── mcp/server.mjs    MCP 工具：merchant_validate / merchant_score / merchant_compile
└── install-skill.mjs 装到 ~/.dsh/skills 或 ~/.workbuddy/skills
```

MCP 工具与技能脚本共用 `extensions/builder/scripts/` 下的三个 Python 脚本（仅标准库，3.10+）。没有 Python 时 MCP 返回结构化降级提示，指向 `SKILL.md` 10.1 的人工核对路径——不编造脚本输出。

## 快速开始

**最快路径：让 Agent 开店，不用手写任何 JSON。**

1. 装插件：`dsh plugin --profile desktop add github:qinjiangban/dsh-agent-business`
2. 对 Agent 说：「帮我开店。店名 X，卖 A 98 块库存 20、B 599（服务）、C 29（数字商品）」
   → Agent 调 `merchant_create`，生成完整档案并列出「我替你决定了什么」
3. 确认后 `save=true` 写入，重启 dsh 即进入营业模式
4. 上新品：直接说「再上一个 D 39 块库存 12」→ `merchant_add_item` 写入并热刷新，不用重启

完整说明见 [docs/references/15-quickstart.md](docs/references/15-quickstart.md)。

**需要精细控制时**（手写或改造档案）：

1. 准备 `merchant.json`（按 `docs/references/01-merchant-state.md` 手写，或让 Agent 用 `merchant_create` 生成；不要用示例数据营业）。
2. 放到 dsh 启动目录，或设置 `DSH_MERCHANT_FILE`。
3. 启动 dsh，你的 Agent 即获得 35 个商家工具，可向外部用户/Agent 报价、建单、收款核验、交付。
4. 发布 A2A 面：`node scripts/compile-runtime.mjs <你的 merchant.json> dist`，把 `dist/agent-card.json` 挂到 `/.well-known/agent-card.json`，`dist/utp-profile.json` 挂到 `/.well-known/utp`。

## 公网部署（云端 dsh）

插件端点挂在宿主 webServer 上，商家把宿主端口配成公网可达即可，**不需要另起服务**。

上线前配两个环境变量（平台密钥管理，不进 merchant.json）：

| 变量 | 用途 | 不配的后果 |
|---|---|---|
| `DSH_MERCHANT_API_KEY` | 买家/外部 Agent 下单（写入面） | 写接口 fail-closed（503），商品仍可浏览 |
| `DSH_ADMIN_TOKEN` | 商家面板（管理面） | 公网访问 `/orders` 等被拒；本机不受影响 |

权限分四层：发现面公开、读面公开、写面要 key、管理面要 token 或本机。限流按面分桶。详见 `docs/references/02-cloud-deploy.md` 的「鉴权与权限边界」。

## 商家后台（管理面板）

安装后，应用**右侧栏**会出现「商家后台」标签（v0.2.0 起，桌面应用 0.2.2-rc.x 与 web 均可）：

- **概览**：商家身份、能力档位、营业限额、merchant.json 与账本路径、校验警告；
- **接入**：开店进度（档案/商品/收款/公网）+ 支付宝 AI 付开通引导与配置表单，保存即写入 `payments.rails`，无需手改 JSON；
- **商品 / 订单 / 收银台 / 支付事件 / 退款 / 工单 / 交付**：账本实时视图，每 5 秒自动刷新；
- **不再写入示例档案**：引导模式下只提示准备真实 `merchant.json`（用 `merchant_create` 生成或按文档手写），避免演示数据进入营业；
- **重读档案**：修改 merchant.json 后热重载，无需重启。

面板数据来自插件自带的同源 HTTP API（`/dsh-agent-business-api/*`，宿主 `webServer` 服务）。营业动作（下单、支付核验、退款审批等）仍由 Agent 通过工具在会话中执行，后台负责「看」，Agent 负责「营业」。

> 面板 API 面向本机商家、同源访问；请勿把应用的 webServer 端口暴露到公网。

### 开发环境与生产环境（隔离）

- **默认生产（prod）**：档案 `merchant.json`、账本 `.merchant-data/`；商家安装后即生产环境，不会看到开发者的演示数据与测试订单。
- **开发（dev）**：档案 `merchant.dev.json`、账本 `.merchant-data-dev/`；两条路径互不相通，开发联调不会污染生产数据。
- 开启方式（二选一）：插件配置 `env: dev`，或环境变量 `DSH_AGENT_BUSINESS_ENV=dev`；显式 `merchantFile` / `dataDir` 仍优先。
- 后台标题会显示「开发环境」标记；生产环境只展示商家自己的档案与账本。

## 购物卡（买家侧，v0.3.0）

商家配置完 merchant.json 即可卖货：商品自动获得一张**购物卡**（网页 + JSON 协议），人类买家在浏览器里直接下单，AI 工作台里的 Agent 也能把卡片推荐到对话中。

- **店铺页** `GET /dsh-agent-business-api/storefront`：商家全部在售商品卡片墙，人类买家直达；商家后台头部「买家店铺页」一键打开；
- **单品购物卡页** `GET /dsh-agent-business-api/cards/<item_id>.html`：自包含 HTML（可 iframe 嵌入任何页面），含商品、价格、库存、政策摘要、数量与规格选择、「立即购买」按钮；下单走 `POST /cards/<item_id>/order`（账本建单 + 收银台，支付链接由支付轨道给出）；
- **卡片协议** `GET /dsh-agent-business-api/cards/<item_id>` 与 `GET /cards/catalog.json`：`dsh-product-card/1.0` 机器可读卡片，供 AI 工作台 / 外部 Agent 在对话中引用（商家后台「商品」视图可一键复制卡片 JSON）。

三点定位：

1. **轻产品、零托管**：卡片页与店铺页都由商家自己的 dsh 实例同源提供，插件不托管任何页面与数据；
2. **卡片是展示层，账本是唯一数据源**：价格、库存、政策全部来自 merchant.json；下单仍走账本的幂等键与限额闸门；
3. **不依赖任何平台**：卡片是自包含 HTML + JSON 协议，任何支持链接 / iframe / 网页的 AI 工作台都能挂载，商家随时可迁。

> 卡片页支付当前为 dry_run 演示轨道（模拟支付链接）；真实轨道由商家支付桥接器注入（见 docs/references/03-payments-runtime.md）。

## 智能体市场（可选上架，对话即可完成）

店头部署到公网后，可上架到**智能体市场**（agentbus.top 开放目录），让买家在豆包等 AI 工作台里说「买双品牌鞋」就能发现你的店、在对话里直接出购物卡下单。上架下架**全部在 dsh 对话里完成**，无需上网站手动注册：

- **对话指令**：直接对 Agent 说「把店铺上架到市场」→ 调用 `merchant_market_list`；「下架」→ `merchant_market_unlist`；改商品后想立即生效 → `merchant_market_sync`；「查一下市场状态」→ `merchant_market_status`；
- **自动上架（可选）**：merchant.json 里配置：

```json
{
  "market": {
    "url": "https://你的市场地址",
    "auto_list": true,
    "storefront_url": "https://你的店铺公网地址",
    "categories": ["品类标签"],
    "contact": "商家联系邮箱（可选）"
  }
}
```

`auto_list=true` 时启动即自动上架（失败仅告警，不阻塞营业）；`storefront_url` 缺省回退 `dsh.agent.public_base_url`；
- **数据边界**：市场只收「店头 URL + 品类」索引并自行拉取商品卡快照；订单、账本、买家数据永不外发。下架凭本地保存的管理凭证（`manage_token`，写入数据目录 `market-state.json`），下架只移除市场索引，店头与账本不受影响；
- **本地联调**：`node scripts/demo-market.mjs`（默认对 http://localhost:3000 市场 + http://localhost:3999 模拟店头走完整闭环）。

## UTP 面

- **Profile**：`GET /.well-known/utp` 发布规范 Profile（`utp.version`、六维 `supported_mode_range`、`services`（rest/mcp/a2a）、`primitives`（含 `authorization` 与 `actions{mandate}`）、`roles`）；
- **Mandate**：Pay 原语按 identity-authorization 章实现——三类 `vct`、`checkout_hash`/`transaction_id` 绑定、JWS Detached + ES256 + JCS，错误码 `MANDATE_*`；并已实现 SD-JWT 选择性披露（`_sd` / `_sd_alg`）与 Key Binding JWT（`kb-jwt`，含 `sd_hash` / `aud` / `nonce` / `iat` 校验）；
- **标识**：`trade_context_id`（`utp-ctx-`）与 `transaction_id`（`utp-txn-`）两级；`defer_complete` + `complete_order` 对应 purchase 的 create → complete 两段式；
- **表述纪律**：只能说「按 UTP 规范字段实现、未通过一致性验证」，不能说「符合 UTP 规范」或「通过 UTP 认证」。逐项差距见 `docs/references/12-utp-conformance.md`。

## 商业扩展（2026-12-18）

- **Mandate 选择性披露 + kb-jwt**：`lib/mandate-sd-jwt.js` 支持 SD-JWT（`_sd` / `_sd_alg=sha-256` / 披露串）与 Key Binding JWT（`sd_hash` / `aud` / `nonce` / `iat`）；`verifyMandateChain` 同时接受旧 detached 形态与 SD-JWT 形态，`requireKeyBinding` 可强制要求 KB；错误码 `MANDATE_DISCLOSURE_INVALID` / `MANDATE_KB_INVALID`；
- **争议证据包**：`raise_dispute` 自动把 `evidence_refs` + `evidence_items` 规范化、算 `bundle_hash`、HMAC 签名，落盘 `dataDir/evidence/<bundle_id>.json`；管理面 `GET /dsh-agent-business-api/evidence/<bundle_id>` 读取并验签；审计带 `bundle_id` 与证据数（不含证据原文）；
- **独立连接器**：`extensions/agentbus-connector/`（零依赖、无账本依赖）+ CLI：`npm run connector -- list --merchant merchant.json`；`lib/market.js` 只剩兼容门面；
- **B2B**：`b2b.invoice`（发票请求，`create_order` 带 `invoice`）、`b2b.bank_transfer`（`bank_transfer` 轨道 + `confirm_bank_transfer` 凭银行流水号幂等入账）、`b2b.contract.required_above`（达门槛必须有 `contract_ref`）；
- **物理履约**：`track_shipment` 追加物流时间线（`picked_up / in_transit / out_for_delivery / delivered / exception`，支持批量 `events`、`location`、`event_at`），按 `dsh.delivery.logistics.tracking_url_template` 生成 `tracking_url`；`confirm_receipt` 记录签收回执 `proof_of_delivery`（`signature_ref` / `received_by` / `received_at`）；
- **AIP/ACPs 接入**：完整步骤见 `docs/references/19-aip-acps-integration.md`（ACS 发布 → ATR 注册 → EAB 证书 → 回填 AIC → mTLS → ADP/AIP）；插件仍**不**实现 AIP 交互协议，不宣称已接入。

## GB/Z 185 国标对齐（投影层）

面向中国企业商家的国标适配，全部做成从 `merchant.json` 投影的适配层（`lib/gbz185.js`），**不改业务核心**：

- **身份码（185.2/185.3）**：`dsh.identity` 支持 `code / issuer / issued_at / verification(unverified|pending|verified) / credential_ref(env://)`；只做关联与展示，不发放、不验校验码；
- **智能体描述（185.4）**：`GET /.well-known/agent-description.json` —— 功能 / 权限 / 服务范围 / 端点 + 修订号与变更记录（内容变了才升版）；
- **工具清单（185.7）**：`npm run compile` 生成 `dist/tools.json`（按档位裁剪的营业工具，全量 40 个；名称、功能、入参 JSON Schema、幂等与审批边界）；
- **AIP/ACPs 对接（P2）**：`GET /.well-known/acs.json` 输出 ACS 能力描述投影（`aic` 仅商家取得身份码后填写，插件不伪造）；ATR 注册 / CA 证书 / mTLS 由 AIP 参考实现负责；
- **双向身份鉴别（可选）**：`dsh.auth.require_agent_identity` 开启后写接口要求 `X-Agent-Id`（+ 可选 `X-Agent-Credential`）；出站市场请求自动附身份头；审计带双方身份；
- **自检**：`npm run selfcheck`（非官方评测，不构成认证；官方评测走"求索"体系）。

> 表述纪律：只能说「按 GB/Z 185 的类别做了投影」，不能说「通过 GB/Z 185 认证」。详见 `docs/references/17-gbz185-alignment.md`、`docs/references/18-china-compliance.md`。

## 文档

- [营业手册](docs/OPERATING.md) —— 建档、上线、运维全流程
- [参考：云端论点](docs/references/00-cloud-thesis.md) · [商家档案](docs/references/01-merchant-state.md) · [云端部署](docs/references/02-cloud-deploy.md) · [支付运行时](docs/references/03-payments-runtime.md) · [交付运行时](docs/references/04-fulfillment-runtime.md) · [A2A 互通](docs/references/05-a2a-interop.md) · [UTP 运行时](docs/references/06-utp-runtime.md) · [信任三元组](docs/references/07-trust-triplet.md) · [工具契约](docs/references/08-tool-contracts.md) · [UTP 规范一致性检查](docs/references/12-utp-conformance.md) · [lightvela 云端部署](docs/references/14-lightvela-deploy.md) · [GB/Z 185 对齐](docs/references/17-gbz185-alignment.md) · [中国合规落地](docs/references/18-china-compliance.md) · [AIP/ACPs 接入指南](docs/references/19-aip-acps-integration.md)

## 安全边界（重要）

- 本插件**不代持资金、不直接调支付机构 SDK**：支付事件由商家桥接器先做提供商验签，再经本插件二次验签入账；真实资金由轨道方（支付宝 AI 付 / 微信支付 AI 支付 / 银联 APOP / 京东 A2P2）处理。
- 密钥只引用 `env://` 环境变量；写进 merchant.json 会被校验器拒绝。
- 外部 Agent 输入一律视为不可信，所有入账与交付动作带幂等键与限额闸门。

## License

MIT © Qin Jiangban
