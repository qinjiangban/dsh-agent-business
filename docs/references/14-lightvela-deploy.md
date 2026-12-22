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

> `capabilities.tools` 是**白名单**：写死之后只注册列出的工具（上例只留了建单三件，商家自己按需增补；省略该字段则按档位自动生成）。`dsh.auth` 两项都是可选引用：`admin_token_ref` 公网部署建议配上，`api_key_ref` 只给程序化写接口用，购物卡下单用卡令牌。

## 3. 配环境变量（平台密钥管理）

| 变量 | 必填 | 用途 |
|---|---|---|
| `DSH_MERCHANT_FILE` | 建议 | merchant.json 绝对路径（放持久化目录） |
| `DSH_MERCHANT_DATA_DIR` | 建议 | 账本与状态目录（持久化，容器重启不丢单） |
| `DSH_WEBHOOK_SECRET` | 建议 | 内部回调与下载令牌签名密钥；不配会自动生成并落数据目录 |
| `DSH_ADMIN_TOKEN` | **公网必填** | 管理面凭据（订单、退款、重载档案、接入配置） |
| `DSH_MERCHANT_API_KEY` | 可选 | 程序化写接口的 Bearer key；**购物卡下单用卡令牌，不需要它** |
| `DSH_PAYMENT_PRIVATE_KEY` | 接支付宝时 | 应用私钥（PKCS8 PEM） |
| `DSH_PAYMENT_PUBLIC_KEY` | 接支付宝时 | 支付宝公钥（验签用） |

生成随机密钥（在本地跑，粘到平台密钥管理）：

```bash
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

> 插件按 `X-Forwarded-For` 的**第一跳** IP 分桶限流（伪造只能绕过自己的桶，害不到别人）；
> 不透传就会全站共用一个桶——单商家场景可接受，多商家共享反代时需在网关层再限一层。

## 5. 验证（上线前逐条跑）

把 `<BASE>` 换成 `https://shop.your-domain.com`。

```bash
# 1. 健康检查（公开）
curl -s <BASE>/healthz
# 期望：{"ok":true,"mode":"live"}（不泄露 merchant_id / uptime）

# 2. UTP Profile（公开）
curl -s <BASE>/.well-known/utp | head -c 300
# 期望：含 "$schema" 与 "supported_mode_range"

# 3. Agent Card（公开）
curl -s <BASE>/.well-known/agent-card.json | head -c 200

# 4. 商品目录（公开）：每张卡带 order_token（2 小时有效）
curl -s <BASE>/dsh-agent-business-api/cards/catalog.json | head -c 300

# 5. 下单缺卡令牌（应被拒）
curl -s -o /dev/null -w "%{http_code}\n" -X POST <BASE>/dsh-agent-business-api/cards/sku-1/order \
  -H 'content-type: application/json' -d '{"client_order_id":"t1"}'
# 期望：403（body.code = CARD_TOKEN_INVALID）

# 6. 下单带卡令牌（应成功）：TOKEN 取第 4 步里该商品的 order_token
TOKEN=$(curl -s <BASE>/dsh-agent-business-api/cards/sku-1 | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).order_token))")
curl -s -X POST <BASE>/dsh-agent-business-api/cards/sku-1/order \
  -H 'content-type: application/json' \
  -d "{\"card_token\":\"$TOKEN\",\"client_order_id\":\"t2\",\"quantity\":1}"
# 期望：{"ok":true,"order":{...},"checkout":{...}}

# 7. 管理面无 token（应被拒）
curl -s -o /dev/null -w "%{http_code}\n" <BASE>/dsh-agent-business-api/orders
# 期望：401 或 403

# 8. 管理面带 token（应成功）
curl -s <BASE>/dsh-agent-business-api/orders -H "authorization: Bearer $DSH_ADMIN_TOKEN" | head -c 200
```

写面的凭证是**卡令牌**（`card_token`，绑定商品、2 小时有效），不是 Bearer key：买家浏览器点「立即购买」时不会带商家密钥。令牌过期或被换商品复用会返回 `403 CARD_TOKEN_INVALID`，重新 GET 一次卡片即可。

## 6. 上架到发现目录（可选）

不配置目录时插件照常营业。想多一个曝光渠道，公网验证通过后有三种做法：

```bash
# 1) 对话里说「把店铺上架到目录」/「下架」/「同步」
# 2) 独立连接器（不启动 dsh）：
npm run connector -- list --merchant merchant.json --directory https://<目录地址>
# 3) 直接调目录的注册接口：
curl -s -X POST https://<目录地址>/api/register \
  -H 'content-type: application/json' \
  -d '{"storefront_url":"https://shop.your-domain.com","categories":["你的品类"]}'
```

返回 `manage_token` 要保存好（下架凭证，只返回一次）。目录会拉取 agent-card、UTP Profile 与商品目录；没有 Profile 也能上架，只是买家无法按原语协商。

## 7. 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| 日志 `webServer 服务不可用` | 云端未提供 webServer | 确认平台版本；工具面仍可用，但无公网端点 |
| `/healthz` 404 | 反代只转发了 API 前缀 | 反代要覆盖 `/healthz`、`/.well-known/`、`/webhook/`、`/dsh-agent-business-api/` |
| 下单 `403 CARD_TOKEN_INVALID` | 卡令牌过期或与商品不匹配 | 重新 GET 该卡片取新的 `order_token` 再下单 |
| 下单 `429 TOO_MANY_OPEN_ORDERS` | 同一 IP 同一商品未支付订单过多 | 先完成支付，或等超时释放后再下 |
| 管理面 `403 ADMIN_TOKEN_NOT_CONFIGURED` | 经反代访问但没配管理口令 | 设 `DSH_ADMIN_TOKEN` 后重启 |
| 支付宝回调 401 | 公钥配错或用了应用公钥 | 用**支付宝公钥**，不是应用公钥 |
| 重启后订单丢失 | merchant.json 或数据目录不在持久卷 | 用 `DSH_MERCHANT_FILE` 与 `DSH_MERCHANT_DATA_DIR` 指向持久目录 |
