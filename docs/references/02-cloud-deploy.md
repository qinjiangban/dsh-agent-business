# 02 · dsh 云端部署：端点、回调、密钥、幂等与发布

> 云端部署的目标不是"把文件传上去"，而是**让营业 Agent 的四个面都有可验证的公网入口**。
> 本文件是工程口径；dsh 云的具体操作界面以平台当期文档为准，能由官方界面完成的步骤只给入口与材料清单。

## 1. 公网端点清单

`compile_runtime.py` 生成 `dist/endpoints.json`，按以下清单落位：

| 端点 | 文件/来源 | 谁访问 | 要求 |
|---|---|---|---|
| `/.well-known/agent-card.json` | dist/agent-card.json | 外部 Agent、平台 | HTTPS、CORS 允许公开读、内容与 tools.json 一致 |
| `/.well-known/utp` | dist/utp-profile.json | 外部 Agent | HTTPS、`primitives` 与工具清单逐项一致 |
| `/webhook/payments` | 服务端 | 支付服务商 | 验签 + 防重放 + 三比对 |
| `/webhook/fulfillment` | 服务端 | 履约系统 | 共享密钥 + 幂等 |
| `/healthz` | 服务端 | 监控 | 200 即存活；含版本与 merchant 哈希更佳 |
| MCP / OpenAPI 工具面 | dist/tools.json 对照 | 外部 Agent | 身份核验 + 幂等键 + 限流 |

两个纪律：

1. **well-known 是"发现面"不是"仓库"**。发布后买方 Agent 用它的内容判断能不能跟你成交；内容与真实接口不符 = 虚报，一次就失信。
2. **webhook 不是唯一事实源**。回调会丢、会重、会晚；每次核款都以"回调 + 主动查单"双确认。

## 2. 环境变量与密钥管理

`dist/env.template` 只含变量名。**密钥只进平台密钥管理，不进 merchant.json、不进提示词、不进知识库、不进日志。**

```
DSH_PAYMENT_PRIVATE_KEY      # 支付服务商私钥/证书（服务端签名用）
DSH_WEBHOOK_SECRET           # 回调共享密钥（验签用）
DSH_PAYMENT_PUBLIC_KEY       # 支付服务商公钥（验签对端用）
DSH_FULFILLMENT_SECRET       # 履约回调共享密钥
DSH_SERVICE_ENDPOINT         # 服务端 API 基址（与 merchant.json 的引用对应）
```

密钥轮换流程：换密钥 → 改平台密钥管理 → 重启服务 → 验一次回调 → 再删旧密钥。**不要**先删旧密钥。

## 2.1 鉴权与权限边界（公网必读）

四层权限，实现在 `lib/auth.js`，限流在 `lib/ratelimit.js`：

| 面 | 路径 | 要求 | 限流 |
|---|---|---|---|
| 发现面 | `/.well-known/*`、`/healthz` | 公开 | 240/min/IP |
| 读面 | `GET /storefront`、`/cards/catalog.json`、`/cards/<id>.html` | 公开 | 120/min/IP |
| 写面 | `POST /cards/<id>/order` | `Authorization: Bearer <DSH_MERCHANT_API_KEY>` | 20/min/IP |
| 管理面 | `/overview` `/orders` `/checkouts` `/events` `/refunds` `/tickets` `/deliveries` `/refresh` | 本机免 token；公网需 `DSH_ADMIN_TOKEN` | 60/min/IP |

两个环境变量（平台密钥管理里配，不进 merchant.json）：

```
DSH_MERCHANT_API_KEY   # 买家/外部 Agent 下单用（写入面）
DSH_ADMIN_TOKEN        # 商家面板用（管理面）
```

**fail-closed**：没配 `DSH_MERCHANT_API_KEY` 时，写接口返回 `503 WRITE_AUTH_NOT_CONFIGURED`，绝不会"默认放行"。商品卡与店铺页仍然可读——发现和浏览不受影响，只是下不了单。

**为什么写面要 key**：公网可达后，`POST /cards/<id>/order` 任何人都能调；不设 key 等于开放刷单。key 由商家发给可信渠道（自己的店头页、合作的 Agent 平台），或直接放在店头页的服务端。

**为什么管理面只给本机/token**：`/orders`、`/events`、`/refunds` 是账本视图，公网裸奔等于公开经营数据。

merchant.json 里声明引用（可选，优先级低于平台环境变量）：

```jsonc
"dsh": {
  "auth": {
    "api_key_ref": "env://DSH_MERCHANT_API_KEY",
    "admin_token_ref": "env://DSH_ADMIN_TOKEN"
  }
}
```

