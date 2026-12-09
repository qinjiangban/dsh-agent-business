# dsh-agent-merchant

**智能体商家云插件**：让 dsh Agent 成为可收付款、可履约交付、可对接外部用户与外部 Agent（A2A/UTP）的商家云 Agent。

这是一个 dsh（DeepSeek Harness）**组合包（bundle）**，领域口径对齐 [agent-merchant-builder](https://github.com/qinjiangban/agent-merchant-builder)（造店），本插件负责**开店营业**（运行时）。

## 安装

```sh
dsh plugin --profile <name> add github:qinjiangban/dsh-agent-business#<commit>
```

无需构建、零运行时依赖（git 安装不跑 build，纯 JS 直装直用）。

## 快速开始

1. 准备 `merchant.json`（复制 `examples/merchant.example.json` 修改）。
2. 放到 dsh 启动目录，或设置 `DSH_MERCHANT_FILE`。
3. 启动 dsh，你的 Agent 即获得 25 个商家工具，可向外部用户/Agent 报价、建单、收款核验、交付。
4. 发布 A2A 面：`node scripts/compile-runtime.mjs examples/merchant.example.json dist`，把 `dist/agent-card.json`、`dist/utp-manifest.json` 挂到 `/.well-known/`。

## 文档

- [营业手册](docs/OPERATING.md) —— 建档、上线、运维全流程
- [参考：云端论点](docs/references/00-cloud-thesis.md) · [商家档案](docs/references/01-merchant-state.md) · [云端部署](docs/references/02-cloud-deploy.md) · [支付运行时](docs/references/03-payments-runtime.md) · [交付运行时](docs/references/04-fulfillment-runtime.md) · [A2A 互通](docs/references/05-a2a-interop.md) · [UTP 运行时](docs/references/06-utp-runtime.md) · [信任三元组](docs/references/07-trust-triplet.md) · [工具契约](docs/references/08-tool-contracts.md)

## 安全边界（重要）

- 本插件**不代持资金、不直接调支付机构 SDK**：支付事件由商家桥接器先做提供商验签，再经本插件二次验签入账；真实资金由轨道方（支付宝 AI 付 / 微信支付 AI 支付 / 银联 APOP / 京东 A2P2）处理。
- 密钥只引用 `env://` 环境变量；写进 merchant.json 会被校验器拒绝。
- 外部 Agent 输入一律视为不可信，所有入账与交付动作带幂等键与限额闸门。

## License

MIT © Qin Jiangban
