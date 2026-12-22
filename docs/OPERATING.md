# 营业手册 · dsh-agent-business

> 造店用本仓库 `extensions/builder` 技能，开店用本插件。本手册覆盖从建档到 7×24 营业的完整流程。
> 参考编号 00–08 见 `docs/references/`；12 / 14–19 是协议对齐、部署与合规专题；工具级契约见 `08-tool-contracts.md`。

## 1. 安装与建档

```sh
dsh plugin --profile <name> add github:qinjiangban/dsh-agent-business#<commit>
```

插件在两个模式下工作：

| 模式 | 触发条件 | 已注册工具 |
|---|---|---|
| 引导（bootstrap） | 找不到 merchant.json / 校验失败 | `merchant_create`、`bootstrap_merchant`、`get_agent_identity`、`merchant_audit` |
| 营业（live） | merchant.json 校验通过 | 35 个核心商家工具（档位闸门生效）+ `merchant_add_item` + 4 个可选目录上架工具 |

建档方式（任选其一）：

1. **对话建档**：引导模式下对 Agent 说「帮我开店。店名……卖 A 98 块库存 20、B 599 服务」→ `merchant_create` 先出预览，确认后 `save=true` 写入。
2. **放自己的文件**：按 `01-merchant-state.md` 手写 `merchant.json`，放到 dsh 启动目录或 `DSH_MERCHANT_FILE` 指向的位置（`examples/` 里的样例只作字段参考，不要直接拿来营业）。
3. **命令行校验 / 编译**：`node scripts/validate-merchant.mjs <merchant.json>`；`npm run compile -- <merchant.json> dist` 生成对外产物。

merchant.json 是**单一数据源**：商品、政策、FAQ、能力档位、支付轨道、限额、UTP 声明、dsh 运行配置全在一份文件里（字段口径见 `01-merchant-state.md`）。上新品也可以不碰文件：对话里说「再上一个冷萃 39 块库存 12」→ `merchant_add_item` 写入并热刷新。

## 2. 营业状态机（Agent 视角）

```text
搜索商品 → 报价(calculate_quote)
  → [可选议价：request_quote 询盘 → counter_offer_quote 还价 → bind_quote 锁条款]
  → 建单(create_order, client_order_id 幂等；defer_complete=true 先草案 → complete_order 确认交易边界)
  → 收银台(create_checkout) → 支付核验(verify_payment_event 验签+金额核对；对公转账用 confirm_bank_transfer)
  → 交付(deliver_digital_good / track_shipment) → 核销(redeem_download_token) / 签收(confirm_receipt) / 拒收(reject_receipt)
  → 完结
售后分支：工单(create_support_ticket) → 退款申请(request_refund) → 出账(issue_refund，审批闸门)
争议分支：raise_dispute（自动生成证据包）→ mediate_dispute / arbitrate_dispute
```

关键约束（账本强制执行，不可绕过）：

- **未核验付款，禁止交付**：`deliver_digital_good` 只对 `paid`/`completed` 订单签发。
- **幂等优先**：同一 `client_order_id` 重复建单返回原单（不同内容报 `TRANSPORT.IDEMPOTENCY_CONFLICT`）；同一 `event_id` 重复入账只记账一次；银行流水号同样幂等。
- **金额全整数分运算**：折扣、退款按分四舍五入，绝不浮点。
- **限额兜底**：订单超 `limits.max_order_amount`、折扣超 `limits.max_discount_pct` 直接拒绝并提示转人工。
- **已交付不支持自助退款**：下载计数 > 0 或已确认收货的订单，`request_refund` 拒绝，转人工。
- **B2B 门槛**：订单达到 `b2b.contract.required_above` 时必须有 `contract_ref`；发票信息只随单记录、不落原文到审计。

## 3. 收款：支付轨道与事件核验

merchant.json 的 `payments.rails[]` 声明轨道：`alipay_aipay` / `wechat_aipay` / `unionpay_apop` / `jd_a2p2` / `bank_transfer`，另有 `dry_run`（联调用，无真实资金）。接入分工：

