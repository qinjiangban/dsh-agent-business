# 17 · GB/Z 185 智能体互联对齐（P0–P2 落地说明）

> 依据：GB/Z 185—2026《人工智能 智能体互联》七部分（2026-05-22 发布，国家标准化指导性技术文件）。
> 相关：《人工智能 智能体身份标识码》强制性国标项目尚在公示期（2026-12-02 至 2027-01-01），**未正式实施**；本插件按其方向预留身份字段，不宣称已满足强制要求。
>
> **表述纪律**：只能说「按 GB/Z 185 的类别做了投影 / 对齐」，**不能说「通过 GB/Z 185 认证」**——GB/Z 是指南性文件，官方评测归中国电子技术标准化研究院"求索"评测基准体系。

## 0. 一句话

核心业务（账本、订单、支付核验、交付、争议、UTP）**一行不改**；国标相关全部做成从 `merchant.json` **投影**出来的适配层（`lib/gbz185.js`），单一数据源不变。

## 1. 标准生命周期 → 插件落点

| GB/Z 185 环节 | 插件落点 | 对外可见面 |
|---|---|---|
| 185.1 总体架构 | 五域角色对应：商家域（账本）/ 发现域（well-known）/ 管理域（admin API）/ 互联域（A2A/UTP/ACS）/ 资源域（商品目录） | — |
| 185.2 身份码 | `dsh.identity.code`（AIC/OID 形态）；`isAicCode()` 结构判定（**不验校验码**） | Agent Card 扩展、`get_agent_identity`、ACS `aic` |
| 185.3 身份管理 | `verification`（`unverified/pending/verified`）+ `credential_ref`（`env://`）；`dsh.auth.require_agent_identity` / `require_agent_credential`；审计带双方身份 | `/.well-known/agent-description.json`、审计流、写接口 401 |
| 185.4 智能体描述 | `buildAgentDescription()`：功能 / 权限 / 服务范围 / 端点 + 修订号与变更记录 | `/.well-known/agent-description.json`、`get_agent_description`、`dist/agent-description.json` |
| 185.5 智能体发现 | Agent Card 扩展带 `dsh_identity_verification`；目录服务索引并在检索/MCP 输出带验证状态 | `/.well-known/agent-card.json` |
| 185.6 智能体交互 | 仍由 A2A Card + UTP 承担；AIP 交互协议（JSON-RPC/mTLS/群组）未实现，见 §6 | — |
| 185.7 工具调用 | `lib/tool-catalog.js`（40 条：35 核心营业 + `merchant_add_item` + 4 个可选目录上架）+ `buildToolManifest()` | `dist/tools.json` |

## 2. P0 落地（已完成）

### 2.1 身份字段补全

`merchant.json`：

```json
"dsh": {
  "identity": {
    "code": "1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT",
    "issuer": "某智能体注册服务方",
    "issued_at": "2026-12-01",
    "verification": "pending",
    "credential_ref": "env://DSH_AGENT_CREDENTIAL"
  }
}
```

| 字段 | 规则 |
|---|---|
| `code` | 可选。OID 分层结构（形如 `1.2.156.…`）；AIC 形态为 `1.2.156.3088.<版本>.<注册服务商>.<供应商>.<本体>.<实体>.<校验码>` 共 10 段 |
| `issuer` / `issued_at` | 可选。发放机构与时间 |
| `verification` | `unverified`（默认）/ `pending` / `verified`。**商家自述**，插件只展示不核验 |
| `credential_ref` | 可选。只接受 `env://变量名`，凭证内容不进 merchant.json；对外只暴露 `credential_configured: true/false` |

**边界**：插件不发放身份码、不解析语义、不验校验码（校验码含各注册服务商盐值，插件没有）。`verified` 不带来任何额外权限。

### 2.2 智能体描述投影（185.4）

`GET /.well-known/agent-description.json`（营业模式下动态生成）：

