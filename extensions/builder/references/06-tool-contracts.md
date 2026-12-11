# 06 · 工具契约

> 契约先于提示词。
> 一个工具能用，必须同时具备：真实接口、参数约束、权限边界、幂等、可判定的错误码。

## 1. 工具全景

| 工具 | 用途 | 读/写 | 幂等 | 必需性 |
|---|---|---|---|---|
| `search_catalog` | 按关键词/条件搜商品 | 读 | 天然 | 三档都要 |
| `get_product` | 详情：价格、规格、限制 | 读 | 天然 | 三档都要 |
| `check_inventory` | 库存 / 可售状态 | 读 | 天然 | 实体/数字 |
| `check_availability` | 服务档期 / 预约时段 | 读 | 天然 | 预约/服务 |
| `calculate_quote` | 按规则算价（含税、运费、折扣） | 读 | 天然 | 建议必备 |
| `create_order` | 建待付款订单 | 写 | **必须** | ≥ 跳转结账型 |
| `create_checkout` | 建支付会话 / 支付链接 | 写 | **必须** | ≥ 跳转结账型 |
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

`get_agent_identity` 是最容易被漏掉的一个。没有它，A2A 场景下你不知道是谁在买、持什么授权、该找谁负责。

## 2. 档位 ↔ 工具映射

```
guided_sales      : search_catalog, get_product, get_order(仅自身), handoff_to_human
checkout_redirect : + create_order, create_checkout, get_payment_status
full_transaction  : + verify_payment_event, get_agent_identity, issue_refund(可选)
```

校验器会核对：申报 `full_transaction` 但没有 `verify_payment_event` → 报错。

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
```

```jsonc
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
| `allowed` | Agent 可自主执行 | 搜索、查询、按标准价建单、发支付链接 |
| `approval_required` | 必须人工批 | 超限额订单、超阈值折扣、超阈值退款、改价、改交付时间 |
| `forbidden` | 永远不许 | 改支付账户、导出客户全量数据、代持资金、索取凭证密码 |

阈值三件套（`limits`）：
- `max_order_amount`：单笔上限
- `max_discount_pct`：折扣上限
- `refund_requires_approval_above`：退款审批线

**没有阈值的授权等于无限授权。** 校验器会把缺失的阈值记为警告，把"允许退款但无阈值"记为错误。

## 5. 错误码（必须稳定）

不要返回自然语言错误。返回码 + 人话，两者都要。

| 码 | 含义 | Agent 该怎么办 |
|---|---|---|
| `ITEM_NOT_FOUND` | 商品不存在 | 换搜索词，不得编造 |
| `OUT_OF_STOCK` | 无库存 | 给替代方案或等货通知 |
| `NO_AVAILABILITY` | 无档期 | 给可选时段 |
| `PRICE_CHANGED` | 价格已变 | 重新确认，不得沿用旧价 |
| `ORDER_EXISTS` | 幂等键重复 | 返回原订单，不新建 |
| `LIMIT_EXCEEDED` | 超限额 | 转人工 |
| `PAYMENT_NOT_VERIFIED` | 付款未核验 | 不得发货 |
| `POLICY_BLOCKED` | 政策不允许（如超退货期） | 解释政策 + 转人工 |
| `UNAUTHORIZED_ACTION` | 越权 | 停止并转人工 |
| `UPSTREAM_UNAVAILABLE` | 上游不可用 | 告知稍后重试，不猜测结果 |

`UPSTREAM_UNAVAILABLE` 的处理最能体现专业度：**上游挂了就说挂了**，不要用"已为你处理"糊过去。

## 6. 幂等实现要点

- 幂等键由**发起方**生成并传递，不由服务端兜底生成。
- 服务端存 `idempotency_key → result` 映射，重复请求返回同一结果（不是报错）。
- 分两个幂等域：`create_order`（订单级）与 `create_checkout`（会话级）。**一个订单可以有多个支付会话**（首次失败后重试），所以两者不能共用一个键。
- `issue_refund` 的幂等键必须以 `order_id + refund_seq` 构成，防止重复退款。

## 7. MCP / Agent 接口命名建议

若以 MCP 形式暴露，建议工具名与上文一致，`agent-card.json` 里声明：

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

## 8. 契约自检

