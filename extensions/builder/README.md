# 智能体商家创建器 Agent Merchant Builder

**把一家商户变成机器可发现、可调用、可付款、可履约、可审计的商家——而且说的是公共语言。**

它不是客服 Bot 模板，而是一个元技能：帮你从零造出商家 Agent，并诚实标注它现在到底能做到哪一步。

## 它解决什么问题

传统做法的四个坑：

1. **一上来就写提示词** —— 提示词是产物不是起点，没有事实与接口的提示词只会一本正经地编。
2. **交付一段 prompt 就说"建好了"** —— 没有支付链路、没有幂等、没有测试，等于给商家埋雷。
3. **多平台各维护一套资料** —— 价格、政策、话术互相矛盾，客服口径天天打架。
4. **只做自家接口** —— 接口自洽，但出了自己生态没人认，等于白建。

本技能的做法：**一份 `merchant.json` 单一数据源 → 编译成多个平台适配包 → 出厂测试 → 就绪度评分 → 输出 UTP 六原语声明。**

## 交付物（一家商家 = 一个能力包）

```
merchant.json          单一数据源：商业事实的唯一定义（含 utp 区块）
merchant-dossier.md    人读版商家档案
agent-card.json        机器可读能力卡（给 Agent 客户看的门面）
tools.json             工具契约（权限 / 幂等 / 错误码 / 原语归属）
utp-manifest.json      UTP-M 六原语声明（建议发布到 /.well-known/）
system-prompt.md       由单源编译生成，禁止手改
dist/<platform>/       每个平台一个适配包（自动降级 + 原语裁剪）
test-report.md         出厂测试实测结果
readiness.md           五维就绪度评分 + UTP 对接就绪度
```

## 为什么对齐 UTP

UTP（Universal Trade Protocol）由 1688 联合中国电子技术标准化研究院、蚂蚁集团于 2026 年 7 月发布，把一笔交易拆成**六个不可再分的原语**：寻源、询盘、订购、支付、履约、争议解决。

对齐它解决的是三件具体的事：

1. 商家包的接口语义变成公共语言，外部买方 Agent 不需要专属适配。
2. 确认与授权有行业通用骨架（三层授权凭证链 + WYSIWYS 所见即所签）。
3. 争议与回滚有标准路径（三级递进 + Saga 补偿），敢对外承诺。

> 对齐之前你是"能被自家调用的商家"；对齐之后你是"能被任何合规 Agent 调用的商家"。

**边界**：本技能按公开材料实现六原语口径，对外只能说"已按 UTP 六原语口径实现"，**不能说"已通过 UTP 认证"**——后者需官方提案与认证流程。

## Agent 原生收付款（支付宝 / 微信 / 银联 / 京东）

- **支付宝 AI 付**：Agent Pay（实体商品/生活服务）、Vibe Pay（应用/内容/会员）、Skill Pay、Machine Pay（API/MCP 按次，HTTP 402）、Token Pay（模型订阅）。
- **微信支付 AI 支付**：商户 Skill + SkillHub；AI 专属卡 + x402；笔笔确认或预授权。
- **银联 APOP**：开放协议框架，受邀接入；即时/控件支付已用，委托支付待开放。
- **京东 A2P2**：L0–L5 自主支付协议，Mandate + ARI，生态合作与试点。

`kind` 用通道（`alipay` / `wechatpay` / `unionpay` / `jdpay`），`product` 用具体产品。**接了任何一家都不等于能自动交易**，能否标 `full_transaction` 仍看服务端验签/查询、幂等与退款闭环。详见 `references/10-agent-payments.md`。

## 三个脚本

```bash
# 1. 校验单一数据源（字段、枚举、引用、档位一致性、能力虚报、UTP 六原语与六维参数）
python3 scripts/validate_merchant.py merchant.json

# 2. 编译多平台适配包（按平台能力自动降档 + 原语裁剪 + 生成 utp-manifest）
python3 scripts/compile_packs.py merchant.json --out dist --platforms web,wechat,wecom,api
python3 scripts/compile_packs.py --list-platforms

# 3. 五维就绪度评分 + UTP 对接就绪度 8 项
python3 scripts/score_readiness.py merchant.json --out readiness.md

# 4. 回归测试（改了脚本后跑）
python -m unittest discover -s tests
```

仅依赖 Python 标准库，无需安装第三方包。`python3` 是 macOS/Linux 的写法，Windows 上用 `python`。

## 五模式

| 模式       | 什么时候用                             |
| -------- | --------------------------------- |
| `BUILD`  | 从零建一个商家 Agent（默认）                 |
| `UPDATE` | 改价格、上新、改政策、换话术                    |
| `ADAPT`  | 搬到新渠道（微信 / 企业微信 / Telegram / API） |
| `AUDIT`  | 体检：合规、支付安全、就绪度打分、UTP 对接检查         |
| `TEST`   | 跑出厂测试用例，出通过/失败/未配置                |

## 三档能力分级

| 档位 | 含义 | 可用 UTP 原语 |
|---|---|---|
| **完整交易型** | Agent 可自主报价、建单、收款、核验、履约 | 六原语全覆盖 |
| **跳转结账型** | Agent 推荐并建单，跳外部可信结账页 | 寻源/询盘/订购/支付/履约/争议 |
| **导购客服型** | 只答问题、给购买指引，不得声称能建单或核款 | 仅寻源 + 争议（转人工） |

档位是**事实**，由真实接口决定，不由文案决定。申报高于实际，`validate_merchant.py` 会直接报错。

## Agent 就绪度五维

D1 可发现 / D2 可理解 / D3 可交易 / D4 可履约 / D5 可审计，各 20 分。
另有一组独立的 **UTP 对接就绪度 8 项**，不并入 100 分——因为"用起来顺"和"说的是公共语言"是两件事。

## 触发关键词

智能体商家、商家 Agent、Agent 商店、AI 客服下单、A2A 交易、UTP、通用交易协议、Agent 就绪度、agent-ready、机器可读店面、Web4 商家。

## 目录

```
SKILL.md                    技能主体（五模式 / 六阶段 / 铁律八条 / 三档 / UTP 摘要）
references/                 十一篇深水区规格
  00-thesis.md              为什么现在做：Agent 成为新客户
  01-intake.md              建档字段清单与追问策略（含 UTP 字段）
  02-business-models.md     六类销售形态与流程
  03-payment-settlement.md  结算双轨、状态机、反欺诈、代理支付凭证
  04-platform-matrix.md     平台能力矩阵与降级规则
  05-knowledge-base.md      知识库分区与检索
  06-tool-contracts.md      工具契约、权限、幂等、错误码、原语归属
  07-acceptance.md          出厂测试矩阵（59 条，含 UTP 与 Agent 支付专项）
  08-agent-readiness.md     五维就绪度评分 + UTP 检查口径
  09-utp-alignment.md       UTP 六原语、六维模式、授权链、回滚与争议
  10-agent-payments.md      支付宝/微信/银联/京东：选型、接入形态与话术边界
  11-agent-trust-triplet.md 三张通行证：身份四层、钱包五件事、信誉五维、十条上线闸门
templates/                  九件模板（含 merchant-progress.md）
scripts/                    三个可执行脚本
```

## 边界

- 不替商家决定卖什么、卖给谁。
- 不替商家承诺能力。
- 不替商家承担合规判断（受监管类目只做识别与提示）。
- 不声称通过 UTP 认证。

## 作者

Qin Jiangban（[@jiangban.eth](https://jiangban.eth.limo)）

## 许可

MIT License。完整条款见 `LICENSE.md`。

© 2026 Qin Jiangban。
