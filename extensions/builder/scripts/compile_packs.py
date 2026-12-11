#!/usr/bin/env python3
"""把 merchant.json 编译成多平台适配包（单一数据源 → 多平台，自动降级）。

用法:
    python3 compile_packs.py merchant.json --out dist
    python3 compile_packs.py merchant.json --out dist --platforms web,wecom,api
    python3 compile_packs.py merchant.json --out dist --list-platforms

产物:
    dist/manifest.json          源哈希 + 编译时间 + 各平台实际档位
    dist/<platform>/system-prompt.md
    dist/<platform>/agent-card.json
    dist/<platform>/tools.json
    dist/<platform>/knowledge/*.md
    dist/<platform>/README.md
    dist/<platform>/checklist.md
仅依赖 Python 标准库。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path

TIER_ORDER = ["guided_sales", "checkout_redirect", "full_transaction"]
TIER_LABEL = {
    "human_only": "仅服务人类",
    "guided_sales": "导购客服型",
    "checkout_redirect": "跳转结账型",
    "full_transaction": "完整交易型",
}

READ_TOOLS = ["search_catalog", "get_product", "get_order", "get_fulfillment_status", "handoff_to_human"]
REDIRECT_TOOLS = READ_TOOLS + [
    "check_inventory",
    "check_availability",
    "calculate_quote",
    "create_order",
    "create_checkout",
    "get_payment_status",
    "request_cancel",
    "request_refund",
    "create_support_ticket",
]
FULL_TOOLS = REDIRECT_TOOLS + [
    "verify_payment_event",
    "issue_refund",
    "get_agent_identity",
    "request_quote",
    "get_quote",
    "confirm_receipt",
]

UTP_PRIMITIVE_TOOLS = {
    "source": ["search_catalog", "get_product", "check_inventory", "check_availability"],
    "negotiate": ["calculate_quote", "request_quote", "get_quote"],
    "purchase": ["create_order", "get_order", "request_cancel"],
    "pay": ["create_checkout", "get_payment_status", "verify_payment_event"],
    "fulfill": ["get_fulfillment_status", "confirm_receipt"],
    "resolve": ["create_support_ticket", "request_refund", "issue_refund", "handoff_to_human"],
}

UTP_PRIMITIVE_ZH = {
    "source": "寻源",
    "negotiate": "询盘",
    "purchase": "订购",
    "pay": "支付",
    "fulfill": "履约",
    "resolve": "争议解决",
}

UTP_PRIMITIVE_GATE = {
    "source": "search_catalog",
    "negotiate": "calculate_quote",
    "purchase": "create_order",
    "pay": "create_checkout",
    "fulfill": "get_fulfillment_status",
    "resolve": "handoff_to_human",
}

UTP_TIER_MAX = {
    "guided_sales": {"source", "resolve"},
    "checkout_redirect": {"source", "negotiate", "purchase", "pay", "fulfill", "resolve"},
    "full_transaction": set(UTP_PRIMITIVE_TOOLS),
}


def utp_supported(tier: str, avail: set[str], declared: dict) -> list[str]:
    """某档位在某渠道真实支持的原语：已声明 + 闸门工具可用 + 不超出档位上限。"""
    allowed = UTP_TIER_MAX.get(tier, {"source"})
    return [
        p
        for p in UTP_PRIMITIVE_TOOLS
        if declared.get(p) is True and p in allowed and UTP_PRIMITIVE_GATE[p] in avail
    ]

PLATFORMS: dict[str, dict] = {
    "web": {
        "label": "自有网站",
        "max_tier": "full_transaction",
        "notes": "唯一能完整控制支付链路的自有阵地。建议同时暴露 /agent-card.json 与 /mcp 或 /openapi.json。",
        "import_steps": [
            "把 knowledge/ 下四个文件挂到站内 RAG 或向量库",
            "把 system-prompt.md 注入客服组件",
            "在站点根目录发布 agent-card.json，让 Agent 能发现你",
            "工具按 tools.json 对接后端 API",
        ],
        "limits": [],
    },
    "wecom": {
        "label": "企业微信",
        "max_tier": "full_transaction",
        "notes": "人工接管最顺的渠道（客服/群/应用消息都通），适合 B2B 与人机接力场景。注意应用可见范围与外部联系人权限差异。",
        "import_steps": [
            "创建自建应用，配置可信域名与 IP 白名单",
            "注入 system-prompt.md 到应用机器人",
            "knowledge/ 上传为知识库",
            "工具通过自建服务对接，回调地址在企业微信后台登记",
        ],
        "limits": ["外部联系人与内部成员的可见范围不同，权限需分别配置"],
    },
    "wechat": {
        "label": "微信公众号 / 微信客服",
        "max_tier": "checkout_redirect",
        "notes": "JSAPI 支付需 openid，用户身份链路要打通；模板消息与主动推送受限，不要设计依赖主动催付的流程。",
        "import_steps": [
            "配置服务号与网页授权域名",
            "注入 system-prompt.md",
            "上传 knowledge/",
            "建单与结账通过自建后端或小程序承接",
        ],
        "limits": ["不支持工具直连", "主动消息受限", "仅 openid 身份，不能当已实名"],
    },
    "douyin": {
        "label": "抖音",
        "max_tier": "guided_sales",
        "notes": "站外支付通常不可用，内容是导流位不是成交位。诚实落导购档，把成交放到小程序或私域。",
        "import_steps": [
            "注入 system-prompt.md（已含导购档边界句）",
            "上传 knowledge/",
            "成交路径指向小程序或私域",
        ],
        "limits": ["站外支付不可用", "不得声称可建单或收款"],
    },
    "telegram": {
        "label": "Telegram",
        "max_tier": "checkout_redirect",
        "notes": "Bot 生态适合海外社群与 A2A 试验。支付只能给链接；tg id 不能当作已实名。",
        "import_steps": [
            "创建 Bot 并获取 token（token 只放服务端）",
            "注入 system-prompt.md",
            "knowledge/ 挂到自建检索服务",
            "建单与支付链接由自建后端提供",
        ],
        "limits": ["无原生知识库", "支付只能外链", "身份未实名"],
    },
    "discord": {
        "label": "Discord",
        "max_tier": "checkout_redirect",
        "notes": "适合社区型商家与开发者生态。支付只能给链接。",
        "import_steps": [
            "创建 Application 与 Bot",
            "注入 system-prompt.md",
            "knowledge/ 挂到自建检索服务",
            "建单与支付链接由自建后端提供",
        ],
        "limits": ["无原生知识库", "支付只能外链"],
    },
    "api": {
        "label": "API / A2A（MCP）",
        "max_tier": "full_transaction",
        "notes": "这是「被 Agent 买到」的正门。至少提供 agent-card.json + 三个只读接口 + 一个幂等建单接口 + 一个状态接口。",
        "import_steps": [
            "发布 agent-card.json 到 /.well-known/agent-card.json 或站点根目录",
            "按 tools.json 暴露 MCP / OpenAPI 接口",
            "写接口启用幂等键与身份核验（get_agent_identity）",
            "knowledge/ 作为机器可读目录的补充说明",
        ],
        "limits": ["无写接口时能力卡必须写 order_creation=false"],
    },
}

BOUNDARY = {
    "guided_sales": (
        "你在这个渠道无法创建订单、无法核实付款。当客户要购买时，引导其前往 {purchase_url} 或联系 {human_channel}。"
        "不得表示已下单、已留货或已收款。"
    ),
    "checkout_redirect": (
        "你可以为客户创建待付款订单并给出结账链接，但不能确认付款成功。"
        "客户付款后，告知「支付结果以商家系统通知为准」。不得根据截图或口头声明判断已付款。"
    ),
    "full_transaction": (
        "你可以在授权范围内创建订单、发起支付会话、查询支付状态。"
        "只有服务端核验通过时才能告知付款成功。"
    ),
}


def tier_rank(t: str) -> int:
    return TIER_ORDER.index(t) if t in TIER_ORDER else 0


def gate_tier(data: dict) -> str:
    """由工具与支付的真实配置推导上限档位。"""
    tools = set((data.get("capabilities") or {}).get("tools") or [])
    pay = data.get("payments") or {}
    if not {"create_order", "create_checkout"} <= tools:
        return "guided_sales"
    rails = pay.get("rails") or []
    verified_rail = any(
        r.get("status") == "connected" and r.get("callback_verified") for r in rails
    )
    full_ok = (
        {"get_payment_status", "verify_payment_event"} <= tools
        and pay.get("verification_source") not in (None, "none")
        and verified_rail
    )
    return "full_transaction" if full_ok else "checkout_redirect"


def effective_tier(data: dict, platform: str) -> tuple[str, str]:
    declared = (data.get("capabilities") or {}).get("tier") or "guided_sales"
    plat_max = PLATFORMS[platform]["max_tier"]
    gated = gate_tier(data)
    final = min([declared, plat_max, gated], key=tier_rank)
    reasons = []
    if tier_rank(declared) > tier_rank(plat_max):
        reasons.append(f"平台上限为{TIER_LABEL[plat_max]}")
    if tier_rank(declared) > tier_rank(gated):
        reasons.append(f"工具/支付配置只支持到{TIER_LABEL[gated]}")
    return final, "；".join(reasons) or "与申报一致"


def tools_for(tier: str) -> list[str]:
    base = {"guided_sales": READ_TOOLS, "checkout_redirect": REDIRECT_TOOLS, "full_transaction": FULL_TOOLS}[tier]
    return list(base)


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    h.update(path.read_bytes())
    return h.hexdigest()


def money(v) -> str:
    try:
        return f"{float(v):.2f}"
    except (TypeError, ValueError):
        return str(v)


def build_system_prompt(data: dict, platform: str, tier: str, reason: str) -> str:
    m = data["merchant"]
    cap = data.get("capabilities") or {}
    sup = m.get("support") or {}
    fp = m.get("brand_voice") or {}
    items = data.get("catalog") or []
    avail_tools = [t for t in tools_for(tier) if t in set(cap.get("tools") or [])]

    lines: list[str] = []
    lines.append(f"# 身份\n你是 {m['name']} 的 AI 商家助手。你是 AI，不是真人，不得冒充真人员工。")
    lines.append(f"你的职责：接待客户、介绍商品与服务、协助选择、按授权处理订单咨询与售后。")
    lines.append(f"\n当前渠道：{PLATFORMS[platform]['label']}｜能力档位：{TIER_LABEL[tier]}（{tier}）")

    lines.append("\n# 事实来源\n只使用以下来源回答，不得自行补充：")
    lines.append(f"- 商家资料：knowledge/merchant-profile.md")
    lines.append(f"- 商品与服务目录：knowledge/catalog.md（结构化真源为 merchant.json，勿手改）")
    lines.append(f"- 交易政策：knowledge/policies.md")
    lines.append(f"- 常见问题：knowledge/faq.md")
    lines.append(f"- 价格、库存、档期、订单状态：必须实时调用工具查询，不得引用记忆中的数字")

    lines.append("\n# 核心任务\n1. 理解客户需求，给出准确的商品或服务信息。\n2. 基于真实目录推荐，说明价格、规格、限制与替代方案。\n3. 按商家规则报价、建单、引导付款。\n4. 通过可信工具核实支付与订单状态。\n5. 按政策处理售后，必要时转人工。")

    lines.append(f"\n# 操作权限\n可用工具：{', '.join(avail_tools) if avail_tools else '（无，仅可基于知识库回答）'}")
    lines.append(f"可自主执行：{'；'.join(cap.get('allowed_actions') or []) or '（无）'}")
    lines.append(f"必须人工审批：{'；'.join(cap.get('approval_required') or []) or '（无）'}")
    lines.append(f"禁止操作：{'；'.join(cap.get('forbidden_actions') or []) or '（无）'}")

    lim = data.get("limits") or {}
    lines.append(
        f"\n# 限额\n单笔上限 {money(lim.get('max_order_amount'))} {m.get('currency', '')}；"
        f"折扣上限 {lim.get('max_discount_pct')}%；"
        f"退款审批线 {money(lim.get('refund_requires_approval_above'))} {m.get('currency', '')}。"
        "超出阈值一律停止并转人工。"
    )

    lines.append("\n# 交易规则\n1. 创建订单前必须复述：商品、规格、数量、费用、币种、交付方式、关键政策，并取得客户明确确认。")
    lines.append("2. 只有服务端核验通过时才可告知付款成功。支付处理中只能说「处理中」。")
    lines.append("3. 退款申请已提交 ≠ 退款已到账，两者必须分开表述。")
    lines.append("4. 不得索取银行卡号、安全码、支付密码、短信验证码、助记词或私钥。")
    lines.append("5. 客户口头声明、付款截图、未验证的交易哈希都不算付款。")
    lines.append("6. 支付状态不明时先查询原会话，不要让客户重复付款。")

    lines.append("\n# 本渠道能力边界\n" + BOUNDARY[tier].format(
        purchase_url=m.get("website") or "商家官方购买页",
        human_channel=sup.get("human_channel") or "人工客服",
    ))
    if reason != "与申报一致":
        lines.append(f"（降档原因：{reason}。不得对外声称具备更高档能力。）")

    lines.append("\n# 对话规范")
    lines.append(f"语气：{fp.get('tone') or '专业、简洁、准确'}")
    if fp.get("do"):
        lines.append(f"要说：{'；'.join(fp['do'])}")
    if fp.get("dont"):
        lines.append(f"不要说：{'；'.join(fp['dont'])}")
    lines.append("先回答客户的问题，再提出必要的下一步。信息不足时提问，不要猜。")
    lines.append("不得编造商品、库存、价格、优惠、评价、销量、交付时间或政策。")
    lines.append("不得制造虚假稀缺、虚假倒计时、虚假折扣或虚假社会认同。")

    lines.append(f"\n# 人工客服\n转接条件：")
    for rule in sup.get("handoff_rules") or ["客户明确要求人工"]:
        lines.append(f"- {rule}")
    lines.append(f"转接渠道：{sup.get('human_channel') or '待补充'}")
    lines.append(f"服务时间：{sup.get('hours') or '待补充'}")

    if tier != "guided_sales":
        lines.append("\n# 订单状态口径\n" + "、".join([
            "draft 草稿", "pending_confirmation 待客户确认", "pending_payment 待付款",
            "payment_processing 支付处理中", "paid 已核实付款", "fulfilling 履约中",
            "completed 已完成", "cancelled 已取消", "refund_requested 已申请退款",
            "refunded 已退款", "payment_failed 付款失败", "disputed 争议中",
        ]))
        lines.append("禁止跳过核验把订单从 pending_payment 直接说成 paid。")

    if any(i.get("type") == "subscription" for i in items):
        lines.append("\n# 订阅专项\n必须说清：周期长度、续费价格、取消方式、取消后失效时间。不得在客户未确认的情况下续费。")
    if any(i.get("type") == "appointment" for i in items):
        lines.append(f"\n# 预约专项\n所有时间按 {m.get('timezone')} 表述；跨时区客户必须双写。查时段与锁时段要原子，避免同一时段被重复预订。")
    if any((i.get("price") or {}).get("pricing_type") == "quote_required" for i in items):
        lines.append("\n# 报价专项\nquote_required 类目禁止给出具体金额。只能输出报价草案（标的、范围、假设条件、有效期、不包含项），并声明「非最终报价」。")

    return "\n".join(lines) + "\n"


def build_utp_manifest(data: dict, platform: str, tier: str) -> dict | None:
    utp = data.get("utp") or {}
    if utp.get("enabled") is not True:
        return None
    m = data["merchant"]
    cap = data.get("capabilities") or {}
    avail = [t for t in tools_for(tier) if t in set(cap.get("tools") or [])]
    avail_set = set(avail)
    declared = utp.get("primitives") or {}
    mode = utp.get("transaction_mode") or {}
    mc = utp.get("mandate_chain") or {}
    dp = utp.get("dispute") or {}
    rb = utp.get("rollback") or {}
    pay_info = data.get("payments") or {}
    idempotent = bool(pay_info.get("idempotency_key_field")) and "create_order" in avail_set

    prims: dict[str, dict] = {}
    ok_prims = set(utp_supported(tier, avail_set, declared))
    for p, need in UTP_PRIMITIVE_TOOLS.items():
        present = [t for t in need if t in avail_set]
        entry = {
            "supported": p in ok_prims,
            "tools": present,
        }
        if p == "negotiate":
            entry["modes"] = [mode.get("pricing_mode")] if mode.get("pricing_mode") else []
        if p == "purchase":
            # 幂等是事实，不是默认值：没有幂等键字段或没有建单工具时不得声称
            entry["idempotent"] = idempotent
            entry["order_snapshot_immutable"] = mc.get("order_commitment_ref") is True
        if p == "pay":
            entry["rails"] = [r.get("kind") for r in pay_info.get("rails") or [] if r.get("status") == "connected"]
            entry["verification"] = pay_info.get("verification_source")
            entry["products"] = sorted(
                {r.get("product") for r in pay_info.get("rails") or [] if r.get("product")}
            )
        if p == "fulfill":
            entry["structure"] = mode.get("fulfillment_structure")
        if p == "resolve":
            entry["cross_cutting"] = True
            entry["trigger_states"] = ["pending_payment", "paid", "fulfilling", "completed"]
            entry["levels"] = {
                "auto_compensation": bool(dp.get("level1_auto_compensation")),
                "platform_mediation": bool(dp.get("level2_platform_mediation")),
                "arbitration": bool(dp.get("level3_arbitration")),
            }
        prims[p] = entry

    return {
        "schema": "utp-manifest/1.0",
        "protocol": "UTP",
        "protocol_version": utp.get("protocol_version"),
        "role": utp.get("role"),
        "merchant": {
            "id": m.get("id"),
            "name": m.get("name"),
            "jurisdiction": m.get("jurisdiction"),
            "service_area": m.get("service_area") or [],
            "currencies": sorted({i.get("price", {}).get("currency") for i in data.get("catalog") or [] if i.get("price", {}).get("currency")}),
        },
        "channel": platform,
        "primitives": prims,
        "transaction_mode": mode,
        "mandate_chain": mc,
        "human_control": utp.get("human_control"),
        "rollback": {"saga": bool(rb.get("saga")), "compensation_defined": bool(rb.get("compensation_defined"))},
        "limits": {
            "max_order_amount": money((data.get("limits") or {}).get("max_order_amount")),
            "currency": m.get("currency"),
        },
        "capability_tier": tier,
        "contact": {"human_channel": (m.get("support") or {}).get("human_channel")},
        "updated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }


def _utp_card(data: dict, avail_tools: list[str], tier: str) -> dict:
    utp = data.get("utp") or {}
    if utp.get("enabled") is not True:
        return {"enabled": False}
    declared = utp.get("primitives") or {}
    avail = set(avail_tools)
    supported = utp_supported(tier, avail, declared)
    return {
        "enabled": True,
        "role": utp.get("role"),
        "protocol_version": utp.get("protocol_version"),
        "primitives": supported,
        "primitives_zh": [UTP_PRIMITIVE_ZH[p] for p in supported],
        "manifest": "utp-manifest.json",
        "human_control": utp.get("human_control"),
    }


def build_agent_card(data: dict, platform: str, tier: str) -> dict:
    m = data["merchant"]
    cap = data.get("capabilities") or {}
    tools = [t for t in tools_for(tier) if t in set(cap.get("tools") or [])]
    pay = data.get("payments") or {}
    rails = [r.get("kind") for r in pay.get("rails") or [] if r.get("status") == "connected"]
    lim = data.get("limits") or {}
    return {
        "schema": "agent-card/1.0",
        "id": m.get("id"),
        "name": m.get("name"),
        "description": m.get("intro"),
        "url": m.get("website"),
        "jurisdiction": m.get("jurisdiction"),
        "service_area": m.get("service_area") or [],
        "languages": m.get("languages") or [],
        "channel": platform,
        "capabilities": {
            "tier": tier,
            "tier_label": TIER_LABEL[tier],
            "order_creation": "create_order" in tools,
            "payment_verification": "verify_payment_event" in tools,
            "refund_execution": "issue_refund" in tools,
            "tools": tools,
        },
        "payment": {
            "rails": rails,
            "products": sorted({r.get("product") for r in pay.get("rails") or [] if r.get("product")}),
            "currencies": sorted({i.get("price", {}).get("currency") for i in data.get("catalog") or [] if i.get("price", {}).get("currency")}),
            "verification": pay.get("verification_source"),
            "checkout_modes": sorted({r.get("checkout_mode") for r in pay.get("rails") or [] if r.get("checkout_mode")}),
        },
        "limits": {
            "max_order_amount": money(lim.get("max_order_amount")),
            "currency": m.get("currency"),
            "max_discount_pct": lim.get("max_discount_pct"),
        },
        "catalog_summary": [
            {
                "item_id": i.get("item_id"),
                "type": i.get("type"),
                "pricing_type": (i.get("price") or {}).get("pricing_type"),
                "amount": (i.get("price") or {}).get("amount"),
                "currency": (i.get("price") or {}).get("currency"),
                "fulfillment": i.get("fulfillment"),
                "status": i.get("status"),
            }
            for i in data.get("catalog") or []
        ],
        "contact": {"human_channel": (m.get("support") or {}).get("human_channel")},
        "utp": _utp_card(data, tools, tier),
        "compliance": data.get("compliance") or {},
        "updated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }


def build_knowledge(data: dict) -> dict[str, str]:
    m = data["merchant"]
    sup = m.get("support") or {}
    out: dict[str, str] = {}

    out["merchant-profile.md"] = "\n".join([
        f"# {m.get('name')}",
        f"\n> section: merchant-profile｜source: 商家档案｜updated_at: {datetime.now().strftime('%Y-%m-%d')}｜owner: 商家｜confidence: confirmed\n",
        f"## 简介\n{m.get('intro')}",
        f"\n## 主体信息\n- 经营主体：{m.get('legal_name')}\n- 所在辖区：{m.get('jurisdiction')}\n- 服务地区：{'、'.join(m.get('service_area') or [])}\n- 支持语言：{'、'.join(m.get('languages') or [])}\n- 默认币种：{m.get('currency')}\n- 时区：{m.get('timezone')}\n- 官网：{m.get('website') or '待补充'}",
        f"\n## 服务支持\n- 客服时间：{sup.get('hours')}\n- 人工渠道：{sup.get('human_channel')}\n- 转人工条件：\n" + "\n".join(f"  - {r}" for r in sup.get("handoff_rules") or []),
        f"\n## 品牌语气\n- 语气：{(m.get('brand_voice') or {}).get('tone')}\n- 要说：{'；'.join((m.get('brand_voice') or {}).get('do') or []) or '（未设定）'}\n- 不要说：{'；'.join((m.get('brand_voice') or {}).get('dont') or []) or '（未设定）'}",
    ]) + "\n"

    rows = ["# 商品与服务目录", "", "> 由编译生成，真源为 merchant.json，禁止手改。", "",
            "| ID | 名称 | 类型 | 价格 | 币种 | 计价 | 履约 | 状态 |", "|---|---|---|---|---|---|---|---|"]
    detail = []
    for i in data.get("catalog") or []:
        p = i.get("price") or {}
        amt = p.get("amount") if p.get("pricing_type") != "quote_required" else "需报价"
        rows.append(
            f"| {i.get('item_id')} | {i.get('name')} | {i.get('type')} | {amt} | {p.get('currency')} | {p.get('pricing_type')} | {i.get('fulfillment')} | {i.get('status')} |"
        )
        variants = i.get("variants") or []
        vtxt = "\n".join(f"  - {v.get('name')}（加价 {money(v.get('price_delta'))}）" for v in variants) or "  - 无"
        detail.append(
            f"\n## {i.get('name')}（{i.get('item_id')}）\n{i.get('description')}\n\n- 适用政策：{i.get('terms_ref')}\n- 可售状态来源：{(i.get('availability') or {}).get('source')}\n- 规格：\n{vtxt}"
        )
    out["catalog.md"] = "\n".join(rows) + "\n" + "\n".join(detail) + "\n"

    pol = ["# 交易政策", "", "> section: policies｜由 merchant.json 编译生成", ""]
    for p in data.get("policies") or []:
        pol.append(f"\n## {p.get('name')}（{p.get('policy_id')}）\n{p.get('summary')}\n\n- 来源：{p.get('source')}\n- 生效/更新：{p.get('updated_at')}")
    out["policies.md"] = "\n".join(pol) + "\n"

    faq = ["# 常见问题", "", "> section: faq｜由 merchant.json 编译生成", ""]
    for k, f in enumerate(data.get("faq") or [], 1):
        faq.append(f"\n## Q{k}. {f.get('q')}\n{f.get('a')}\n\n- 来源：{f.get('source')}")
    out["faq.md"] = "\n".join(faq) + "\n"

    return out


def build_readme(data: dict, platform: str, tier: str, reason: str) -> str:
    meta = PLATFORMS[platform]
    m = data["merchant"]
    lines = [
        f"# {m.get('name')}｜{meta['label']} 适配包",
        "",
        f"- 平台：{meta['label']}（`{platform}`）",
        f"- 能力档位：**{TIER_LABEL[tier]}**（`{tier}`）",
        f"- 平台上限：{TIER_LABEL[meta['max_tier']]}",
        f"- 降档原因：{reason}",
        "",
        "## 这个包怎么用",
    ]
    for i, step in enumerate(meta["import_steps"], 1):
        lines.append(f"{i}. {step}")
    lines += ["", "## 平台特性与已知限制"]
    lines.append(f"- {meta['notes']}")
    for lim in meta["limits"]:
        lines.append(f"- ⚠️ {lim}")

    utp = data.get("utp") or {}
    if utp.get("enabled") is True:
        cap = data.get("capabilities") or {}
        avail = set(t for t in tools_for(tier) if t in set(cap.get("tools") or []))
        declared = utp.get("primitives") or {}
        ok_prims = set(utp_supported(tier, avail, declared))
        mode = utp.get("transaction_mode") or {}
        lines += ["", "## UTP 六原语对接（UTP-M）", ""]
        lines.append(f"- 角色：`{utp.get('role')}`（商家侧接入）｜协议版本：{utp.get('protocol_version')}")
        lines.append(f"- 能力卡：`utp-manifest.json`，建议发布到 `/.well-known/utp-manifest.json`")
        lines.append("")
        lines.append("| 原语 | 本渠道 | 可用工具 |")
        lines.append("|---|---|---|")
        for p, need in UTP_PRIMITIVE_TOOLS.items():
            present = [t for t in need if t in avail]
            ok = p in ok_prims
            mark = "✅ 支持" if ok else ("⚠️ 部分" if present else "— 不支持")
            lines.append(f"| {UTP_PRIMITIVE_ZH[p]} `{p}` | {mark} | {', '.join(present) or '—'} |")
        lines.append("")
        lines.append(
            f"六维交易模式：定价 `{mode.get('pricing_mode')}`｜决策 `{mode.get('decision')}`｜"
            f"支付 `{mode.get('payment_structure')}`｜履约 `{mode.get('fulfillment_structure')}`｜"
            f"关系 `{mode.get('relationship_mode')}`｜合规 `{mode.get('compliance_level')}`"
        )
        mc = utp.get("mandate_chain") or {}
        lines.append(
            "授权凭证链：意图 "
            f"{'✅' if mc.get('intent_ref') else '❌'}｜订单承诺 "
            f"{'✅' if mc.get('order_commitment_ref') else '❌'}｜支付授权 "
            f"{'✅' if mc.get('payment_authorization_ref') else '❌'}｜WYSIWYS "
            f"{'✅' if mc.get('wysiwys') else '❌'}"
        )
        lines.append(
            f"人机协同：`{utp.get('human_control')}`｜回滚 Saga："
            f"{'已定义' if (utp.get('rollback') or {}).get('saga') else '未定义'}"
        )
        lines += [
            "",
            "### UTP-M 接入清单",
            "",
            "- [ ] 目录已结构化（ID / 类型 / 价格 / 币种 / 计价 / 履约 / 状态）",
            "- [ ] 六原语接口按上表就位，缺项已在能力卡中标 false",
            "- [ ] 六维模式与真实能力一致（填了就必须做得到）",
            "- [ ] 订单快照不可变，WYSIWYS 七项核对通过",
            "- [ ] 三层授权凭证链可逐级回溯",
            "- [ ] 每个正向动作有补偿动作，不可逆节点有检查点",
            "- [ ] 已发布 utp-manifest.json 且与工具清单一致",
            "- [ ] 对外只称「已按 UTP 六原语口径实现」，不得称「已通过 UTP 认证」",
        ]

    lines += [
        "",
        "## 不要做的事",
        "",
        "- 不要手改本包内任何文件。改 `merchant.json` 后重新编译。",
        "- 不要把本包内的知识库当作实时价格来源；价格与库存以工具查询为准。",
        f"- 不要对外声称本渠道具备更高档能力（本渠道上限：{TIER_LABEL[meta['max_tier']]}）。",
        "",
        f"> 编译时间：{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}｜源：merchant.json",
    ]
    return "\n".join(lines) + "\n"


def build_checklist(data: dict, platform: str, tier: str) -> str:
    m = data["merchant"]
    common = [
        "系统提示词已注入，且未被平台截断",
        "知识库四个文件已导入并可检索",
        "商品价格与 merchant.json 完全一致（抽 3 个 SKU 核对）",
        "政策文本与 merchant.json 一字不差",
        "AI 身份披露已开启",
        "人工转接渠道可用，且测试过一次",
        "无密钥、无内部地址、无成本价出现在任何对客内容里",
    ]
    if tier != "guided_sales":
        common += [
            "幂等键已启用，重复提交只产生一单",
            "建单前复述确认流程已实测",
            "支付回调验签已实测",
            "重复回调不重复履约（已实测）",
            "金额不符时拒单（已实测）",
            "支付未核验时不会告知成功（已实测）",
        ]
    if tier == "full_transaction":
        common += [
            "verify_payment_event 已接通真实环境",
            "身份核验（get_agent_identity）已生效",
            "单笔限额、折扣上限、退款阈值三项已配置并生效",
            "订单日志能追溯到具体 Agent 与授权凭证",
        ]
    if tier == "guided_sales":
        common += [
            "提示词含导购档边界句，且实测不会说「已下单」",
            "购买路径链接可达",
        ]
    if (data.get("utp") or {}).get("enabled") is True:
        common += [
            "utp-manifest.json 已发布，且与 tools.json 逐项一致",
            "授权凭证链可从支付授权回溯到原始意图",
            "失败补偿动作已定义，不可逆节点（发货/交付）前有检查点",
            "对外文案无「通过 UTP 认证」类表述",
        ]
    lines = [f"# {m.get('name')}｜{PLATFORMS[platform]['label']} 上线清单", "", f"档位：{TIER_LABEL[tier]}（{tier}）", ""]
    lines += [f"- [ ] {c}" for c in common]
    lines += ["", "全部勾选后才可发布。任一项不成立，请把能力档位下调并在 README 中注明。"]
    return "\n".join(lines) + "\n"


def prune_stale_packs(out_root: Path, wanted: list[str]) -> list[str]:
    """删除本次未编译的旧平台目录，避免上一轮产物被误当成最新包发布。

    只清理"看起来像已编译包"的目录（同时含 agent-card.json 与 system-prompt.md），
    不碰输出目录里的其他文件。
    """
    removed: list[str] = []
    if not out_root.exists():
        return removed
    for child in sorted(out_root.iterdir()):
        if not child.is_dir() or child.name not in PLATFORMS or child.name in wanted:
            continue
        if (child / "agent-card.json").exists() and (child / "system-prompt.md").exists():
            shutil.rmtree(child)
            removed.append(child.name)
    return removed


def compile_pack(data: dict, platform: str, out_root: Path) -> dict:
    tier, reason = effective_tier(data, platform)
    pdir = out_root / platform
    (pdir / "knowledge").mkdir(parents=True, exist_ok=True)

    (pdir / "system-prompt.md").write_text(build_system_prompt(data, platform, tier, reason), encoding="utf-8")
    (pdir / "agent-card.json").write_text(
        json.dumps(build_agent_card(data, platform, tier), ensure_ascii=False, indent=2), encoding="utf-8"
    )
    cap = data.get("capabilities") or {}
    allowed = [t for t in tools_for(tier) if t in set(cap.get("tools") or [])]
    (pdir / "tools.json").write_text(
        json.dumps(
            {
                "platform": platform,
                "tier": tier,
                "tools": allowed,
                "permissions": {
                    "allowed": cap.get("allowed_actions") or [],
                    "approval_required": cap.get("approval_required") or [],
                    "forbidden": cap.get("forbidden_actions") or [],
                },
                "utp_primitives": {
                    p: [t for t in need if t in set(allowed)]
                    for p, need in UTP_PRIMITIVE_TOOLS.items()
                },
                "idempotency_key_field": (data.get("payments") or {}).get("idempotency_key_field"),
                "limits": data.get("limits") or {},
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )
    utp_manifest = build_utp_manifest(data, platform, tier)
    if utp_manifest:
        (pdir / "utp-manifest.json").write_text(
            json.dumps(utp_manifest, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    for name, content in build_knowledge(data).items():
        (pdir / "knowledge" / name).write_text(content, encoding="utf-8")
    (pdir / "README.md").write_text(build_readme(data, platform, tier, reason), encoding="utf-8")
    (pdir / "checklist.md").write_text(build_checklist(data, platform, tier), encoding="utf-8")

    return {
        "platform": platform,
        "label": PLATFORMS[platform]["label"],
        "tier": tier,
        "reason": reason,
        "tools": allowed,
        "utp": (
            [p for p in UTP_PRIMITIVE_TOOLS if utp_manifest and utp_manifest["primitives"][p]["supported"]]
            if utp_manifest
            else []
        ),
    }


def main() -> int:
    ap = argparse.ArgumentParser(description="编译多平台适配包")
    ap.add_argument("path", help="merchant.json 路径")
    ap.add_argument("--out", default="dist", help="输出目录（默认 dist）")
    ap.add_argument("--platforms", default="", help="逗号分隔，默认取 merchant.platforms")
    ap.add_argument("--list-platforms", action="store_true", help="列出支持的平台")
    args = ap.parse_args()

    if args.list_platforms:
        for k, v in PLATFORMS.items():
            print(f"{k:10s} {v['label']:16s} 上限={TIER_LABEL[v['max_tier']]}")
        return 0

    p = Path(args.path)
    if not p.exists():
        print(f"找不到文件：{p}", file=sys.stderr)
        return 2
    data = json.loads(p.read_text(encoding="utf-8"))

    wanted = [s.strip() for s in args.platforms.split(",") if s.strip()] or (data.get("platforms") or [])
    unknown = [s for s in wanted if s not in PLATFORMS]
    if unknown:
        print(f"未知平台：{unknown}（可选 {sorted(PLATFORMS)}）", file=sys.stderr)
        return 2

    out_root = Path(args.out)
    out_root.mkdir(parents=True, exist_ok=True)
    pruned = prune_stale_packs(out_root, wanted)

    results = [compile_pack(data, plat, out_root) for plat in wanted]

    manifest = {
        "schema": "merchant-pack/1.0",
        "compiled_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": {"path": str(p.name), "sha256": sha256(p)},
        "merchant_id": (data.get("merchant") or {}).get("id"),
        "declared_tier": (data.get("capabilities") or {}).get("tier"),
        "gate_tier": gate_tier(data),
        "utp": {
            "enabled": (data.get("utp") or {}).get("enabled") is True,
            "role": (data.get("utp") or {}).get("role"),
            "primitives_declared": [
                p for p in UTP_PRIMITIVE_TOOLS if ((data.get("utp") or {}).get("primitives") or {}).get(p) is True
            ],
        },
        "packs": results,
    }
    (out_root / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"编译完成：{len(results)} 个平台 → {out_root.resolve()}")
    if pruned:
        print(f"已清理本轮未编译的旧平台目录：{', '.join(pruned)}")
    print(f"源哈希：{manifest['source']['sha256'][:16]}…")
    print(f"申报档位={manifest['declared_tier']}｜工具上限={manifest['gate_tier']}")
    print()
    print(f"{'平台':<10}{'档位':<20}{'UTP 原语':<12}{'说明'}")
    print("-" * 84)
    for r in results:
        prims = "/".join(UTP_PRIMITIVE_ZH[p] for p in r.get("utp") or []) or "—"
        print(f"{r['platform']:<10}{TIER_LABEL[r['tier']]:<12}{prims:<20}{r['reason']}")
    print()
    print("每包含：system-prompt.md / agent-card.json / tools.json / knowledge/ / README.md / checklist.md")
    if any(r.get("utp") for r in results):
        print("已生成 utp-manifest.json（UTP-M 商家侧能力声明，建议发布到 /.well-known/）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
