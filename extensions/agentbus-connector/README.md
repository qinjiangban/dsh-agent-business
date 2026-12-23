# agentbus connector（独立目录连接器）

> 零依赖、无账本依赖的目录注册连接器。插件核心（`lib/market.js`）只是它的兼容门面。

## 为什么单独拧出来

- **不绑定 DSH 业务**：只读 `merchant.json` 的公开索引字段（店头 URL、品类、联系方式、身份码），
  不 import 账本 / 工具 / 支付模块；换 Runtime（OpenClaw、自研 Node、Python 调 CLI）也能复用；
- **不依赖中心平台**：目录地址完全由 `market.url` / `--directory` 指定，任何兼容
  `dsh-agent-directory/0.3` 的目录都能接；不配目录时插件照常营业；
- **数据边界**：只外发「店头 URL + 品类 + 联系方式」+ 身份头（`X-Agent-Id` / `X-Agentbus-Id`），
  账本、订单、买家数据永不经过这里。

## 目录契约（ai.coolha.com 或兼容实现）

| 方法 | 路径 | 请求体 | 说明 |
|---|---|---|---|
| POST | `/api/register` | `{ storefront_url, categories, contact }` | 幂等；返回 `merchant_id`、`manage_token`（仅返回一次） |
| POST | `/api/unregister` | `{ merchant_id, manage_token }` | 下架，仅移除索引 |
| POST | `/api/sync?merchant_id=<id>` | — | 触发目录重拉商品快照 |

状态文件：`<dataDir>/market-state.json`（0600，内含 `manage_token`）。

## CLI（不启动 dsh 也能用）

```bash
# 上架
node extensions/agentbus-connector/cli.mjs list \
  --merchant /path/to/merchant.json \
  --directory https://ai.coolha.com

# 查看本地状态
node extensions/agentbus-connector/cli.mjs status --data-dir /path/to/data

# 主动同步 / 下架
node extensions/agentbus-connector/cli.mjs sync   --merchant /path/to/merchant.json
node extensions/agentbus-connector/cli.mjs unlist --merchant /path/to/merchant.json
```

可选参数：`--storefront <url>`（覆盖店头地址）、`--data-dir <dir>`（状态目录）、
`--categories a,b`（覆盖品类）、`--json`（机器可读输出）。

## 在插件里的使用

`lib/tools.js` 的 `merchant_market_list` / `merchant_market_unlist` / `merchant_market_sync` /
`merchant_market_status` 与 `lib/market.js` 兼容门面直接调用本目录的 `index.mjs`；
`lib/runtime.js` 的启动自动上架调用 `maybeAutoList`。
