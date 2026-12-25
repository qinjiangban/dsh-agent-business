# dsh-agent-business · 详细说明

> 这份文档讲插件"由什么组成、能做到什么程度"。面向商家的一步步操作看 [营业手册](OPERATING.md)，字段口径看 `docs/references/`。

## 1. 它是什么

一个 DeepSeek Harness（dsh）插件，把「一家能对外营业的店」塞进 dsh Agent：

- **对内**：把商品、订单、收款、交付、售后、对账做成 35 个可调用工具，店主用自然语言就能经营；
- **对外**：在同一进程里注册 HTTP 端点——买家店铺页与商品卡、A2A Agent Card、UTP Profile、GB/Z 185 描述投影、支付回调、健康检查；
- **自持**：`merchant.json` 是唯一数据源；账本、密钥、买家数据全在商家自己的数据目录，插件不代管、不托管。

插件是 dsh 的一种实现，不是唯一实现：任何技术栈只要满足 `specs/merchant-endpoint-contract.md` 的端点契约，都能以同样方式被目录与买家 Agent 使用。

## 2. 运行模式与目录

| 模式 | 触发条件 | 已注册工具 |
|---|---|---|
| 引导（bootstrap） | 找不到 `merchant.json` 或校验失败 | `merchant_create`、`bootstrap_merchant`、`get_agent_identity`、`merchant_audit` |
| 营业（live） | `merchant.json` 校验通过 | 35 个核心工具（按 `capabilities.tools` 白名单与档位闸门）+ `merchant_add_item` + `merchant_update_item` + 5 个可选目录上架/验证工具 |

- **三档能力**：`guided_sales`（只导购报价）/ `checkout_redirect`（建单收款 + 交付）/ `full_transaction`（含退款出账等完整动作）。档位是工具注册上限，敏感动作在账本层还有第二道闸门。
- **环境隔离**：默认 `prod`（`merchant.json` + `.merchant-data/`）；`env: dev` 或 `DSH_AGENT_BUSINESS_ENV=dev` 切到 `merchant.dev.json` + `.merchant-data-dev/`，演示数据不进生产。显式 `merchantFile` / `dataDir` 优先。

## 3. 能力细节

### 3.1 商品与议价

- 目录检索、商品详情、库存（`stock` 申报量 / `committed` 占用 / `available` 可售）、可售性确认、报价单（按分取整，折扣受 `limits.max_discount_pct` 约束）；
- 议价链：`request_quote`（询盘，幂等）→ `counter_offer_quote`（买卖任一方还价）→ `bind_quote`（锁定条款，带有效期）。报价单落 `quotes` 集合；
- 成品卡：每件在售商品自动有 `dsh-product-card/1.0` 卡片与购物卡页，无需手工维护。

### 3.2 订单

- `create_order`：`client_order_id` 幂等；同键不同内容返回 `TRANSPORT.IDEMPOTENCY_CONFLICT`；
- 两段式：`defer_complete=true` 只建草案（`draft`，无 `transaction_id`），`complete_order` 确认交易边界并生成 `utp-txn-<uuidv4>`，重复调用幂等；
- 订单带 UTP 状态视图 `state_view`（`state` / `state_version` / `trade_context_id` / `transaction_id`）与 `valid_next_actions`；
- 取消释放库存；未付款订单按 `unpaid_order_ttl_minutes` 超时释放。

### 3.3 收款

- 收银台 `create_checkout` 由支付轨道生成支付载荷；`get_payment_status` 查询；`verify_payment_event` 核验事件签名、金额与币种后幂等入账；
- 轨道：`dry_run`（联调，不产生真钱）、`alipay_aipay`（支付宝 AI 付：`prepay` 签名、`buildPagePayUrl` 网页跳付链接 `payment_link`、异步通知验签、查单、**原路退款 `alipay.trade.refund` + 退款查询 `alipay.trade.fastpay.refund.query`**，可选 `bridge_url`）、`wechat_aipay`（可选，微信支付 API v3 Native：`lib/wechatpay.js` 签名请求、AES-256-GCM 通知解密、RSA 验签、主动查单、**原路退款 `/v3/refund/domestic/refunds` + 退款查询**，配套 `extensions/bridge-wechat`）、`bank_transfer`（对公转账：收银台给收款账户与备注，`confirm_bank_transfer` 凭银行流水号幂等入账）；
- 原路退款严格遵循资金确认原则：支付宝仅 `fund_change=Y` 或查单 `refund_status=REFUND_SUCCESS`、微信仅 `status=SUCCESS` 才将账本置为 `refunded`，否则停留在 `pending_query` 等待查单确认；
- 电商扩展：支持多商品购物车（`items[]` 与 `POST /cards/cart/order`）、优惠券（`promotions.coupons`，支持立减/折扣/门槛/上限/有效期/指定商品，与议价条款及手工折扣互斥）、运费模板（`shipping`，仅实物生效，支持包邮门槛与地区差异运费）、本地主图上传（`POST /catalog/upload-image` 魔数校验 + 700KB 上限，`GET /media/:filename` 二进制只读输出）；

