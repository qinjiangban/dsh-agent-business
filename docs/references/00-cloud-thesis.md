# 00 · 为什么是「云 Agent 商家」：运行时与打包的分工

> 造店内核在 `extensions/builder`，本插件负责开店营业。造店一次，营业长期。
> 这两件事的口径必须一致，才能让"店"经得起营业。

## 1. 两个阶段，两类工作

| | extensions/builder（造店，本仓库内） | dsh-agent-business（开店营业，本插件） |
|---|---|---|
| 目标 | 把商户挤成可编译的 `merchant.json` + 多平台能力包 | 把同一份 `merchant.json` 在 dsh 云端跑起来 |
| 交付 | 能力包 + 出厂评分 | dist/ 云端产物 + 部署 + 持续营业 |
| 客户 | 商家（人） | 外部用户（人）+ 外部 Agent（A2A / UTP / 目录） |
| 时间尺度 | 一次性项目 | 7×24 持续运行 |
| 失败代价 | 交付不完整，可返工 | 收错款、发错货、争议无法定责 |

一句话分工：**造店解决"能不能被买到"，开店解决"每天被买到时怎么不出错"。**

## 2. 云 Agent 商家的四个能力面

云端营业的 Agent 同时面对四个面，任何一面缺了都会漏单或出错：

| 面 | 对象 | 关键能力 |
|---|---|---|
| 接待面 | 外部用户 | 对话服务、推荐、报价、下单确认（WYSIWYS） |
| 交易面 | 支付服务商 | 建单、支付会话、回调验签、查单、退款 |
| 交付面 | 履约系统 | 数字交付、物流、订阅权益、档期锁定 |
| 开放面 | 外部 Agent / 平台 | agent-card、UTP Profile、GB/Z 185 描述与工具清单、身份核验 |

四个面共享同一份 `merchant.json`：接待面说出的每个价格，与交易面收的每笔钱、交付面发的每个货，必须来自同一数据源。

## 3. 营业模型

- **7×24 值班**：Agent 在云端常驻，接待、建单、核款、交付全部自动；超阈值与争议走人机接力。
- **人机接力**：`support.handoff_rules` 是档案里的转人工条件（进系统提示词，约束 Agent 的措辞与停手点）；真正由账本强制的停手点是**限额、审批闸门与"先验付后交付"**——外部 Agent 无法绕过。
- **状态即事实**：业务状态（`draft / created / paid / completed / cancelled / refunded / expired`）与 UTP 状态视图（`SOURCING / PURCHASING / PAYING / FULFILLING / SETTLED / DISPUTED`，带 `state_version`）是唯一对外口径，Agent 与外部 Agent 客户端看到的是同一份。
- **证据先行**：每次交付、每笔核款都有凭证留痕；争议自动生成证据包（规范化条目 + `bundle_hash` + HMAC 签名）；信誉从 0 开始，靠记录累积，不靠自封。

## 4. 与 dsh 云的关系

本插件假设的部署形态：**dsh 云端运行**。商家把 `merchant.json` 与 dist/ 产物挂到云端，Agent 由云端进程驱动，公网暴露：

- 对话入口（用户侧，商家 Agent 自己）
- `/.well-known/agent-card.json`（发现）、`/.well-known/utp`（交易语义声明）、`/.well-known/agent-description.json`（国标描述投影）
- `POST /webhook/payments`（支付回调，支付宝异步通知或桥接器转发）
- `GET /dsh-agent-business-api/cards/catalog.json` 与 `POST /dsh-agent-business-api/cards/<id>/order`（买家侧商品卡与下单）
- `dist/tools.json`（185.7 工具清单导出，供外部 Agent 了解能调用什么；程序化调用走 REST / 商品卡，本插件不另起对外 MCP 服务）

部署细节与安全要求见 `02-cloud-deploy.md`。若商家部署在自建服务器或其他平台，字段口径不变，只改 `dsh.agent.public_base_url` 与端点清单。

## 5. 四条边界

1. **不替代支付机构**。Agent 只发支付指令，资金在持牌账户；任何"先收再分"的结构先过二清判断。
2. **不替代商家决策**。卖什么、定什么价、给不给折扣，商家说了算；Agent 执行授权范围内的动作。
3. **不替代合规判断**。受监管类目只做识别与提示，不替商家下结论。
4. **不虚报营业状态**。"营业中"不自动等于"能收款"；档位由真实接口与真实测试决定。
