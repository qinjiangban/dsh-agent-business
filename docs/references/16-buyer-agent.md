# 16 · 买家怎么买：零配置 Agent 的完整交易路径

> 买家不装插件、不配密钥、不读文档。他只有一个能上网的 Agent 和一句话：「帮我买杯咖啡豆」。
> 这份文档说明那个 Agent 要走的每一步，以及现在哪些环节真的通了。

## 0. 先说结论：走的不是 A2A 协议，是 HTTP + 商品卡

严格意义的 A2A（JSON-RPC `message/send`、任务生命周期、流式）**本插件没有实现服务端**。
A2A 面只承担两件事：**发现**（Agent Card）和**身份声明**（UTP Profile）。

真正的交易走 HTTP：

```
GET  商家 /cards/catalog.json     → 全部商品 + 每张卡的下单令牌 + 交易指引
POST 商家 /cards/{item_id}/order  → 建单 + 收银台 + 支付链接
```

好处是任何能发 HTTP 的 Agent 都能用，不需要实现 A2A 客户端。坏处是没有协议级的任务协商与代付授权——见第 5 节。

## 1. 三条发现路径

### 路径 A：目录 MCP（一次配置，之后全靠自然语言）

买家在豆包 / WorkBuddy 里加一个自定义连接器，指向某个发现目录的 MCP 端点：

```
https://<目录地址>/api/mcp        # 例：https://ai.coolha.com/api/mcp
```

之后说「帮我找咖啡豆」，Agent 调 `search_merchants`，拿到商家列表和商品卡快照。
**注意：目录给的是快照，可能过期；下单前必须回商家取实时目录**（第 3 步）。

### 路径 B：直接给一个店铺地址

用户说「去 shop.example.com 看看有什么」，Agent：

```
GET https://shop.example.com/.well-known/agent-card.json
```

读 `extensions[0].dsh_catalog_url`，拿到实时目录地址。这条路径完全不需要市场。

### 路径 C：Agent 通用搜索

商家的 `/.well-known/agent-card.json` 是公开的。Agent 用搜索或直接探测 well-known 也能找到。
这条路不稳定（取决于搜索引擎是否收录），但不需要任何前置配置。

## 2. 读 Agent Card 拿到什么

```jsonc
{
  "name": "云栖咖啡",
  "description": "广州小批量烘焙，下单后 48 小时内烘",
  "url": "https://shop.example.com",
  "skills": [ /* 每个商品一个 skill：名字、描述、标签 */ ],
  "extensions": [{
    "uri": "https://github.com/qinjiangban/dsh-agent-business/specs/directory-extension/0.3",
    "dsh_catalog_url": "https://shop.example.com/dsh-agent-business-api/cards/catalog.json",
    "dsh_storefront_url": "https://shop.example.com/dsh-agent-business-api/storefront",
    "dsh_identity_code": null,
    "dsh_attestations": []
  }]
}
```

`skills` 里是**快照**（商家上次同步时的商品），用于「这家卖什么」的粗筛。
真正下单要用 `dsh_catalog_url`。

## 3. 一次 GET 拿到全部（含下单令牌）

```sh
curl https://shop.example.com/dsh-agent-business-api/cards/catalog.json
```

```jsonc
{
  "ok": true,
  "schema": "dsh-product-card/1.0",
  "count": 2,
  "cards": [{
    "card_id": "yunqi-coffee:sku-1",
    "merchant": { "name": "云栖咖啡", "currency": "CNY", "support": "微信 kf-01" },
    "product": {
      "item_id": "sku-1",
      "name": "耶加雪菲 200g",
      "price": { "amount": "98.00", "currency": "CNY" },
      "stock": 20,                    // 可售量（已扣除被订单占用的）
      "fulfillment_label": "物流发货",
      "terms": { "summary": "未发货可全额退…" }
    },
    "actions": {
      "card_html": "…/cards/sku-1.html",   // 人类可点的卡页
      "order": "…/cards/sku-1/order"        // 下单端点
    },
    "order_token": "1797158937.W_8bS87…"   // 下单凭证，2 小时有效
  }],
  "order_request": { /* 机器可读的下单说明：method / body / returns / payment / rules */ }
}
```

这一步**不需要任何鉴权**。`order_token` 绑定商品、2 小时过期——它防的是跨商品刷单，不是防买家。

## 4. 下单：一条 POST

```sh
curl -X POST https://shop.example.com/dsh-agent-business-api/cards/sku-1/order \
  -H 'content-type: application/json' \
  -d '{
    "card_token": "1797158937.W_8bS87…",
    "quantity": 2,
    "contact": "buyer@example.com",
    "client_order_id": "my-agent-20261213-001"
  }'
```

