# 商家接入契约（Merchant Endpoint Contract）· 1.0

> **Runtime 无关**。本契约只描述"一家店要公开哪些端点、返回什么形状"，
> 不规定用什么框架、什么语言、什么 Agent Runtime 实现。
>
> DSH 插件（dsh-agent-business）是**参考实现之一**，不是唯一实现。
> OpenClaw、自研 Node.js、Python Agent、其他支持开放协议的运行环境，
> 只要满足本契约，都是合格商家，都能被目录收录、被买家 Agent 交易。

## 0. 为什么要有这份契约

发现层不应该绑定任何 Runtime。把"商家"抽象成一组可验证的 HTTP 端点，
才能让不同技术栈的商家进入同一个网络，也才能让目录在不了解实现细节的前提下完成索引。

判定标准只有一条：**跑一遍合规检查器，端点齐、形状对，就是合格商家。**

```bash
node scripts/verify-merchant.mjs https://shop.example.com
```

## 1. 三级要求

| 级别 | 含义 | 缺失后果 |
|---|---|---|
| **必需（MUST）** | 缺了不能进入目录 | 拒绝收录 |
| **推荐（SHOULD）** | 缺了能收录但不完整 | 降级：只能被搜到店名，无法展示商品 |
| **可选（MAY）** | 有则更好 | 不影响收录 |

## 2. 必需端点

### 2.1 商品目录 `GET /dsh-agent-business-api/cards/catalog.json`

返回 `dsh-product-card/1.0` 卡片数组（或 `{cards: [...]}`）：

```jsonc
{
  "schema": "dsh-product-card/1.0",
  "cards": [
    {
      "schema": "dsh-product-card/1.0",
      "card_id": "<merchant_id>:<item_id>",
      "merchant": { "id": "...", "name": "...", "currency": "CNY" },
      "product": {
        "item_id": "sku-1",
        "name": "商品名",
        "status": "active",
        "price": { "amount": "199.00", "currency": "CNY" },
        "fulfillment_label": "数字下载"
      },
      "actions": {
        "card_html": "https://shop.example.com/cards/sku-1.html",
        "order": "https://shop.example.com/order",
        "storefront": "https://shop.example.com"
      }
    }
  ]
}
```

硬要求：
- 至少 1 张卡片，`schema` 必须是 `dsh-product-card/1.0`；
- 每张卡片必须有 `card_id`、`product.item_id`、`product.name`、`product.price.amount`、`product.price.currency`；
- **价格必须与店头实际成交价一致**——这是最常见的错误来源。

兼容路径：`/cards/catalog.json` 亦可。

### 2.2 店铺页 `GET /dsh-agent-business-api/storefront`

人类买家可访问的 HTML 商品墙。不需要特定设计，能看能点即可。

### 2.3 Agent Card `GET /.well-known/agent-card.json`

A2A 规范形状，最少要有 `name` 与 `url`。推荐同时带 `skills[]` 与 `extensions[]`（见 3.2）。

## 3. 推荐端点

### 3.1 UTP Profile `GET /.well-known/utp`

交易语义声明，字段见 `ut-protocol.com`。缺失不阻断收录，但买家 Agent 无法按原语协商。

### 3.2 目录扩展 `GET /.well-known/agent-card.json` → `extensions[]`

契约标识：`https://github.com/qinjiangban/dsh-agent-business/specs/directory-extension/0.3`

字段见同目录 `directory-extension/0.3.md`。缺失时目录按 `null` / `[]` 处理，不影响收录。

### 3.3 健康检查 `GET /health`（或商家自定义，需在 Agent Card 声明）

返回 200 即可。用于目录判断店头在线状态。

## 4. 可选端点

| 端点 | 用途 |
|---|---|
| `GET /dsh-agent-business-api/cards/<item_id>.html` | 单品购物卡页（下单入口） |
| `POST /webhook/payments/<rail>` | 支付回调（需验签） |
| 交付凭证查询（模板见目录扩展 `dsh_delivery_receipt_endpoint`） | 按单核验交付 |

## 5. 安全边界（商家自持，目录不碰）

| 面 | 谁访问 | 要求 |
|---|---|---|
| 公开面（目录/买家 Agent） | 公网匿名 | 只暴露商品、Agent Card、UTP、下单入口 |
| 商家面（订单/退款/客户） | 仅商家 | 必须鉴权；**不得与公开面同路由暴露** |
| 管理面（密钥/配置/账本） | 仅商家本机 | 默认不监听公网；如需远程，走独立通道 + 强鉴权 |

目录只索引公开面。**任何要求目录提供商家密钥、账本或买家数据的做法都是越界。**

## 6. 合规检查输出

检查器按 P0/P1/P2 给出结论：

- `PASS`：必需端点全通，可收录
- `PARTIAL`：必需端点通但商品卡不合规 / 无 UTP，可收录但标注降级
- `FAIL`：必需端点缺失，拒绝收录

## 7. 参考实现

| 实现 | 状态 | 说明 |
|---|---|---|
| dsh-agent-business（DSH 插件） | ✅ 完整 | 本仓库，`lib/backend.js` 提供全部必需端点 |
| 自研 Node.js | ⬜ 待补 | 端点契约见本文，无需引入插件 |
| Python Agent | ⬜ 待补 | 同上 |
| OpenClaw | ⬜ 待补 | 同上 |

## 8. 版本

- `1.0`：首版，定义三级要求与必需/推荐/可选端点。
- 新增端点向后兼容；提升推荐为必需需升主版本并给迁移期。
