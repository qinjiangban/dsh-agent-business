# 18 · 中国合规落地说明（等保 / 生成式 AI / PIPL / 信创）

> 面向在境内公网提供服务的中国企业商家。本文是工程口径与检查清单，**不构成法律意见**；具体定级、备案、测评以主管部门与测评机构为准。
>
> 配套：[17-gbz185-alignment.md](17-gbz185-alignment.md)（GB/Z 185 对齐）、[02-cloud-deploy.md](02-cloud-deploy.md)（部署与鉴权）。

## 1. 等保 2.0（网络安全等级保护）

### 1.1 谁的责任

| 角色 | 责任 |
|---|---|
| 云平台 / dsh 托管方 | 机房、网络边界、物理安全、平台侧等保 |
| 商家（本插件部署方） | 业务系统定级备案、账号权限、数据保护、日志留存、应急预案 |

大多数单商家店头会落在**第二级**（一般商业系统）；涉及大量个人信息或关键业务的按测评机构意见可能到**第三级**。流程：定级 → 备案（公安机关）→ 建设整改 → 等级测评（三级必须，二级按属地要求）→ 监督检查。

### 1.2 插件已经做掉的（可写进等保材料）

| 控制项 | 插件实现 |
|---|---|
| 身份鉴别 | 四层权限边界（发现/读公开、写要 API key、管理要 token 或本机）；可选写接口要求对方 `X-Agent-Id`；token 常量时间比较 |
| 访问控制 | 管理面路径白名单；反代后 `X-Forwarded-For` 存在即不认本机（防反代绕过） |
| 安全审计 | `dataDir/audit/YYYY-MM-DD.jsonl` 只追加、0600；每条带 `merchant_id`、有身份码带 `merchant_agent_id`、订单动作带 `counterparty` 身份引用；**不含 PII 原文** |
| 入侵防范 | 按面分桶限流（公开 240 / 读 120 / 写 20 / 管理 60 次每分每 IP）；请求体 1MB 上限；鉴权/限流在读 body 之前 |
| 数据保密性 | 买家姓名/联系方式落盘前加密（`lib/pii.js`）；密钥只接受 `env://`；买家 IP 只存加盐哈希 |
| 数据留存 | `audit.retention_days` 到期清理终态订单及关联记录（`purgeExpired`） |
| 备份与恢复 | 账本与审计均为 `dataDir` 下文件，随宿主卷备份即可；账本重启加载一致 |
| 健康检查 | `GET /healthz` 只回 `{ ok, mode }`，不泄露 merchant_id / uptime |

### 1.3 商家/平台还需要补的

- [ ] 主机加固：最小化端口（只暴露 443 反代入口）、SSH 密钥登录、系统补丁
- [ ] 边界防护：WAF / 云防火墙 / DDoS 基础防护（云平台通常自带）
- [ ] 日志集中留存：审计文件同步到日志服务，留存 **不少于 6 个月**（等保要求）
- [ ] 备份策略：`dataDir` 定期快照 + 恢复演练
- [ ] 漏洞扫描与渗透测试（三级必须）
- [ ] 应急预案与演练记录（支付异常、数据泄露、停服）
- [ ] 账号与权限台账：谁持有 `DSH_ADMIN_TOKEN` / `DSH_MERCHANT_API_KEY`，轮换周期

## 2. 生成式 AI 服务备案 / 算法备案

- **本插件不是生成式 AI 服务提供者**：对外只开确定性 HTTP 端点（商品目录、下单、支付回调、交付、well-known），**不调用任何 LLM，不消耗商家 token**。商家 Agent 的对话面只服务店主本人（见 `docs/references/00-cloud-thesis.md` 的成本模型）。
- **如果商家或 dsh 平台把对话面开放给公众**，由该服务的提供者履行生成式 AI 服务备案 / 算法备案（登记）义务；本插件不替代。
- 已在做的披露：
  - `compliance.ai_disclosure`（默认 `true`）进入 Agent Card 的 `legal.ai_disclosure`；
  - 商品卡页 / 店铺页由商家自行标注"由 AI 提供销售服务"；
  - 后续如果对话面产出生成合成内容，需按《人工智能生成合成内容标识办法》加显式/隐式标识——当前插件不生成内容，不在范围。