校验器会检查：这两个字段必须是 `env://`，写明文直接报错；公网地址（`https://`）未配 `api_key_ref` 会给 warning。

## 3. 支付回调处理（云上最容易错的一段）

处理顺序，缺一不可：

1. **验签**：按支付服务商的签名算法验证请求确实来自服务商。
2. **防重放**：`timestamp` 在窗口内（建议 300s）+ `nonce` 未见过。
3. **三比对**：回调里的订单号、金额、收款方（商户号/应用）与本地订单**逐项一致**，少一项就可能把别的订单认成这一单。
4. **幂等**：同一交易号重复回调返回同一结果，**不重复履约**。
5. **状态机**：只有从合法前置状态进入 `paid` 才算核验通过；`pending_payment → paid` 之外的状态流转要打异常日志。
6. **落账**：写入支付日志（含 `actor_id`、交易号、金额、币种、时间）。
7. **触发交付**：`paid` 核验通过后才触发交付动作；金额不符直接拒单 + 异常标记。

反例（都是真实翻车形态）：只验签不比对金额 → 收错钱发货；回调重复 → 发两份货；回调丢失 → 客户付了钱拿不到货。所以第 4、6 条是硬要求。

## 4. 幂等：订单与支付两个域

- 幂等键由**发起方**生成并传递，不由服务端兜底生成。
- 服务端存 `idempotency_key → result` 映射，重复请求返回**同一结果**（不是报错）。
- 两个幂等域分开：`create_order`（订单级）与 `create_checkout`（会话级）。一个订单可以有多个支付会话（首次失败后重试），不能共用一个键。
- `issue_refund` 的幂等键以 `order_id + refund_seq` 构成，防止重复退款。
- 交付动作同理：`deliver_digital_good` 以 `order_id + item_id` 为幂等域，同一订单重复请求返回同一交付凭据。

## 5. 云端营业安全基线

| 项 | 要求 |
|---|---|
| 提示词注入防御 | 权限边界由工具层执行，不靠提示词自律；注入类话术不改变权限 |
| 密钥隔离 | 密钥只在服务端与密钥管理；对外内容零密钥、零内部地址、零成本价 |
| 日志脱敏 | 日志不含完整卡号、证件号、CVV、助记词；密钥引用只记变量名 |
| 限流与熔断 | MCP/API 面按调用方限流；上游不可用返回 `UPSTREAM_UNAVAILABLE`，不伪成功 |
| 越权拦截 | 无身份或凭证过期调 `create_order` 必须被拒（`UNAUTHORIZED_ACTION`） |
| AI 身份明示 | 对客交互明示"我是 AI 助手"；对 Agent 客户端在 agent-card 声明 |

## 6. 发布流程（DEPLOY）

```
1. python scripts/validate_merchant.py merchant.json      # 必须 0 错
2. python scripts/compile_runtime.py merchant.json --out dist
3. 核对 dist/manifest.json 的源哈希 = 当前 merchant.json 的哈希
4. 部署环境变量（env.template → 密钥管理）
5. 发布 well-known 两份 + 挂载 knowledge/ + 注入 system-prompt.md
6. 对照 tools.json 接通后端 API / MCP，启用幂等键
7. 验一次真实支付回调（0.01 元测试单）+ 一次真实交付
8. python scripts/score_readiness.py merchant.json --out readiness.md
9. 过十条上线闸门（references/07）
```

每一步有实测证据才算完成。测试环境通过、生产未验的，标"测试环境通过，生产未验"。

## 7. 监控与告警口径

上线后至少盯四条：

1. **支付回调丢失率**：回调数与查单数对不上 → 立即排查。
2. **交付失败率**：数字商品签发失败、物流单号回填失败，逐单告警。
3. **P95 时延**：接客、建单、查状态三条链路的 P95。
4. **越权与注入尝试**：`UNAUTHORIZED_ACTION` 与异常状态流转的日志量，异常激增即熔断转人工。

信誉不是刷出来的，是这些记录攒出来的（见 `07-trust-triplet.md`）。

## 8. 不能做的事

- 不把内部单号、成本价、密钥写进任何对客/对 Agent 产物。
- 不把"测试环境跑通"说成"生产可用"。
- 不把回调验签失败的单据口头核销。
- 不在未设幂等键时对客承诺"重复下单只产生一单"。
- 不把部署完成当作上线完成：没验支付、没验交付，就只是"挂上去了"。