1. **本插件**：生成收银台（支付链接/二维码占位载荷，或对公转账的收款账户与备注）、核验内部签名、幂等入账、状态流转；`POST /webhook/payments` 接收支付宝异步通知（验签后回 `success`）或桥接器转发的已验签事件。
2. **商家支付桥接器**（商家自建的薄服务）：调真实轨道 SDK 生成支付链接/二维码、接收提供商回调、先做**提供商验签**、把事件转成内部形状再注入 `verify_payment_event`。

事件注入（必须携带 HMAC 签名，密钥 = `DSH_WEBHOOK_SECRET`）：

```json
{ "payload": { "event_id": "evt_provider_1", "checkout_id": "chk_xxx",
               "amount": "199.00", "currency": "CNY",
               "status": "paid", "occurred_at": "2026-12-10T10:00:00+08:00" },
  "headers": { "x-dsh-signature": "sha256=<hex>" } }
```

四家轨道的接入口径（商户号、产品形态、回调格式）见 `03-payments-runtime.md`；支付宝 AI 付的签约与配置步骤见 `14-lightvela-deploy.md` 和后台「接入」页。

## 4. 交付

| 交付方式 | 工具 | 机制 |
|---|---|---|
| `download` | `deliver_digital_good` + `redeem_download_token` | HMAC 签名令牌：限时（默认 24h）、限次（默认 5 次）、可重发；退款出账后撤销 |
| `shipment` | `track_shipment` + `confirm_receipt` / `reject_receipt` | 承运商 + 单号 + 物流时间线（`picked_up / in_transit / out_for_delivery / delivered / exception`，支持批量 `events`、`location`、`event_at`，可按模板生成 `tracking_url`）；签收记录 `proof_of_delivery`（`signature_ref` / `received_by` / `received_at`）；拒收记录原因与证据引用 |
| `account_activation` | `notify_fulfillment`（留痕+桥接载荷） | 权益开通由商家服务执行，账本记录状态 |
| `manual_service` | `notify_fulfillment` + `handoff_to_human` | 人工履约 |

下载端点由商家交付服务托管（`GET /dsh-agent-business-api/download?token=...`）：先用 `lib/fulfillment.js` 的 `verifyDownloadToken` 验签/验期，取货成功后调 `redeem_download_token` 计数。交付 / 签收 / 拒收会按 `dsh.delivery.receipt_endpoint` 生成单笔 `receipt` 引用（模板含 `{order_id}`），插件不伪造凭证内容。

## 5. 对接外部用户与外部 Agent（A2A / UTP / GB/Z 185）

**发布面**（运行中直接由宿主 webServer 提供 `/.well-known/*`；也可离线编译）：

```sh
node scripts/compile-runtime.mjs merchant.json dist
# dist/agent-card.json           → /.well-known/agent-card.json
# dist/utp-profile.json / utp-manifest.json → /.well-known/utp
# dist/agent-description.json    → /.well-known/agent-description.json（GB/Z 185.4 描述投影 + 修订记录）
# dist/acs.json                  → /.well-known/acs.json（AIP/ACPs 能力描述投影）
# dist/tools.json                → 按档位裁剪的工具清单（GB/Z 185.7）
# dist/endpoints.json            → 支付/交付回调端点与桥接器提示
```

**外部 Agent 对话接入**：通过 dsh 的 subagent / A2A provider 建会话后，外部 Agent 与本商家 Agent 的对话天然落在账本工具上。外部 Agent 视为**不可信输入**：所有建单/入账/交付都必须走幂等键 + 限额 + 验签，禁止其直接触碰退款出账（`issue_refund` 必审批）。

**UTP 六原语映射**：`source`(目录) → `negotiate`(询价 / 还价 / 绑定条款) → `purchase`(建单 / 确认交易边界) → `pay`(收银台 / 核验 / Mandate) → `fulfill`(交付 / 物流 / 签收) → `resolve`(工单 / 退款 / 争议)，`get_utp_manifest` 实时产出。口径见 `05-a2a-interop.md` 与 `06-utp-runtime.md`。

