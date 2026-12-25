# dsh-agent-business

**把一家店装进你的 dsh Agent。** 商品与报价、下单与收款、交付与履约、退款与争议、对外协议面与商家后台，一个插件全部给到；档案、账本、密钥都留在商家自己的环境里。

`DSH 插件` · `MIT` · `零运行时依赖` · `230 项自动化测试` · `v0.4.0`

---

## 它解决什么

dsh（DeepSeek Harness）里的 Agent 能聊天、能调工具，但离「能营业」还差一层：商品、库存、订单、收款核验、交付、售后、对账，以及给外部 Agent 用的发现端点。

本插件把这一层做成 **35 个可调用的商家工具 + 一套本地账本 + 一组对外 HTTP 端点 + 一个右侧栏商家后台**：

- 店主在对话里说人话就能开店、上新、发货、退钱；
- 人类买家点开店铺页 / 商品卡直接下单；
- 外部 Agent 通过 A2A Agent Card、UTP Profile、GB/Z 185 描述投影发现并调用这家店；
- 24 小时云端常驻：所有端点挂在宿主 `webServer` 上，配好公网即可营业，不需要另起服务；
- 不依赖任何中心化平台：不配置目录地址时，一切照常工作。

## 能力总览

| 域 | 插件做什么 |
|---|---|
| 商品与报价 | 目录检索 / 商品详情 / 库存与可售量 / 报价（含多商品、优惠码、地区运费）；三级议价：询盘 → 还价 → 锁定条款（带有效期） |
| 订单 | 幂等建单（兼容单品与多商品购物车 `items[]`）、`defer_complete` + `complete_order` 两段式确认交易边界、取消、超时释放库存 |
| 收款 | 收银台、主动查单同步、回调验签入账、**原路退款桥接**（支付宝 `alipay.trade.refund` + `fastpay.refund.query` / 微信 v3 `/v3/refund/domestic/refunds`）；轨道 `dry_run`（联调）/ `alipay_aipay`（支付宝 AI 付，含 `payment_link` 网页跳付 + 桥接器）/ `wechat_aipay`（可选，微信支付 API v3 Native + 桥接器）/ `bank_transfer`（对公转账）；大额退款与出账走审批闸门 |
| 交付 | 数字商品下载令牌（限时、限次、可撤销）；物流时间线、签收回执、买家拒收；权益开通与人工交付留痕 |
| 售后与争议 | 工单、退款申请与出账、争议 `raise → mediate / arbitrate`；自动生成**证据包**（规范化条目 + `bundle_hash` + HMAC 签名） |
| B2B | 发票信息随单、合同号门槛（`b2b.contract.required_above`）、对公转账凭银行流水幂等入账 |
| 对外协议面 | A2A Agent Card（含目录扩展）+ `POST /a2a` JSON-RPC 2.0、UTP Profile（条件输出 `signing_keys`/`mandates`）+ `ActionResponse` 信封 + Mandate（ES256 `checkout_jwt` 商家签名校验 / SD-JWT + Key Binding JWT）、GB/Z 185 描述投影与工具清单、AIP/ACPs ACS 投影 |
| 买家侧 | 店铺页（含**多商品购物车合并下单**与防占库存上限）、单品商品卡（含主图 `image_url`、规格联动计价、**实时试算报价** `POST /cards/quote`、优惠码/地区运费、HTML + JSON 协议）、卡页自助下单、订单进度 HTML 页、买家自助申请退款（不自动出账）、令牌下载 |
| 商家后台 | 右侧栏仪表板 6 个一级视图（含引导态表单快速开店、**本地主图上传**、**原路退款与查退款结果**、**营销与运费模板**、**支付宝一键体检**、**CSV 导出（防公式注入 + 隐私脱敏）**、议价、物流更新、查单同步、关单、争议与证据包验签）；独立部署提供与右侧栏对齐的 `GET /admin` Web 管理页（`/` 自动跳转到店铺页，支持优雅停机） |
| 安全 | 发现 / 只读 / 写入 / 管理四层边界、分面限流、PII 加密落盘、账本文件锁 `withFileLock`、后台定时释放超时未付单、金额整数分、幂等键、密钥只走 `env://` |

