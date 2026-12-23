/**
 * GB/Z 185—2026《人工智能 智能体互联》适配层（投影，不改业务核心）。
 *
 * 纪律：
 * - 只从 merchant.json 与账本投影出标准所需的结构，不二次维护数据；
 * - 不发放身份码、不判定凭证真伪——身份码归身份注册服务方，核验归其与目录；
 * - 不宣称"通过 GB/Z 185 认证"：GB/Z 是指导性技术文件，官方评测归"求索"；
 * - 字段口径见 docs/references/17-gbz185-alignment.md。
 *
 * 产出三份对外文档：
 * - Agent Description（185.4 投影）：/.well-known/agent-description.json
 * - Tool Manifest（185.7 投影）：dist/tools.json
 * - ACS（AIP/ACPs 能力描述投影，对接开源参考实现）：/.well-known/acs.json
 *
 * @module dsh-agent-business/lib/gbz185
 */

import { createHash } from 'node:crypto'
import { UTP_PRIMITIVES, TIER_TOOLS, TIER_GATES } from './schema.js'
import { UTP_TOOL_MAP, UTP_ACTION_MAP, PRIMITIVE_DECL, REST_API_PATH } from './a2a.js'
import { TOOL_CATALOG, BOOTSTRAP_TOOL_CATALOG, ALWAYS_REGISTERED_TOOLS } from './tool-catalog.js'
import { authConfigOf } from './auth.js'

export const AGENT_DESCRIPTION_PATH = '/.well-known/agent-description.json'
export const ACS_PATH = '/.well-known/acs.json'
export const AGENT_DESCRIPTION_SCHEMA = 'https://github.com/qinjiangban/dsh-agent-business/specs/agent-description/1.0'
export const TOOL_MANIFEST_SCHEMA = 'https://github.com/qinjiangban/dsh-agent-business/specs/tool-manifest/1.0'

/** 对齐的标准版本（只作引用，不表示认证）。 */
export const GBZ185_REFERENCES = {
  architecture: 'GB/Z 185.1—2026 人工智能 智能体互联 第1部分：总体架构',
  identity_code: 'GB/Z 185.2—2026 人工智能 智能体互联 第2部分：身份码',
  identity_management: 'GB/Z 185.3—2026 人工智能 智能体互联 第3部分：身份管理',
  description: 'GB/Z 185.4—2026 人工智能 智能体互联 第4部分：智能体描述',
  discovery: 'GB/Z 185.5—2026 人工智能 智能体互联 第5部分：智能体发现',
  interaction: 'GB/Z 185.6—2026 人工智能 智能体互联 第6部分：智能体交互',
  tool_invocation: 'GB/Z 185.7—2026 人工智能 智能体互联 第7部分：智能体工具调用',
}

/** AIP/ACPs ACS 协议版本（参考实现 v2.x 的 protocolVersion 写法）。 */
export const AIP_ACS_PROTOCOL_VERSION = '02.02'

const PRIMITIVE_LABELS = {
  source: '商品发现与查询',
  negotiate: '询价与议价',
  purchase: '下单与交易边界',
  pay: '支付发起与核验',
  fulfill: '履约与交付',
  resolve: '售后与争议解决',
}

function baseUrlOf(merchant) {
  const agent = merchant?.dsh?.agent ?? {}
  return String(agent.service_endpoint || agent.public_base_url || '').replace(/\/+$/, '')
}

/**
 * AIC（AIP/ACPs 智能体身份码）结构判定。
 *
 * 规范形态：1.2.156.3088.<版本>.<注册服务商>.<供应商>.<本体序列号>.<实体序列号>.<校验码>
 * 校验码由各注册服务商按约定算法（含 ARSP 盐值）生成，插件没有盐值，
 * 因此这里**只做结构判定，不校验校验码**——不假装能验真。
 */
export function isAicCode(code) {
  if (typeof code !== 'string') return false
  const parts = code.split('.')
  if (parts.length !== 10) return false
  if (parts[0] !== '1' || parts[1] !== '2' || parts[2] !== '156' || parts[3] !== '3088') return false
  if (!parts.slice(4).every((p) => /^[0-9A-Za-z]+$/.test(p))) return false
  return parts[9].length === 4
}

/** 国标身份信息的对外视图（不含 credential_ref 原文，只给是否已配置）。 */
export function identityView(merchant) {
  const id = merchant?.dsh?.identity ?? {}
  const hasCode = typeof id.code === 'string' && id.code !== ''
  return {
    national_agent_id: hasCode ? id.code : null,
    issuer: id.issuer ?? null,
    issued_at: id.issued_at ?? null,
    verification: hasCode ? (id.verification ?? 'unverified') : null,
    credential_configured: typeof id.credential_ref === 'string' && id.credential_ref.startsWith('env://'),
    aic_format: hasCode ? (isAicCode(id.code) ? 'aic_oid' : 'oid_other') : null,
  }
}

