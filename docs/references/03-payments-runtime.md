# 03 · 收付款运行时：四家选型、回调验签、状态机、对账退款

> 云端营业的钱链路。与 `extensions/builder` 的 `10-agent-payments.md` / `03-payment-settlement.md` 同口径；
> 本文件聚焦**运行时**：收到钱怎么认、认了怎么记账、错了怎么退。
> 费率、准入、接口会调整，落地前以四家官方最新文本与合同为准。

## 1. 四家不是同一层的东西

| 方案 | 是什么 | 商家能不能直接接 | 公开状态（2026-11 核对） |
|---|---|---|---|
| **支付宝 AI 付** | 产品化收单：Agent Pay / Vibe Pay / Skill Pay / Machine Pay / Token Pay | 能，官方文档给出接口与时序 | 有生产验证与公开接入文档 |
| **微信支付 AI 支付** | 商户 Skill + SkillHub 分发；AI 专属卡 + x402 下单 | 能，但需企业主体、SkillHub 入驻与 Skill 开发 | 官方接入文档公开 |
| **银联 APOP** | 智能体支付开放协议框架（身份 / 意图 / 用户 / 授权） | 受邀合作伙伴 | 2026-04 发布、生产验证；委托支付"敬请期待" |
| **京东 A2P2** | 智能体自主支付协议（L0–L5、Mandate、ARI、存证链） | 生态合作与试点为主 | 2026-06 发布、试点场景 |

一句话：**支付宝和微信是"今天能接的收单产品"，银联和京东更偏"协议与生态"**。别把"发布了一个协议"说成"商家今天就能接入"。

## 支付宝 AI 付（商家侧）

官方流程分两段，**插件只做商家段**：

```
商家服务端  --alipay.trade.order.prepay-->  支付宝  --> prepay_id
智能体平台  --alipay.trade.agent.pay----->  加签     --> orderStr --> 唤起支付宝
支付宝      --异步通知 notify_url-------->  商家服务端（验签后调 verify_payment_event）
```

`rail.config` 需要四项，缺一项就只返回 `blocked` 说明，不会生成支付请求：

```jsonc
{
  "rail_id": "alipay",
  "kind": "alipay_aipay",
  "status": "connected",
  "callback_verified": true,
  "config": {
    "app_id": "2021...",
    "private_key_ref": "env://ALIPAY_APP_PRIVATE_KEY",
    "alipay_public_key_ref": "env://ALIPAY_PUBLIC_KEY",
    "notify_url": "https://你的域名/webhook/payments",
    "seller_id": "2088..."            // 可选
  }
}
```

- 密钥只接受 `env://`，写成明文会被校验器报错；
- `create_checkout` 会生成**已签名的 prepay 请求**（`kind_payload.prepay_request`）及可直接跳转的**支付宝网页支付链接** `kind_payload.payment_link`（`buildPagePayUrl`，`alipay.trade.page.pay`）；可选配置 `return_url`、`bridge_url` 与 `bridge_token_ref`（配置 `bridge_url` 时购物卡下单自动调 `/prepay`）；
- 异步通知先由 `lib/alipay.js` 的 `verifyNotify()` 用支付宝公钥做 RSA2 验签，再 `notifyToEvent()` 归一化成内部事件，最后调 `verify_payment_event` 入账；
- 主动查单用 `queryTrade()`（后台订单列表提供「查单同步」按钮），只作为兜底，不作为最终到账依据；
- **原路退款**：`lib/alipay.js` 已实现 `buildRefundRequest` / `requestRefund`（`alipay.trade.refund`）与 `queryRefund`（`alipay.trade.fastpay.refund.query`），并在 `extensions/bridge-alipay` 暴露 `POST /refund` 与 `POST /refund/query`。按官方契约，`code=10000` 仅代表受理成功，**只有 `fund_change=Y` 或查单 `refund_status=REFUND_SUCCESS`** 才判定退款结清并将账本标记 `refunded`；重试同一笔退款必须复用同一个 `out_request_no`（插件固定为 `refund_id`）；
- **同步回跳结果页与关单**：
  - 内置 `GET /dsh-agent-business-api/payments/alipay/return` 作为默认 `return_url`（可在 `rail.config.return_url` 自定义，或设为 `false` / `"none"` 显式关闭）；页面仅做中性提示，绝不以回跳参数作为付款成功依据；
  - 已实现 `alipay.trade.close`（`buildCloseTradeRequest` / `closeTrade`、桥接器 `POST /close`、管理面 `POST /orders/:id/close-payment` 与后台「关单」按钮），用于关闭未付款交易并可选释放库存；
- **官方口径修正（核对自 `aipay.alipay.com`）**：
  - `alipay.trade.page.pay`（`product_code: FAST_INSTANT_TRADE_PAY`）是 AI 网页应用收款唯一默认下单接口，**同时覆盖 PC 与手机 H5 浏览器**，不需要切用 `alipay.trade.wap.pay`；
  - Vibe Pay / Machine Pay / Token Pay 可在 `rail.config.sandbox: true` 时切到开放平台沙箱网关（`https://openapi-sandbox.dl.alipaydev.com/gateway.do`）做基础接口联调，但**沙箱通过不代表具备正式上线条件**；Agent Pay（`alipay.trade.order.prepay`）仍需签约环境实测，`agent.pay` 加签属于智能体平台职责。