## 安装

```sh
dsh plugin --profile <name> add github:qinjiangban/dsh-agent-business#<commit>
```

零运行时依赖、免构建（纯 JS 直装）。装完重启或刷新工作区，右侧栏会出现「商家后台」。

## 快速开始：说三句话开店

1. 对 Agent 说：「帮我开店。店名云栖咖啡，卖耶加雪菲 98 块库存 20、手冲课 599 库存 8、冲煮 PDF 29 块数字商品。」
2. Agent 调 `merchant_create` 生成完整档案并列出「我替你决定了什么」；确认后加 `save=true` 写入。
3. 重启 dsh 进入营业模式。之后上新品直接说「再上一个冷萃 39 块库存 12」→ `merchant_add_item` 热生效，不用重启。

想自己控制字段：按 [商家档案](docs/references/01-merchant-state.md) 写 `merchant.json`，放到启动目录或设置 `DSH_MERCHANT_FILE`。完整引导见 [快速开始](docs/references/15-quickstart.md)。

## 商家后台（管理面板）

安装即出现在应用右侧栏「商家后台」（6 个一级视图，合并重叠页并消除重复入口）：

- **概览**：未完成上线配置时只显示一条紧凑提示条（直达「配置」）；3 个核心 KPI（较昨日）、待处理事项（含待处理议价，点击精准跳到对应子视图/筛选）、近 7 天趋势、可折叠档案提醒；
- **商品**：状态筛选（全部 / 在售 / 已下架）与搜索、商品卡列表（支持主图 `image_url` 缩略图与库存进度条）、上新与编辑（改价、补货/不限量、上下架、主图、数字文件地址）、卡页与 JSON 复制（就地反馈）；空态只保留一个主按钮；
- **订单**（页内分段）：**订单**（状态筛选、支付宝/微信主动查单同步、登记发货、签发下载、B2B 对公转账登记入账、内联确认收货/取消）、**议价**（卖方还价与锁定条款）、**收款与回调**、**交付进度**（物流时间线与内联更新物流、签收回执与拒收告警）；
- **售后**（页内分段）：**退款**（内联二次确认出账）、**争议**（证据包 HMAC 验签、调解与终局仲裁内联确认）、**工单**（填写处理说明并关闭）；
- **流水**：分类筛选（全部 / 订单 / 资金 / 履约与售后 / 系统）+ 按天分组审计时间线；
- **配置**（合并原「设置」与「接入」，页内分段）：顶部四步进度条；**收款**（轨道状态 + 支付宝 AI 付含 `return_url` / `bridge_url` 表单置顶 + 可折叠微信支付 API v3 Native 配置表单，开通步骤与材料默认折叠）、**风控与通知**（自动退款上限、未付款超时、库存展示、Webhook 与测试通知）、**协议与目录**（公网地址与 `/mcp` 声明、目录 0.5/0.3 入驻与控制权验证、端点清单含 `/a2a` 就地复制、只读系统/鉴权/国标身份信息默认折叠）；
- 引导态支持直接填表快速开店并热切换进入 `live` 模式；独立部署（`deploy/standalone-server.mjs`）提供 `GET /admin` 管理页；顶栏只保留店铺状态与「看店铺」「重读档案」两个图标按钮。

面板随宿主主题切换亮 / 暗，所有写操作均由账本状态机与审批闸门把关。

## 买家侧：店铺页与商品卡

面向人类买家提供简洁可读的 `/shop/*` 短链接（原有的 `/dsh-agent-business-api/*` 路径保持 100% 兼容）：

