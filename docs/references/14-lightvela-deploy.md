# 14 · 部署到 lightvela 云端 dsh

> 目标：商家在 lightvela.com 的云端 dsh 工作区装上本插件，配好 merchant.json 与公网入口，
> 成为 24 小时在线的智能体商家。本文只列"必须做的事"和"验证命令"，不展开原理。

## 1. 装插件

在 lightvela 工作区的「插件」里安装 `dsh-agent-business`（或在插件广场搜索）。

插件只依赖两个宿主能力：`ctx.tools.register`（工具面）与 `webServer`（HTTP 面）。
`webServer` 缺失时插件仍会加载，只是没有对外端点——日志里会出现
`webServer 服务不可用，商家后台 API 未注册`。云端 dsh 正常应提供该服务。

右侧栏「商家后台」面板是否显示取决于客户端；不显示不影响工具与 API。

## 2. 放 merchant.json

插件按以下顺序找档案：

1. 环境变量 `DSH_MERCHANT_FILE` 指向的路径；
2. 工作目录下的 `merchant.json`；
3. 数据目录下的 `merchant.json`。

云端建议用环境变量显式指定，并把文件放在**持久化目录**（容器重启不丢）。

最小可运行档案（字段全量见 `docs/references/01-merchant-state.md`）：

```jsonc
{
  "schema": "dsh-merchant/1.0",
  "merchant": { "id": "your-shop", "name": "你的店", "currency": "CNY" },
  "catalog": [
    {
      "item_id": "sku-1",
      "name": "商品名",
      "price": { "amount": "99.00", "currency": "CNY" },
      "fulfillment": "download",
      "type": "digital"
    }
  ],
  "payments": { "rails": [] },
  "capabilities": { "tier": "checkout_redirect", "tools": ["create_order", "create_checkout", "get_order"] },
  "utp": {
    "enabled": true,
    "transaction_mode": {
      "pricing_mode": "fixed",
      "decision": "direct",
      "payment_structure": "immediate",
      "fulfillment_structure": "direct",
      "relationship_mode": "one_off",
      "compliance_level": "none"
    }
  },
  "dsh": {
    "agent": {
      "agent_id": "merchant-your-shop",
      "public_base_url": "https://shop.your-domain.com"
    },
    "auth": {
      "api_key_ref": "env://DSH_MERCHANT_API_KEY",
      "admin_token_ref": "env://DSH_ADMIN_TOKEN"
    }
  }
}
```

**不要**用 `examples/merchant.example.json` 直接营业——它是模板，不是你的店。

## 3. 配环境变量（平台密钥管理）

| 变量 | 必填 | 用途 |
|---|---|---|
| `DSH_MERCHANT_FILE` | 建议 | merchant.json 绝对路径 |
| `DSH_WEBHOOK_SECRET` | 建议 | 内部回调签名密钥；不配会自动生成并落数据目录 |
| `DSH_MERCHANT_API_KEY` | **公网必填** | 写接口凭据（下单、建收银台） |
| `DSH_ADMIN_TOKEN` | **公网必填** | 管理面凭据（订单、退款、重载） |
| `DSH_PAYMENT_PRIVATE_KEY` | 接支付宝时 | 应用私钥（PKCS8 PEM） |
| `DSH_PAYMENT_PUBLIC_KEY` | 接支付宝时 | 支付宝公钥（验签用） |

生成随机密钥（在本地跑，粘到平台密钥管理）：

```bash
node -e "console.log('ak_'+require('crypto').randomBytes(24).toString('hex'))"
node -e "console.log('ad_'+require('crypto').randomBytes(24).toString('hex'))"
```

## 4. 配公网入口

插件把端点注册在宿主 webServer 上，**不另起服务**。你只需要让宿主端口对外可达：

- 平台自带域名/反代：直接用它给的域名，把 `public_base_url` 填成 `https://<域名>`；
- 自建：Nginx/Caddy 反代到 dsh 端口，配 HTTPS。

反代必须透传这几个头，否则限流会按反代 IP 算成同一个人：

```
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
proxy_set_header Host $host;
```

> 如果平台按 `X-Forwarded-For` 传真实 IP，插件当前读的是 socket 地址（反代 IP），
> 限流会退化成"全站共用一个桶"——单商家场景可接受，多商家共享反代时需在网关层限流。

## 5. 验证（上线前逐条跑）

把 `<BASE>` 换成 `https://shop.your-domain.com`。

```bash
# 1. 健康检查（公开）
curl -s <BASE>/healthz
# 期望：{"ok":true,"mode":"live","merchant_id":"your-shop",...}

# 2. UTP Profile（公开）
curl -s <BASE>/.well-known/utp | head -c 300
# 期望：含 "$schema" 与 "supported_mode_range"

# 3. Agent Card（公开）
curl -s <BASE>/.well-known/agent-card.json | head -c 200

# 4. 商品目录（公开）
curl -s <BASE>/dsh-agent-business-api/cards/catalog.json | head -c 200

# 5. 写接口无 key（应被拒）
curl -s -o /dev/null -w "%{http_code}\n" -X POST <BASE>/dsh-agent-business-api/cards/sku-1/order \
  -H 'content-type: application/json' -d '{"client_order_id":"t1"}'
# 期望：401

# 6. 写接口带 key（应成功）
curl -s -X POST <BASE>/dsh-agent-business-api/cards/sku-1/order \
  -H "authorization: Bearer $DSH_MERCHANT_API_KEY" \
  -H 'content-type: application/json' -d '{"client_order_id":"t2","quantity":1}'
# 期望：{"ok":true,"order":{...}}

# 7. 管理面无 token（应被拒）
curl -s -o /dev/null -w "%{http_code}\n" <BASE>/dsh-agent-business-api/orders
# 期望：401 或 403

# 8. 管理面带 token（应成功）
curl -s <BASE>/dsh-agent-business-api/orders -H "authorization: Bearer $DSH_ADMIN_TOKEN" | head -c 200
```

第 5 条如果是 `503 WRITE_AUTH_NOT_CONFIGURED`，说明 `DSH_MERCHANT_API_KEY` 没配——这是 fail-closed，不是 bug。

## 6. 上架市场（可选）

公网验证通过后，在 dsh 对话里说「把店铺上架到市场」，或直接：

```bash
curl -s -X POST https://agentbus.top/api/register \
  -H 'content-type: application/json' \
  -d '{"storefront_url":"https://shop.your-domain.com","categories":["你的品类"]}'
```

返回 `manage_token` 要保存好（下架凭证，只返回一次）。市场会拉取 agent-card、UTP Profile 与商品目录；没有 Profile 也能上架，只是买家无法按原语协商。

## 7. 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| 日志 `webServer 服务不可用` | 云端未提供 webServer | 确认平台版本；工具面仍可用，但无公网端点 |
| `/healthz` 404 | 反代只转发了 API 前缀 | 反代要覆盖 `/healthz`、`/.well-known/`、`/webhook/`、`/dsh-agent-business-api/` |
| 写接口 503 | 未配 `DSH_MERCHANT_API_KEY` | 配环境变量后重启 |
| 支付宝回调 401 | 公钥配错或用了应用公钥 | 用**支付宝公钥**，不是应用公钥 |
| 重启后订单丢失 | merchant.json 或数据目录不在持久卷 | 用 `DSH_MERCHANT_FILE` 指向持久目录 |