### 3.4 交付

| 方式 | 路径 |
|---|---|
| `download` 数字商品 | `deliver_digital_good` 签发限时 / 限次 / 可撤销的下载令牌；买家走 `/download?token=`；`redeem_download_token` 计数 |
| `shipment` 实物 | `track_shipment` 登记承运商 / 单号并追加物流时间线（`picked_up / in_transit / out_for_delivery / delivered / exception`，支持批量事件、位置、时间）；`confirm_receipt` 记录签收回执；`reject_receipt` 记录拒收 |
| `account_activation` / `manual_service` | `notify_fulfillment` 留痕并返回桥接载荷，由商家服务或人工执行 |

交付、签收、拒收都会按 `dsh.delivery.receipt_endpoint` 生成单笔 `receipt` 引用（模板含 `{order_id}`）；插件只给引用，不伪造凭证内容。

### 3.5 售后、争议与证据包

- 工单 `create_support_ticket`；人工交接 `handoff_to_human`；
- 退款 `request_refund`（幂等）→ `issue_refund`（审批闸门：无审批服务时 fail-closed；Agent 发起的退款默认需确认）。已交付的订单不支持自助退款；
- 争议：`raise_dispute` → `mediate_dispute` / `arbitrate_dispute`；仲裁买家胜诉订单退款，卖家胜诉恢复争议前状态；
- 发起争议时自动生成 **证据包**：规范化 `evidence_refs` / `evidence_items`（`ref / kind / sha256 / captured_at / note`，去重、上限 50）→ `bundle_hash = sha256(JCS(...))` → HMAC 签名 → 落盘 `dataDir/evidence/<bundle_id>.json`（0600）。管理面 `GET /dsh-agent-business-api/evidence/<bundle_id>` 可读取并验签。签名只证明生成后未被改动，不代表证据内容真实。

### 3.6 B2B

`merchant.json` 的 `b2b` 块：

- `b2b.invoice`：`create_order` 带 `invoice:{ title, tax_no, email? }`，校验抬头 / 税号格式；审计只记「已请求发票」，不落抬头与税号原文；
- `b2b.bank_transfer`：收款账户、户名、开户行、账期说明；配合 `bank_transfer` 轨道与 `confirm_bank_transfer` 使用；
- `b2b.contract.required_above`：订单金额达到门槛时必须有 `contract_ref`，否则 `B2B.CONTRACT_REQUIRED`。

### 3.7 对外协议面

| 端点 | 内容 | 说明 |
|---|---|---|
| `/.well-known/agent-card.json` | A2A Agent Card | `extensions[]` 声明目录扩展（身份码、验证状态、凭证引用、交付凭证模板、可选的 snapshots 字段） |
| `/.well-known/utp`、`/.well-known/utp-manifest.json` | UTP Profile | 版本、六维 `supported_mode_range`、`services`（rest / a2a / 可选 mcp）、六原语（含 `authorization` 与 `actions{mandate}`）、`roles`；配置 `utp.mandate_keys` 后条件输出 `signing_keys` 与 `mandates` |
| `POST /a2a` | A2A JSON-RPC 2.0 | 支持 `message/send`（TextPart 商品检索 / DataPart 复用白名单鉴权）、`tasks/get`、`tasks/cancel`、`agent/authenticatedExtendedCard` |
| `GET|POST /utp/{primitive}/{action}` | UTP REST 投影 | 带 `x-utp-envelope: 1` 或 `Accept: application/utp+json` 返回 `ActionResponse` 信封与 `hai` 字段 |
| `/.well-known/agent-description.json` | GB/Z 185.4 描述投影 | 功能 / 权限 / 服务范围 / 端点 + 修订号与变更记录（`dataDir/agent-description-state.json`） |
| `/.well-known/acs.json` | AIP/ACPs ACS 投影 | 能力声明与端点；`aic` 仅在商家配置身份码后出现，插件不伪造 |
| `/.well-known/act-profile.json` | ACT 2.1 信任声明 | ADD / CID / PSD / TSD 四域与 `TSD-CRD` 信用关联投影（自我声明，不构成认证） |
| `GET /shop/payment-return` | 支付宝同步回跳页 | 中性只读结果页；不以同步回跳参数作为付款成功依据，未付款可查单（兼容 `/dsh-agent-business-api/payments/alipay/return`） |
| `POST /webhook/payments` | 支付回调 | 见 3.3 |
| `GET /healthz` | 健康检查 | 只回 `{ ok, mode }`，不泄露 merchant_id / uptime |