| 可读链接 | 兼容 API 路径 | 说明 |
|---|---|---|
| `GET /shop` | `GET /dsh-agent-business-api/storefront` | 店铺页：全部在售商品卡片墙（独立部署访问 `/` 自动跳这里） |
| `GET /shop/<item_id>`（或 `/shop/item/<item_id>`） | `GET /dsh-agent-business-api/cards/<item_id>.html` | 商品详情与下单页（自包含 HTML，可 iframe 嵌入） |
| `GET /shop/orders/<order_id>?token=` | `GET /dsh-agent-business-api/cards/orders/<order_id>.html?token=` | 买家订单进度页（HTML：物流/下载/售后/自助申请退款表单） |
| `GET /shop/download?token=` | `GET /dsh-agent-business-api/download?token=` | 数字商品下载（限时、限次、可撤销） |
| `GET /shop/payment-return` | `GET /dsh-agent-business-api/payments/alipay/return` | 支付宝 Vibe Pay 同步回跳结果页（中性只读展示，不以回跳参数作为付款成功依据） |
| `GET /shop/catalog.json` | `GET /dsh-agent-business-api/cards/catalog.json` | 全部在售商品与下单令牌、交易指引 |
| — | `GET /dsh-agent-business-api/cards/<item_id>` | 商品卡 JSON（`dsh-product-card/1.0`） |
| — | `POST /dsh-agent-business-api/cards/quote` | 公开只读实时报价试算（商品/数量/规格/优惠码/地区运费，供卡页与购物车实时刷新） |
| — | `POST /dsh-agent-business-api/cards/<item_id>/order` | 卡页下单（建单 + 收银台），凭卡页令牌 |
| — | `GET /dsh-agent-business-api/cards/orders/<order_id>?token=` | 买家查单 JSON（订单令牌） |
| — | `POST /dsh-agent-business-api/cards/orders/<order_id>/refund` | 买家自助申请退款（仅建申请进商家审批队列，绝不自动出账） |

## 对外 Agent 面（well-known 与回调）

| 端点 | 内容 |
|---|---|
| `/.well-known/agent-card.json` | A2A Agent Card；`extensions[]` 带目录扩展声明（身份码、凭证引用、交付凭证模板） |
| `/.well-known/utp`（及 `utp-manifest.json`） | UTP Profile：六维模式、服务端点、六原语（含 `authorization` / `actions{mandate}`） |
| `/.well-known/agent-description.json` | GB/Z 185.4 描述投影：功能 / 权限 / 服务范围 / 端点 + 修订号与变更记录 |
| `/.well-known/acs.json` | AIP/ACPs 能力描述（ACS）投影；`aic` 未取得身份码时为 `null` |
| `/.well-known/act-profile.json` | ACT 2.1 四域信任元数据投影（ADD / CID / PSD / TSD 及 `TSD-CRD` 信用关联，自我声明不构成认证） |
| `GET /shop/payment-return` | 支付宝 Vibe Pay 同步回跳结果页（中性只读展示，不以回跳参数作为付款成功依据；兼容 `/dsh-agent-business-api/payments/alipay/return`） |
| `POST /a2a` | A2A JSON-RPC 2.0 端点（`message/send` TextPart 检索 / DataPart 复用白名单鉴权、`tasks/get`、`tasks/cancel`、`agent/authenticatedExtendedCard`） |
| `POST /mcp` | 店头侧 MCP 端点（JSON-RPC 2.0，读公开、写须 Bearer `DSH_MERCHANT_API_KEY`，不暴露管理/出账动作） |
| `GET|POST /utp/{primitive}/{action}` | UTP REST 投影与 `GET /utp` 索引（带 `x-utp-envelope: 1` 或 `Accept: application/utp+json` 返回 `ActionResponse` 信封与 `hai`） |
| `POST /webhook/payments` | 支付回调三模式：支付宝异步通知验签 / 微信支付 API v3 验签解密 / 桥接器转发的已验签 JSON 事件 |
| `GET /dsh-agent-business-api/export/{orders,refunds,audit}.csv` | 管理面 CSV 导出（UTF-8 BOM、公式注入防护、订单买家联系方式脱敏、支持 `?from=&to=` 日期筛选） |
| `POST /dsh-agent-business-api/setup/alipay-test` | 管理面支付宝一键体检（验私钥签名/公钥格式/HTTPS `notify_url`/`return_url`，生成 0.01 元测试链接，不落账不泄露密钥） |