## 微信支付 API v3 Native（可选轨道，`wechat_aipay`）

- 零依赖适配器：`lib/wechatpay.js`（`buildAuthorization`、`buildNativePayRequest` 整数分金额、`requestNativePay`、`queryOrder`、`verifyNotifySignature` RSA-SHA256、`decryptResource` AEAD_AES_256_GCM、`notifyToEvent`、**`buildRefundRequest` / `requestRefund` / `queryRefund`**）；
- 可选桥接器：`extensions/bridge-wechat/`（`POST /prepay`、`POST /query`、`POST /refund`、`POST /refund/query`、`POST /notify/wechat`，配 `.env.example` 与 `README.md`）；
- `POST /webhook/payments` 已支持微信支付 v3 JSON 直连回调：验证 `Wechatpay-Signature`、AES-256-GCM 解密 `resource`、核对 `mchid`/`appid` 后幂等入账；
- 必填 `env://` 引用：`private_key_ref`（商户私钥 PEM）、`apiv3_key_ref`（32 字节 APIv3 密钥）、`platform_cert_ref`（平台证书/公钥 PEM）；明文一律被校验器拒绝；
- 后台「配置 → 收款」中微信支付表单默认折叠（作为支付宝 AI 付之外的可选轨道）；
- **微信支付无公开沙箱**，真实收款须商户签约开通 Native 支付并使用小额真实订单实测回调验签与解密。

### 商家接入（后台向导）

商家不需要手写 JSON：应用右侧栏 →「商家后台」→「接入」页按四步走（店铺档案 → 商品 → 收款 → 公网地址）。

1. **开通支付宝 AI 付**：打开 <https://aipay.alipay.com/>，按买家场景签约——
   - 人类买家在店铺网页付款：开通「AI 网页应用收款」（Vibe Pay 基础收款），销售码 `I1080300001000041203`，需提交首页 / 商品页 / 支付页 3 张网站截图；
   - Agent 在对话里代买：开通「智能体代理支付」（Agent Pay），`agent_id` 需找支付宝 BD 完成 KYA 后下发，`alipay.trade.agent.pay` 加签由智能体平台负责。
2. **配置密钥**：在启动 dsh 前设置环境变量（只放变量，不写进档案）：

   ```sh
   ALIPAY_APP_PRIVATE_KEY=<应用私钥 PEM>
   ALIPAY_PUBLIC_KEY=<支付宝公钥 PEM>
   DSH_WEBHOOK_SECRET=<支付回调 HMAC 密钥，可省略由插件生成>
   ```

3. **保存轨道**：在「接入」页填写 app_id、两个密钥变量名、notify_url（建议 `https://你的域名/webhook/payments`）并保存；插件校验整份档案后写入 `payments.rails` 并热重载。
4. **登记回调并联调**：把 notify_url 填到支付宝开放平台的应用配置；用一笔小额真实订单走通「下单 → 支付宝付款 → 回调验签 → 订单已支付」。支付宝 AI 付不支持沙箱，联调就是真实小额交易。

校验器要求 `private_key_ref` / `alipay_public_key_ref` 必须是 `env://` 引用；面板会自动补前缀，明文密钥一律拒绝。

## 2. 选型：先问四句，再落表

1. 用户主要在哪个生态：支付宝 / 微信 / 银联 / 京东 / 自有 App / 纯 API？
2. 卖的是实体商品、应用内容、API/MCP、Skill，还是订阅？
3. 主体与商户号：企业 / 个体 / 个人，哪些已签约，哪几个能收款？
4. 现在能到哪一步：只能导购、能给支付链接，还是能服务端验签/查询？

| 商家形态 | 首选 | 备选 |
|---|---|---|
| 实体商品/生活服务，用户在 Agent 对话里确认 | 支付宝 Agent Pay | 微信支付 AI 支付（微信生态） |
| 应用/内容/会员/额度包 | 支付宝 Vibe Pay | 微信 AI 支付（小程序/公众号内） |
| API / MCP 按次调用 | 支付宝 Machine Pay（A402） | 京东 ClawTip（试点） |
| Skill 收费 | 支付宝 Skill Pay | 微信 SkillHub + SkillPay |
| 模型/Token/席位订阅 | 支付宝 Token Pay | — |
| 跨境/境外卡 | 银联 APOP 跨境代理支付（受邀） | 轨道 B 稳定币（需合法接入） |

选型顺序：**用户在哪 → 谁有可核验的服务端接口 → 接入门槛**。三条缺一条，就不要承诺"能自动收款"。

## 3. 运行时状态机

支付状态只允许以下流转，非法流转一律打异常日志并转人工：

```
draft → pending_confirmation → pending_payment
pending_payment → payment_processing → paid ──→ fulfilling → completed
pending_payment → payment_failed（可重试回 pending_payment）
pending_payment → cancelled（超时或客户取消）
paid / fulfilling → refund_requested → refunded
任意非终态 → disputed（争议横切，转人工）
```

