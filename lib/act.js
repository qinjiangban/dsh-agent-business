/**
 * ACT 2.1（Agentic Commerce Trust Protocol）四域信任元数据投影（零依赖）。
 *
 * 将商家自持档案（merchant.json）投影为 ADD / CID / PSD / TSD 四域能力声明：
 *   - ADD (Authorization & Delegation Domain)：委托授权与 Mandate / 身份约束；
 *   - CID (Commerce Interaction Domain)：发现、商品与交互端点及交易特性；
 *   - PSD (Payment Services Domain)：非托管收单、用户确认、回调/回跳、退款/关单支持；
 *   - TSD (Trust Services Domain)：审计流、HMAC 证据包与信用关联（TSD-CRD，不伪造信用）。
 *
 * 诚实表述：本投影仅是商家侧自我声明，不代表已通过 ACT 官方一致性认证。
 *
 * @module dsh-agent-business/lib/act
 */

import {
  REST_API_PATH,
  MCP_PATH,
  UTP_REST_PREFIX,
  A2A_PATH,
  ALIPAY_RETURN_PATH,
  ACT_PROFILE_PATH,
} from './constants.js'
import { AGENT_DESCRIPTION_PATH, ACS_PATH, identityView } from './gbz185.js'

export const ACT_SPEC_VERSION = '2.1'
export { ACT_PROFILE_PATH }

const mkUrl = (base, path) => (base ? `${base}${path}` : path)

/**
 * 构造 ACT 2.1 四域信任元数据声明（发布到 /.well-known/act-profile.json）。
 */
export function buildActProfile(merchant, { pluginVersion = '0.4.0' } = {}) {
  const m = merchant?.merchant ?? {}
  const base = (merchant?.dsh?.agent?.service_endpoint || merchant?.dsh?.agent?.public_base_url || '').replace(/\/+$/, '')
  const mk = merchant?.utp?.mandate_keys ?? {}
  const delegationKeysConfigured = Boolean(
    mk.merchant_public_key_ref ||
      mk.merchant_public_key ||
      mk.user_public_key_ref ||
      mk.checkout_public_key ||
      mk.agent_public_key_ref ||
      mk.payment_public_key,
  )
  const rails = Array.isArray(merchant?.payments?.rails) ? merchant.payments.rails : []
  const auth = merchant?.dsh?.auth ?? {}
  const idView = identityView(merchant)
  const attestations = Array.isArray(merchant?.dsh?.attestations) ? merchant.dsh.attestations : []
  const hasCreditClaim = Boolean(idView?.national_agent_id) || attestations.length > 0

  return {
    protocol: 'ACT',
    version: ACT_SPEC_VERSION,
    conformance_status: 'self_declared_projection',
    disclaimer:
      '本声明由商家自持插件按 ACT 2.1 四域（ADD/CID/PSD/TSD）结构投影生成，不构成官方认证或信用背书。',
    plugin_version: pluginVersion,
    merchant: {
      id: m.id ?? null,
      name: m.name ?? null,
      legal_name: m.legal_name ?? null,
      jurisdiction: m.jurisdiction ?? null,
      currency: m.currency ?? null,
    },
    domains: {
      ADD: {
        name: 'Authorization & Delegation Domain',
        mandate_format: 'sd-jwt+kb',
        delegation_keys_configured: delegationKeysConfigured,
        supported_vcts: ['mandate.checkout.1', 'mandate.payment.1', 'mandate.operation.1'],
        require_agent_identity: auth.require_agent_identity === true,
        require_agent_credential: auth.require_agent_credential === true,
        limits: {
          max_order_amount: merchant?.limits?.max_order_amount ?? null,
          max_discount_pct: merchant?.limits?.max_discount_pct ?? null,
          refund_requires_approval_above: merchant?.limits?.refund_requires_approval_above ?? null,
        },
      },
      CID: {
        name: 'Commerce Interaction Domain',
        discovery_endpoints: {
          agent_card: mkUrl(base, '/.well-known/agent-card.json'),
          utp_profile: mkUrl(base, '/.well-known/utp'),
          agent_description: mkUrl(base, AGENT_DESCRIPTION_PATH),
          acs: mkUrl(base, ACS_PATH),
          act_profile: mkUrl(base, ACT_PROFILE_PATH),
          storefront: mkUrl(base, `${REST_API_PATH}/storefront`),
          catalog_json: mkUrl(base, `${REST_API_PATH}/cards/catalog.json`),
        },
        interaction_endpoints: {
          a2a: mkUrl(base, A2A_PATH),
          utp_rest: mkUrl(base, UTP_REST_PREFIX),
          ...(merchant?.dsh?.mcp?.enabled === true ? { mcp: mkUrl(base, MCP_PATH) } : {}),
        },
        features: {
          multi_item_cart: true,
          coupons: Array.isArray(merchant?.promotions?.coupons) && merchant.promotions.coupons.length > 0,
          shipping_templates: Boolean(merchant?.shipping),
          negotiation: merchant?.utp?.primitives?.negotiate !== false,
          two_phase_order: true,
        },
      },
      PSD: {
        name: 'Payment Services Domain',
        custody: 'non_custodial',
        user_confirmation_required: true,
        webhook_endpoint: mkUrl(base, '/webhook/payments'),
        alipay_return_endpoint: mkUrl(base, `${REST_API_PATH}${ALIPAY_RETURN_PATH}`),
        rails: rails.map((r) => ({
          rail_id: r?.rail_id ?? null,
          kind: r?.kind ?? null,
          status: r?.status ?? null,
          sandbox: r?.config?.sandbox === true,
          callback_verified: r?.callback_verified === true,
          refund_bridge_supported: r?.kind === 'alipay_aipay' || r?.kind === 'wechat_aipay',
          close_trade_supported: r?.kind === 'alipay_aipay',
        })),
      },
      TSD: {
        name: 'Trust Services Domain',
        audit_log: {
          format: 'append-only-jsonl',
          pii_redacted: true,
          retention_days: merchant?.audit?.retention_days ?? null,
        },
        evidence_bundle: {
          canonicalization: 'RFC8785-JCS',
          digest: 'sha256',
          signature: 'hmac-sha256',
        },
        credit_association: {
          subprotocol: 'TSD-CRD',
          status: hasCreditClaim ? 'declared' : 'unconfigured',
          identity: idView,
          attestations: attestations.map((a) => ({
            type: a?.type ?? null,
            reference: a?.reference ?? null,
          })),
          delivery_receipt_template: merchant?.dsh?.delivery?.receipt_endpoint ?? null,
          note: hasCreditClaim
            ? '身份与凭证引用仅按商家配置透传，真伪由签发方或注册服务核验。'
            : '未配置外部身份码或证明引用；插件不伪造 ASSOCIATED_CREDIT 信用背书。',
        },
      },
    },
  }
}
