# 对话记忆 · dsh-agent-business（2026-12-05 ~ 2026-12-11）

> 本文件是从豆包对话导出的项目记忆：时间线、关键决策、现状快照与未决事项。
> 定位：让未来的自己/协作者快速回到上下文，不替代 README 与协议文档。

## 1. 时间线

| 日期 | 节点 | 结果 |
|---|---|---|
| 12-05 前 | 起点：WorkBuddy 的「智能体商家」专家包（`agent-merchant-builder`） | 只读参考，未做成可用插件；其 references 作为领域口径来源（三档 tier / UTP 六原语 / merchant.json 单一数据源 / 三张通行证 / 四家支付轨道），Python 脚本未复用 |
| 12-05 | 在 `dsh-agent-business` 按 dsh 标准插件结构重写 `dsh-agent-merchant` | 包结构 package.json / index.js / cordis.patch.yml / lib/ / docs/ 落地 |
| 12-06 | 核心逻辑与测试 | lib/ 各模块（errors/money/schema/payments/fulfillment/a2a/ledger/runtime/tools/backend）+ `node --test "tests/*.test.mjs"` 跑通 |
| 12-06 | 宿主兼容性排查 | DSH Desktop 0.2.2-rc.5 与 `engines.dsh >=0.2.3-0` 冲突；字节级扫 app.asar 确认内置同一套工具 DSL，放宽为 `>=0.2.2-rc.0 <0.3.0` |
| 12-07 | 商家后台 UI（v0.2.0） | 从零实现宿主侧 `lib/backend.js`（`API_PATH='/dsh-agent-merchant-api'`）+ 客户端 `client.js`（`window.__ModuleLoader__.load` 工厂），右侧栏「商家后台」7 视图 + 5s 轮询；曾拆解社区插件 dsh-pet 0.4.13 源码确认官方扩展机制 |
| 12-08 | 购物卡（v0.3.0） | `lib/cards.js`：`dsh-product-card/1.0` 协议 + 自包含卡页 HTML + 店铺页；后端新增 `/storefront`、`/cards/catalog.json`、`/cards/:id`、`/cards/:id.html`、`POST /cards/:id/order`；卡页内链接用相对路径兼容子路径挂载 |
| 12-09 | 托管与平台路线争论 | 结论：**商家自持、账本永不托管**；商家 DSH 部署云服务器 + 公网即 24h 营业；否决 Neon 存账本、全托管 SaaS、收编型平台主路 |
| 12-10 | 买家发现层 → 开放目录 | 目录 = 薄索引黄页（存元数据 + 商品卡快照，不存订单/买家数据）；买家只装一次目录 MCP；确认 Next.js + Vercel 可行、**单独开仓库** |
| 12-10 | `dsh-agent-market` 建仓 | 初始提交 `7d6735c`：目录协议草案 `dsh-agent-directory/0.1` + register/search/sync/mcp 四端点 + mock 店头；端到端联调（注册→检索→MCP→卡页下单）全通 |
| 12-11 | 官网化改版 | 首页改为项目官网：插件为绝对主角（market 为附带功能）、快捷安装指令 + 复制按钮、GitHub logo 跳插件仓库 |
| 12-11 | 改名 | 品牌 **dsh-agent-business (DeepSeek Harness Agent Business) · DSH智能体商务**；网站仓库/文件夹改 `dsh-agent-business-website`；路由 `/merchants` → `/market`；网站提交 `7359ce9` |
| 12-11 | 市场自动上/下架 | 插件新增 `market` 配置块 + `lib/market.js` + 4 个对话工具（list/unlist/sync/status）+ `maybeAutoList` 启动自动上架；市场侧新增 `manage_token` + `/api/unregister`；联调脚本 `scripts/demo-market.mjs` 走通全闭环；插件提交 `10b5c6a`、网站提交 `71be4b0` |
| 12-13 | 环境隔离 + 接入向导 | `lib/env.js`：默认 prod（`merchant.json`/`.merchant-data`），`env: dev` / `DSH_AGENT_BUSINESS_ENV=dev` 切到 `merchant.dev.json`/`.merchant-data-dev`，本机演示数据已迁到 dev 路径；后台新增「接入」页：开店四步进度、支付宝 AI 付开通/材料/回调引导、app_id/密钥/env 引用/notify_url 表单直写 `payments.rails`；后端 `/setup`、`/setup/rail`（管理面）；`merchant_audit` 增加 env 与路径 |