/** 键排序的稳定序列化：同一份内容永远得到同一摘要。 */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`
}

/**
 * 智能体描述的内容摘要（不含 revision / updated_at / changelog）。
 * 描述正文变了摘要才变——用于 185.4 的变更记录（修订号）。
 */
export function descriptionDigest(doc) {
  const { revision_id: _rid, revision: _rev, updated_at: _at, changelog: _log, ...stable } = doc ?? {}
  return `sha256:${createHash('sha256').update(stableStringify(stable)).digest('hex')}`
}

/**
 * 构造智能体描述（GB/Z 185.4 投影）。
 * 分三组对应标准要求公示的内容：功能（functions）、权限（permissions）、服务范围（service_scope）。
 * 与 Agent Card / UTP Profile 并存，互不替代：Agent Card 给 A2A 客户端，
 * UTP Profile 给交易对手方，本描述给目录与合规审查。
 */
export function buildAgentDescription(merchant, { now = new Date().toISOString() } = {}) {
  const m = merchant ?? {}
  const base = baseUrlOf(m)
  const identity = identityView(m)
  const auth = authConfigOf(m)
  const utp = m.utp ?? {}
  const catalog = Array.isArray(m.catalog) ? m.catalog.filter((i) => i && i.status !== 'inactive') : []

  const functions = UTP_PRIMITIVES.map((k) => ({
    id: `utp.${k}`,
    name: PRIMITIVE_LABELS[k] ?? k,
    enabled: utp.primitives?.[k] !== false,
    tools: (UTP_TOOL_MAP[k] ?? []).slice(),
  }))

  const scopes = UTP_PRIMITIVES.filter((k) => utp.primitives?.[k] !== false)
    .map((k) => {
      const d = PRIMITIVE_DECL[k] ?? {}
      return d.scope ? { primitive: `utp.${k}`, scope: d.scope, required: d.required === true } : null
    })
    .filter(Boolean)

  const requireAgentIdentity = m.dsh?.auth?.require_agent_identity === true
  const permissions = {
    scopes,
    auth: {
      read: auth.requireReadAuth ? 'api_key' : 'public',
      // 写面两种凭证：购物卡下单用卡令牌，程序化写接口用 Bearer API key。
      // 不虚构"必须 api_key"——购物卡那条路本来就不带商家密钥。
      write: auth.apiKey
        ? requireAgentIdentity
          ? 'card_token_or_api_key+agent_identity'
          : 'card_token_or_api_key'
        : 'card_token',
      admin: auth.adminToken ? 'admin_token_or_local' : 'local_only',
      require_agent_identity: requireAgentIdentity,
      require_agent_credential: m.dsh?.auth?.require_agent_credential === true,
    },
  }

  const service_scope = {
    regions: Array.isArray(m.merchant?.service_area) ? m.merchant.service_area.slice() : [],
    hours: m.merchant?.support?.hours ?? null,
    timezone: m.merchant?.timezone ?? null,
    currency: m.merchant?.currency ?? null,
    languages: ['zh-CN'],
    fulfillment: [...new Set(catalog.map((i) => i.fulfillment).filter(Boolean))],
    catalog_count: catalog.length,
    max_order_amount: m.limits?.max_order_amount ?? null,
    max_discount_pct: m.limits?.max_discount_pct ?? null,
  }

  const ep = (p) => (base ? `${base}${p}` : null)
  const endpoints = {
    agent_card: ep('/.well-known/agent-card.json'),
    utp_profile: ep('/.well-known/utp'),
    agent_description: ep(AGENT_DESCRIPTION_PATH),
    acs: ep(ACS_PATH),
    catalog: ep(`${REST_API_PATH}/cards/catalog.json`),
    storefront: ep(`${REST_API_PATH}/storefront`),
  }

  const doc = {
    schema: AGENT_DESCRIPTION_SCHEMA,
    standard: 'GB/Z 185.4—2026 投影（功能 / 权限 / 服务范围；非逐字段合规声明）',
    agent: {
      agentbus_id: m.merchant?.id ?? null,
      name: m.merchant?.name ?? null,
      legal_name: m.merchant?.legal_name ?? null,
      description: m.merchant?.intro ?? null,
      agent_version: m.dsh?.agent?.agent_id ?? null,
    },
    identity,
    provider: {
      name: m.merchant?.legal_name ?? m.merchant?.name ?? null,
      jurisdiction: m.merchant?.jurisdiction ?? null,
      support_hours: m.merchant?.support?.hours ?? null,
      contact: m.merchant?.support?.contact ?? null,
    },
    functions,
    permissions,
    service_scope,
    endpoints,
    updated_at: now,
  }
  doc.revision_id = descriptionDigest(doc)
  return doc
}

/**
 * 构造工具清单（GB/Z 185.7 投影）：当前档位实际注册的工具 + 参数 schema + 权限边界。
 * 与运行时注册保持一致（always 工具 + 白名单），不把未注册的工具写进清单。
 */
export function buildToolManifest(merchant, { now = new Date().toISOString() } = {}) {
  const m = merchant ?? {}
  const tier = m.capabilities?.tier ?? 'guided_sales'
  const whitelist = Array.isArray(m.capabilities?.tools) ? m.capabilities.tools : TIER_TOOLS[tier] ?? []
  const enabled = new Set([...ALWAYS_REGISTERED_TOOLS, ...whitelist])

  const decorate = (t) => ({
    name: t.name,
    category: t.category,
    description: t.description,
    utp_action: UTP_ACTION_MAP[t.name] ?? null,
    read_only: t.read_only,
    idempotent: t.idempotent,
    approval_required: t.approval_required,
    tier_gate: TIER_GATES[t.name] ?? null,
    always_available: ALWAYS_REGISTERED_TOOLS.includes(t.name),
    parameters: t.parameters,
  })

  const tools = TOOL_CATALOG.filter((t) => enabled.has(t.name)).map(decorate)

  return {
    schema: TOOL_MANIFEST_SCHEMA,
    standard: 'GB/Z 185.7—2026 投影（工具名称 / 功能 / 输入格式 / 权限边界）',
    generated_by: 'dsh-agent-business',
    generated_at: now,
    agent: {
      merchant_id: m.merchant?.id ?? null,
      name: m.merchant?.name ?? null,
      national_agent_id: m.dsh?.identity?.code ?? null,
    },
    tier,
    count: tools.length,
    tools,
    bootstrap_tools: BOOTSTRAP_TOOL_CATALOG.map(decorate),
  }
}

/**
 * 构造 AIP/ACPs 智能体能力描述（ACS）投影，发布到 /.well-known/acs.json。
 *
 * 对齐 ACPs 开源参考实现（GB/Z 185 配套）的 ACS 对象：
 * aic / active / lastModifiedTime / protocolVersion / name / description / version /
 * provider / securitySchemes / endPoints / capabilities / skills / defaultInputModes / defaultOutputModes。
 *
 * 边界：aic 只有商家在身份注册服务方拿到身份码后才有值，插件不伪造；
 * ATR 注册、CA 证书签发、mTLS 由 AIP 的 registry-server / ca-server 负责，插件不代劳。
 */
export function buildAcs(merchant, { now = new Date().toISOString(), pluginVersion = '0.3.0' } = {}) {
  const m = merchant ?? {}
  const base = baseUrlOf(m)
  const identity = identityView(m)
  const auth = authConfigOf(m)
  const active = (Array.isArray(m.catalog) ? m.catalog : []).filter((i) => i && i.status !== 'inactive')

  const securitySchemes = [
    {
      type: 'apiKey',
      in: 'header',
      name: 'X-Card-Token',
      description: '购物卡下单令牌：绑定商品、2 小时有效（也可用请求体 card_token 字段）',
    },
  ]
  if (auth.apiKey) {
    securitySchemes.push({
      type: 'http',
      scheme: 'bearer',
      description: '程序化写接口 API key（DSH_MERCHANT_API_KEY），用于 MCP / UTP REST 投影等机器调用',
    })
  }
  if (m.dsh?.auth?.require_agent_identity === true) {
    securitySchemes.push({
      type: 'apiKey',
      in: 'header',
      name: 'X-Agent-Id',
      description: '写接口要求的对方智能体身份码（AIC）',
    })
  }

  const endPoints = base
    ? [
        {
          url: `${base}${REST_API_PATH}`,
          transport: 'HTTP_JSON',
          security: securitySchemes.map((s) => (s.type === 'http' ? 'http' : s.name)),
        },
      ]
    : []

  return {
    aic: identity.national_agent_id,
    active: true,
    lastModifiedTime: now,
    protocolVersion: AIP_ACS_PROTOCOL_VERSION,
    name: m.merchant?.name ?? '',
    description: m.merchant?.intro ?? `${m.merchant?.name ?? ''} 的智能体商家`,
    version: pluginVersion,
    ...(base ? { webAppUrl: `${base}${REST_API_PATH}/storefront` } : {}),
    provider: {
      organization: m.merchant?.legal_name ?? m.merchant?.name ?? null,
      url: base || null,
      ...(m.merchant?.support?.contact ? { contact: m.merchant.support.contact } : {}),
    },
    securitySchemes,
    endPoints,
    capabilities: { streaming: false, notification: false, messageQueue: [] },
    skills: active.map((i) => ({
      id: i.item_id,
      name: i.name,
      description: i.description ?? '',
      version: '1.0.0',
      tags: [i.type, `fulfillment:${i.fulfillment ?? 'unspecified'}`],
      examples: [`${i.name} 多少钱？`, `我要买 ${i.name}`],
      inputModes: ['text'],
      outputModes: ['text'],
    })),
    defaultInputModes: ['text'],
    defaultOutputModes: ['text'],
  }
}
