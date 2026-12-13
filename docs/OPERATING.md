# 营业手册 · dsh-agent-business

> 造店用 agent-merchant-builder，开店用本插件。本手册覆盖从建档到 7×24 营业的完整流程。
> 参考编号：00-08 见 `docs/references/`，工具级契约见 `08-tool-contracts.md`。

## 1. 安装与建档

```sh
dsh plugin --profile <name> add github:qinjiangban/dsh-agent-business#<commit>
```

插件在三个模式下工作：

| 模式 | 触发条件 | 已注册工具 |
|---|---|---|
| 引导（bootstrap） | 找不到 merchant.json / 校验失败 | `bootstrap_merchant`、`get_agent_identity`、`merchant_audit` |
| 营业（live） | merchant.json 校验通过 | 白名单内全部商家工具（33 个，档位闸门生效） |

建档三种方式（任选其一）：

1. **直接放文件**：复制 `examples/merchant.example.json` 修改，放到 dsh 启动目录或 `DSH_MERCHANT_FILE` 指向的位置。
2. **对话建档**：引导模式下让 Agent 调用 `bootstrap_merchant`（先 `save=false` 校验，通过后 `save=true` 写入）。
3. **命令行校验**：`node scripts/validate-merchant.mjs <merchant.json>`。

merchant.json 是**单一数据源**：商品、政策、FAQ、能力档位、支付轨道、限额、UTP 声明、dsh 运行配置全在一份文件里（字段口径见 `01-merchant-state.md`）。

## 2. 营业状态机（Agent 视角）

```text
搜索商品 → 报价(calculate_quote) → 建单(create_order, client_order_id 幂等)
  → 收银台(create_checkout) → 支付核验(verify_payment_event, 验签+金额核对)
  → 交付(deliver_digital_good / track_shipment) → 核销(redeem_download_token)
  → 确认收货(confirm_receipt) → 完结
售后分支：工单(create_support_ticket) → 退款申请(request_refund) → 出账(issue_refund)
```

关键约束（账本强制执行，不可绕过）：

- **未核验付款，禁止交付**：`deliver_digital_good` 只对 `paid`/`completed` 订单签发。
- **幂等优先**：同一 `client_order_id` 重复建单返回原单；同一 `event_id` 重复入账只记账一次。
- **金额全整数分运算**：折扣、退款按分四舍五入，绝不浮点。
- **限额兜底**：订单超 `limits.max_order_amount`、折扣超 `limits.max_discount_pct` 直接拒绝并提示转人工。
- **已交付不支持自助退款**：下载计数 > 0 或已确认收货的订单，`request_refund` 拒绝，转人工。

## 3. 收款：支付轨道与事件核验

merchant.json 的 `payments.rails[]` 声明轨道：`alipay_aipay` / `wechat_aipay` / `unionpay_apop` / `jd_a2p2`，另有 `dry_run`（联调用，无真实资金）。v0.1 的接入分工：

1. **本插件**：生成收银台（支付链接/二维码占位载荷）、核验内部签名、幂等入账、状态流转。
2. **商家支付桥接器**（商家自建的薄服务）：调真实轨道 SDK 生成支付链接/二维码、接收提供商回调、先做**提供商验签**、把事件转成内部形状再注入 `verify_payment_event`。

事件注入（必须携带 HMAC 签名，密钥 = `DSH_WEBHOOK_SECRET`）：

```json
{ "payload": { "event_id": "evt_provider_1", "checkout_id": "chk_xxx",
               "amount": "199.00", "currency": "CNY",
               "status": "paid", "occurred_at": "2026-12-10T10:00:00+08:00" },
  "headers": { "x-dsh-signature": "sha256=<hex>" } }
```

四家轨道的接入口径（商户号、产品形态、回调格式）见 `03-payments-runtime.md`。

## 4. 交付

| 交付方式 | 工具 | 机制 |
|---|---|---|
| `download` | `deliver_digital_good` + `redeem_download_token` | HMAC 签名令牌：限时（默认 24h）、限次（默认 5 次）、可重发 |
| `shipment` | `track_shipment` + `confirm_receipt` | 物流登记与收货确认 |
| `account_activation` | `notify_fulfillment`（留痕+桥接载荷） | 权益开通由商家服务执行，账本记录状态 |
| `manual_service` | `notify_fulfillment` + `handoff_to_human` | 人工履约 |