```json
{
  "schema": "…/specs/agent-description/1.0",
  "standard": "GB/Z 185.4—2026 投影（…）",
  "agent": { "agentbus_id": "…", "name": "…", "legal_name": "…", "description": "…" },
  "identity": { "national_agent_id": "…", "issuer": "…", "verification": "pending", "credential_configured": true, "aic_format": "aic_oid" },
  "provider": { "name": "…", "jurisdiction": "CN", "support_hours": "…", "contact": null },
  "functions": [{ "id": "utp.source", "name": "商品发现与查询", "enabled": true, "tools": ["…"] }],
  "permissions": {
    "scopes": [{ "primitive": "utp.pay", "scope": "pay:initiate", "required": true }],
    "auth": { "read": "public", "write": "api_key", "admin": "admin_token_or_local", "require_agent_identity": false, "require_agent_credential": false }
  },
  "service_scope": { "regions": [], "hours": null, "timezone": "Asia/Shanghai", "currency": "CNY", "languages": ["zh-CN"], "fulfillment": ["download"], "catalog_count": 2, "max_order_amount": "500.00", "max_discount_pct": 10 },
  "endpoints": { "agent_card": "…", "utp_profile": "…", "agent_description": "…", "acs": "…", "catalog": "…", "storefront": "…" },
  "revision": 3,
  "revision_id": "sha256:…",
  "updated_at": "…",
  "changelog": [{ "revision": 3, "at": "…", "digest": "sha256:…", "changes": ["service_scope"] }]
}
```

### 2.3 描述变更记录（185.4，P1 项一并落地）

- 状态文件：`<dataDir>/agent-description-state.json`（0600），只存摘要、快照与最近 20 条历史；
- **只有正文变了才升修订号**（仅 `updated_at` 变化不升版），避免每次请求制造"新版本"；
- 变更区块按顶层键比对：`agent / identity / provider / functions / permissions / service_scope / endpoints`；
- `runtime.refresh()`（重读 merchant.json、上新、改支付轨道）会触发一次记录；well-known 请求也会触发；
- 纯内存模式（无 dataDir）修订号恒为 1，不落盘。

### 2.4 工具清单（185.7）

- 元数据表：`lib/tool-catalog.js`（40 条：35 核心营业 + `merchant_add_item` + 4 个可选目录上架；引导模式另有 `merchant_create` / `bootstrap_merchant` / `get_agent_identity` / `merchant_audit` 4 个工具）；
- `dist/tools.json` 由 `npm run compile` 生成：名称、分类、功能描述、`utp_action`、`read_only`、`idempotent`、`approval_required`、`tier_gate`、`always_available`、`parameters`（JSON Schema）；
- **只列当前档位实际注册的工具**（始终注册工具 + 白名单），不把未注册工具写进清单；
- 一致性由测试守住：`tests/gbz185.test.mjs` 解析 `lib/tools.js` 源码，工具名与目录必须一一对应，漏登记即失败。

### 2.5 审计带身份码

- 每条审计记录自动带 `merchant_id`，有身份码时带 `merchant_agent_id`；
- 订单相关动作（`order.created` / `order.completed` / `payment.verified` / `delivery.issued` / `refund.requested` / `refund.issued`）带 `counterparty`：`{ national_agent_id?, agentbus_id?, agent_id?, credential_present? }`；
- 对方身份来源：`create_order` 的 `buyer` 对象（`national_agent_id` / `agentbus_id`），或购物卡下单请求头 `X-Agent-Id` / `X-Agentbus-Id`；
- **审计只记标识，不记姓名与联系方式原文**（测试断言）。

## 3. P1 落地（已完成）

### 3.1 双向身份鉴别（185.3）

入站（可选，默认关闭，不影响人类买家）：

```json
"dsh": { "auth": { "require_agent_identity": true, "require_agent_credential": true } }
```

| 请求头 | 要求 | 失败码 |
|---|---|---|
| `X-Agent-Id` | 开启后写接口必带；分层标识格式（OID/AIC 形态） | `AGENT_ID_REQUIRED` / `AGENT_ID_INVALID`（401） |
| `X-Agent-Credential` | 开启 `require_agent_credential` 后必带（只验存在） | `AGENT_CREDENTIAL_REQUIRED`（401） |

**注意**：开启后浏览器购物卡下单也必须带 `X-Agent-Id`（适合纯 Agent 店头或由网关统一注入）；插件只验「有没有、格式对不对」，**凭证真伪核验归身份注册服务方**，不要把它当成已实现的签名验证。

出站：市场请求（上架 / 下架 / 同步）自动附 `X-Agent-Id`（商家身份码）与 `X-Agentbus-Id`（商家 ID）；只发标识，不发凭证与业务数据。

### 3.2 发现面带验证状态（185.5）

- Agent Card 目录扩展新增 `dsh_identity_verification`（`unverified/pending/verified`；无身份码时为 `null`，避免"空身份 + verified"误读）；
- 目录侧读取该字段并索引，检索 / MCP 输出带 `identity_verification`；**只读展示，不参与排序，不做信任背书**。

### 3.3 描述修订号

见 §2.3。

## 4. P2 落地（已完成 / 已界定）

### 4.1 对接 AIP 开源参考实现（ACPs）

