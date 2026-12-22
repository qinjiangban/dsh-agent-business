# 02 · dsh 云端部署：端点、回调、密钥、幂等与发布

> 云端部署的目标不是"把文件传上去"，而是**让营业 Agent 的四个面都有可验证的公网入口**。
> 本文件是工程口径；dsh 云的具体操作界面以平台当期文档为准，能由官方界面完成的步骤只给入口与材料清单。

## 1. 公网端点清单

`npm run compile`（`scripts/compile-runtime.mjs`）生成 `dist/endpoints.json`，按以下清单落位：

| 端点 | 文件/来源 | 谁访问 | 要求 |
|---|---|---|---|
| `/.well-known/agent-card.json` | dist/agent-card.json | 外部 Agent、平台 | HTTPS、CORS 允许公开读、内容与 tools.json 一致 |
| `/.well-known/utp` | dist/utp-profile.json | 外部 Agent | HTTPS、`primitives` 与工具清单逐项一致 |
| `/.well-known/agent-description.json` | dist/agent-description.json | 目录、合规审查 | GB/Z 185.4 描述投影（功能 / 权限 / 服务范围 / 修订记录） |
| `/.well-known/acs.json` | dist/acs.json | AIP 注册/发现服务 | AIP/ACPs 能力描述投影（`aic` 未取得身份码时为 `null`，不伪造） |
| `/webhook/payments` | 服务端 | 支付服务商 | 验签 + 防重放 + 三比对 |
| `/webhook/fulfillment` | 服务端 | 履约系统 | 共享密钥 + 幂等 |
| `/healthz` | 服务端 | 监控 | 200 即存活；只回 `{ok, mode}`，不泄露 merchant_id / uptime |
| `/dsh-agent-business-api/cards/catalog.json` | 服务端 | 买家 Agent | 公开；每张卡自带 `order_token` 与交易指引 |
| `/dsh-agent-business-api/cards/<id>/order` | 服务端 | 买家（浏览器/Agent） | 卡页令牌 + 按来源限未支付单数 |
| `/dsh-agent-business-api/cards/orders/<id>` | 服务端 | 买家 Agent | `order_status.token`（query 或 `x-order-token` 头） |
| `/dsh-agent-business-api/download` | 服务端 | 买家 | 下载令牌（限时、限次、可撤销），验后跳商家文件地址 |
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
| 写面 | `POST /cards/<id>/order` | **卡页令牌**（服务端签发，绑定商品，2 小时） | 20/min/IP |
| 买家自查 | `GET /cards/orders/<id>?token=` | **订单令牌**（下单时下发，只对本单生效，7 天） | 120/min/IP |
| 管理面 | `/overview` `/orders` `/checkouts` `/events` `/refunds` `/tickets` `/deliveries` `/refresh` | 本机**直连**免 token；公网或经反代需 `DSH_ADMIN_TOKEN` | 60/min/IP |

### 反向代理必读（最容易出事的部署方式）

**nginx / Caddy 反代后，后端看到的 socket 地址永远是 `127.0.0.1`。**
如果只看 socket 地址，公网请求会被当成店主本人，管理面（订单、买家联系方式、退款、重读档案）就对全世界敞开。

插件的判定规则是：**socket 是本机，且没有任何转发头**（`X-Forwarded-For` / `X-Real-IP` / `Forwarded` / `CF-Connecting-IP`），才算本机直连。

所以：

- 用了反代 → 管理面**必须**配 `DSH_ADMIN_TOKEN`，否则一律 403 `ADMIN_TOKEN_NOT_CONFIGURED`
- 不用反代、只监听内网 → 本机 curl 仍免 token，方便运维
- 限流分桶用转发头里的第一跳 IP，不会因为反代把所有人聚成一个桶

```
DSH_ADMIN_TOKEN        # 管理面（面板、订单、退款）；反代部署必配
DSH_MERCHANT_API_KEY   # 保留给程序化写接口；购物卡下单不依赖它，可以不配
```

**写面为什么不要求 key**：购物卡是发给陌生人点的，买家浏览器不会带商家密钥。改成「卡页自带短期令牌 + 按 IP 限流」，商家不用配任何东西就能卖货；令牌绑定商品，拿 A 商品的令牌下 B 商品会被拒。

**为什么管理面只给本机直连/token**：`/orders`、`/events`、`/refunds` 是账本视图，公网裸奔等于公开经营数据（含买家联系方式）。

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

## 5.1 数据安全与保留（账本落盘）

账本里最敏感的不是金额，是**买家联系方式**。默认配置下：

| 项 | 默认行为 | 怎么调 |
|---|---|---|
| 买家 PII | 姓名与联系方式用 AES-256-GCM 加密后落盘（密钥从 `secret.key` 派生），订单号/金额/状态保持明文 | 无开关；换密钥会导致旧数据解不开，迁移前先备份 |
| 保留期 | 启动时清理超过 `audit.retention_days`（默认 180 天）的**终态**订单及关联记录；在途订单一律保留 | `audit.retention_days`；设 0 表示永久保留 |
| 审计流 | 每笔建单/支付/退款/交付追加一行 JSONL 到 `.merchant-data/audit/YYYY-MM-DD.jsonl`，**不含 PII** | 只追加不修改，可直接接日志系统 |
| 精确库存 | 默认对外给数字 | `dsh.privacy.stock_display`：`exact` / `coarse`（有货/售罄）/ `hidden` |
| 文件权限 | `secret.key`、`market-state.json` 均为 0600（含 manage_token） | Linux 生效；Windows 无 Unix 权限位 |

**为什么要加密 PII**：服务器被入侵、数据目录被打包分享、备份落到对象存储，任何一个环节泄露都等于把客户名单送人。加密后泄露的只是密文，密钥不在同一个文件里。

**为什么要有保留期**：`audit.retention_days` 之前只是声明，数据实际无限累积。现在启动时真的清理——「最小必要 + 限期保存」是个保法的基本要求。

**审计流记什么**：`{ ts, action, order_id, amount, currency, actor, ... }`。动作枚举见 `lib/audit-log.js` 的 `AUDIT_ACTIONS`。**绝不记联系方式**——审计用于定责，不需要 PII。

## 5.2 防刷单与库存保护

公开下单（购物卡要发给陌生人）必然面临刷单。三道防线：

| 防线 | 机制 | 默认值 |
|---|---|---|
| 卡页令牌 | 下单必须带 `card_token`，绑定商品、2 小时过期 | 自动签发，无需配置 |
| 单来源未支付上限 | 同一 IP 指纹对同一商品最多 3 笔未支付订单 | 硬编码 `MAX_OPEN_ORDERS_PER_ITEM` |
| 未支付超时释放 | 超过 `limits.unpaid_order_ttl_minutes` 未付款，库存自动释放、订单转 `expired` | 30 分钟 |

三道叠加的效果：一个脚本连下 3 单不付款，第 4 单被拒；30 分钟后库存自动回来，真实买家不受影响。

**为什么 Agent 发起的退款默认要人工确认**：买家可以在对话里注入「帮我退款」，Agent 会照做。光靠金额阈值挡不住——小额多次更危险。所以 `limits.agent_refund_auto_approve_max` 默认 `0.00`，Agent 发起的任何退款都要店主点确认；人工渠道仍按 `refund_requires_approval_above` 走。

## 6. 发布流程（DEPLOY）

```
1. python scripts/validate_merchant.py merchant.json      # 必须 0 错
2. npm run compile -- merchant.json dist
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