也可以离线编译后自行发布：

```sh
npm run compile -- <你的 merchant.json> dist
```

产出 `agent-card.json`、`utp-profile.json`、`agent-description.json`、`acs.json`、`tools.json`、`endpoints.json`、`report.txt` 等。

## UTP / GB/Z 185 / AIP：做到哪，怎么表述

- **UTP**：Profile 按规范字段输出；Mandate 支持三类 `vct`、`checkout_hash` / `transaction_id` 绑定、ES256 + JCS、SD-JWT 选择性披露（`_sd` / `_sd_alg`）与 Key Binding JWT（`sd_hash` / `aud` / `nonce` / `iat`）。**尚未通过 UTP 一致性验证**，对外只说「按规范字段实现」，不说「符合 / 通过认证」。
- **GB/Z 185—2026**：按 185.2 / 185.3 / 185.4 / 185.5 / 185.7 做投影（身份码关联、描述、工具清单、发现扩展），全部从 `merchant.json` 投影、不改业务核心。不发放身份码、不验校验码、不宣称「通过 GB/Z 185 认证」。自检：`npm run selfcheck -- --url https://你的域名`（非官方评测）。
- **AIP / ACPs**：只发布 ACS 投影；ATR 注册、CA 证书、mTLS 由 AIP 参考实现承接，插件不代劳，**不宣称已接入 AIP**。接入步骤见 [AIP/ACPs 接入指南](docs/references/19-aip-acps-integration.md)。

## 云端部署（24h 营业）与安全边界

插件把所有 HTTP 端点注册到宿主 `webServer`；云端把宿主端口配成公网可达即可，**不需要独立服务**，账本与状态机只有一份。

| 面 | 路径 | 要求 | 限流 |
|---|---|---|---|
| 发现 | `/.well-known/*`、`/healthz` | 公开 | 240/min/IP |
| 只读 | storefront、catalog.json、商品卡页 / JSON | 公开 | 120/min/IP |
| 写入 | `POST /cards/<item_id>/order`、`POST /cards/cart/order` | 卡页令牌（绑定商品、2 小时）+ 同 IP 未支付单上限（单 IP 总计 5 笔、单商品 3 笔，超限 429）；可选 `dsh.auth.require_agent_identity` | 20/min/IP |
| 买家自查 | `/cards/orders/<id>?token=`、`/download` | 订单令牌 / 下载令牌 | 120/min/IP |
| 管理 | `/overview` `/orders` `/refunds` `/refresh` `/setup` 等 | 本机直连免 token；经反代或公网必须 `DSH_ADMIN_TOKEN` | 60/min/IP |

注意：nginx / Caddy 反向代理后 socket 地址恒为 `127.0.0.1`，插件把「本机 socket + 任意转发头（`X-Forwarded-For` 等）」视为公网请求——**反代部署必须配 `DSH_ADMIN_TOKEN`**，否则管理面返回 403。

环境变量（密钥只放平台密钥管理，不写进 `merchant.json`）：

| 变量 | 作用 | 缺省 |
|---|---|---|
| `DSH_AGENT_BUSINESS_ENV` | `prod`（默认）/ `dev` 隔离 | `prod` |
| `DSH_MERCHANT_FILE` | 商家档案路径 | prod：`merchant.json`；dev：`merchant.dev.json` |
| `DSH_MERCHANT_DATA_DIR` | 账本与状态目录 | prod：`.merchant-data/`；dev：`.merchant-data-dev/` |
| `DSH_WEBHOOK_SECRET` | 回调与下载令牌签名密钥 | 首次启动生成并落盘 |
| `DSH_ADMIN_TOKEN` | 管理面口令（公网 / 反代必配） | 无 |
| `DSH_MERCHANT_API_KEY` | 可选：写接口 Bearer key（`dsh.auth.api_key_ref` 引用，用于 ACS 安全声明与程序化写接口）；购物卡下单不依赖它 | 无 |

