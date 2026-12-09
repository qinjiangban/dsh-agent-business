# 08 · 工具契约：权限、幂等、错误码、原语归属（含履约工具）

> 契约先于提示词。一个工具能用，必须同时具备：真实接口、参数约束、权限边界、幂等、可判定的错误码。
> 基础清单与 agent-merchant-builder 的 `06-tool-contracts.md` 同口径；本文件新增**履约运行时工具**。

## 1. 工具全景

| 工具 | 用途 | 读/写 | 幂等 | 必需性 |
|---|---|---|---|---|
| `search_catalog` | 按关键词/条件搜商品 | 读 | 天然 | 三档都要 |
| `get_product` | 详情：价格、规格、限制 | 读 | 天然 | 三档都要 |
| `check_inventory` | 库存/可售状态 | 读 | 天然 | 实体/数字 |
| `check_availability` | 服务档期/预约时段 | 读 | 天然 | 预约/服务 |
| `calculate_quote` | 按规则算价（含税、运费、折扣） | 读 | 天然 | 建议必备 |
| `create_order` | 建待付款订单 | 写 | **必须** | ≥ 跳转结账型 |
| `create_checkout` | 建支付会话/支付链接 | 写 | **必须** | ≥ 跳转结账型 |
| `get_payment_status` | 查支付状态 | 读 | 天然 | ≥ 跳转结账型 |
| `verify_payment_event` | 验签/核验回调或链上记录 | 系统级 | 天然 | 完整交易型 |
| `get_order` | 查订单与履约状态 | 读 | 天然 | 三档都要 |
| `request_cancel` | 提交取消申请 | 写 | 必须 | 建议 |
| `request_refund` | 提交退款申请 | 写 | 必须 | 建议 |
| `issue_refund` | 实际执行退款 | 高风险写 | 必须 | 按需，需审批 |
| `create_support_ticket` | 建工单 | 写 | 必须 | 建议 |
| `handoff_to_human` | 转人工 | 写 | 天然 | 必须 |
| `get_agent_identity` | 核实调用方 Agent 身份与授权 | 读 | 天然 | A2A 场景必须 |
| `request_quote` | 发起询价（异步报价通道） | 写 | 必须 | `pricing_mode` ≥ `rule_based` |
| `get_quote` | 取回报价与有效期 | 读 | 天然 | 同上 |
| `get_fulfillment_status` | 查履约进度与交付凭证 | 读 | 天然 | 履约阶段必须 |
| `confirm_receipt` | 客户验收确认 | 写 | 必须 | 履约闭环必须 |
| `deliver_digital_good` | 签发下载令牌/激活码/开通权益（**本插件新增**） | 写 | **必须** | 数字商品必须 |
| `track_shipment` | 查物流轨迹（**本插件新增**） | 读 | 天然 | 实物必须 |
| `notify_fulfillment` | 向客户发交付通知（**本插件新增**） | 写 | 必须 | 建议 |

三个新增工具归 `fulfill` 原语，规则与纪律同其他写工具。

## 2. 档位 ↔ 工具映射

```
guided_sales      : search_catalog, get_product, get_order(仅自身), handoff_to_human
checkout_redirect : + create_order, create_checkout, get_payment_status
full_transaction  : + verify_payment_event, get_agent_identity, issue_refund(可选)
                   + get_fulfillment_status, deliver_digital_good / track_shipment(按品类)
```

校验器会核对：申报 `full_transaction` 但没有 `verify_payment_event` → 报错；数字商品 SKU 没有 `deliver_digital_good` 且履约未标 `manual_service` → 报错。

## 3. 参数契约（最小集）

```jsonc
// create_order
{
  "idempotency_key": "uuid",          // 必填，客户端生成
  "customer_ref": "最小必要标识",       // 不存多余 PII
  "items": [{ "item_id": "sku-001", "variant_id": "v1", "qty": 1 }],
  "currency": "CNY",
  "agent_context": {                   // A2A 场景必填
    "agent_identity_code": "",
    "credential_id": "",
    "delegated_by": ""
  }
}

// deliver_digital_good（新增）
{
  "order_id": "…",                    // 必须是 paid 已核验
  "item_id": "sku-001",
  "idempotency_key": "uuid"           // 重复请求返回同一交付凭据
}

// get_payment_status
{ "order_id": "…" }   // 返回 state ∈ pending|processing|paid|failed|refunded
```

三条参数纪律：

1. **客户标识只收最小必要**。能下单就不需要身份证号。
2. **金额不由客户端传**。金额由服务端按目录算，客户端传金额一律以服务端为准，不一致即拒单。
3. **每个写工具都必须有 `idempotency_key`**，且服务端保存至少 24 小时。

## 4. 权限三分

