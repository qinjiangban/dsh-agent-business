# 12 · UTP 规范一致性检查（dsh-agent-business）

> 检查基准：`ut-protocol.com/specification/latest`，2026-07-29 / 2026-07-30（状态 drafting）。
> 检查对象：本插件 v0.4.0（工具面 35 个 + 账本 + UTP Profile + `/utp` + `/mcp` + `/a2a` + Mandate + 证据包）。
> 结论口径：**符合** / **部分符合** / **不符合** / **未实现**。只按规范原文判定，不按"意思差不多"判定。

## 0. 总体结论

| 层面 | 现状 | 判定 |
|---|---|---|
| 六原语业务语义 | 六类动作都有对应能力 | 部分符合（约 60%） |
| Action 粒度与命名 | 六原语 Action 均有工具对应（negotiate 3 / purchase 2 / fulfill 3 / resolve 3），描述带规范标注 | 基本符合 |
| 协议信封（ActionRequest/Response） | 返回 `{ ok, ... }`，非 UTP 信封 | 不符合 |
| 标识符（trade_context_id / transaction_id） | 已引入两级 ID；create 默认内联 complete，另有草案模式 | 部分符合 |
| 状态机 | StateView + state_version 已实现，DISPUTED 记录 previous_state | 基本符合 |
| 错误格式 | 已补 severity/retryable/request_id/timestamp，保留旧字段 | 基本符合 |
| 幂等 | 同键不同内容返回 `TRANSPORT.IDEMPOTENCY_CONFLICT` | 基本符合 |
| Mandate | SD-JWT+kb：vct/绑定/ES256/JCS/错误码 + 选择性披露（_sd/_sd_alg）+ kb-jwt（sd_hash/aud/nonce/iat）已实现；远程证明/PSP 侧令牌不在插件范围 | 基本符合 |
| Profile | 骨架 + authorization + actions{mandate} 已补；缺 signing_keys 与 mandates 块 | 部分符合 |
| HAI 人机协同 | 有审批闸门，无协议表达 | 部分符合 |
| L4 Agent 友好度 | 有 `valid_next_actions` 与标准错误；争议已生成 Evidence Bundle；缺 HAI 信封与结构化恢复路径 | 部分符合 |

一句话：**业务语义已对齐，协议兼容完成了前半程（凭证、标识、错误），还差信封、状态视图、Action 粒度与 L4 自描述。**

## 0.1 本轮已修（2026-12-11 晚）

| 项 | 结果 |
|---|---|
| Mandate | 新增 `lib/mandate-sd-jwt.js`：三类 vct、`checkout_hash`/`transaction_id` 同值绑定、JWS Detached + ES256 + JCS、规范错误码；`lib/mandate.js` 改为门面 |
| 两级标识 | 订单带 `trade_context_id`；`defer_complete` → `complete_order` 生成 `transaction_id`；草案不能结账 |
| 错误信封 | 失败结果带 `error{severity,retryable,retry_after,request_id,timestamp}`，旧字段保留 |
| Profile | 原语声明补 `authorization{scope,required}`、`actions{mandate}`、`extensions[]` |
| 仍未做 | StateView、Action 粒度补齐、`idempotency_key` 统一、MCP 投影（已于 0.2 补齐前三项） |

## 0.2 本轮 P1（2026-12-11 23:30）

| 项 | 结果 |
|---|---|
| StateView | 订单带 `state_view{trade_context_id, transaction_id?, state, state_version, previous_state?}`，状态变化单调递增，DISPUTED 记录并恢复 `previous_state` |
| valid_next_actions | 按全局状态给出候选 Action（`utp.pay.initiate` / `utp.fulfill.receive` / `utp.resolve.raise` 等） |
| Action 粒度 | 补 `request_quote`(inquiry) / `counter_offer_quote`(counter-offer) / `bind_quote`(binding)、`reject_receipt`(fulfill.reject)、`raise_dispute` / `mediate_dispute` / `arbitrate_dispute`、`complete_order`(purchase.complete) |
| 幂等冲突 | 同键不同内容返回 `TRANSPORT.IDEMPOTENCY_CONFLICT`，不再静默返回旧单 |
| 传输诚实度 | `buildUtpRuntime.transport_status` 标明 rest/mcp/a2a 哪些真实现、哪些只是声明 |
| 仍未做 | HAI 信封与 `suspend_id`、`/utp/{primitive}/{action}` REST 投影、MCP 端点；（2026-12-18 已补：SD-JWT 选择性披露 + kb-jwt、证据包 Evidence Bundle） |