**UTP Mandate**（`lib/mandate-sd-jwt.js`）：三类 `vct`（checkout / payment / operation）、`checkout_hash = base64url(sha256(checkout_jwt))` 与 `transaction_id` 同值绑定、ES256 + JCS、SD-JWT 选择性披露（`_sd` / `_sd_alg=sha-256` / 披露串）、Key Binding JWT（`sd_hash` / `aud` / `nonce` / `iat`）；当提供 `merchantPublicKey` 或启用 `requireMerchantSignature` 时校验 `checkout_jwt` 商家 ES256 签名（`MERCHANT_AUTHORIZATION_INVALID` / `MERCHANT_AUTHORIZATION_MISSING`）。错误码与规范同名（`MANDATE_*`）。

**表述纪律**：UTP 未通过一致性验证；GB/Z 185 只做「按类别投影」，不发放身份码、不验校验码；AIP 只发布 ACS 投影。详见 `12-utp-conformance.md`、`17-gbz185-alignment.md`、`19-aip-acps-integration.md`。

### 3.8 买家侧（购物卡）

- 面向人类买家提供可读短链接：`/shop`（店铺页）、`/shop/<item_id>`（商品详情与下单页）、`/shop/orders/<order_id>?token=`（订单进度页）、`/shop/download?token=`（数字下载）、`/shop/payment-return`（支付宝同步回跳页）、`/shop/catalog.json`；原 `/dsh-agent-business-api/storefront` 与 `/dsh-agent-business-api/cards/*` 路径保持 100% 兼容；
- 下单 `POST /cards/<item_id>/order` 与购物车合并下单 `POST /cards/cart/order`：校验卡页令牌 → 建单 + 收银台（配置 `bridge_url` 时自动调用 `/prepay`）→ 返回支付宝 `payment_link` / 微信 `code_url` / 对公转账信息；支持主图 `image_url`、规格联动计价、**实时试算报价 `POST /cards/quote`**（数量/规格/优惠码/地区运费实时刷新）、发票与合同号输入；同一 IP 未支付单受上限保护（单 IP 总计 `MAX_OPEN_ORDERS_PER_IP=5`、单商品 `MAX_OPEN_ORDERS_PER_ITEM=3`，超限返回 `429 TOO_MANY_OPEN_ORDERS`）；
- 买家查单：`/cards/orders/<order_id>?token=`（只读 JSON）与 `/cards/orders/<order_id>.html?token=`（人类可读进度页）；自助退款：`POST /cards/orders/<order_id>/refund`（仅建申请进审批队列，不自动出账）；下载：`/download?token=`。

### 3.9 商家后台（`client.js`）

- 右侧栏 tab「商家后台」，React 组件注入，无外部依赖；数据来自同源 `/dsh-agent-business-api/*`；
- 6 个一级视图 + 页内分段切换（无重复入口、无原生阻塞弹窗）：概览（含待处理议价）、商品（主图/筛选/搜索/编辑）、订单（订单 + 主动查单同步 + 支付宝关单 + 导出 CSV / 议价 / 收款与回调 / 交付进度 + 在线更新物流）、售后（退款 + 导出 CSV / 争议 / 工单）、流水（按类筛选 + 导出 CSV）、配置（合并原设置与接入：收款含支付宝 `sandbox` / `return_url` / `bridge_url` / **「一键体检」** `POST /setup/alipay-test` 与可选微信支付 v3 表单 / 风控与通知 / 营销与运费 / 协议与目录含 `/a2a` 与 ACT 2.1 Profile）；引导态支持表单快速开店（`POST /setup/create`）；独立部署额外提供与右侧栏对齐的 `GET /admin` 管理页、`GET /` 自动重定向到店铺页与优雅停机；
- 响应式：容器 < 860px 用横向滚动标签条 + 单列卡片；≥ 860px 自动切换左侧分组导航 + 内容区；
- 主题：中性色与状态色走宿主 `--dsw-alias-*` 令牌（亮 / 暗自动），品牌强调色固定为 `#c25708`；
- 概览每 5 秒、当前可见分段每 10 秒按需刷新；「重读档案」热重载 `merchant.json`；设置与支付轨道保存后均原子写盘并热刷新，复制与成功提示就地/浮动展示不推挤页面。