| 类别 | 含义 | 典型 |
|---|---|---|
| `allowed` | Agent 可自主执行 | 搜索、查询、按标准价建单、发支付链接、签发交付凭据（paid 后） |
| `approval_required` | 必须人工批 | 超限额订单、超阈值折扣、超阈值退款、改价、改交付时间、已交付后退款 |
| `forbidden` | 永远不许 | 改支付账户、导出客户全量数据、代持资金、索取凭证密码、跳过 paid 核验交付 |

阈值三件套（`limits`）：`max_order_amount`、`max_discount_pct`、`refund_requires_approval_above`。**没有阈值的授权等于无限授权。**

## 5. 错误码（必须稳定）

返回码 + 人话，两者都要。

| 码 | 含义 | Agent 该怎么办 |
|---|---|---|
| `ITEM_NOT_FOUND` | 商品不存在 | 换搜索词，不得编造 |
| `OUT_OF_STOCK` | 无库存 | 给替代方案或等货通知 |
| `NO_AVAILABILITY` | 无档期 | 给可选时段 |
| `PRICE_CHANGED` | 价格已变 | 重新确认，不得沿用旧价 |
| `ORDER_EXISTS` | 幂等键重复 | 返回原订单，不新建 |
| `LIMIT_EXCEEDED` | 超限额 | 转人工 |
| `PAYMENT_NOT_VERIFIED` | 付款未核验 | 不得发货/交付 |
| `DELIVERY_ALREADY_ISSUED` | 交付凭据已签发 | 返回原凭据，不重发 |
| `DELIVERY_BLOCKED` | 交付被冻结（退款/争议中） | 转人工 |
| `POLICY_BLOCKED` | 政策不允许 | 解释政策 + 转人工 |
| `UNAUTHORIZED_ACTION` | 越权 | 停止并转人工 |
| `UPSTREAM_UNAVAILABLE` | 上游不可用 | 告知稍后重试，不猜测结果 |

`UPSTREAM_UNAVAILABLE` 的处理最能体现专业度：**上游挂了就说挂了**，不要用"已为你处理"糊过去。

## 6. 幂等实现要点

- 幂等键由**发起方**生成并传递，不由服务端兜底生成。
- 服务端存 `idempotency_key → result` 映射，重复请求返回同一结果（不是报错）。
- 分幂等域：`create_order`（订单级）、`create_checkout`（会话级）、`deliver_digital_good`（交付级，`order_id + item_id`）、`issue_refund`（`order_id + refund_seq`）。
- 交付的幂等比下单更硬：重复回调必须返回**同一交付凭据**，否则就是重复发货。

## 7. MCP / Agent 接口命名建议

工具名与上表一致，`agent-card.json` 里声明：

```jsonc
{
  "capabilities": {
    "tier": "full_transaction",
    "order_creation": true,
    "payment_verification": true,
    "refund_execution": false
  },
  "payment": { "rails": ["wechatpay"], "currencies": ["CNY"], "verification": "signed_webhook" },
  "limits": { "max_order_amount": "5000.00", "currency": "CNY" }
}
```

能力卡里的每个布尔值都必须能被工具清单验证。**写了 `true` 但工具不存在，就是虚报。**

## 8. UTP 六原语归属

每个工具**只能归一个**原语：

| 原语 | 工具 | 备注 |
|---|---|---|
| 寻源 Source | `search_catalog` `get_product` `check_inventory` `check_availability` | 只读 |
| 询盘 Negotiate | `calculate_quote` `request_quote` `get_quote` | 前为规则计价，后为异步报价 |
| 订购 Purchase | `create_order` `get_order` `request_cancel` | 建单幂等、快照不可变 |
| 支付 Pay | `create_checkout` `get_payment_status` `verify_payment_event` | 核验只在服务端 |
| 履约 Fulfill | `get_fulfillment_status` `deliver_digital_good` `track_shipment` `notify_fulfillment` `confirm_receipt` | 缺此履约是黑箱 |
| 争议 Resolve（横切） | `create_support_ticket` `request_refund` `issue_refund` `handoff_to_human` | 任意非终态可触发 |
| 信任层（非原语） | `get_agent_identity` | 复用既有授权机制，不归支付 |

## 9. 契约自检

- [ ] 每个工具都有真实上游
- [ ] 每个写工具都有 `idempotency_key`
- [ ] 每个工具都有稳定错误码
- [ ] 三个阈值都已设定
- [ ] `forbidden` 列表非空（空列表说明没想过风险）
- [ ] 工具清单与能力卡 `capabilities` 互相可验证
- [ ] 数字商品 SKU 有 `deliver_digital_good`（或履约标 `manual_service`）
- [ ] 密钥全在服务端，工具描述里不含密钥
- [ ] `verify_payment_event` 与 `deliver_digital_good` 的幂等域已分离
