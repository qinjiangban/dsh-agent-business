# dsh-agent-business · DSH智能体商务

让 dsh Agent 成为**商家云 Agent**：对外部用户和外部 Agent（A2A/UTP）卖东西、收付款、交付履约、处理售后，全程留痕、限额与审批兜底。

## 安装

```sh
dsh plugin --profile <你的profile> add github:qinjiangban/dsh-agent-business#<commit>
```

安装后把商家档案放进运行目录（或设置环境变量）：

```sh
# 三选一：
# 1) dsh 启动目录下放 merchant.json
# 2) 设置环境变量 DSH_MERCHANT_FILE=/path/to/merchant.json
# 3) 启动后让 Agent 调用 bootstrap_merchant 工具建档（save=true 写入）
```

无商家档案时插件进入**引导模式**，只注册 `bootstrap_merchant` / `get_agent_identity` / `merchant_audit` 三个工具。

## 环境变量

| 变量 | 作用 | 缺省 |
|---|---|---|
| `DSH_AGENT_BUSINESS_ENV` | 运行环境：`prod`（默认）/ `dev` | `prod` |
| `DSH_MERCHANT_FILE` | merchant.json 路径 | prod：启动目录 `merchant.json`；dev：`merchant.dev.json` |
| `DSH_MERCHANT_DATA_DIR` | 账本数据目录 | prod：启动目录 `.merchant-data/`；dev：`.merchant-data-dev/` |
| `DSH_WEBHOOK_SECRET` | 支付事件/下载令牌签名密钥 | 首次启动在数据目录生成 |

> 开发环境也可以写在插件配置里（`env: dev`）。显式 `merchantFile` / `dataDir` 优先于环境默认值；商家安装后默认生产环境，用户级 `DSH_MERCHANT_FILE` 不要再指向开发夹具。

## 能力一览

- **账本状态机**：商品 → 报价 → 订单 → 收银台 → 支付核验 → 交付/物流 → 退款/工单，全部幂等（`client_order_id` / `event_id` / `client_refund_id` 去重）、全部留痕。
- **三档分级**：`guided_sales`（只导购）/ `checkout_redirect`（建单收款+数字交付）/ `full_transaction`（含退款出账）。
- **工具面**：营业模式 33 个（目录报价 8、订单 4、支付 3、交付 7、售后与争议 7、A2A 面 2、信任层 2），引导模式另有 `bootstrap_merchant` 建档工具。完整契约见 `docs/references/08-tool-contracts.md`。
- **UTP 六原语对齐**：source / negotiate / purchase / pay / fulfill / resolve → 工具映射，`get_utp_manifest` 一键产出清单。
- **A2A 对外面**：`get_agent_card` 产出 Agent Card，`scripts/compile-runtime.mjs` 生成可发布到 `/.well-known/` 的产物。
- **安全铁律**：密钥只走 `env://`；验签失败/金额不符拒绝入账；已交付不支持自助退款；大额退款与出账必须人工审批；无审批通道时 fail-closed。

## 目录结构（dsh 组合包标准）

```
package.json          # dsh.bundle.patch → cordis.patch.yml
cordis.patch.yml      # 插入插件行（按包名解析）
index.js              # 主机端入口：注册全部工具
lib/                  # 纯 JS 核心（零运行时依赖，可独立测试）
docs/OPERATING.md     # 营业手册（建档 → 上线 → 运维）
docs/references/      # 9 篇运行期参考（支付/交付/A2A/信任/工具契约）
examples/             # merchant.json 等样例
scripts/              # 校验与产物编译 CLI
tests/                # node --test 回归（不依赖 dsh 包）
```

## 测试

```sh
npm test           # node --test tests/
npm run check      # 全量语法检查
npm run validate -- examples/merchant.example.json
npm run compile -- examples/merchant.example.json dist
```
