# 01 · 单一数据源：merchant.json 字段清单与追问策略

> **不想手写这份档案？** 用 `merchant_create`：给出店名和商品清单（名字、价格、库存），
> 其余字段由插件推导并生成，见 [15-quickstart.md](./15-quickstart.md)。
> 本文件是推导规则的依据，也是需要精细调整时的手改参考。

> 目标：用最少的轮次，把一家商户挤成一份可营业的 `merchant.json`。
> 铁律：**问到的写进去，没问到的写 `TODO`。绝不替商家填空。**
> 基础字段与 agent-merchant-builder 的 `01-intake.md` 同口径；本文件新增 **dsh 区块**（云端运行时配置）与**履约字段**。

## 1. 追问策略

三条规则：

1. **一轮只问一个最关键的缺口。** 判断标准：这个字段缺失时，后面哪个阶段会卡住。
2. **已给过的信息不再问。** 包括上一轮随口提到的。
3. **能推断的先推断，再让商家确认。** 例："你卖的是课程，我按数字商品处理（一次性交付 + 有效期），对吗？"

提问优先级：

```
卖什么 > 卖给谁 > 怎么交付 > 怎么收钱 > 谁能改 > 部署在哪
```

一次对话超过 6 轮还没进入字段填写，说明你在闲聊，不是在建档。

## 2. 基础字段（与 agent-merchant-builder 同口径，摘要）

### 2.1 商家身份 `merchant.*`

必填：`id`（kebab-case）、`name`、`legal_name`、`jurisdiction`、`intro`（≥40 字）、`service_area`、`languages`、`currency`（ISO 4217）、`timezone`（IANA）、`support.hours`、`support.human_channel`、`support.handoff_rules`、`brand_voice.tone`。

### 2.2 目录 `catalog[]`

每个 SKU 六个必填：`item_id`、`type`、`name`、`price`、`fulfillment`、`status`。

| 字段 | 取值 | 备注 |
|---|---|---|
| `type` | `physical` / `digital` / `subscription` / `service` | 决定走哪套交付流程。旧名 `appointment`（预约）按 `service` 处理，`custom` 也已废弃 |
| `price.pricing_type` | `fixed` / `usage` / `tiered` | `usage` 按量计费、`tiered` 阶梯价；非 `fixed` 不得对外说成最终价 |
| `availability.source` | `fixed` / `realtime_tool` / `manual` | 有库存/权益系统的必须选 `realtime_tool`。旧名 `static_catalog` 按 `fixed` 处理 |
| `availability.stock` | 非负整数（`source=fixed` 时必填） | 是**申报总量**，不是可卖量。账本会扣掉占用态订单后再报 `available`，见 `08-tool-contracts.md` §7.1 |
| `fulfillment` | `shipment` / `download` / `account_activation` / `manual_service` | 决定交付能否自动化。旧名 `shipping` 按 `shipment` 处理、`booking` 按 `manual_service` 处理 |
| `variants[].price` / `variants[].price_delta` | 绝对价 / 相对基价加价（可负） | 二选一；`price_delta` 用于"大份 +20、小份 -10"这类写法 |
| `terms_ref` | 指向 `policies[].policy_id` | 悬空引用会被校验器拦下 |

### 2.3 交易政策 `policies[]`

至少两条：**退款政策**、**交付政策**。每条必带 `source` 与 `updated_at`。政策没来源 = 不可对客引用。

### 2.4 FAQ `faq[]`

至少 3 条，优先取"客服最常被问的 5 个问题"。一条一个问题一个答案，不写"详情请咨询客服"。

### 2.5 能力与权限 `capabilities.*` + `limits`

`tier`、`tools[]`、`allowed_actions[]`、`approval_required[]`、`forbidden_actions[]`。
`limits` 三阈值必填：`max_order_amount`、`max_discount_pct`、`refund_requires_approval_above`。**没有阈值的授权等于无限授权。**

另外两个安全相关阈值（有默认值，一般不用写）：

| 字段 | 默认 | 作用 |
|---|---|---|
| `limits.unpaid_order_ttl_minutes` | 30 | 未支付订单占用库存的时长，超时自动释放（防匿名刷单锁货） |
| `limits.agent_refund_auto_approve_max` | `0.00` | Agent 发起的退款可自动通过的额度；默认 0 = 一律人工确认（防对话注入） |