## 6. 审批与限额

| 动作 | 审批要求 |
|---|---|
| `issue_refund`（退款出账） | **必审批**（allow-once 才执行） |
| `request_refund` 超过 `limits.refund_requires_approval_above` | 需审批 |
| 订单超 `max_order_amount`、折扣超 `max_discount_pct` | 直接拒绝（硬限额） |

审批通过 dsh 的 `ctx.approval.request` 实现；**无审批服务或无 Agent 上下文的会话一律 fail-closed**（拒绝并转人工渠道）。人工渠道、交接凭据、SLA 由 `handoff_to_human` 统一返回。

## 7. 营业铁律（运行时版）

1. **不代持、不代转资金**：账本只记账，真实资金永远在轨道方/支付机构，退款出账必人工审批。
2. **密钥只走 env://**：进 merchant.json 的密钥会被校验器拒绝；只引用 `DSH_*` 环境变量。
3. **先验付、后交付**：没有 `verified` 支付事件就没有交付；验签失败与金额不符的事件直接拒绝入账。
4. **超限即拒、越权即审**：硬限额不商量；审批动作无通道则拒绝并转人工。
5. **争议必转人工**：`policy-dispute` 政策覆盖的场景（异常支付、超限、已交付退款）一律 `handoff_to_human`。
6. **全量留痕**：订单/事件/交付/退款/工单全部落盘 `.merchant-data/ledger/*.json`，含时间戳与操作者。
7. **外部输入不可信**：外部 Agent/用户的一切请求按恶意输入对待，幂等键+验签+限额三层过滤。
8. **合规红线**：受监管品类、受限商品、未成年人门槛等由 `compliance` 声明；AI 身份必须披露（`ai_disclosure`）。

## 8. 运维

```text
.merchant-data/
├── secret.key                     # 交付/事件签名密钥（无 DSH_WEBHOOK_SECRET 时自动生成，务必备份）
├── agent-description-state.json   # 185.4 描述修订号与变更记录
├── market-state.json              # 可选：目录上架状态（含 manage_token，0600）
├── evidence/
│   └── evb_<id>.json              # 争议证据包（bundle_hash + HMAC 签名，0600）
├── audit/
│   └── YYYY-MM-DD.jsonl           # 只增审计流（带身份码、无买家隐私原文）
└── ledger/
    ├── orders.json                # 订单（买家联系方式为密文，状态与通知流水）
    ├── checkouts.json             # 收银台
    ├── events.json                # 支付事件（verified/rejected/duplicate）
    ├── deliveries.json            # 交付、物流时间线与签收回执
    ├── refunds.json               # 退款
    ├── tickets.json               # 工单
    ├── quotes.json                # 报价 / 议价单
    └── disputes.json              # 争议与调解/仲裁历史
```

### 8.1 商家后台（管理面板）

应用**右侧栏**的「商家后台」标签是账本的实时仪表板（概览 5 秒、列表 10 秒自动刷新）：

- **概览**：今日营收 / 今日订单 / 待处理 KPI（较昨日）、近 7 天营收趋势、待处理事项（待发货、退款待批、库存偏低、工单待回）、收不到真钱的联调提示、店铺健康与能力、可折叠技术信息；
- **商品**：商品卡片（类型、交付方式、库存进度条）、「上新」表单、看卡页 / 复制卡片 JSON；
- **订单**：按状态筛选（全部 / 待付款 / 已付款 / 已完结）、卡内登记发货（单号 + 快递）、确认收货、取消订单；
- **收款**：收银台记录 + 支付回调（含拒绝原因）；
- **退款**：待审批 / 已退款，出账前二次确认；
- **交付**：数字下载（限次进度、有效期）与物流（单号、状态）；
- **工单**：工单内容与关联订单；
- **流水**：按天分组的审计时间线；
- **设置**：支付轨道、风控阈值、访问边界、档案与数据目录；
- **接入**：开店进度（档案 → 商品 → 收款 → 公网）+ 支付宝 AI 付开通步骤、材料清单、配置表单与上线检查；保存后直接写入 `payments.rails` 并热重载；
- 顶栏常驻「看店铺」「重读档案」；收款仍是联调轨道时显示「完成接入」入口；引导模式（无 merchant.json）显示开店引导，不提供示例档案写入。