- [ ] 每个工具都有真实上游
- [ ] 每个写工具都有 `idempotency_key`
- [ ] 每个工具都有稳定错误码
- [ ] 三个阈值都已设定
- [ ] `forbidden` 列表非空（空列表说明没想过风险）
- [ ] 工具清单与能力卡 `capabilities` 互相可验证
- [ ] 密钥全在服务端，工具描述里不含密钥

## 9. UTP 六原语归属

若商家要做 UTP 对齐（见 `09-utp-alignment.md`），每个工具必须能落到一个原语。同一个工具**只能归一个**。

| 原语 | 工具 | 备注 |
|---|---|---|
| 寻源 Source | `search_catalog` `get_product` `check_inventory` `check_availability` | 只读 |
| 询盘 Negotiate | `calculate_quote` `request_quote` `get_quote` | 前为规则计价，后为异步报价 |
| 订购 Purchase | `create_order` `get_order` `request_cancel` | 建单幂等、快照不可变 |
| 支付 Pay | `create_checkout` `get_payment_status` `verify_payment_event` | 核验只在服务端 |
| 履约 Fulfill | `get_fulfillment_status` `confirm_receipt` | 缺此二者履约是黑箱 |
| 争议 Resolve（横切） | `create_support_ticket` `request_refund` `issue_refund` `handoff_to_human` | 任意非终态可触发 |
| 信任层（非原语） | `get_agent_identity` | 复用既有授权机制，不归支付 |

档位与覆盖：`guided_sales` = 仅寻源；`checkout_redirect` = 寻源+询盘+订购+支付（履约只读）；`full_transaction` = 六原语全覆盖。

校验器会检查：`utp.primitives.X = true` 时，对应工具必须存在；缺则报错。

## 10. Agent 支付工具映射

### 10.1 支付宝 AI 付

| 工具 | Agent Pay（移动） | Agent Pay（PC） | Machine Pay |
|---|---|---|---|
| `create_checkout` | 商家调 `alipay.trade.order.prepay`，把 prepayId 交给平台 | 调 `alipay.trade.page.pay`，取 `pageRedirectionData` → 支付短链 | 返回 402 + 价格 / 资源 / 收款方 |
| `get_payment_status` | 平台回传，或 `alipay.trade.query` | `alipay.trade.query` | 查支付单 / 凭证状态 |
| `verify_payment_event` | 核对平台回传的订单号与金额 | 异步通知验签 + 三比对 | `/verify` 验签 + 资源 / 金额绑定 |
| `issue_refund` | 支付宝退款接口，按合约期限 | 同左 | 按次退款或额度返还 |

### 10.2 微信支付 AI 支付

| 工具 | 映射 |
|---|---|
| `create_checkout` | 传统 Native / JSAPI 下单拿预支付标识 → x402 下单登记 → 返回支付凭据 |
| `get_payment_status` | 原微信支付查单接口 |
| `verify_payment_event` | 原支付结果通知验签 + 订单 / 金额 / 商户号三比对 |
| `issue_refund` | 微信支付退款接口 |

智能体宿主是否支持，靠可用工具名是否含 `weixinpay_` 判断；大模型可能误判，无法确认时按不支持处理。

### 10.3 银联 APOP

- `create_checkout`：先做意图注册，再走支付授权（即时支付或控件支付）。
- `verify_payment_event`：校验意图标识、授权范围与交易要素一致。
- **委托支付尚未开放**，不得实现或声称"智能体自动扣款"。
- 退款按银联与收单机构的流程执行。

### 10.4 京东 A2P2

- `create_order` / `create_checkout`：把 Mandate（金额、品类、收款方、有效期）绑定到订单。
- `verify_payment_event`：校验 Mandate + ARI（用户 / 智能体 / 运行时）+ 执行令牌 + 存证记录。
- `get_payment_status`：查支付状态与存证链路。
- 退款按京东侧流程执行；A2P2 目前以生态合作与试点为主。

两条硬要求：

- `create_checkout` 返回给 Agent 的只能是**支付所需最小信息**（prepayId / 短链 / 402 要求 / 支付凭据），不得夹带密钥、成本价、内部单号。
- `verify_payment_event` 必须比对订单号、金额、收款方；少一项就可能把别的订单认成这一单。

四家方案的选型与状态见 `10-agent-payments.md`。
