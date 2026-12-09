# 05 · 外部用户与 Agent 对接：agent-card、UTP-M、MCP、身份与授权

> 云端商家有两个客户面：**外部用户**（人，走对话）与**外部 Agent**（A2A，走机器接口）。
> 本文件负责后者为主的"对接面"——让买方 Agent 无专属适配就能发现你、核对你、跟你成交。

## 1. 对接面全景

| 层 | 文件/能力 | 作用 |
|---|---|---|
| 发现 | `agent-card.json`（`/.well-known/agent-card.json`） | 机器可读门面：你是谁、卖什么、什么档位、怎么付 |
| 语义 | `utp-manifest.json`（`/.well-known/utp-manifest.json`） | UTP-M 六原语声明：交易用公共语言 |
| 传输 | MCP / OpenAPI（按 `tools.json` 暴露） | 实际下单、查状态、核身份 |
| 信任 | `get_agent_identity` + 三层授权凭证链 | 谁在买、持什么授权、怎么定责 |

四层都齐，外部 Agent 才能"发现你 → 核对你 → 跟你成交 → 出问题找得着人"。

## 2. agent-card.json 的诚实规则

能力卡里的每个布尔值都必须能被工具清单验证。写了 `true` 但工具不存在，就是虚报。

- `capabilities.order_creation=true` 但没有 `create_order` 工具 → 虚报。
- `capabilities.payment_verification=true` 但没有 `verify_payment_event` → 虚报。
- `payment.rails` 只写 `status=connected` 且 `callback_verified=true` 的通道。
- 无写接口时，必须写 `"order_creation": false`。

**能力卡不是广告位，是合同要约。** 买方 Agent 按它决策，虚报一次后面全部不可信。

## 3. utp-manifest.json 的发布

- 由 `compile_runtime.py` 生成，发布到 `/.well-known/utp-manifest.json`。
- `primitives` 六项每项 `supported` 必须与 `tools.json` 逐项一致（校验器强制）。
- 对外只说"**已按 UTP 六原语口径实现**"，不得说"已通过 UTP 认证"（认证需官方提案与认证流程）。
- `utp.certified` 字段不得自行声明。

## 4. MCP / OpenAPI 暴露纪律

- 工具名与 `references/08-tool-contracts.md` 的清单一致，买方 Agent 无需适配。
- 只读工具：三档都要（`search_catalog`、`get_product`、`get_order`、`get_fulfillment_status`、`handoff_to_human`）。
- 写工具：启用幂等键 + 身份核验 + 限流。
- `create_checkout` 返回给 Agent 的只能是**支付所需最小信息**（prepayId / 短链 / 402 要求 / 支付凭据），不得夹带密钥、成本价、内部单号。
- 错误码稳定：返回码 + 人话（见 `08-tool-contracts.md`）。

## 5. 身份核验：get_agent_identity

A2A 场景最容易被漏掉的工具。没有它，你不知道是谁在买、持什么授权、该找谁负责。

- 无身份直接调 `create_order` → 被拒（`UNAUTHORIZED_ACTION`）。
- 凭证过期/吊销 → 被拒。
- 超凭证额度/范围 → 被拒 + 记录。
- 每次调用返回：Agent 身份、授权范围、额度余量、有效期。**返回给调用方的身份信息按最小必要原则。**

买方 Agent 提交的 `agent_context`（`agent_identity_code`、`credential_id`、`delegated_by`）必须能回溯到授权源头。

## 6. 三层授权凭证链（Mandate Chain）

商家侧在订单上挂三个引用，逐级可回溯：

| 层 | 字段 | 作用 |
|---|---|---|
| 意图 | `intent_ref` | 这单是为完成什么意图发起的 |
| 承诺 | `order_commitment_ref` | 订单快照的不可变哈希/ID |
| 支付授权 | `payment_authorization_ref` | 谁授权的、额度多少、有效期到何时 |

断任一层，争议时无法定责。`full_transaction` 要求四项（含 WYSIWYS）全真，由校验器强制。

## 7. 对外部用户（人）的对接口径

- 对话渠道里明示 AI 身份。
- WYSIWYS：确认时刻屏幕上的内容与落库订单字段逐项一致；确认后价格不可就地改，只能作废重走。
- 客户标识只收最小必要（能下单就不需要身份证号）；金额不由客户端传，服务端按目录算，不一致即拒单。

## 8. 对两个客户面的共同纪律

1. 同一份 `merchant.json`：人看到的价 = Agent 查到的价。
2. 同一套状态机：人与 Agent 查询返回同一订单状态。
3. 同一套错误码：人不被术语噎住，Agent 不被自然语言糊住。
4. 同一套证据：给人与给 Agent 的交付凭证、核款凭证同源。

## 9. 对接自检

- [ ] `/.well-known/agent-card.json` 可公开访问，内容与 `tools.json` 一致
- [ ] `/.well-known/utp-manifest.json` 可公开访问，`primitives` 与工具清单逐项一致
- [ ] MCP/OpenAPI 已暴露，写接口幂等键生效
- [ ] `get_agent_identity` 已接通：无身份调用被拒（实测）
- [ ] 三层授权凭证链可从支付授权回溯到原始意图（实测）
- [ ] 对客文案无"通过 UTP 认证"字样
- [ ] 两个客户面返回同一价格、同一状态（抽 3 个 SKU 核对）