对外口径（对人与对 Agent 一致）：

- 回调收到、验签通过但**未到账** → "处理中"。
- 只有 `paid`（服务端核验通过）才能说"付款成功"。
- 退款申请已提交 ≠ 退款已到账。
- 支付状态不明时**先查原会话**，不要让客户重复付款。

## 4. 回调验签与三比对（运行时硬要求）

`verify_payment_event` 只做服务端核验：

1. 验签：按服务商的签名算法验证回调来源。
2. 三比对：**订单号、金额、收款方**（商户号/应用 ID）与本地订单逐项一致。
3. 防重放：时间戳窗口 + nonce。
4. 幂等：同一交易号重复回调返回同一结果，不重复记账、不重复履约。

四条缺一，就只是"收到了一个通知"，不是"收到了钱"。客户端返回、支付成功页、客户截图、未验证的交易哈希，一律不算核验。

### 4.1 各方案的运行时差异

| 方案 | `create_checkout` 落地 | `verify_payment_event` 落地 |
|---|---|---|
| 支付宝 Agent Pay（移动） | `alipay.trade.order.prepay` 拿 prepayId → 交给平台 `agent.pay`（商家不自己加签） | 平台回传 + `alipay.trade.query`；异步通知收件方是平台，须约定回传 |
| 支付宝 Agent Pay（PC） | `alipay.trade.page.pay` → pageRedirectionData → 支付信号 | 异步通知验签 + 查单 |
| 支付宝 Machine Pay | 返回 HTTP 402 + 价格/资源/收款方 | `/verify` 验签（凭证绑定资源+金额，不可重放）→ `/settle` |
| 微信支付 AI 支付 | 传统 Native/JSAPI 下单拿预支付标识 → x402 下单登记 → 支付凭据 | 原支付结果通知验签 + 三比对 |
| 银联 APOP | 意图注册 → 即时/控件支付 | 校验意图标识、授权范围与交易要素；**委托支付未开放，不得声称自动扣款** |
| 京东 A2P2 | Mandate 绑定订单（金额/品类/收款方/有效期） | 校验 Mandate + ARI + 执行令牌 + 存证记录 |

### 4.2 微信宿主判断口径

智能体宿主是否支持微信 AI 支付，靠可用工具名是否含 `weixinpay_` 判断；大模型可能误判，**无法确认时按不支持处理**。微信的 x402 ≠ Coinbase 的 x402：前者人民币、微信支付、AI 专属卡；后者稳定币、链上结算。别混着讲。

## 5. 对账与退款（SETTLE 模式）

- **T+1 对账**：支付服务商账单 vs 本地支付日志逐笔比对；差异单转人工。
- **退款**：`request_refund`（申请）与 `issue_refund`（执行）分开；执行需过审批线（`refund_requires_approval_above`）。
- **退款口径**：能查"申请中 / 已退款"；费率退回以账单为准；12 个月内原路退回是多数服务商的口径，以合同为准。
- **数字商品退款**：退款前先判断交付状态——已交付的可撤销授权（`revoke_on_refund`）才退，不可撤销的走商家人工裁定。

## 6. 档位判定（四家通用）

- 有建单 + 支付 + **服务端验签/查询** + 幂等 + 退款闭环 → 才可标 `full_transaction`。
- 只有支付链接、控件、支付页，或只能拿到"支付成功页" → `checkout_redirect`。
- 无写接口、只能导购 → `guided_sales`。
- **协议发布、沙箱通过、白名单验证都不等于生产可用**；必须在真实环境跑通支付、订单、身份三条链路。

## 7. 不能说的话

1. 不把"接入某协议 / 参加发布"说成"通过认证 / 官方合作"。
2. 不把"试点 / 白名单 / 受邀"说成"全量开放"。
3. 不承诺费率、结算周期长期不变。
4. 不把支付成功页或客户端返回当核验结果。
5. 不混淆微信 x402 与 Coinbase x402。
6. 不把银联"委托支付"说成已开放。
7. 不替用户完成授权，不代持、代转资金。

## 8. 官方入口

- 支付宝：<https://aipay.alipay.com/> ｜ 文档 <https://aipay.alipay.com/docs/overview.html>
- 微信支付：<https://pay.weixin.qq.com/doc/v3/merchant/4035576711>
- 银联：APOP 专题 <https://open.unionpay.com/tjweb/topic/detail/34>
- 京东：A2P2 发布报道 <https://kfqgw.beijing.gov.cn/ywdt/gdcyfzgd/zncx/202606/t20260626_4726178.html>

**链接安全**：只从官方域名进入；不要用搜索结果的广告位、陌生私信或"代办"链接。办理前自行核对域名、ICP 备案主体与页面信息。四家都不会通过私信索要验证码、支付密码或密钥，也不会要求远程控制设备。

**办理分工**：注册、实名、签约、开通、提交审核都在官方平台完成；本插件只给入口、材料清单与回传字段，不复述后台按钮路径。把提交时间、预计时长、回来要告诉什么写进 `merchant-progress.md`。