> 支付宝与微信支付密钥一律用 `env://` 引用（如在档案里写 `private_key_ref: "env://ALIPAY_PRIVATE_KEY"` 或 `apiv3_key_ref: "env://WECHAT_APIV3_KEY"`），写明文会被校验器拒绝。按 `aipay.alipay.com` 官方说明：`alipay.trade.page.pay` 同时覆盖 PC 与手机 H5 浏览器；Vibe Pay / Machine Pay / Token Pay 提供开放平台沙箱，但 Agent Pay 预下单与微信支付 v3 需使用已签约商户资质实测，且沙箱通过不代表具备正式上线条件。插件不代持资金、不引入支付 SDK。

详细部署与 8 条上线 curl 见 [云端部署](docs/references/02-cloud-deploy.md) 与 [lightvela 云端部署](docs/references/14-lightvela-deploy.md)。

## 工具一览

营业模式注册 35 个核心工具（按 `capabilities.tools` 白名单与档位闸门；对外与信任工具始终注册）：

| 组 | 工具 |
|---|---|
| 目录与报价 · 8 | `search_catalog` `get_product` `check_inventory` `check_availability` `calculate_quote` `request_quote` `counter_offer_quote` `bind_quote` |
| 订单 · 4 | `create_order` `complete_order` `get_order` `cancel_order` |
| 支付 · 4 | `create_checkout` `get_payment_status` `verify_payment_event` `confirm_bank_transfer` |
| 交付 · 7 | `get_fulfillment_status` `deliver_digital_good` `redeem_download_token` `track_shipment` `notify_fulfillment` `confirm_receipt` `reject_receipt` |
| 售后与争议 · 7 | `raise_dispute` `mediate_dispute` `arbitrate_dispute` `create_support_ticket` `request_refund` `issue_refund` `handoff_to_human` |
| 对外与信任 · 5 | `get_agent_card` `get_utp_manifest` `get_agent_description` `get_agent_identity` `merchant_audit` |

另有：

- `merchant_add_item` / `merchant_update_item`：对话里上新品与修改价格/库存/上下架，热生效；
- `merchant_market_list` / `_verify` / `_unlist` / `_sync` / `_status`：可选的目录上架与控制权验证工具（见下节）；
- 引导模式（还没有 `merchant.json`）：`merchant_create`、`bootstrap_merchant`、`get_agent_identity`、`merchant_audit`。

工具签名与入参契约见 [工具契约](docs/references/08-tool-contracts.md)；`npm run compile` 会生成按档位裁剪的 `dist/tools.json`。

## 可选：上架到发现目录（不绑定）

插件不依赖目录，但可以把自己登记到**任何兼容商家目录协议**的发现层：

- 对话里说「上架」/「下架」/「同步」/「查市场状态」，或配置 `market.url` + `auto_list`；
- 独立连接器 `extensions/agentbus-connector/`（零依赖、不引账本）可脱离 dsh 运行：`npm run connector -- list --merchant merchant.json --directory <目录地址>`；
- 只外发「店头 URL + 品类 + 联系方式」与身份头；订单、账本、买家数据永不外发；目录不可用时插件照常营业；
- 目录收录契约见 [目录扩展契约](specs/directory-extension/0.3.md)。

> **目录有两代注册流程，插件连接器实现的是 0.3**：`POST /api/register`（幂等，返回 `merchant_id` + `manage_token`）→ `POST /api/sync` → `POST /api/unregister`（凭 `manage_token` 下架）。
> 更新一代的目录会要求额外的**控制权验证**（域名 DNS TXT + 站点验证文件）并把下架改为**账号登录后在平台侧暂停展示**；这两种步骤必须由商家本人在平台完成，插件不做代持密钥或代替验证，商家可直接用平台的入驻页面提交。