### 3.10 审计与隐私

- 审计流只增不改（`dataDir/audit/YYYY-MM-DD.jsonl`），每条带 `merchant_id` / `merchant_agent_id`，订单动作带 `counterparty.{national_agent_id, agentbus_id}`；不含姓名与联系方式原文；
- 买家 `name` / `contact` 用商家密钥派生的 AES-256-GCM 加密落盘；后台订单视图只展示脱敏值；
- 账本落盘使用原子锁文件 `withFileLock`（15s 陈旧锁回收），并由后台 `startMaintenanceTimer`（`.unref()`）定期调用 `sweepExpiredUnpaid()` 释放超时未支付订单；

## 4. 公网与安全

| 面 | 路径 | 要求 |
|---|---|---|
| 发现 | `/.well-known/*`、`/healthz` | 公开，240/min/IP |
| 只读 | `/storefront`、`/cards/catalog.json`、`/cards/<id>.html`、`/cards/<id>` | 公开，120/min/IP |
| 写入 | `POST /cards/<id>/order` | 卡页令牌（绑定商品、2 小时）+ 写面限流 20/min/IP；可选 `dsh.auth.require_agent_identity` / `require_agent_credential` |
| 买家自查 | `/cards/orders/<id>`、`/download` | 订单令牌 / 下载令牌 |
| 管理 | `/overview` `/catalog` `/orders` `/refunds` `/audit` `/settings` `/setup` `/setup/alipay-test` `/export/{orders,refunds,audit}.csv` `/refresh` `/catalog/items` 等 | 本机直连免 token（socket 回环且无转发头）；否则必须 `Authorization: Bearer <DSH_ADMIN_TOKEN>`，60/min/IP |

- 缺 token 访问管理面 → 403 `ADMIN_TOKEN_NOT_CONFIGURED`；token 错误 → 401；
- 限流用转发头第一跳 IP 分桶（只用于限流，不用于鉴权）；
- 密钥只接受 `env://` 引用；`merchant.json` 内联密钥会被校验拒绝。

## 5. 扩展与工具链

| 路径 | 用途 |
|---|---|
| `extensions/builder/` | 造店内核（SKILL.md + references + Python 标准库脚本），从一句话生成 `merchant.json`、政策、UTP 声明 |
| `extensions/mcp/server.mjs` | 造店 MCP（stdio JSON-RPC）：`merchant_validate` / `merchant_score` / `merchant_compile` |
| `extensions/agentbus-connector/` | 独立目录连接器（零依赖、无账本依赖）：`list / verify / unlist / sync / status`，兼容 0.5 与 0.3 目录契约 |
| `extensions/bridge-alipay/` | 支付宝 AI 付发出端与异步通知中继桥接器（零依赖） |
| `extensions/bridge-wechat/` | 微信支付 API v3 Native 发出端与异步通知中继桥接器（零依赖，可选） |
| `deploy/` | Docker Compose + Caddy 自动 HTTPS 一键部署、`standalone-server.mjs` 与 `admin-page.mjs`（`GET /admin`） |
| `scripts/validate-merchant.mjs` | 校验档案 |
| `scripts/compile-runtime.mjs` | 生成 `agent-card.json`、`utp-profile.json`、`agent-description.json`、`acs.json`、`tools.json`、`endpoints.json`、`report.txt` |
| `scripts/verify-merchant.mjs` | 按 `specs/merchant-endpoint-contract.md` 验收任意 Runtime 的店头（含 ACT 2.1 / A2A / 支付宝同步回跳页），输出 PASS / PARTIAL / FAIL |
| `scripts/selfcheck-gbz185.mjs` | 按 GB/Z 185 类别自检（非官方评测） |

## 6. 目录结构

```
index.js                 主机端入口：注册工具 + 后台端点 + 目录自动上架
client.js                商家后台（右侧栏 React 面板）
cordis.patch.yml         dsh 组合包补丁
lib/                     纯 JS 核心（28 个模块，零运行时依赖）
docs/                    营业手册与 16 篇运行期参考
specs/                   Runtime 无关契约（端点 / 目录扩展 / 描述 / 工具清单）
extensions/              造店内核、造店 MCP、独立目录连接器、支付宝/微信桥接器
scripts/                 校验 / 编译 / 验收 / 自检
tests/                   node --test 回归（230 项）
```

## 7. 测试与校验

```sh
npm test                                        # 230 项
npm run check                                   # 全量语法检查
npm run validate -- examples/merchant.example.json
npm run compile -- examples/merchant.example.json dist
npm run selfcheck
npm run verify -- https://shop.example.com
```
