# 06 · UTP 六原语运行时映射

> UTP（Universal Trade Protocol，通用交易协议）由阿里巴巴 1688 联合中国电子技术标准化研究院、蚂蚁集团于 2026 年 7 月发布。
> 本文件依据公开发布材料整理，属**工程实现口径**，不等于协议规范原文；正式接入前以 UTP 官方规范与提案流程为准。
> 与 agent-merchant-builder 的 `09-utp-alignment.md` 同口径，本文件聚焦**云端运行时的接口映射**。

## 0. 规范落点（2026-07-29 drafting）

- **Profile**：发布在 `https://{domain}/.well-known/utp`，字段为 `$schema` + `utp.version` + `supported_mode_range`（六维 L0–L3）+ `services[]` + `primitives` + `roles`。本插件由 `lib/a2a.js` 的 `buildUtpProfile()` 生成，`GET /.well-known/utp` 直出；`/.well-known/utp-manifest.json` 为同内容兼容副本。
  - `services[]` **只声明真实可达的传输**：当前仅 `rest`（`/dsh-agent-business-api`）。MCP 端点与 A2A 任务端点尚未实现，因此不声明——发现面的每条声明都要能被买家 Agent 验证，404 一次整个 Profile 就不可信了。
- **Action 命名**：工具描述自动追加规范标识。已按规范原文确认到 Action 级的两组是 `utp.source.search` / `utp.source.lookup`、`utp.pay.initiate` / `utp.pay.query` / `utp.pay.confirm`；其余原语暂标注到 Primitive 级（`utp.purchase` 等），待逐原语核对规范页后收紧。
- **Mandate Chain**：`lib/mandate-sd-jwt.js` 按 identity-authorization 章实现——三类 `vct`（`mandate.checkout.1` / `mandate.payment.1` / `mandate.operation.1`）、`checkout_jwt → checkout_hash → payment.transaction_id` 同值绑定、JWS Detached Payload + ES256 + RFC 8785 JCS、规范错误码（`MANDATE_REQUIRED` / `MANDATE_CHAIN_BROKEN` / `MANDATE_SCOPE_MISMATCH` 等）。`lib/mandate.js` 是门面，提供 `buildMandateChain()` 与 `assertMandateChain()`。**未实现 SD-JWT 选择性披露与 kb-jwt**，对外只写"字段、绑定与签名对齐规范"。
- **两级标识**：订单带 `trade_context_id`（`utp-ctx-` + uuidv4）；`create_order` 默认内联 complete，也支持 `defer_complete=true` 建草案，再由 `complete_order` 生成 `transaction_id`（`utp-txn-` + uuidv4）。草案无 `transaction_id` 时不能建收银台（`PURCHASE.COMPLETE.REQUIRED`）。
- **错误信封**：失败结果带 `error{code,severity,message,details,retryable,retry_after,request_id,timestamp}`，旧顶层 `code/message` 保留兼容。
- **不声明 `signing_keys`**：本插件尚未实现消息级签名，Profile 不写该字段，避免虚报能力。

## 1. UTP 是什么、不是什么

**是**：交易执行层——一笔交易该怎么走完：流程秩序、状态管理、失败回滚、信任背书。
**不是**：更聪明的模型，也不是传输协议。分层关系：

| 层 | 谁负责 | UTP 的态度 |
|---|---|---|
| 发现层 | Agent 注册/发现体系（agent-card） | 对接，不重建 |
| 传输层 | REST / MCP / A2A | 支持多种绑定，不规定唯一 |
| 信任层 | 身份认证与授权（`get_agent_identity`） | 复用 |
| 支付层 | 支付授权链协议（AIP、ACT、APOP 等） | 兼容 |
| **交易原语层** | **UTP 补的就是这一层** | 统一语义 |

**不要用 UTP 替代 MCP，也不要以为用了 MCP 就等于接了 UTP。** 前者是传输，后者是交易语义。

## 2. 六原语与云端工具映射

| 原语 | 商家侧要提供 | 本插件工具 |
|---|---|---|
| 寻源 Source | 可检索、结构化目录 | `search_catalog` `get_product` `check_inventory` `check_availability` |
| 询盘 Negotiate | 规则计价、可报价、可议价 | `calculate_quote` `request_quote` `get_quote` |
| 订购 Purchase | 幂等建单、快照不可变 | `create_order` `get_order` `request_cancel` |
| 支付 Pay | 支付会话、状态查询、服务端核验 | `create_checkout` `get_payment_status` `verify_payment_event` |
| 履约 Fulfill | 履约状态、交付凭证、验收 | `get_fulfillment_status` `deliver_digital_good` `track_shipment` `confirm_receipt` |
| 争议解决 Resolve（**横切**） | 三级递进、取证材料、回滚 | `create_support_ticket` `request_refund` `issue_refund` `handoff_to_human` |

