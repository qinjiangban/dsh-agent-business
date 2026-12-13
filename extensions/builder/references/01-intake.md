# 01 · 建档：字段清单与追问策略

> 目标：用最少的轮次，把一家商户挤成一份可编译的 `merchant.json`。
> 铁律：**问到的写进去，没问到的写 `TODO`。绝不替商家填空。**

## 1. 追问策略（比字段更重要）

三条规则，违反任何一条都会让对话变成长问卷：

1. **一轮只问一个最关键的缺口。** 判断标准：这个字段缺失时，后面哪个阶段会卡住。
2. **已给过的信息不再问。** 包括上一轮随口提到的（"我们主要在广州" → 服务地区已答）。
3. **能推断的先推断，再让商家确认。** 例："你卖的是课程，我按数字商品处理（一次性交付 + 有效期），对吗？"比"请选择商品类型"更快。

提问优先级（卡点越靠前越先问）：

```
卖什么 > 卖给谁 > 怎么交付 > 怎么收钱 > 谁能改 > 平台放哪
```

一次对话超过 6 轮还没进入字段填写，说明你在闲聊，不是在建档。

## 2. 字段清单

### 2.1 商家身份 `merchant.*`

| 字段 | 必填 | 说明 | 缺失后果 |
|---|---|---|---|
| `id` | 是 | kebab-case，全包唯一 | 无法生成订单与日志主键 |
| `name` | 是 | 对客名称 | 无法生成系统提示词 |
| `legal_name` | 是 | 经营主体全称 | 无法开票、无法判断辖区 |
| `jurisdiction` | 是 | 经营主体所在辖区（ISO 国家码） | 合规检查无法进行 |
| `intro` | 是 | 40 字以上简介 | 就绪度 D1 扣分，Agent 无法理解你 |
| `website` | 否 | 落地页 | 导购型缺兜底入口 |
| `service_area` | 是 | 实际提供商品/服务的地区 | 跨境场景易违规 |
| `languages` | 是 | 支持语言，如 `["zh-CN"]` | 多语言场景不可用 |
| `currency` | 是 | 默认结算币种，ISO 4217 | 报价无法计算 |
| `timezone` | 是 | IANA 时区，如 `Asia/Shanghai` | 档期/时段类业务必出错 |
| `support.hours` | 是 | 客服时间 | 承诺无法兑现 |
| `support.human_channel` | 是 | 人工接管渠道 | 争议无出口 |
| `support.handoff_rules` | 是 | 转人工条件数组 | 越权风险 |
| `brand_voice.tone` | 是 | 语气，如"专业克制" | 话术漂移 |
| `brand_voice.do` / `dont` | 否 | 必说 / 禁说表达 | 品牌风险 |

### 2.2 目录 `catalog[]`

每个 SKU / 服务一条。六个必填：`item_id`、`type`、`name`、`price`、`fulfillment`、`status`。

| 字段 | 取值 | 备注 |
|---|---|---|
| `type` | `physical` / `digital` / `subscription` / `service` | 决定走哪套流程，见 `02`。预约类用 `service` |
| `price.amount` | 字符串数字，如 `"199.00"` | 按量/阶梯计价也必须给出基准价 |
| `price.currency` | ISO 4217 | 可与商家默认不同，但要显式写 |
| `price.pricing_type` | `fixed` / `usage` / `tiered` | **非 `fixed` 不得对外说成最终价** |
| `variants[]` | `variant_id` / `name` / `price_delta`（或 `price.amount`） | 规格、套餐、版本；`price_delta` 可负 |
| `availability.source` | `fixed` / `realtime_tool` / `manual` | 有库存系统的必须选 `realtime_tool` |
| `availability.stock` | 非负整数（`source=fixed` 时必填） | 是申报总量；可售量由账本扣掉已占用订单后算 |
| `fulfillment` | `shipment` / `download` / `account_activation` / `manual_service` | 决定履约是否可自动。预约/档期用 `manual_service` |
| `terms_ref` | 指向 `policies[].policy_id` | 悬空引用会被校验器拦下 |
| `status` | `active` / `inactive` | 下架保留记录不删除；售罄用 `availability.stock=0` |

### 2.3 交易政策 `policies[]`

至少两条：**退款政策**、**交付政策**。以下每项若存在，都要单独成条：

- 付款方式与付款期限
- 运费、税费、发票 / 收据
- 取消、退货、退款、换货、改期
- 争议处理与举证责任
- 保修、维护、服务范围与不包含事项
- 订阅续费、试用、自动扣款、终止

每条政策必带 `source`（谁定的）与 `updated_at`（何时定的）。政策没来源 = 不可对客引用。

### 2.4 FAQ `faq[]`

至少 3 条，优先取"客服最常被问的 5 个问题"。每条带 `source`。
FAQ 的写法要求：**一个问题一个答案，不写"详情请咨询客服"这种空答案**。

### 2.5 能力与权限 `capabilities.*`