## 0.3 本轮 v0.4.0 增量（2026-12-24）

| 项 | 结果 |
|---|---|
| `checkout_jwt` 商家签名校验 | `lib/mandate-sd-jwt.js` `verifyMandateChain` 在提供 `keys.merchantPublicKey` 时校验 `checkout_jwt` ES256 签名（失败返回 `MERCHANT_AUTHORIZATION_INVALID`）；`expected.requireMerchantSignature: true` 且缺失密钥/签名时返回 `MERCHANT_AUTHORIZATION_MISSING` |
| `utp.mandate_keys` 与条件 Profile 声明 | `lib/schema.js` 校验 `utp.mandate_keys` 所有 `*_ref` 仅允许 `env://`；`lib/a2a.js` `buildUtpProfile` 在配置后条件输出 `utp.signing_keys` 与 `utp.mandates`，未配置时不虚报 |
| `ActionResponse` 信封 + `hai` | `lib/storefront-protocol.js` `createUtpRestHandler` 在请求带 `x-utp-envelope: 1` 或 `Accept: application/utp+json` 时输出 `{ action, session_id, idempotency_key, primitive_state, execution_result, output, valid_next_actions, hai }`（审批挂起时填 `hai: { required: true, suspend_id, reason }`） |
| A2A JSON-RPC 2.0 端点 | 新增 `lib/a2a-server.js` 并挂载 `POST /a2a`（`message/send` TextPart 商品检索 / DataPart 复用 `STOREFRONT_ACTIONS` 白名单与 fail-closed 鉴权、`tasks/get`、`tasks/cancel`、`agent/authenticatedExtendedCard`）；Agent Card 新增 `additionalInterfaces`（`JSONRPC` `/a2a`） |
| 并发与维护 | 新增 `withFileLock` 原子锁文件包裹 `Ledger.save()`，并通过 `startMaintenanceTimer`（`.unref()`）定期执行 `sweepExpiredUnpaid()` |
| 仍未做（明确声明） | 跨实现 Buyer Agent 端到端实测（本轮按要求跳过）；官方 UTP 一致性验证尚未开展，对外仍不得宣称"通过认证" |

## 1. 标识符

**规范**（primitive-framework / global-state-machine）：

- `trade_context_id = "utp-ctx-" + uuid_v4`：INIT / SOURCING / NEGOTIATING 阶段锚点；
- `transaction_id = "utp-txn-" + uuid_v4`：从 PURCHASING 起的交易生命周期锚点；
- Source 与 Negotiate **MUST NOT** 生成或携带 `transaction_id`；
- `purchase.create` 请求 **MUST NOT** 预先携带 `transaction_id`；只有 `purchase.complete` 成功并由 `evaluate_result` 接受后，才为每个独立交易边界生成；
- 交易级状态请求**必须同时携带**两个 ID，只给 `transaction_id` 会被拒绝。

**插件**：`order_id`（`ord_...`）、`checkout_id`（`chk_...`），无上述两个 ID，也没有上下文/交易两级区分。

**判定：不符合。** 建议：账本增加 `trade_context_id`（建档/寻源时生成）与 `transaction_id`（`create_order` 的 complete 语义时生成），`order_id` 降为内部业务单号。

## 2. ActionRequest / ActionResponse

**规范**（primitive-framework §操作定义格式）：

```
ActionRequest:  { action, session_id, idempotency_key, input, hai? }
ActionResponse: { action, session_id, idempotency_key, primitive_state,
                  execution_result, output, valid_next_actions, hai? }
```

- `execution_result` 只能是 `SUCCESS` / `REJECTED` / `FAILURE`；
- `valid_next_actions` 必须是完整 Action 名（如 `utp.pay.initiate`），无后续操作返回空数组；
- `primitive_state` 是原语内部状态，`execution_result` 不表示全局状态迁移。

**插件**：工具入参是业务字段（`order_id`、`amount`…），返回 `{ ok, code, message, details, ... }`，没有 `session_id` / `primitive_state` / `execution_result` / `valid_next_actions`。

**判定：不符合。** 这是 dsh function calling 形态与 UTP 协议形态的结构性差异，需要一层**投影**（工具输出里嵌 `utp` 子对象，或对外 MCP/REST 面单独做信封），不能靠改工具名解决。

## 3. 状态机

**规范**：10 个全局状态 `INIT / SOURCING / NEGOTIATING / PURCHASING / PAYING / FULFILLING / SETTLED / DISPUTED / FAILED / CANCELLED`；`StateView = { trade_context_id, transaction_id?, state, state_version, previous_state? }`；终态不可迁出；非法迁移返回 `REJECTED` 且 `state_version` 不变。

