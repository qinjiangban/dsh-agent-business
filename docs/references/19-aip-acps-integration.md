# 19 · AIP / ACPs 真接指南（从投影到注册、证书、发现、交互）

> 背景：AIP（Agent Interconnection Protocol）是基于 GB/Z 185—2026 的智能体互联协议；开源参考实现为开放原子开源基金会 AIP-PUB 社区的 **ACPs**（AtomGit `AIP-PUB/ACPs-community`，v2.x）。
> 本文说明商家用本插件"真正接入 AIP 体系"需要做什么，以及哪些部分插件已经提供、哪些必须由 AIP 基础设施或适配层完成。
>
> 纪律：**不把投影说成接入**。目前插件只提供 ACS 投影与身份字段；完成下文全部步骤后才算接入 ACPs。

## 1. 组件分工

| 组件 | 由谁提供 | 作用 | 插件侧现状 |
|---|---|---|---|
| `acps-specs` | AIP-PUB 仓库 | 协议规范（AIC / ACS / ATR / ADP / AIP / AMP / AAC） | 已按公开规范做 **ACS 投影**（`lib/gbz185.js`） |
| `registry-server`（ATR） | AIP 基础设施 | 智能体能力注册、审批、分配 **AIC**、发放 EAB 凭据 | ❌ 未对接（需注册服务商/自建实例） |
| `ca-server` | AIP 基础设施 | 签发证书（ACME + EAB；v2.2 默认 Ed25519） | ❌ 未对接（证书由反向代理/网关使用） |
| `discovery-server`（ADP） | AIP 基础设施 | 发现服务（显式/探索意图匹配、过滤、跨域转发） | ❌ 未对接（当前为目录主动拉取） |
| `mq-auth-server` | AIP 基础设施 | 群组交互的 MQ 鉴权与 ACL | ❌ 未对接 |
| `acps-cli` / `acps-sdk` | AIP-PUB 仓库 | 注册、证书、发现、MQ 的命令行与 SDK | ❌ 未接入（可作为外部工具使用） |
| **dsh-agent-business** | 本仓库 | 商家侧营业内核：商品/订单/支付/交付/售后 + ACS/Agent Card 发布 + 身份字段 | ✅ 已有 |

## 2. 真接步骤（以商家为接入主体）

### 第 0 步：准备

- 公网 HTTPS 店头（`dsh.agent.public_base_url`），well-known 端点可达；
- 选择/自建 AIP 基础设施：按 ACPs `acps-docs` 的 `getting-started` 与部署文档（v2.2 起用 Ansible 的 `image-mode` 或 `host-mode`）拉起 `registry-server / ca-server / discovery-server` 等，或对接已有 ARSP（智能体注册服务商）；
- 商家在注册服务方处完成主体账号（OIDC 登录管理账号）。

### 第 1 步：发布 ACS（插件已做）

```bash
npm run compile -- merchant.json dist
# 产物：dist/acs.json（protocolVersion 02.02、skills、endPoints、securitySchemes）
```

把 `dist/acs.json` 发布到 `https://<店头>/.well-known/acs.json`。插件运行时已直接用 `lib/gbz185.js` 的 `buildAcs` 生成该端点（`GET /.well-known/acs.json`），无需手工维护。

注意：首次提交注册时 `aic` 为 `null`（身份码还没分配，插件不伪造）；`provider` 里的组织/联系人/域名要填成真实主体信息。

### 第 2 步：向 ATR 提交注册（外部）

- 用 `acps-cli` 或 `registry-server` 的接口提交：主体信息 + 店头 ACS（或 ACS 地址）；
- ARSP 审核通过后分配 **AIC**（形态：`1.2.156.3088.<版本>.<ARSP>.<供应商>.<本体>.<实体>.<校验码>`，共 10 段）；
- 从 Registry 获取与账号和 AIC 绑定的 **EAB 凭据**（一次性）。

### 第 3 步：申请证书（外部）

- 用 EAB 凭据经 ACME 流程向 `ca-server` 申请证书（v2.2 默认 Ed25519；旧 RSA/EC 不自动迁移）；
- 证书与私钥放反向代理/网关（或独立 sidecar），**不进 merchant.json**；私钥按 `env://` 或 0600 文件保管。

### 第 4 步：回填身份（插件侧，两行配置）

拿到 AIC 后写回 `merchant.json`：