| 字段 | 说明 |
|---|---|
| `tier` | 商家自己声称的档位——校验器会核对是否虚报 |
| `tools[]` | 真实可调用的工具名，必须来自 `06-tool-contracts.md` 的清单 |
| `allowed_actions[]` | Agent 可自主做的 |
| `approval_required[]` | 必须人工批的 |
| `forbidden_actions[]` | 明确禁止的 |

`limits` 同层：`max_order_amount`、`max_discount_pct`、`refund_requires_approval_above`。
三个阈值都必填——**没有阈值的授权等于无限授权**。

### 2.6 支付 `payments.*`

| 字段 | 说明 |
|---|---|
| `rails[].kind` | 运行时只认这五个：`alipay_aipay` / `wechat_aipay` / `unionpay_apop` / `jd_a2p2` / `dry_run`。`alipay_aipay` 有内置载荷生成，`dry_run` 用于联调，其余由商家桥接器填真实链接 |
| `rails[].product` | Agent 支付产品：支付宝 `agent_pay` / `vibe_pay` / `skill_pay` / `machine_pay` / `token_pay`；微信 `ai_pay`；银联 `apop`；京东 `a2p2`。传统收单可不填 |
| `rails[].status` | `connected` / `pending` / `disconnected`（`pending` 对应"已配置未联调"） |
| `rails[].merchant_account_verified` | 商户号是否已认证并具备收款权限（布尔） |
| `rails[].currencies[]` | 该通道支持的币种 |
| `rails[].checkout_mode` | `hosted_page` / `payment_link` / `api` |
| `rails[].callback_verified` | 回调签名是否已验通（布尔） |
| `verification_source` | `server_api` / `signed_webhook` / `onchain` / `none` |

**校验器硬规则**：`status=connected` 但 `merchant_account_verified=false` → 直接报错。因为这是最常见的虚报：以为签了约就等于能收款。

### 2.7 审计 `audit.*`

`order_log`、`payment_log`、`actor_id_in_log`、`retention_days`。
`actor_id_in_log` 指的是：日志里能不能区分是**哪个 Agent、持什么授权**做的动作。缺这个，A2A 场景下无法定责。

### 2.8 合规 `compliance.*`

`regulated_category`（是否受监管类目）、`restricted_items[]`（禁售清单）、`age_gate`、`ai_disclosure`。

`ai_disclosure` 必须为 `true`。设为 `false` 在校验器里是**错误**而非警告——AI 不得冒充真人。

### 2.9 UTP 六原语与交易模式 `utp.*`

要做 UTP 对齐（见 `09-utp-alignment.md`）时必填。**这一段不是选填文案，是流程裁剪参数。**

| 字段 | 取值 | 缺失后果 |
|---|---|---|
| `enabled` | 布尔 | 为 false 则不生成 utp-manifest，外部 Agent 需专属适配 |
| `role` | `merchant` / `buyer` / `both` | 本技能默认 `merchant`（UTP-M 商家侧） |
| `primitives.{source,negotiate,purchase,pay,fulfill,resolve}` | 六项布尔，必须逐项显式声明 | 缺项直接报错——原语不能默认成立 |
| `transaction_mode.pricing_mode` | `fixed` / `tiered` / `rule_based` / `quoted` | `rule_based`/`quoted` 必须有报价工具 |
| `transaction_mode.decision` | `direct` / `approval` / `bargain` / `auction` | 决定要不要审批或议价接口 |
| `transaction_mode.payment_structure` | `immediate` / `staged` / `credit` / `letter_of_credit` | 账期/信用证需额外风控 |
| `transaction_mode.fulfillment_structure` | `direct` / `delegated` / `staged` / `cross_border` | 决定履约状态节点数量 |
| `transaction_mode.relationship_mode` | `one_off` / `repeat_contract` / `framework` / `strategic` | 高于 `one_off` 需合同引用字段 |
| `transaction_mode.compliance_level` | `none` / `credential_check` / `cross_border_clearance` / `full_audit` | 决定要不要收资质材料 |
| `mandate_chain.{intent_ref,order_commitment_ref,payment_authorization_ref,wysiwys}` | 四项布尔 | `full_transaction` 要求四项全真（断链则争议无法定责） |
| `human_control` | `auto` / `confirm_on_threshold` / `confirm_always` | 默认推荐 `confirm_on_threshold` |
| `rollback.{saga,compensation_defined}` | 布尔 | `human_control=auto` 时 `saga` 必须为真 |
| `dispute.{level1_auto_compensation,level2_platform_mediation,level3_arbitration}` | 三项布尔 | 声明争议原语时至少一项为真 |

采集要点：

- **六维不要一律填最高档**。填 `quoted` 就得有报价通道，填 `credit` 就得有授信能力。填高了校验器会报错，不是加分。
- **原语随工具走**。商家没有 `create_order` 就不能把 `purchase` 填 `true`——这条由脚本强制，不靠自觉。

## 3. 建档完成判定

跑一遍：

```bash
python3 scripts/validate_merchant.py merchant.json
```

- 退出码 0 且 `errors` 为空 → 阶段 B 出门。
- 有 `warnings` → 可继续，但必须写进交付的"待确认"。
- 有 `TODO` 统计 → 直接进"阻断上线缺口"，按 `03-payment` > `catalog` > `policies` 排序。