**插件**：订单状态是 `draft / pending_payment / paid / fulfilling / completed / ...`，无 `state_version`，无 `previous_state`（争议回退）。

| 规范状态 | 插件最接近的状态 | 差距 |
|---|---|---|
| SOURCING | 无（搜索不落状态） | 缺上下文状态 |
| NEGOTIATING | 无（报价不落状态） | 缺 |
| PURCHASING | `created` | 名称与语义 |
| PAYING | `pending_payment` | 可映射 |
| FULFILLING | `fulfilling` | 可映射 |
| SETTLED | `completed` | 可映射 |
| DISPUTED | `ticket/refund` 分散 | 缺统一状态与 `previous_state` |
| CANCELLED | `cancelled` | 可映射 |

**判定：部分符合。** 建议加一张映射表 + `state_version` 单调递增，不必重命名内部状态。

## 4. 六原语 Action 覆盖

**规范 Action 全集**（global-state-machine + 各原语页）：

| 原语 | 规范 Action | 插件工具 | 覆盖 |
|---|---|---|---|
| Source | `search`、`lookup` | `search_catalog`、`get_product`、`check_inventory`、`check_availability` | 语义覆盖，多出 2 个非标准能力 |
| Negotiate | `inquiry`、`quote`、`counter-offer`、`binding` | `calculate_quote` | **缺 3 个**（询盘、还价、条款锁定） |
| Purchase | `create`、`update`、`complete`、`cancel` | `create_order`、`get_order`、`cancel_order` | **缺 `update` 与 `complete`**；`get_order` 不是规范 Action |
| Pay | `initiate`、`confirm`、`term`、`query`、`refund`、`request_payment` | `create_checkout`、`get_payment_status`、`verify_payment_event`、`request_refund`/`issue_refund` | 核心 4 个可映射；缺 `term`（多阶段付款）与 `request_payment`（402） |
| Fulfill | `notify`、`receive`、`reject` | `deliver_digital_good`、`track_shipment`、`notify_fulfillment`、`confirm_receipt` | **缺 `reject`**（拒收） |
| Resolve | `raise`、`mediate`、`arbitrate` | `create_support_ticket`、`request_refund`、`handoff_to_human` | 有实质，**缺三级递进的显式 Action** |

**判定：部分符合。** 最要紧的是 `purchase.complete` 缺失——它才是生成 `transaction_id`、确立交易边界的那一步；现在是 `create_order` 一步建单完成，与规范的 create(草案) → complete(边界) 两段式不一致。

## 5. 错误格式

**规范**（primitive-framework §标准错误响应）：

```json
{ "error": { "code": "UTP.INVALID_PARAM_FORMAT", "severity": "error", "message": "...",
  "details": {}, "retryable": false, "retry_after": null,
  "request_id": "req-...", "timestamp": "2026-07-04T10:30:00Z" } }
```

错误码三种形态：`TRANSPORT.{CATEGORY}_{DETAIL}`、`{PRIMITIVE}.{ACTION}.{DETAIL}`、`UTP.{CATEGORY}_{DETAIL}`。

**插件**：`{ ok:false, code, message, details }`。

| 字段 | 状态 |
|---|---|
| `severity` | 缺 |
| `retryable` / `retry_after` | 缺 |
| `request_id` | 缺 |
| `timestamp` | 缺（部分记录里有 `received_at`） |
| 错误码命名 | Pay 相关已对齐三段式；其余仍是 `UNKNOWN_ORDER` 等自定义码 |

**判定：部分符合。** 已有 `CODES` 表，可批量映射到规范码，不必改内部常量。

## 6. 幂等

**规范**：写操作 MUST 携带 `idempotency_key`；相同键 + 相同内容返回等价结果；相同键 + 不同内容 → `TRANSPORT.IDEMPOTENCY_CONFLICT`；重试必须沿用同一幂等键。

**插件**：`client_order_id`、`event_id`、`client_refund_id` 分域去重，机制正确；但没有统一 `idempotency_key` 字段名，冲突时返回自定义错误。

**判定：部分符合。** 建议在工具入参加可选 `idempotency_key`，内部映射到各分域键；冲突返回规范码。

## 7. Mandate（最严重）

**规范**（identity-authorization）：三类 Mandate，格式 **SD-JWT+kb**：

