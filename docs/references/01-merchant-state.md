# 01 · 单一数据源：merchant.json 字段清单与追问策略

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
| `type` | `physical` / `digital` / `subscription` / `service` / `appointment` / `custom` | 决定走哪套交付流程 |
| `price.pricing_type` | `fixed` / `starting_at` / `quote_required` | 不得把 `starting_at` 说成最终价 |
| `availability.source` | `realtime_tool` / `static_catalog` | 有库存/权益系统的必须选前者 |
| `fulfillment` | `shipping` / `download` / `account_activation` / `booking` / `manual_service` | 决定交付能否自动化 |
| `terms_ref` | 指向 `policies[].policy_id` | 悬空引用会被校验器拦下 |

### 2.3 交易政策 `policies[]`

至少两条：**退款政策**、**交付政策**。每条必带 `source` 与 `updated_at`。政策没来源 = 不可对客引用。

### 2.4 FAQ `faq[]`

至少 3 条，优先取"客服最常被问的 5 个问题"。一条一个问题一个答案，不写"详情请咨询客服"。

### 2.5 能力与权限 `capabilities.*` + `limits`

`tier`、`tools[]`、`allowed_actions[]`、`approval_required[]`、`forbidden_actions[]`。
`limits` 三阈值必填：`max_order_amount`、`max_discount_pct`、`refund_requires_approval_above`。**没有阈值的授权等于无限授权。**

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