```jsonc
{
  "ok": true,
  "duplicate": false,
  "order": { "order_id": "ord_8bc8…", "total": "196.00", "currency": "CNY", "status": "created" },
  "checkout": {
    "checkout_id": "chk_2abd…",
    "kind": "dry_run",
    "payload": { "kind_payload": { "payment_link": "https://…" } }
  },
  "order_status": {
    "url": "/dsh-agent-business-api/cards/orders/ord_8bc8…",
    "token": "1797158937.xxx",
    "note": "GET 该地址并带上 token 查询订单与履约状态；只对本单生效，7 天有效"
  }
}
```

要点：

- `client_order_id` 是幂等键。**重试必须沿用同一个**，否则会重复建单。
- `quantity` 超过可售量返回 `OUT_OF_STOCK`，`details.available` 告诉你还剩几件。
- `order_token` 过期返回 `CARD_TOKEN_INVALID`，重新 GET 一次目录即可。
- 价格只认 `product.price.amount`，不要自己算或打折。
- `order_status` 是买家的自查凭据，**存下来**——用户后面问「我的单怎么样了」就靠它。

### 自查订单状态

```sh
curl "https://shop.example.com/dsh-agent-business-api/cards/orders/ord_8bc8…?token=1797158937.xxx"
```

```jsonc
{
  "ok": true,
  "order": { "order_id": "ord_8bc8…", "status": "paid", "state": "PAYING", "total": "196.00", "quantity": 2 },
  "payment": { "checkout_id": "chk_2abd…", "status": "paid", "paid_at": "2026-12-13T08:58:59Z" },
  "delivery": { "mode": "shipment", "status": "pending", "carrier": null, "tracking_no": null }
}
```

只读摘要，**不含买家联系方式与内部字段**；令牌只对单笔订单生效，拿 A 单的令牌查 B 单会 403。

## 5. 付款：人类手动 vs Agent 代付

### 人类手动付款（现在就能用）

响应里 `checkout.payload.kind_payload.payment_link` 就是支付入口。
Agent 把这个链接（或二维码）给用户，用户点开付款。付款完成后商家侧回调自动入账。

### Agent 代付（部分支持，取决于平台）

代付需要**授权凭证**，不是 Agent 自己说「我付」。

| 环节 | 谁负责 | 现状 |
|---|---|---|
| 用户在平台侧授权额度 | 智能体平台（如支付宝 AI 付的 agent.pay） | 平台能力 |
| 平台签发授权凭证（Mandate Chain） | 平台 | 插件能验：`create_checkout` 接受 `mandate_chain`，验签后建收银台 |
| 商户验签并建单 | 本插件 | ✅ 已实现（SD-JWT + ES256 + `checkout_hash` 绑定） |
| 真实扣款 | 支付轨道 / 平台 | 插件只核验回调，不碰资金 |

**限制**：`merchant.utp.mandate_keys` 需要配置验签公钥，且当前文档未写清它是买方公钥还是商家公钥。
在这一点明确之前，代付只在买卖双方共用同一密钥对的联调环境里跑得通。

## 6. 完整时序（买家视角）

```
用户：「帮我买云栖咖啡的耶加雪菲，2 包」

Agent → GET  /cards/catalog.json          拿到 2 张卡 + 令牌 + 指引
Agent → 展示：名称、98 元、物流发货、库存 20、卡页链接
用户：「就这个，下单」

Agent → POST /cards/sku-1/order            带 card_token + quantity=2
      ← 200 { order: 196.00, checkout: { payment_link }, order_status: { url, token } }
Agent → 把 payment_link 发给用户

用户 → 点开付款
商家 → 收到回调 → 验签入账 → 订单转 paid → 触发交付

用户：「我的单怎么样了？」
Agent → GET /cards/orders/{id}?token=…     ← 200 { status: paid, delivery: pending }
Agent → 「已付款，商家待发货，顺丰单号出来后会更新」
```

## 7. 现在不通的部分（别对外宣称通了）

| 缺什么 | 后果 |
|---|---|
| A2A 任务端点（`message/send`） | 别的 Agent 不能用标准 A2A 协议跟你对话，只能走 HTTP |
| 卡片渲染协议（MCP Apps / 富卡片） | Agent 客户端只能把 JSON 组织成文字，或给一个 HTML 链接；真正的卡片组件由客户端决定 |
| `/utp/{primitive}/{action}` REST 投影 | 按 UTP 协议直调会 404，只能调 `/dsh-agent-business-api` |
| 代付公钥语义 | 跨密钥对的 Mandate 链跑不通，代付限于平台内闭环 |
| 退款/售后入口 | 买家发起退款没有公开端点，目前只能转人工 |

## 8. 给商家的一句话

想让买家 Agent 顺利买到东西，你只需要：

1. 店头公网可达（HTTPS）
2. `merchant.json` 里 `dsh.agent.public_base_url` 填对
3. 支付轨道要么是 `dry_run`（联调），要么配好真实轨道

其余（目录、令牌、指引、well-known）插件自动提供。
