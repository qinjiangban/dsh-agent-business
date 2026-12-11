# 08 · Agent 就绪度评分

> 回答一个问题：**你的店，Agent 现在能不能买到？**
> 五维各 20 分，满分 100。分数是诊断工具，不是营销素材。

## 0. 为什么单独做这个

大多数商家做「智能体商家」时只关心"机器人说什么话"。但 Agent 客户看的是另外五件事：
**能不能找到我、能不能读懂我、能不能下成单、能不能收到货、能不能事后追责。**

五维评分把"感觉差不多了"变成"还差 23 分，缺口在这三条"。

## 1. 五维定义

| 维度 | 问的问题 | 满分 |
|---|---|---|
| **D1 可发现** Discoverability | Agent 找得到我吗？ | 20 |
| **D2 可理解** Machine-Readability | 我的信息能被机器无歧义解析吗？ | 20 |
| **D3 可交易** Transactability | 能下成单吗？钱怎么收？ | 20 |
| **D4 可履约** Fulfillability | 下单后能否自动交付？ | 20 |
| **D5 可审计** Auditability | 出问题能不能追到人和授权？ | 20 |

## 2. 评分细则

### D1 可发现（20）

| 检查 | 分 |
|---|---|
| `merchant.intro` ≥ 40 字 | 4 |
| `merchant.website` 非空 | 3 |
| `platforms` 含 `api`（对 Agent 开门） | 5 |
| `catalog` 非空且每项有 `description` | 4 |
| 能生成 `agent-card.json`（id + capabilities 齐备） | 4 |

### D2 可理解（20）

| 检查 | 分 |
|---|---|
| 每个 SKU 都有 `type` / `price.currency` / `fulfillment` | 5 |
| `fulfillment` 与 `type` 匹配（见下表） | 3 |
| `currency` + `timezone` + `languages` 三项显式 | 4 |
| `faq` ≥ 3 条 | 4 |
| `policies` ≥ 2 条 | 4 |

类型-履约匹配表：

| type | 合法 fulfillment |
|---|---|
| `physical` | `shipping` |
| `digital` | `download` / `account_activation` |
| `subscription` | `shipping` / `account_activation` / `manual_service` |
| `service` | `manual_service` |
| `appointment` | `booking` |
| `custom` | `manual_service` |

### D3 可交易（20）

| 检查 | 分 |
|---|---|
| `tools` 含 `create_order` | 4 |
| `tools` 含 `create_checkout` | 4 |
| `tools` 含 `get_payment_status` | 3 |
| 存在 `quote_required` 项时含 `calculate_quote` | 3 |
| `limits` 三个阈值齐备 | 3 |
| `payments.idempotency_key_field` 非空 | 3 |

### D4 可履约（20）

| 检查 | 分 |
|---|---|
| 履约自动化率：全项非 `manual_service` = 5；部分 = 3；全人工 = 1 | 5 |
| `availability.source = realtime_tool` 的比例（全 = 4；部分 = 2） | 4 |
| `support.handoff_rules` 非空 | 4 |
| 每个 SKU 的 `terms_ref` 都能在 `policies` 里找到 | 4 |
| `support.hours` 非空 | 3 |

### D5 可审计（20）

| 检查 | 分 |
|---|---|
| `audit.order_log` | 5 |
| `audit.payment_log` | 5 |
| `audit.actor_id_in_log`（能区分哪个 Agent、持什么授权） | 4 |
| `audit.retention_days` ≥ 180 | 3 |
| `policies` 中有争议/投诉处理条目 | 3 |

## 3. 分档

| 总分 | 就绪档位 | 含义 |
|---|---|---|
| ≥ 80 | `full_transaction` | 可支撑 Agent 自主交易 |
| 60–79 | `checkout_redirect` | 可建单，结账跳转，核销靠商家系统 |
| 40–59 | `guided_sales` | 只能导购，不能承诺成交 |
| < 40 | `human_only` | 尚未准备好服务 Agent 客户 |

**最终档位 = min(就绪档位, 商家申报档位, 平台上限)。**

三者不一致时，报告里要同时写三个数并说明差在哪：
- 就绪档位 80 → 商家只申报了 `guided_sales`（保守，可接受）
- 就绪档位 55 → 商家申报 `full_transaction`（**虚报，必须纠正**）

## 4. 缺口排序规则

分数出来后，缺口按"升一档的性价比"排序：

1. **阻断项**：支付未核验、无幂等、无身份核验 → 先修，修完才谈分数
2. **升档项**：直接决定能否进下一档的检查（通常集中在 D3）
3. **体验项**：D1、D2 里的字数、条数类问题（改起来快，优先做）

一句话总结必须给出：**"再补 X、Y、Z 三件事，就能从 A 档升到 B 档。"**

## 5. 输出格式

用 `templates/readiness-scorecard.md`。必含：

```
总分 68 / 100  →  跳转结账型

D1 可发现     16/20   ████████████████░░░░
D2 可理解     15/20   ███████████████░░░░░
D3 可交易     14/20   ██████████████░░░░░░
D4 可履约     12/20   ████████████░░░░░░░░
D5 可审计     11/20   ███████████░░░░░░░░░

缺口 Top3
1. 无 verify_payment_event → 无法核验回调（阻断升档）
2. audit.actor_id_in_log = false → A2A 无法定责
3. FAQ 仅 1 条 → Agent 无法自助解决常见问题
```

## 6. 使用纪律

- 分数不能用于对外宣传（"我们的 Agent 就绪度 92 分"属于无标准依据的自我认证）。
- 每次 `UPDATE` 后重跑，记录分数变化。
- 分数下降不一定是退步，可能是新增了 `TODO` 字段暴露了真实缺口——那是好事。

## 7. 与 UTP 对接就绪度的关系

五维 100 分回答的是"**你的店 Agent 用起来顺不顺**"。
UTP 8 项回答的是另一个问题："**你的店说的是不是公共语言**。"

两者**不合并计分**，原因很实际：一个商家可以五维 90 分却完全没有 UTP 对齐（自家接口很顺，但出了生态没人认）；也可以 UTP 六原语齐备却五维只有 50 分（语义对上了，但商品信息还是很糊）。混在一个分数里会掩盖真正的短板。

UTP 8 项（由 `score_readiness.py` 单独输出）：

| # | 检查 |
|---|---|
| 1 | 六原语全覆盖 |
| 2 | 六维交易模式齐备 |
| 3 | 三层授权凭证链完整 |
| 4 | 人机协同档位已设定 |
| 5 | 回滚 Saga 与补偿动作已定义 |
| 6 | 争议一级自动补偿已启用 |
| 7 | 对外可访问（platforms 含 api） |
| 8 | 未自行声明通过认证 |

报告里并列呈现，商业结论分开说：

> 五维 87 分（能服务 Agent 客户），UTP 4/8（还不能接外部买方 Agent），卡在支付授权凭证链与 api 入口。