四条最容易做错的：

1. **六原语不是固定六步**。争议是横切能力，可从任意非终态触发；零售只走四步（跳过询盘）。
2. **六维模式是承诺不是标签**。`pricing_mode=quoted` 就必须有报价通道，`human_control=auto` 就必须能全额回滚。
3. **只能说"已按 UTP 六原语口径实现"，不能说"已通过 UTP 认证"**。
4. **支付原语要有凭证校验**。Machine Pay（A402）属于 `pay` 原语的一种实现——402 报价 → 支付 → 凭证校验 → 放行。凭证必须绑定资源与金额、不可重放；只有"返回 402"没有验签，不算支持支付原语。

## 3. 六维交易模式参数

写进 `merchant.json` 的 `utp.transaction_mode`，决定流程裁剪，不是营销描述：

| 维度 | 取值（低 → 高） | 云端影响 |
|---|---|---|
| `pricing_mode` | `fixed` → `tiered` → `rule_based` → `quoted` | 后两档必须有报价通道 |
| `decision` | `direct` → `approval` → `bargain` → `auction` | 高于 `direct` 必须有审批/议价接口 |
| `payment_structure` | `immediate` → `staged` → `credit` → `letter_of_credit` | 后两档没有支付能力就别声称 |
| `fulfillment_structure` | `direct` → `delegated` → `staged` → `cross_border` | 决定履约状态节点数量 |
| `relationship_mode` | `one_off` → `repeat_contract` → `framework` → `strategic` | 高于 `one_off` 需要合同引用 |
| `compliance_level` | `none` → `credential_check` → `cross_border_clearance` → `full_audit` | 决定要不要收资质材料 |

如实填写的价值：**填了 `quoted` 就必须有 `request_quote`，否则校验器报错。** 参数是承诺，不是标签。

## 4. WYSIWYS（所见即所签）

客户确认的那一刻，屏幕上显示的内容必须与真正落库的订单字段**逐项一致**——不是"意思差不多"，是字段级一致：

- 商品名、SKU、规格；单价、数量、小计；税费、运费、折扣；总价与币种；交付方式与时间；适用政策（能指到 `policy_id`）；确认动作留痕。
- **最容易出错的是"确认后改价"**。一旦确认，订单快照冻结；价格变了只能作废重走，不能就地改。

## 5. 分级人机协同

| 档位 | `human_control` | 什么情况用 | 云端实现要求 |
|---|---|---|---|
| 全自动 | `auto` | 小额、标准品、可全额回滚 | 事后可撤销，有异常熔断 |
| 阈值确认 | `confirm_on_threshold` | 大多数商家（**推荐默认**） | 超金额/折扣/退款线转人 |
| 全程确认 | `confirm_always` | 高客单、定制、受监管 | 每个写操作都要人点 |

**能全额自动回滚的才配 `auto`。** 不可逆的履约（发货、数字交付已下载）一律不得全自动。

## 6. 失败回滚：Saga 补偿链

失败时逆序回滚。每个正向动作的补偿动作见 `references/04-fulfillment-runtime.md` 第 7 节：

建单 → 取消订单；占用库存 → 释放库存（超时自动释放）；创建支付会话 → 关闭会话；扣款成功 → 发起退款；已发货 → 拦截/召回（不可逆，走争议）；已交付数字商品 → 撤销授权（依赖可撤销）。

两条纪律：**补偿不是"删除"**（追加反向动作并留痕，原记录不改）；**不可逆节点必须先设检查点**。

## 7. 争议解决三级递进

| 级 | 机制 | 云端要准备 |
|---|---|---|
| 一级 | **自动补偿** | 自动退款/补发规则与阈值，规则写进政策 |
| 二级 | **平台调解** | 举证材料包：订单快照、确认记录、核验记录、交付记录 |
| 三级 | **仲裁/诉讼** | 完整日志与凭证链导出能力 |

一级能解决的比例直接决定运营成本。规则写不清，一级就跑不动，全部沉到二级。

## 8. UTP-M 接入清单

- [ ] 目录结构化：每个 SKU 有 ID、类型、价格、币种、计价、履约、可售状态
- [ ] 六原语接口就位：至少寻源 + 订购；上交易必须有支付
- [ ] 六维模式如实填写，每项都有对应能力支撑
- [ ] 订单快照不可变，WYSIWYS 七项核对通过
- [ ] 三层授权凭证链可逐级回溯
- [ ] 三档人机协同已选档并实现阈值
- [ ] 每个正向动作有补偿动作，不可逆节点有检查点
- [ ] 争议一级（自动补偿）规则与阈值明确
- [ ] `utp-manifest.json` 已发布在 `/.well-known/`，与工具清单一致
- [ ] 对外只称"已按 UTP 六原语口径实现"，无"通过认证"表述