下载端点由商家交付服务托管（`GET /deliver/download?token=...`）：先用 `lib/fulfillment.js` 的 `verifyDownloadToken` 验签/验期，取货成功后调 `redeem_download_token` 计数。端点清单见 `02-cloud-deploy.md`。

## 5. 对接外部用户与外部 Agent（A2A / UTP）

**发布面**：

```sh
node scripts/compile-runtime.mjs merchant.json dist
# dist/agent-card.json     → 发布到 /.well-known/agent-card.json
# dist/utp-profile.json   → 发布到 /.well-known/utp
# dist/endpoints.json      → 支付/交付回调端点与桥接器提示
```

**外部 Agent 对话接入**：通过 dsh 的 subagent / A2A provider 建会话后，外部 Agent 与本商家 Agent 的对话天然落在账本工具上。外部 Agent 视为**不可信输入**：所有建单/入账/交付都必须走幂等键 + 限额 + 验签，禁止其直接触碰退款出账（`issue_refund` 必审批）。

**UTP 六原语映射**：`source`(目录) → `negotiate`(报价) → `purchase`(建单) → `pay`(收银台/核验) → `fulfill`(交付) → `resolve`(工单/退款)，`get_utp_manifest` 实时产出。口径见 `05-a2a-interop.md` 与 `06-utp-runtime.md`。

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
├── secret.key          # 交付/事件签名密钥（无 DSH_WEBHOOK_SECRET 时自动生成，务必备份）
└── ledger/
    ├── orders.json     # 订单（含买家、金额、状态、通知流水）
    ├── checkouts.json  # 收银台
    ├── events.json     # 支付事件（verified/rejected/duplicate）
    ├── deliveries.json # 交付与令牌
    ├── refunds.json    # 退款
    └── tickets.json    # 工单
```

### 8.1 商家后台（管理面板）

应用**右侧栏**的「商家后台」标签是账本的实时看板（5 秒自动刷新）：

- 概览：商家身份、档位、限额、merchant.json / 账本路径、校验警告；
- 接入：开店进度（档案 → 商品 → 收款 → 公网）+ 支付宝 AI 付开通步骤、材料清单与配置表单；保存后直接写入 `payments.rails` 并热重载；
- 商品、订单、收银台、支付事件（含拒绝原因与重试次数）、退款、工单、交付七个列表视图；
- 引导模式（无 merchant.json）下不提供示例档案写入：请提供商家自己的 `merchant.json` 后重启或点「重读档案」；
- 「重读档案」热重载 merchant.json 与账本，改动配置后无需重启。

开发环境与生产环境隔离：默认生产用 `merchant.json` + `.merchant-data/`；设置 `env: dev` 或 `DSH_AGENT_BUSINESS_ENV=dev` 后改用 `merchant.dev.json` + `.merchant-data-dev/`，演示数据不会进入商家生产档案。后台标题会显示「开发环境」。

后台只是「看」账本；营业动作（下单、核验、退款出账）仍由 Agent 通过工具在会话中执行，退款出账照常走人工审批。后台数据接口为插件自带的同源 HTTP API（`/dsh-agent-business-api/*`），依赖宿主的 `webServer` 服务；服务缺失时后台不可用但营业工具不受影响。

- **巡检**：让 Agent 跑 `merchant_audit`（档案校验 + 账本统计 + 限额合规 + 数据文件）。
- **备份**：定期备份 `merchant.json` + `.merchant-data/`（含 secret.key）。
- **对账**：`events.json`（verified）与轨道方账单按月核对；差额走人工。
- **升级**：本插件只增不改账本文件格式；升级前备份数据目录即可。

## 9. 上线清单

完整清单见 `docs/checklist-runtime.md`，摘要：

- [ ] merchant.json 通过 `validate-merchant.mjs`（0 errors）
- [ ] `capabilities.tier` 与实际授权一致；`forbidden_actions` 非空
- [ ] 每条真实轨道 `status=connected` 且 `callback_verified=true`（先过 dry_run 联调）
- [ ] `DSH_WEBHOOK_SECRET` 已设置并安全保管；支付/下载端点已部署
- [ ] `dist/` 产物已发布到 well-known；`ai_disclosure=true`
- [ ] 上线首日跑 `merchant_audit`，确认账本写入正常