| 类型 | `vct` | 关键字段 |
|---|---|---|
| Checkout | `mandate.checkout.1` | `checkout_jwt`、`checkout_hash`、`iat`/`exp` |
| Payment | `mandate.payment.1` | `transaction_id`（= `checkout_jwt` 的哈希，与 `checkout_hash` 同一值）、`payee`、`payment_amount{amount,currency}`、`payment_instrument{id,type}`、`execution_date`、`risk_data` |
| Operation | `mandate.operation.1` | `operation`（`utp.x.y`）、`subject_ref`、`parent_mandate_refs`、`constraints{max_amount_effect,resource_scope,requires_hai_level}` |

签名：**JWS Detached Payload + ES256（MUST 支持）+ RFC 8785 JCS 规范化**。
错误码：`MANDATE_REQUIRED`、`MANDATE_INVALID_SIGNATURE`、`MANDATE_EXPIRED`、`MANDATE_SCOPE_MISMATCH`、`MANDATE_CHAIN_BROKEN`、`MERCHANT_AUTHORIZATION_INVALID`、`AGENT_MISSING_KEY`。

**插件**（`lib/mandate.js`）：自造 `open_checkout_mandate` / `closed_payment_mandate` 对象，用 `settlement_hash` 绑定，无 SD-JWT、无 ES256、无 JCS。

**判定：不符合。** 这是本轮检查最需要纠正的地方：
- `open/closed` 是 Pay 原语页对"用户在场/不在场"的表述，不是 wire format；
- 规范 wire format 是 SD-JWT+kb，绑定锚点是 `checkout_hash` / `transaction_id`；
- 现在的实现能自洽跑测试，但**无法与任何真实 UTP 对手方互通**——这正是"看起来对齐"最危险的地方。

已按建议实现：`lib/mandate-sd-jwt.js` 做规范序列化/验签，`lib/mandate.js` 只做门面；
2026-12-18 补齐 SD-JWT 选择性披露（`_sd` / `_sd_alg`）与 Key Binding JWT（`kb-jwt`：`sd_hash`/`aud`/`nonce`/`iat` + ES256），`verifyMandateChain` 同时支持旧 detached 形态与 SD-JWT 形态（`requireKeyBinding` 可强制要求 KB）。仍未做：远程证明 / PSP 侧令牌发行方校验。

## 8. Profile

**规范 Profile 顶层**：`$schema`、`utp.{version, supported_mode_range, services, primitives, roles}`、`signing_keys`、`agent_authentication`、`user_authorization`、`mandates`。原语声明内还应有 `schema`、`version`、`extensions`、`authorization`、`actions{hai,mandate}`。

**插件**：已有 `$schema`、`version`、六维、`services`、`primitives`（仅 version/spec/schema）、`roles`。

| 缺项 | 影响 |
|---|---|
| `primitives[].authorization` | 对手方不知道哪些原语需要预先授权 |
| `primitives[].actions{hai,mandate}` | 不知道哪个 Action 需要确认或 Mandate |
| `primitives[].extensions` | 扩展能力不可协商 |
| `signing_keys` | 无法做消息签名与 Mandate 验签 |
| `agent_authentication` / `user_authorization` / `mandates` | 身份与授权机制未声明 |

**判定：部分符合。** 骨架对，能力声明不完整；补 `mandates.supported_mandate_types` 是低成本的加分项。

## 9. HAI 人机协同

**规范**：`AUTONOMOUS` / `SUPERVISED` / `CONFIRMED` 三档；`suspend_id`、确认后续跑、窄语义 Resume/Cancel。

**插件**：有 approval 闸门（大额退款/出账 fail-closed），实质上是 `CONFIRMED`，但没有 `interaction_level` 声明，也没有 `suspend_id` 与续跑语义。

**判定：部分符合（有实质无表达）。**

## 10. L4 Agent 友好度

| 要求 | 现状 | 判定 |
|---|---|---|
| L4-01 自描述响应 + `valid_next_actions` | 无 | 不符合 |
| L4-02 标准错误 + `recovery_actions` | 无恢复路径 | 不符合 |
| L4-03 Action 运行时表示（标识/描述/入口） | 有工具描述，标识非规范 | 部分 |
| L4-04 写操作幂等 + `idempotency_key` | 有机制，命名不符 | 部分 |
| L4-05 Saga 补偿审计引用 | 无 | 不符合 |
| L4-06 风险声明 + 确认摘要 | 有审批，无结构化风险/摘要 | 部分 |
| L4-07 `warnings` | 无 | 不符合 |
| L4-08 恢复动作决策提示 | 无 | 不符合 |

**判定：约 L1–L2，未达 L4。**

## 11. 修正优先级

### P0（已修，2026-12-11）

