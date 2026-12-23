# `bridge-alipay` · 支付宝 AI 付发出端与回调中继桥接器

插件核心账本只签发 `prepay_request`、校验回调与记账，不直接把 HTTP 打到支付宝网关。
本扩展以**零依赖纯 Node.js** 补齐发出端与通知中继，复用 `lib/alipay.js` 与 `lib/payments.js`。

## 提供能力

| 接口 | 鉴权 | 作用 |
|---|---|---|
| `GET /healthz` | 公开 | 存活检查 |
| `POST /prepay` | `Authorization: Bearer $DSH_BRIDGE_TOKEN` | 把订单与收银台 POST 到 `https://openapi.alipay.com/gateway.do`（`alipay.trade.order.prepay`），返回 `prepay_id` |
| `POST /query` | `Authorization: Bearer $DSH_BRIDGE_TOKEN` | 主动查单（`alipay.trade.query`），交易进入 `TRADE_SUCCESS` / `TRADE_FINISHED` / `TRADE_CLOSED` 时签名并中继至店头 `/webhook/payments` |
| `POST /notify/alipay` | 支付宝 RSA2 验签 + `app_id`/`seller_id` 核对 | 接收异步通知，验签通过后签名并中继至店头，回纯文本 `success` |

> 支付宝 AI 付官方明确**不支持沙箱**，联调需真实签约环境。未完成签约与小额实测前，不要宣称生产可用。

## 快速启动

```sh
cp extensions/bridge-alipay/.env.example extensions/bridge-alipay/.env
# 填入 ALIPAY_PRIVATE_KEY / ALIPAY_PUBLIC_KEY / DSH_BRIDGE_TOKEN / DSH_WEBHOOK_SECRET
node extensions/bridge-alipay/server.mjs
```

或配合根目录 `deploy/docker-compose.yml` 一键启停：

```sh
docker compose -f deploy/docker-compose.yml --profile alipay up -d
```

## 冒烟测试

```sh
# 1. 预下单（会真实请求支付宝网关）
curl -s http://127.0.0.1:3100/prepay \
  -H "Authorization: Bearer $DSH_BRIDGE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"order":{"order_id":"ord_1","item_id":"sku_1","quantity":1,"unit_price":"0.01"},"checkout":{"checkout_id":"chk_1","order_id":"ord_1","amount":"0.01","currency":"CNY","expires_at":"2026-12-31T23:59:59Z"}}'

# 2. 主动查单并中继入账
curl -s http://127.0.0.1:3100/query \
  -H "Authorization: Bearer $DSH_BRIDGE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"checkout_id":"chk_1","currency":"CNY","relay":true}'
```

## `merchant.json` 轨道配置片段

```jsonc
{
  "rail_id": "alipay",
  "kind": "alipay_aipay",
  "status": "connected",
  "currencies": ["CNY"],
  "checkout_mode": "redirect_url",
  "config": {
    "app_id": "2026000000000001",
    "seller_id": "2088000000000001",
    "private_key_ref": "env://ALIPAY_PRIVATE_KEY",
    "alipay_public_key_ref": "env://ALIPAY_PUBLIC_KEY",
    "notify_url": "https://shop.example.com/notify/alipay"
  }
}
```