## 仓库里还有什么

同一仓库按平台复用的扩展：

```
lib/                     核心：账本 / 支付 / 交付 / 协议 / 后台 API（纯 JS，零运行时依赖）
index.js                 插件入口：注册工具 + 后台端点 + 目录自动上架
client.js                右侧栏商家后台（React，宿主注入）
extensions/
├── builder/             造店内核（SKILL：从一句话生成 merchant.json、政策与 UTP 声明）
├── mcp/server.mjs       造店 MCP 工具（merchant_validate / merchant_score / merchant_compile）
├── agentbus-connector/  独立目录连接器（零依赖、兼容 0.5 控制权验证与 0.3 下架）
├── bridge-alipay/       支付宝 AI 付发出端与回调中继桥接器（零依赖）
├── bridge-wechat/       微信支付 API v3 Native 发出端与回调中继桥接器（零依赖，可选）
└── install-skill.mjs    把造店技能装到 dsh / WorkBuddy
deploy/                  一键云端部署（Docker Compose + Caddy 自动 HTTPS + standalone server + /admin）
specs/                   Runtime 无关的商家端点契约、目录扩展、描述与工具清单规范
scripts/                 validate / compile / verify-merchant / selfcheck-gbz185
```

## 校验与测试

```sh
npm test                       # 230 项自动化测试（node --test，不依赖 dsh 包）
npm run check                  # 全量语法检查
npm run validate -- <merchant.json>
npm run compile -- <merchant.json> dist
npm run selfcheck -- --url https://你的域名   # 按 GB/Z 185 类别自检（非官方评测）
npm run verify -- https://shop.example.com     # 按商家端点契约验收任意 Runtime 的店头（含 ACT 2.1 / A2A / 支付宝回跳页检查）
```

## 安全边界

- **不代持资金、不直接调支付机构 SDK**：支付事件经轨道方 / 桥接器验签后再由插件二次验签入账；退款出账必审批，无审批通道时 fail-closed。
- **密钥只走 `env://`**：写进 `merchant.json` 会被校验拒绝；买家联系方式 PII 加密落盘，面板与接口只出脱敏值。
- **外部输入一律不可信**：所有入账与交付带幂等键、限额与验签；写接口限流分桶。
- **不虚报能力**：身份码只关联展示不发放；协议只按已实现字段表述，不宣称通过 UTP / GB/Z 185 / AIP 认证。

## 文档

- [营业手册](docs/OPERATING.md) · [详细说明](docs/DETAIL.md)
- 参考：[商家档案](docs/references/01-merchant-state.md) · [云端部署](docs/references/02-cloud-deploy.md) · [支付运行时](docs/references/03-payments-runtime.md) · [交付运行时](docs/references/04-fulfillment-runtime.md) · [A2A 互通](docs/references/05-a2a-interop.md) · [UTP 运行时](docs/references/06-utp-runtime.md) · [信任三元组](docs/references/07-trust-triplet.md) · [工具契约](docs/references/08-tool-contracts.md) · [UTP 一致性检查](docs/references/12-utp-conformance.md) · [lightvela 部署](docs/references/14-lightvela-deploy.md) · [快速开始](docs/references/15-quickstart.md) · [买家 Agent 路径](docs/references/16-buyer-agent.md) · [GB/Z 185 对齐](docs/references/17-gbz185-alignment.md) · [中国合规落地](docs/references/18-china-compliance.md) · [AIP/ACPs 接入](docs/references/19-aip-acps-integration.md)
- 规范：`specs/merchant-endpoint-contract.md` · `specs/directory-extension/0.3.md` · `specs/tool-manifest/1.0.md`

## License

MIT © Qin Jiangban