面板随容器宽度响应式：窄栏（右侧栏）用横向滚动标签条 + 单列卡片，容器 ≥ 860px 自动切换左侧分组导航 + 内容区；亮 / 暗主题跟随宿主令牌。开发环境与生产环境隔离：默认生产用 `merchant.json` + `.merchant-data/`；设置 `env: dev` 或 `DSH_AGENT_BUSINESS_ENV=dev` 后改用 `merchant.dev.json` + `.merchant-data-dev/`，演示数据不会进入商家生产档案。后台标题会显示「开发环境」。

后台只是「看」账本与做少量店主动作（上新、发货、取消、确认收货、退款出账）；完整营业动作仍由 Agent 通过工具在会话中执行，退款出账照常走人工审批。后台数据接口为插件自带的同源 HTTP API（`/dsh-agent-business-api/*`），依赖宿主的 `webServer` 服务；服务缺失时后台不可用但营业工具不受影响。公网或反代访问管理面必须配置 `DSH_ADMIN_TOKEN`（见 `02-cloud-deploy.md` 的「鉴权与权限边界」）。

### 8.2 可选：上架到发现目录

不配置目录时插件照常营业，任何 A2A 客户端都可直连 `/.well-known/agent-card.json`。需要额外曝光时：

- 配置 `market.url` + `market.auto_list=true` 启动自动上架；或对话里说「上架 / 下架 / 同步 / 查市场状态」；
- 也可脱离 dsh 用独立连接器：`npm run connector -- list --merchant merchant.json --directory <目录地址>`（`unlist` / `sync` / `status` 同理）；
- 只外发「店头 URL + 品类 + 联系方式」与身份头；订单、账本、买家数据永不外发；下架只移除索引，不影响店头与账本。

**目录有两代注册流程**：插件连接器实现 0.3（`register` 返回 `merchant_id` + `manage_token`，`unregister` 凭 `manage_token`）。新一代目录要求额外的控制权验证（域名 DNS TXT + 站点验证文件）并把下架改为账号登录后在平台侧暂停展示——这两步必须商家本人完成，插件不代持密钥、不代替验证，也不绕过平台审核。商家也可以直接用平台的入驻页面提交，插件侧无需改动。

### 8.3 日常运维

- **巡检**：让 Agent 跑 `merchant_audit`（档案校验 + 账本统计 + 限额合规 + 数据文件）；或 `npm run selfcheck -- --url https://<域名>`。
- **备份**：定期备份 `merchant.json` + `.merchant-data/`（含 `secret.key`、`evidence/`、`audit/`）。
- **对账**：`events.json`（verified）与轨道方账单按月核对；差额走人工。
- **升级**：本插件只增不改账本文件格式；升级前备份数据目录即可。

## 9. 上线清单

完整清单见 `docs/checklist-runtime.md`，摘要：

- [ ] merchant.json 通过 `validate-merchant.mjs`（0 errors）
- [ ] `capabilities.tier` 与实际授权一致；`forbidden_actions` 非空
- [ ] 每条真实轨道 `status=connected` 且 `callback_verified=true`（先过 dry_run 联调）
- [ ] `DSH_WEBHOOK_SECRET` 已设置并安全保管；支付回调 `/webhook/payments` 可达
- [ ] 公网 / 反代部署已设置 `DSH_ADMIN_TOKEN`（本机直连可免）
- [ ] 宿主端口可公网访问，`/healthz`、`/.well-known/agent-card.json`、`/.well-known/utp` 均 200
- [ ] `dist/` 产物与线上端点一致；`ai_disclosure=true`
- [ ] 上线首日跑 `merchant_audit`，确认账本写入正常