`dsh.privacy.stock_display` 控制对外展示的库存精度：`exact`（默认，给数字）/ `coarse`（只给有货/售罄）/ `hidden`（不给）。精确库存会被竞品拿来推算销量。

### 2.6 支付 `payments.*`

`rails[]`（kind / product / status / merchant_account_verified / currencies / checkout_mode / callback_verified）、`idempotency_key_field`、`verification_source`。

**校验器硬规则**：`status=connected` 但 `merchant_account_verified=false` → 直接报错。签约 ≠ 能收款。

### 2.7 审计 `audit.*`

`order_log`、`payment_log`、`actor_id_in_log`、`retention_days`。`actor_id_in_log` 指日志里能区分是**哪个 Agent、持什么授权**做的动作；缺这个，A2A 场景无法定责。

### 2.8 合规 `compliance.*`

`regulated_category`、`restricted_items[]`、`age_gate`、`ai_disclosure`。`ai_disclosure` 必须为 `true`，设为 `false` 是**错误**而非警告——AI 不得冒充真人。

### 2.9 UTP 六原语与交易模式 `utp.*`

与 agent-merchant-builder 同口径：`enabled`、`role`、`primitives`（六项布尔逐项显式声明）、`transaction_mode`（六维）、`mandate_chain`（四项）、`human_control`、`rollback`、`dispute`。六维不要一律填最高档：填 `quoted` 就得有报价通道，填 `credit` 就得有授信能力。

## 3. dsh 区块：云端运行时配置（本插件新增）

```json
"dsh": {
  "runtime": "cloud",
  "agent": {
    "agent_id": "merchant-yunqi-coffee",
    "public_base_url": "https://shop.example.com",
    "service_endpoint": "https://api.example.com",
    "deploy_target": "dsh-cloud"
  },
  "well_known": {
    "agent_card": true,
    "utp_manifest": true
  },
  "identity": {
    "code": "1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT",
    "issuer": "某智能体注册服务方",
    "issued_at": "2026-12-01",
    "verification": "pending",
    "credential_ref": "env://DSH_AGENT_CREDENTIAL"
  },
  "auth": {
    "api_key_ref": "env://DSH_MERCHANT_API_KEY",
    "admin_token_ref": "env://DSH_ADMIN_TOKEN",
    "require_agent_identity": false,
    "require_agent_credential": false
  },
  "webhooks": {
    "payments": {
      "path": "/webhook/payments",
      "verify": "signed_webhook",
      "replay_window_seconds": 300
    },
    "fulfillment": {
      "path": "/webhook/fulfillment",
      "verify": "shared_secret"
    }
  },
  "delivery": {
    "digital": {
      "mode": "download_token",
      "token_ttl_seconds": 86400,
      "max_redemptions": 5
    },
    "entitlements": {
      "service": "TODO",
      "revoke_on_refund": true
    }
  },
  "secrets": {
    "payment_private_key": "env://DSH_PAYMENT_PRIVATE_KEY",
    "webhook_secret": "env://DSH_WEBHOOK_SECRET",
    "note": "只引用环境变量名，不存值。密钥不进 merchant.json、不进提示词、不进知识库。"
  },
  "observability": {
    "health_path": "/healthz",
    "alert": "TODO"
  }
}
```

### 3.1 字段说明