1. **Mandate 改 SD-JWT+kb**：`vct` 三类、`checkout_hash`/`transaction_id` 绑定、ES256、JCS；现有对象降为内部模型。
2. **引入 `trade_context_id` / `transaction_id`**：两级锚点，`purchase.complete` 才生成交易 ID。
3. **错误响应补字段**：`severity` / `retryable` / `retry_after` / `request_id` / `timestamp`；错误码映射到三段式。
4. **Profile 补声明**：`mandates.supported_mandate_types`、`primitives[].authorization`、`actions{mandate}`。

### P1（语义完整度）

5. 补 `purchase.update` / `purchase.complete`，把建单拆成"草案 → 边界"。
6. 补 `negotiate.inquiry` / `counter-offer` / `binding`。
7. 补 `fulfill.reject`、`resolve.raise/mediate/arbitrate`。
8. 统一 `idempotency_key` 与 `TRANSPORT.IDEMPOTENCY_CONFLICT`。
9. 对外投影层：MCP tool 名用 `utp_{primitive}_{action}`，REST path 用 `/utp/{primitive}/{action}`。

### P2（Agent 友好度）

10. HAI 信封 + `suspend_id`。
11. Evidence Bundle 与审计引用（L4-05）。
12. `valid_next_actions` / `recovery_actions` / `warnings`。

## 12. 对外表述纪律

在完成 P0 之前，只能写：

> 已按 UTP 六原语口径实现交易语义；Profile 结构对齐规范 2026-07-29 草案；尚未通过 UTP 一致性验证，未与真实对手方联调。

不能写"符合 UTP 规范""通过 UTP 认证"。

---

## 13. 2026-12-13 复审：协议面实测结果

> 方法：把插件注册的 HTTP 面挂到真实 server，逐路径探测；同时用真实账本订单对象跑 prepay 构造。
> 本节以**实测**为准，覆盖上文各节中已过时的判定。

### 13.1 已修的对外虚报

| 问题 | 实测证据 | 处理 |
|---|---|---|
| Profile 声明 `mcp` 端点 `/mcp` | `POST /mcp` → 404 `NO_ROUTE`（该路径从未注册） | 从 `services[]` 移除，只留 `rest` |
| Profile 声明 `rest` 端点 `/utp` | `POST /utp/source/search` → 404 `NO_ROUTE` | 改为真实路径 `/dsh-agent-business-api` |
| Profile 声明 `a2a` 端点 | 指向静态 `agent-card.json`，非任务端点 | 不再声明为 service |
| `goods_detail` 恒为空 | `goodsDetailOf(order)` 读 `order.items`，而账本订单是扁平结构（无 `items`） | 改为从 `merchant.catalog` 回查商品名，输出单条明细 |
| 六维 `transaction_mode` 静默降级 | 文档写 `rule_based`/`bargain`/`letter_of_credit`，代码只认 `rule`/`negotiation`/`lc` → 映射失败落 L0 | `MODE_LEVELS` 收两种写法；校验器对未知值直接报错 |

### 13.2 仍未对齐（按严重度）

1. **`checkout_jwt` 商家签名从未被验证**。`verifyMandateChain` 只做 `checkoutHashOf` 一致性比对，没有用商家公钥验 `checkout_jwt`。`MERCHANT_AUTHORIZATION_INVALID` / `_MISSING` 两个错误码定义了但从未抛出。实际不可利用（篡改后 Checkout/Payment Mandate 需重签，而验签公钥在商家侧），但「商家授权」这一环目前是空的。
2. **Mandate 公钥语义未文档化**。`merchant.utp.mandate_keys` 只在 `lib/ledger.js:29` 读取、`lib/tools.js:185` 描述里提了一句，文档、示例、校验器都没有。没写清是买方公钥还是商家公钥——这决定 Mandate 链在买卖双方密钥分离时能否跑通。
3. **ActionRequest / ActionResponse 信封缺失**（见 §2，未变）。工具返回 `{ok,...}`，无 `session_id` / `primitive_state` / `execution_result`。
4. **无 `/utp/{primitive}/{action}` REST 投影，无 MCP 端点，无 A2A 任务端点**。外部 Agent 无法按协议直接调用，只能读发现面。
5. **Profile 缺 `signing_keys` / `mandates` / `agent_authentication`**（见 §8，未变）。
6. **`supported_mode_range` 是商家自报，不与实际能力交叉校验**。写 L3 不会检查是否真有对应工具。

### 13.3 结论（对外表述口径不变）

> 已按 UTP 六原语口径实现交易语义；Profile 结构与六维映射对齐规范草案，且只声明真实可达的传输；尚未通过 UTP 一致性验证，未与真实对手方联调。
