# `bridge-wechat` · 微信支付 v3 Native 桥接器（可选）

零外部依赖，复用 `lib/wechatpay.js` 与 `lib/payments.js`，补齐微信支付 API v3 发出端（Native 下单拿 `code_url`）、主动查单与异步通知验签解密中继。

| 接口 | 鉴权 | 作用 |
|---|---|---|
| `GET /healthz` | 公开 | 存活检查 |
| `POST /prepay` | `Authorization: Bearer $DSH_BRIDGE_TOKEN` | 调 `/v3/pay/transactions/native` 返回 `code_url` |
| `POST /query` | `Authorization: Bearer $DSH_BRIDGE_TOKEN` | 主动查单，终态时签名中继到店头 `/webhook/payments` |
| `POST /notify/wechat` | 微信 `Wechatpay-Signature` RSA-SHA256 + AES-256-GCM 解密 + `mchid`/`appid` 校验 | 中继至店头并回 `{ code: 'SUCCESS', message: '成功' }` |

> 微信支付需真实签约商户号与 APIv3 密钥联调；未完成小额实测前不要宣称生产可用。

## 启动

```sh
cp extensions/bridge-wechat/.env.example extensions/bridge-wechat/.env
node extensions/bridge-wechat/server.mjs
```