| 字段 | 必填 | 说明 |
|---|---|---|
| `runtime` | 是 | 固定 `cloud`（dsh 云端营业形态） |
| `agent.agent_id` | 是 | 营业 Agent 在平台登记的身份 ID（与工具 `get_agent_identity` 返回一致） |
| `agent.public_base_url` | 是 | 对客可访问的公网基址，well-known 与 webhook 都以它为前缀 |
| `agent.service_endpoint` | 是 | 服务端 API 基址（可与 public_base_url 相同） |
| `agent.deploy_target` | 是 | `dsh-cloud` / `self-hosted` / `other` |
| `well_known.agent_card` / `utp_manifest` | 是 | 是否发布两份 well-known 文件；标 `true` 就必须实际发布 |
| `identity.code` | 否 | 国标智能体身份码（GB/Z 185.2；AIC 形态 `1.2.156.3088.…` 共 10 段）。**插件只关联展示，不发放、不验校验码** |
| `identity.issuer` / `issued_at` | 否 | 发放机构与时间 |
| `identity.verification` | 否 | `unverified`（默认）/ `pending` / `verified`，商家自述；写 `verified` 但无 `issuer`/`credential_ref` 会告警 |
| `identity.credential_ref` | 否 | 身份凭证引用，只接受 `env://变量名`；对外只暴露是否已配置，不暴露变量名 |
| `auth.api_key_ref` / `admin_token_ref` | 公网建议 | 写接口 API key 与管理 token 的 `env://` 引用（见 `02-cloud-deploy.md`） |
| `auth.require_agent_identity` | 否 | 开启后写接口必须带 `X-Agent-Id`（GB/Z 185.3 双向鉴别入站侧，默认 `false` 不影响人类买家） |
| `auth.require_agent_credential` | 否 | 开启后写接口还须带 `X-Agent-Credential`（只验存在，不验真伪） |
| `dsh.delivery.logistics.carrier` | 否 | 默认承运商（`track_shipment` 未传 carrier 时回退） |
| `dsh.delivery.logistics.tracking_url_template` | 否 | 物流查询链接模板，含 `{tracking_no}` 占位符（如 `https://t.example.com/?no={tracking_no}`） |
| `b2b.invoice.{enabled,type,title,tax_no,email}` | 否 | 发票能力配置；`type` 取 `none / digital_invoice / vat_special / vat_normal`；订单可用 `invoice:{title,tax_no?,email?,type?}` 请求发票 |
| `b2b.bank_transfer.{enabled,account_name,bank_name,account_no,terms_days,note}` | 否 | 对公转账/账期；配合 `payments.rails` 的 `kind:"bank_transfer"` 使用；`terms_days` 为 0–180 |
| `b2b.contract.required_above` | 否 | 合同门槛（金额字符串）；订单总额 ≥ 门槛时 `create_order` 必须带 `contract_ref`，否则 `B2B.CONTRACT_REQUIRED` |
| `webhooks.payments.path` / `verify` | 是 | 支付回调路径与验签方式；`verify=none` 时不得标 `full_transaction` |
| `webhooks.payments.replay_window_seconds` | 否 | 防重放窗口，建议 300 |
| `delivery.digital.mode` | 是（有数字商品时） | `download_token` / `activation_code` / `entitlement` / `manual` |
| `delivery.digital.token_ttl_seconds` | 否 | 下载令牌有效期 |
| `delivery.entitlements.revoke_on_refund` | 否 | 退款后是否回收权益 |
| `secrets.*` | 是 | **只存引用**（`env://变量名`），任何实际密钥出现即报错 |
| `observability.health_path` | 是 | 健康检查路径 |

### 3.2 采集顺序与三句追问

建档时按「商家身份 → 目录 → 政策 → 收付款 → 云端运行时 → 权限限额 → UTP」采集。dsh 区块先问三句（见 SKILL.md 阶段 B）：

1. 部署在哪个环境，公网基址是什么？
2. 支付回调、履约触发、交付通知走哪条通道？
3. 数字商品交付方式是哪几种？

答不上来的写 `TODO`，不要替商家假设。

## 4. 建档完成判定

```bash
python scripts/validate_merchant.py merchant.json
```

- 退出码 0 且 `errors` 为空 → 阶段 B 出门。
- 有 `warnings` → 可继续，但必须写进交付的"待确认"。
- 有 `TODO` → 直接进"阻断上线缺口"，按 支付 > 交付 > 目录 > 政策 排序。

## 5. 云端营业后的持续维护

- **改价/上新/换政策**：改 `merchant.json` → `validate_merchant.py` → `compile_runtime.py` → 重新发布 dist/ 与 well-known。
- **改密钥/回调地址**：改平台密钥管理与部署环境变量，**不改** `merchant.json` 的引用（变量名不变）。
- **云端产物禁止手改**：手改的 dist/ 会在下次编译被覆盖；发现问题回到 `merchant.json`。