```json
"dsh": {
  "identity": {
    "code": "1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT",
    "issuer": "某 ARSP 名称",
    "verification": "verified",
    "credential_ref": "env://DSH_AGENT_CREDENTIAL"
  }
}
```

重启/热刷新后，`/.well-known/acs.json` 的 `aic`、Agent Card 扩展的 `dsh_identity_code` / `dsh_identity_verification`、`get_agent_identity` 输出会自动带上。**插件只展示，不核验**；`verification` 以注册服务方结果为准。

### 第 5 步：mTLS 双向认证与身份透传

- 在反代/网关终止 mTLS：校验客户端证书链（AIP CA 信任链），把已验证的对方身份写入请求头（如 `X-Agent-Id`、`X-Agent-Credential`）；
- 商家档案开启写接口身份要求：
  ```json
  "dsh": { "auth": { "require_agent_identity": true, "require_agent_credential": true } }
  ```
  插件对写接口（下单）校验 `X-Agent-Id` 的分层标识格式与 `X-Agent-Credential` 是否存在，并把对方身份写入订单与审计；
- 注意：开启后浏览器人类买家下单也必须携带身份头（适合纯 Agent 店头）；人类 + Agent 混合店头应由网关对浏览器路径注入/豁免，或保持关闭。

### 第 6 步：被发现（ADP / 目录）

- 把店头登记到 `discovery-server`（或由目录侧拉取 `agent-card.json` + `acs.json`）；ADP 支持显式/探索意图匹配与结构化过滤；
- 插件当前能被拉取的是：
  - `/.well-known/agent-card.json`（A2A 技能 + 目录扩展）
  - `/.well-known/utp`（交易原语与模式）
  - `/.well-known/acs.json`（ACPs 能力描述）
  - `/.well-known/agent-description.json`（GB/Z 185.4 描述投影 + 修订记录）
- 在线状态：ACPs 有 AMP（监控/心跳）可选接入；未接入不影响被发现，但发现服务的存活检查会把它当离线。

### 第 7 步：交互适配（插件目前没有的部分）

AIP 交互协议（JSON-RPC over mTLS，v2.2 起支持流式与通知；群组模式走 MQ Inbox）**不是**本插件自带的能力。要真正通过 AIP 被调用，需要一层薄适配器把 AIP 消息映射到插件现有工具：

| AIP 动作 / 任务 | 映射到的插件工具 |
|---|---|
| 能力查询 / 找商品 | `search_catalog` / `get_product` / `check_inventory` |
| 询价 / 还价 | `request_quote` / `counter_offer_quote` / `bind_quote` |
| 下单 | `create_order`（+ `complete_order`） |
| 支付 | `create_checkout` / `get_payment_status` / `confirm_bank_transfer` |
| 交付 / 查询 | `deliver_digital_good` / `track_shipment` / `get_fulfillment_status` |
| 售后 | `raise_dispute` / `request_refund` / `handoff_to_human` |

建议实现形态（后续可加）：`extensions/aip-adapter` —— 用 `acps-sdk`（Python）或自写 Node JSON-RPC 客户端，以 mTLS 连接 `acps-cli`/对端，把 TaskCommand 转成上述工具调用（或调用插件的 REST 面 `create_order`/`create_checkout`）。这一层是**尚未实现**的，不要在对外文案里宣称支持 AIP 交互。

## 3. 验证顺序

```bash
# 1) 插件自检（非官方）
npm run selfcheck -- merchant.json --url https://<店头>

# 2) 确认 well-known 输出
curl -s https://<店头>/.well-known/acs.json | head -c 300
curl -s https://<店头>/.well-known/agent-card.json | head -c 300

# 3) 接入 ACPs 后：按 acps-cli 文档验证注册、证书、发现
# 4) 官方评测：向中国电子技术标准化研究院申请"求索"（AIPBench / AgentBench）
```

## 4. 边界清单（别越线）

- 插件**不**签发 AIC/证书、**不**运营注册/发现服务；这些是 ARSP 与 AIP 基础设施的事；
- 插件只做结构校验，不验 AIC 校验码（校验码含 ARSP 盐值）；
- 插件当前**不支持** AIP 交互协议（JSON-RPC / 流式 / MQ 群组）；
- 对外只能说「已发布 ACS 投影、已回填 AIC、已通过 mTLS 网关对接」，**不能说「已接入 AIP / 通过 AIPBench」**——除非拿到了官方评测报告。