## 2. 关键决策（已定，勿轻易推翻）

**接受：**
1. 商家自持为唯一定位：merchant.json + 追加式账本全部落商家本地，导出迁移随时可走
2. 不做托管：商家自部署云服务器 + 公网 = 24h 营业；插件不托管任何页面与数据
3. 目录（市场）= 薄索引：只存索引与商品卡快照；商家店头是唯一数据源，市场定时拉快照
4. 插件与网站分两个仓库（插件零依赖直装，网站可独立演进）
5. 买家只装一次市场 MCP（不挨个装商家 MCP）；AI 帮买家发现商家，买家不自己找店
6. Next.js + Vercel 做目录网站；生产数据层 Neon Postgres **只存索引**（禁存账本）
7. 上架 = 商家显式授权（对话说「上架」或 `auto_list=true`）；下架凭 `manage_token`，全程不碰网站

**否决：**
1. Neon/Postgres 存账本（重新引入平台锁定）
2. 全托管 SaaS
3. 收编型平台为主路（支付宝智能体商业底座 / 微信 SkillHub 可作渠道，不当房东）
4. 把网站塞进插件仓库
5. 买家必须挨个装商家 MCP

## 3. 现状快照

- 版本 **0.3.0**，MIT，`type:module`，零运行时依赖，`engines.dsh >=0.2.2-rc.0 <0.3.0`
- 安装：`dsh plugin --profile <name> add github:qinjiangban/dsh-agent-business#<commit>`
- 工具：25+ 商家工具（三档 tier 白名单）+ 4 市场工具（始终注册）+ bootstrap 引导
- 测试：**70/70 通过**（`Remove-Item Env:DSH_MERCHANT_FILE` 后再跑，避免全局 env 劫持）
- 商家后台 7 视图；购物卡协议 `dsh-product-card/1.0`；支付轨道 dry_run 已实现，支付宝 AI 付/微信 AI 支付/京东 A2P2/银联 APOP 为 kind 级占位
- 市场联调：`node scripts/demo-market.mjs`（默认本地 3000 市场 + 3999 mock 店头）
- 本机：node v22.23.2、pnpm 11.28.5、DSH Desktop 0.2.2-rc.5；profile 为 junction 挂载（改源码即生效，宿主侧改动需重启 DSH）

## 4. 未决事项 / 下一步

1. **`GET /.well-known/agent-card.json` 端点待补**（市场注册前置；catalog.json 已实现）——最高优先级
2. 市场网站：Neon 数据层迁移（JSON 文件在 Vercel 不可写持久）、推 GitHub、连 Vercel、配 CRON_SECRET 与 Cron
3. 曾讨论未落地：插件侧 MCP 适配层（`lib/mcp.js` + `/mcp` 路由）、`merchant export/import` 迁移工具、lib/ 抽成 merchant-core 包
4. 商家后台可加「市场」视图（当前上/下架走对话工具，状态只落 `market-state.json`）
5. 域名：已购腾讯云 **agentbus.top**（官网与市场同域，买家 MCP = `https://agentbus.top/api/mcp`）；绑定 Vercel 免备案，国内正式运营备选国内云 + 备案

## 5. 竞品与社区参考（官网叙事可用）

- 中国竞品：支付宝 AI 付（智能体商业底座 + AHA）、微信 AI 支付（AI 专属卡 + SkillHub）、京东 A2P2（L0-L5 分级）、千问×淘宝
- dsh 社区插件：`dsh-plugin-shop-accounts`（六平台登录态+数据采集，不做交易）、`Seller Protocol`（Amazon FBA+DTC 虚拟办公室）、`dsh-ap2`（x402 支付信任）
- 分层叙事：账号/数据层（shop-accounts）→ 经营决策层（Seller Protocol）→ **交易运行时 + 源数据层（本插件独占位）**
