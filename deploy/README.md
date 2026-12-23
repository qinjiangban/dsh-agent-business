# `deploy/` · 一键部署（Docker Compose + Caddy 自动 HTTPS）

用两个容器即可把商家店头挂上公网并自动签发 HTTPS 证书：

- `merchant`：运行 `deploy/standalone-server.mjs`（零外部依赖），挂载 `/.well-known/*`、`/healthz`、`/webhook/payments`、`/dsh-agent-business-api/*`、`/mcp`、`/utp/{primitive}/{action}`。
- `caddy`：自动 HTTPS 反向代理，显式设置 `X-Real-IP` / `X-Forwarded-For` / `X-Forwarded-Proto`，确保管理面强制校验 `DSH_ADMIN_TOKEN`。
- `bridge-alipay`（可选 `--profile alipay`）：支付宝 AI 付发出端与异步通知中继桥接器。

> 如需在对话中操作店铺，仍可将本仓库作为插件安装进 DSH 宿主；两套方式共用同一份 `merchant.json` 与 `/data` 账本目录。

## 5 分钟上线步骤

```sh
cd deploy
cp .env.example .env
cp merchant.example.json merchant.json

# 生成三个独立随机密钥填入 .env（顺便改好 DOMAIN 与 merchant.json 的域名/商品）
openssl rand -hex 32
openssl rand -hex 32
openssl rand -hex 32

# 启动（确保 DOMAIN 的 DNS A 记录已指向本服务器 80/443）
docker compose up -d

# 如需启用支付宝 AI 付桥接器（先在 Caddyfile 取消 /notify/alipay 注释）
# docker compose --profile alipay up -d
```

## 上线自检

```sh
curl -s https://$DOMAIN/healthz
curl -s https://$DOMAIN/.well-known/agent-card.json | head
curl -s https://$DOMAIN/.well-known/utp | head
curl -s https://$DOMAIN/utp | head
curl -s https://$DOMAIN/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

也可以在仓库根目录跑验收脚本：

```sh
npm run verify -- https://$DOMAIN
npm run selfcheck -- deploy/merchant.json
```

## 安全基线

- `merchant.json` 以只读挂载（`:ro`）；账本、审计与 `secret.key` 持久化在 `merchant-data` Docker 卷中。
- 购物卡下单凭 `card_token`（买家浏览器无需密钥）；`/mcp` 与 `/utp/*` 的写动作严格要求 `Authorization: Bearer $DSH_MERCHANT_API_KEY`。
- 管理面（`/dsh-agent-business-api/overview`、`/orders`、`/refunds/*` 等）经 Caddy 反代后必须带 `Authorization: Bearer $DSH_ADMIN_TOKEN`。
- 默认**不上架**任何中心化目录；需要被目录收录时再配置 `market` 块或使用 `extensions/agentbus-connector/cli.mjs`。