- 背景：AIP 智能体互联协议参考实现（开放原子开源基金会 AIP-PUB 社区，AtomGit `AIP-PUB/ACPs-community`，v2.x）是 GB/Z 185 的配套开源实现，包含 AIC / ACS / ATR / ADP / AIP / AMP / AAC 等子协议；
- 本插件提供 **ACS（Agent Capability Specification）投影**：`GET /.well-known/acs.json` 与 `dist/acs.json`；
  - 字段：`aic / active / lastModifiedTime / protocolVersion(02.02) / name / description / version / webAppUrl / provider / securitySchemes / endPoints / capabilities / skills / defaultInputModes / defaultOutputModes`；
  - `skills` 来自在售商品，`endPoints` 指向本店 REST 面，`securitySchemes` 反映真实启用的鉴权方式；
  - **`aic` 只有商家通过 AIP 注册服务（ATR）取得身份码后才有值，插件不伪造**；
- **不代劳的部分**：ATR 可信注册、CA 证书签发（Ed25519 / EAB / ACME）、mTLS 双向认证、ADP 发现服务、AIP 交互协议（JSON-RPC / SSE / 群组 MQ）——这些由 AIP 的 `registry-server / ca-server / discovery-server` 负责，插件只作为商家侧被采集对象。
- 对接顺序：商家先向 AIP 注册服务提交 ACS（`dist/acs.json`）→ 取得 AIC 与证书 → 把 AIC 填回 `dsh.identity.code` → 重新编译发布，`acs.aic` 与 Agent Card 自动带上。

### 4.2 自检工具（不冒充官方评测）

```bash
npm run selfcheck                       # 检查 examples/merchant.example.json
node scripts/selfcheck-gbz185.mjs merchant.json
node scripts/selfcheck-gbz185.mjs merchant.json --url https://shop.example.com
```

检查项：身份码结构、核验状态、凭证引用、描述投影与修订、工具清单、ACS、审计带身份、可选 well-known 可达（5 个端点）。

输出 `PASS / WARN / FAIL / SKIP` 与合计；有 FAIL 时退出码 1。脚本首行明确写着"**非官方评测，不构成认证**"。

官方评测：中国电子技术标准化研究院"求索"人工智能国家标准评测基准体系（含智能体测评基准与智能体互联评测工具集）。申请与材料准备见 `docs/references/18-china-compliance.md`。

### 4.3 合规文档

见 `docs/references/18-china-compliance.md`：等保 2.0、生成式 AI 备案、PIPL 最小采集、发票 / 对公 / 电子合同现状与建议。

## 5. 新增 / 变更的对外端点

| 端点 | 内容 | 鉴权 |
|---|---|---|
| `GET /.well-known/agent-description.json` | GB/Z 185.4 描述投影（含修订号与变更记录） | 公开 |
| `GET /.well-known/acs.json` | AIP/ACPs ACS 投影 | 公开 |
| `GET /.well-known/agent-card.json` | 新增 `dsh_identity_verification` | 公开 |
| 写接口（`POST /cards/:id/order`） | 可选要求 `X-Agent-Id`（+ `X-Agent-Credential`） | 依 `dsh.auth.require_agent_identity` |
| `npm run compile` 产物 | 新增 `agent-description.json`、`acs.json`、`tools.json` | — |

## 6. 还没做的（诚实清单）

| 项 | 状态 | 说明 |
|---|---|---|
| AIC 校验码验证 | ❌ | 需要注册服务商盐值与算法参数；插件只做结构判定 |
| 凭证真伪核验（VC / 证书链） | ❌ | 归身份注册服务方；插件只验请求头存在与格式 |
| AIP 交互协议（JSON-RPC / mTLS / 群组 MQ） | ❌ | 由 AIP SDK 与基础设施承担；插件当前对外仍是 A2A Card + UTP + REST |
| AIP 注册 / CA / 发现服务对接 | ❌ | 需要真实 AIP 基础设施与商家账号；本插件只提供被采集的 ACS 文档 |
| 求索官方评测 | ❌ | 需向中国电子技术标准化研究院申请；本仓库只提供自检脚本 |
| 智能体审计 / 交易国标 | — | 标准仍在研制，插件先按可审计的最小字段落地 |

## 7. 三条红线

1. **不发放、不冒充国家身份码**——`dsh.identity` 只记录商家从注册服务方取得的标识；
2. **不宣称"通过 GB/Z 185 认证"**——只说"按 GB/Z 185 的类别做了投影"；
3. **不为国标重写核心**——交易层（UTP / Mandate / 账本）保持现状，国标只加投影层。