## 3. PIPL / 数据安全（最小采集）

| 数据 | 处理方式 |
|---|---|
| 买家姓名 / 联系方式 | 落盘前加密（`lib/pii.js`），只在订单详情对店主解密 |
| 买家 IP | 只存 `sha256(ip:secret)` 前 16 位，用于限流与刷单计数，不存原始 IP |
| 审计 | 只记业务事实与身份标识，**不记 PII 原文** |
| 商品/订单/账本 | 全部留在商家自己的 `dataDir`，不上传任何中心平台 |
| 目录（agentbus.top） | 只收店头 URL、品类、商品卡快照；账本与订单永不出店 |
| 跨境 | 数据留在商家实例所在区域；如需跨境传输，由商家另行做安全评估/标准合同 |

## 4. 发票、对公转账、电子合同（2026-12-18 已实现，真实开票/银行仍由商家外部完成）

| 能力 | 插件侧实现 | 仍需商家/外部完成 |
|---|---|---|
| 电子发票（数电票）请求 | `b2b.invoice` 配置（类型/抬头/税号/邮箱）；`create_order` 接受 `invoice: { title, tax_no?, email?, type? }` 并校验格式，挂在订单 `invoice_request`；审计只记 `invoice_requested` 布尔（不含抬头/税号原文） | 真实开票由商家财务系统或销项发票平台完成；插件不接税控 |
| 对公转账 / 账期 | `payments.rails` 新增 `kind: "bank_transfer"` + `b2b.bank_transfer`（户名/开户行/账号/账期天数）；收银台返回收款账户与转账备注要求；`confirm_bank_transfer` 凭银行流水号幂等入账（同一流水号重复确认返回原结果，挪用到别的订单返回 `TRANSPORT.IDEMPOTENCY_CONFLICT`） | 真实到账由商家查银行流水确认；插件只把确认结果入账，不直连银行 |
| 电子合同 / 签章 | `b2b.contract.required_above` 门槛：订单总额达到门槛必须提供 `contract_ref`，否则 `B2B.CONTRACT_REQUIRED`；合同编号随订单保存 | 合同起草/签署/存证由外部电子签平台完成；插件只做门槛校验与留痕 |

配置样例（`merchant.json`）：

```json
"b2b": {
  "invoice": { "enabled": true, "type": "digital_invoice" },
  "bank_transfer": {
    "enabled": true,
    "account_name": "示例科技有限公司",
    "bank_name": "招商银行上海分行",
    "account_no": "6225880000000000",
    "terms_days": 15
  },
  "contract": { "required_above": "10000.00" }
},
"payments": {
  "rails": [{ "rail_id": "bank", "kind": "bank_transfer", "status": "connected" }]
}
```

## 5. 信创 / 国产化

- 插件**纯 JS、零运行时依赖**，无需编译原生模块，可直接在麒麟 / 统信 + 鲲鹏 / 海光（Node.js 官方或厂商构建）上运行；
- 数据库：账本用文件（`dataDir`），不依赖外部 DB；审计为 JSONL；
- 部署前核对：Node.js 版本（建议 ≥ 20）、宿主 dsh 版本（`engines.dsh` 声明 `>=0.2.2-rc.0 <0.3.0`）。

## 6. 上线前检查清单

```text
[ ] merchant.json：merchant.legal_name / jurisdiction 已填
[ ] dsh.identity（如有）：code / issuer / verification 与实际一致，credential_ref 为 env://
[ ] 环境变量：DSH_MERCHANT_API_KEY、DSH_ADMIN_TOKEN、DSH_WEBHOOK_SECRET 已配
[ ] 反代：HTTPS、转发头、管理面不直出公网（或强制 admin token）
[ ] npm run selfcheck -- --url https://<域名> 通过（FAIL=0）
[ ] 审计日志已接入集中留存（≥6 个月）
[ ] dataDir 已纳入备份
[ ] AI 披露文案已上商品卡 / 店铺页
[ ] （如开放对话面）生成式 AI 服务备案已办理
[ ] （如需三级等保）测评机构已预约
```
