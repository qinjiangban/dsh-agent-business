#!/usr/bin/env python3
"""校验 merchant.json 单一数据源。

用法:
    python3 validate_merchant.py merchant.json
    python3 validate_merchant.py merchant.json --json
    python3 validate_merchant.py merchant.json --strict   # 警告也视为失败

退出码: 0 = 无错误; 1 = 有错误; 2 = 文件或解析问题
仅依赖 Python 标准库。
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ITEM_TYPES = {"physical", "digital", "subscription", "service", "appointment", "custom"}
PRICING_TYPES = {"fixed", "starting_at", "quote_required"}
FULFILLMENTS = {"shipping", "download", "account_activation", "booking", "manual_service"}
STATUSES = {"active", "inactive", "out_of_stock"}
TIERS = {"guided_sales": 1, "checkout_redirect": 2, "full_transaction": 3}
RAIL_KINDS = {
    "wechatpay",
    "alipay",
    "unionpay",
    "jdpay",
    "ecny",
    "crypto_stablecoin",
    "invoice",
    "offline",
}
VERIFY_SOURCES = {"server_api", "signed_webhook", "onchain", "none"}
AGENT_PAYMENT_PRODUCTS = {
    "alipay": {"agent_pay", "vibe_pay", "skill_pay", "machine_pay", "token_pay"},
    "wechatpay": {"ai_pay"},
    "unionpay": {"apop"},
    "jdpay": {"a2p2"},
}

KNOWN_TOOLS = {
    "search_catalog",
    "get_product",
    "check_inventory",
    "check_availability",
    "calculate_quote",
    "create_order",
    "create_checkout",
    "get_payment_status",
    "verify_payment_event",
    "get_order",
    "request_cancel",
    "request_refund",
    "issue_refund",
    "create_support_ticket",
    "handoff_to_human",
    "get_agent_identity",
    "request_quote",
    "get_quote",
    "get_fulfillment_status",
    "confirm_receipt",
}

FULFILLMENT_MATCH = {
    "physical": {"shipping"},
    "digital": {"download", "account_activation"},
    "subscription": {"shipping", "account_activation", "manual_service"},
    "service": {"manual_service"},
    "appointment": {"booking"},
    "custom": {"shipping", "manual_service"},
}

SYSTEM_MONEY_TOOLS = {"create_order", "create_checkout", "issue_refund"}


class Report:
    def __init__(self) -> None:
        self.errors: list[str] = []
        self.warnings: list[str] = []
        self.todos: list[str] = []

    def err(self, msg: str) -> None:
        self.errors.append(msg)

    def warn(self, msg: str) -> None:
        self.warnings.append(msg)

    def scan_todo(self, node, path: str = "$") -> None:
        if isinstance(node, dict):
            for k, v in node.items():
                self.scan_todo(v, f"{path}.{k}")
        elif isinstance(node, list):
            for i, v in enumerate(node):
                self.scan_todo(v, f"{path}[{i}]")
        elif isinstance(node, str) and "TODO" in node.upper():
            self.todos.append(f"{path} = {node!r}")


def is_money(value) -> bool:
    if isinstance(value, (int, float)):
        return value >= 0
    if isinstance(value, str):
        return bool(re.fullmatch(r"\d+(\.\d{1,4})?", value.strip()))
    return False


def is_currency(value) -> bool:
    return isinstance(value, str) and bool(re.fullmatch(r"[A-Z]{3}", value.strip()))


def get(d, *keys, default=None):
    cur = d
    for k in keys:
        if not isinstance(cur, dict) or k not in cur:
            return default
        cur = cur[k]
    return cur


# ---------------- UTP 六原语对齐 ----------------

UTP_PRIMITIVES = ["source", "negotiate", "purchase", "pay", "fulfill", "resolve"]

UTP_PRIMITIVE_TOOLS = {
    "source": {"search_catalog", "get_product"},
    "negotiate": {"calculate_quote"},
    "purchase": {"create_order"},
    "pay": {"create_checkout", "get_payment_status"},
    "fulfill": {"get_fulfillment_status"},
    "resolve": {"handoff_to_human"},
}

UTP_TIER_MAX_PRIMITIVES = {
    "guided_sales": {"source", "resolve"},
    "checkout_redirect": {"source", "negotiate", "purchase", "pay", "fulfill", "resolve"},
    "full_transaction": set(UTP_PRIMITIVES),
}

UTP_TRANSACTION_MODE_ENUMS = {
    "pricing_mode": ["fixed", "tiered", "rule_based", "quoted"],
    "decision": ["direct", "approval", "bargain", "auction"],
    "payment_structure": ["immediate", "staged", "credit", "letter_of_credit"],
    "fulfillment_structure": ["direct", "delegated", "staged", "cross_border"],
    "relationship_mode": ["one_off", "repeat_contract", "framework", "strategic"],
    "compliance_level": ["none", "credential_check", "cross_border_clearance", "full_audit"],
}

UTP_HUMAN_CONTROL = ["auto", "confirm_on_threshold", "confirm_always"]
UTP_ROLES = ["merchant", "buyer", "both"]


def validate_utp(data: dict, r: Report) -> None:
    utp = data.get("utp")
    if not utp:
        r.warn("未配置 utp 区块（无法对齐 UTP 六原语，外部 Agent 需专属适配）")
        return
    if not isinstance(utp, dict):
        r.err("utp 必须是对象")
        return
    if utp.get("enabled") is not True:
        r.warn("utp.enabled 不为 true，将跳过六原语能力校验")
        return

    tier = get(data, "capabilities", "tier", default="guided_sales")
    tools = set(get(data, "capabilities", "tools", default=[]) or [])

    role = utp.get("role")
    if role not in UTP_ROLES:
        r.err(f"utp.role 非法：{role!r}（可选 {UTP_ROLES}）")
    if not utp.get("protocol_version"):
        r.err("utp.protocol_version 缺失")

    prims = utp.get("primitives") or {}
    if not isinstance(prims, dict):
        r.err("utp.primitives 必须是对象")
        prims = {}
    missing_keys = [p for p in UTP_PRIMITIVES if p not in prims]
    if missing_keys:
        r.err(f"utp.primitives 缺少原语声明：{missing_keys}（六原语必须逐项显式声明）")
    for p, v in prims.items():
        if p in UTP_PRIMITIVES and not isinstance(v, bool):
            r.err(f"utp.primitives.{p} 必须是布尔值")

    claimed = {p for p in UTP_PRIMITIVES if prims.get(p) is True}

    allowed = UTP_TIER_MAX_PRIMITIVES.get(tier, {"source"})
    over = sorted(claimed - allowed)
    if over:
        r.err(f"申报档位 {tier} 不允许声称这些原语：{over}（能力虚报）")

    for p in UTP_PRIMITIVES:
        if prims.get(p) is not True:
            continue
        need = UTP_PRIMITIVE_TOOLS[p]
        lacking = sorted(need - tools)
        if lacking:
            r.err(f"utp.primitives.{p}=true 但缺少工具：{lacking}")

    mode = utp.get("transaction_mode") or {}
    for key, enums in UTP_TRANSACTION_MODE_ENUMS.items():
        val = mode.get(key)
        if val is None:
            r.err(f"utp.transaction_mode.{key} 缺失（六维参数决定流程裁剪）")
        elif val not in enums:
            r.err(f"utp.transaction_mode.{key} 非法：{val!r}（可选 {enums}）")

    if mode.get("pricing_mode") in ("rule_based", "quoted"):
        lacking = sorted({"request_quote", "get_quote"} - tools)
        if lacking:
            r.err(f"pricing_mode={mode.get('pricing_mode')} 但缺少工具：{lacking}（报价通道缺失）")
    if mode.get("payment_structure") in ("credit", "letter_of_credit"):
        r.warn(f"payment_structure={mode.get('payment_structure')}：账期/信用证需额外风控与授信能力，确认已具备")
    if mode.get("compliance_level") in ("cross_border_clearance", "full_audit"):
        r.warn(f"compliance_level={mode.get('compliance_level')}：需辖区许可与报关/审计能力核对")

    mc = utp.get("mandate_chain") or {}
    for key in ("intent_ref", "order_commitment_ref", "payment_authorization_ref", "wysiwys"):
        if key not in mc:
            r.err(f"utp.mandate_chain.{key} 缺失（三层授权凭证链断链则争议无法定责）")
        elif not isinstance(mc.get(key), bool):
            r.err(f"utp.mandate_chain.{key} 必须是布尔值")
    if tier == "full_transaction":
        broken = [k for k in ("intent_ref", "order_commitment_ref", "payment_authorization_ref", "wysiwys") if mc.get(k) is not True]
        if broken:
            r.err(f"full_transaction 要求授权凭证链四项全为 true，当前未满足：{broken}")
    if mc.get("wysiwys") is not True and tier != "guided_sales":
        r.warn("utp.mandate_chain.wysiwys 为 false（所见即所签未实现，确认与落库可能不一致）")

    hc = utp.get("human_control")
    if hc not in UTP_HUMAN_CONTROL:
        r.err(f"utp.human_control 非法：{hc!r}（可选 {UTP_HUMAN_CONTROL}）")
    elif hc == "confirm_always" and tier == "full_transaction":
        r.warn("human_control=confirm_always 与 full_transaction 冲突（每步都要人点，无法自动成交）")

    rb = utp.get("rollback") or {}
    for key in ("saga", "compensation_defined"):
        if key not in rb:
            r.err(f"utp.rollback.{key} 缺失")
    if hc == "auto" and rb.get("saga") is not True:
        r.err("human_control=auto 要求 rollback.saga=true（能全额回滚才可全自动）")

    dp = utp.get("dispute") or {}
    levels = ["level1_auto_compensation", "level2_platform_mediation", "level3_arbitration"]
    for key in levels:
        if key not in dp:
            r.err(f"utp.dispute.{key} 缺失")
    if prims.get("resolve") is True and not any(dp.get(k) is True for k in levels):
        r.err("声明争议解决原语但三级递进全为 false（争议无处置路径）")
    if prims.get("resolve") is True and tier != "guided_sales" and dp.get("level1_auto_compensation") is not True:
        r.warn("争议一级（自动补偿）未启用：纠纷将全部沉到平台调解，运营成本偏高")

    if utp.get("certified"):
        r.err("utp.certified 不得自行声明（UTP 认证需官方流程，不能自我认证）")


def validate(data: dict, strict: bool = False) -> Report:
    r = Report()

    if data.get("schema_version") != "1.0":
        r.err("schema_version 必须为 \"1.0\"")

    m = data.get("merchant") or {}
    mid = m.get("id") or ""
    if not mid:
        r.err("merchant.id 缺失（订单与日志主键依赖它）")
    elif not re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", mid):
        r.err(f"merchant.id 必须是 kebab-case：{mid!r}")

    if not m.get("name"):
        r.err("merchant.name 缺失（无法生成系统提示词）")
    if not m.get("legal_name"):
        r.warn("merchant.legal_name 缺失（无法开票/判断主体）")
    if not m.get("jurisdiction"):
        r.err("merchant.jurisdiction 缺失（合规检查无法进行）")

    intro = m.get("intro") or ""
    if len(intro) < 40:
        r.warn(f"merchant.intro 仅 {len(intro)} 字，建议 ≥40（影响可发现性 D1）")
    if not m.get("website"):
        r.warn("merchant.website 为空（导购型缺少兜底入口）")

    if not is_currency(m.get("currency")):
        r.err(f"merchant.currency 必须是 ISO 4217 三位大写：{m.get('currency')!r}")
    if not m.get("timezone"):
        r.err("merchant.timezone 缺失（预约/档期类业务必出错）")
    if not m.get("languages"):
        r.warn("merchant.languages 未声明")
    if not m.get("service_area"):
        r.warn("merchant.service_area 未声明（跨境/跨区销售易违规）")
    if not (m.get("brand_voice") or {}).get("tone"):
        r.warn("brand_voice.tone 缺失（话术易漂移）")

    sup = m.get("support") or {}
    if not sup.get("hours"):
        r.warn("support.hours 为空（承诺无法兑现）")
    if not sup.get("human_channel"):
        r.err("support.human_channel 为空（争议无出口）")
    if not sup.get("handoff_rules"):
        r.err("support.handoff_rules 为空（Agent 不知道该何时转人工）")

    # ---- 目录 ----
    catalog = data.get("catalog") or []
    if not catalog:
        r.err("catalog 为空（没有任何可售项）")

    policies = data.get("policies") or []
    policy_ids = {p.get("policy_id") for p in policies if isinstance(p, dict)}
    if len(policies) < 2:
        r.warn(f"policies 仅 {len(policies)} 条，建议至少含退款政策与交付政策")
    if not any("退款" in (p.get("name") or "") or "refund" in (p.get("policy_id") or "").lower() for p in policies):
        r.warn("policies 中未找到退款相关条目（售后必出问题）")
    if not any("争议" in (p.get("name") or "") or "dispute" in (p.get("policy_id") or "").lower() for p in policies):
        r.warn("policies 中未找到争议/投诉处理条目（D5 扣分）")
    for p in policies:
        if not p.get("source"):
            r.warn(f"政策 {p.get('policy_id')} 缺少 source（无来源的政策不可对客引用）")
        if not p.get("updated_at"):
            r.warn(f"政策 {p.get('policy_id')} 缺少 updated_at")

    seen_ids = set()
    for idx, item in enumerate(catalog):
        tag = f"catalog[{idx}]"
        iid = item.get("item_id")
        if not iid:
            r.err(f"{tag}.item_id 缺失")
        elif iid in seen_ids:
            r.err(f"item_id 重复：{iid}")
        else:
            seen_ids.add(iid)
            tag = f"catalog[{iid}]"

        itype = item.get("type")
        if itype not in ITEM_TYPES:
            r.err(f"{tag}.type 非法：{itype!r}（可选 {sorted(ITEM_TYPES)}）")

        if not item.get("name"):
            r.err(f"{tag}.name 缺失")
        if not item.get("description"):
            r.warn(f"{tag}.description 为空（Agent 无法理解商品）")

        price = item.get("price") or {}
        ptype = price.get("pricing_type")
        if ptype not in PRICING_TYPES:
            r.err(f"{tag}.price.pricing_type 非法：{ptype!r}")
        amount = price.get("amount")
        if ptype == "quote_required":
            if amount is not None:
                r.err(f"{tag} 为 quote_required 却给了固定金额（报价草案 ≠ 最终报价）")
        elif not is_money(amount):
            r.err(f"{tag}.price.amount 非合法金额：{amount!r}")
        if not is_currency(price.get("currency")):
            r.err(f"{tag}.price.currency 必须三位大写：{price.get('currency')!r}")

        ful = item.get("fulfillment")
        if ful not in FULFILLMENTS:
            r.err(f"{tag}.fulfillment 非法：{ful!r}")
        elif itype in FULFILLMENT_MATCH and ful not in FULFILLMENT_MATCH[itype]:
            r.warn(f"{tag} 类型 {itype} 与履约方式 {ful} 不匹配（建议 {sorted(FULFILLMENT_MATCH[itype])}）")

        st = item.get("status")
        if st not in STATUSES:
            r.err(f"{tag}.status 非法：{st!r}")

        tref = item.get("terms_ref")
        if not tref:
            r.err(f"{tag}.terms_ref 缺失（不知道适用哪条政策）")
        elif tref not in policy_ids:
            r.err(f"{tag}.terms_ref 指向不存在的政策：{tref}")

        avail = item.get("availability") or {}
        if avail.get("source") == "static_catalog":
            r.warn(f"{tag} 使用静态目录快照（无法反映实时库存）")

    # ---- 能力 ----
    cap = data.get("capabilities") or {}
    tier = cap.get("tier")
    if tier not in TIERS:
        r.err(f"capabilities.tier 非法：{tier!r}（可选 {sorted(TIERS)}）")
        tier = "guided_sales"

    tools = cap.get("tools") or []
    unknown = sorted(set(tools) - KNOWN_TOOLS)
    if unknown:
        r.err(f"capabilities.tools 含未定义工具：{unknown}（见 references/06-tool-contracts.md）")

    tset = set(tools)
    if TIERS.get(tier, 1) >= 2:
        missing = {"create_order", "create_checkout"} - tset
        if missing:
            r.err(f"申报 {tier} 但缺少工具：{sorted(missing)}（能力虚报）")
    if TIERS.get(tier, 1) >= 3:
        missing = {"get_payment_status", "verify_payment_event"} - tset
        if missing:
            r.err(f"申报 full_transaction 但缺少工具：{sorted(missing)}（无法核验付款）")

    if not cap.get("forbidden_actions"):
        r.warn("capabilities.forbidden_actions 为空（说明没想过风险）")

    # ---- 支付 ----
    pay = data.get("payments") or {}
    vs = pay.get("verification_source")
    if vs not in VERIFY_SOURCES:
        r.err(f"payments.verification_source 非法：{vs!r}")
    if not pay.get("idempotency_key_field"):
        r.err("payments.idempotency_key_field 缺失（重复下单/重复扣款风险）")

    rails = pay.get("rails") or []
    if not rails:
        r.warn("未配置任何支付通道（只能落 guided_sales）")
    connected_verified = False
    for rail in rails:
        rid = rail.get("rail_id", "?")
        if rail.get("kind") not in RAIL_KINDS:
            r.err(f"payments.rails[{rid}].kind 非法：{rail.get('kind')!r}")
        product = rail.get("product")
        if product is not None:
            allowed = AGENT_PAYMENT_PRODUCTS.get(rail.get("kind"))
            if allowed is None:
                r.err(
                    f"payments.rails[{rid}].product 只适用于 "
                    f"{sorted(AGENT_PAYMENT_PRODUCTS)}，当前 kind={rail.get('kind')!r}"
                )
            elif product not in allowed:
                r.err(
                    f"payments.rails[{rid}].product 非法：{product!r}"
                    f"（{rail.get('kind')} 可选 {sorted(allowed)}）"
                )
            elif product == "machine_pay" and not rail.get("notes"):
                r.warn(f"Machine Pay 通道 {rid} 未记录计价单位与 402 结算说明（notes）")
        status = rail.get("status")
        if status not in {"connected", "configured_not_tested", "not_configured"}:
            r.err(f"payments.rails[{rid}].status 非法：{status!r}")
        if status == "connected" and not rail.get("merchant_account_verified"):
            r.err(
                f"payments.rails[{rid}] 标为 connected 但 merchant_account_verified=false"
                "（最常见虚报：签约 ≠ 能收款）"
            )
        if status == "connected" and rail.get("callback_verified"):
            connected_verified = True
        if rail.get("kind") == "crypto_stablecoin":
            if not rail.get("network") and not rail.get("notes"):
                r.warn(f"链上通道 {rid} 未记录网络/合约地址/确认数")

    if TIERS.get(tier, 1) >= 3:
        if vs == "none":
            r.err("full_transaction 要求 verification_source != none")
        if not connected_verified:
            r.err("full_transaction 要求至少一个 connected 且 callback_verified 的通道")

    # ---- 限额 ----
    lim = data.get("limits") or {}
    if not is_money(lim.get("max_order_amount")):
        r.err("limits.max_order_amount 缺失或非法（没有阈值的授权等于无限授权）")
    if not isinstance(lim.get("max_discount_pct"), (int, float)):
        r.warn("limits.max_discount_pct 未设定")
    if "issue_refund" in tset and not is_money(lim.get("refund_requires_approval_above")):
        r.err("配置了 issue_refund 但无 refund_requires_approval_above（退款无审批线）")

    # ---- 审计 ----
    audit = data.get("audit") or {}
    for key in ("order_log", "payment_log"):
        if not audit.get(key):
            r.warn(f"audit.{key} 为 false（D5 可审计扣分）")
    if not audit.get("actor_id_in_log"):
        warn = "audit.actor_id_in_log 为 false（A2A 场景无法定责）"
        if "api" in (data.get("platforms") or []):
            r.warn(warn + "；且 platforms 含 api")
        else:
            r.warn(warn)
    rd = audit.get("retention_days")
    if not isinstance(rd, int) or rd < 180:
        r.warn(f"audit.retention_days = {rd!r}，建议 ≥180")

    # ---- 平台 ----
    plats = data.get("platforms") or []
    if not plats:
        r.warn("platforms 为空（无法编译任何适配包）")
    if "api" not in plats:
        msg = "platforms 未含 api（对 Agent 客户未开门，D1 扣 5 分"
        if get(data, "utp", "enabled") is True:
            msg += "；且买方 Agent 无法访问你的 UTP-M 接口"
        r.warn(msg + "）")

    # ---- 合规 ----
    comp = data.get("compliance") or {}
    if comp.get("ai_disclosure") is not True:
        r.err("compliance.ai_disclosure 必须为 true（AI 不得冒充真人）")
    if comp.get("regulated_category"):
        r.warn("compliance.regulated_category=true：上线前必须完成辖区与许可检查")
    if comp.get("age_gate"):
        r.warn("compliance.age_gate=true：需配置年龄校验与提示")

    # ---- UTP 六原语对齐 ----
    validate_utp(data, r)

    # ---- TODO ----
    r.scan_todo(data)

    if strict:
        r.errors.extend(f"[strict] {w}" for w in r.warnings)
        r.warnings = []

    return r


def main() -> int:
    ap = argparse.ArgumentParser(description="校验 merchant.json")
    ap.add_argument("path", help="merchant.json 路径")
    ap.add_argument("--json", action="store_true", help="以 JSON 输出结果")
    ap.add_argument("--strict", action="store_true", help="警告视为失败")
    args = ap.parse_args()

    p = Path(args.path)
    if not p.exists():
        print(f"找不到文件：{p}", file=sys.stderr)
        return 2
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        print(f"JSON 解析失败：{e}", file=sys.stderr)
        return 2

    r = validate(data, strict=args.strict)

    if args.json:
        print(
            json.dumps(
                {
                    "ok": not r.errors,
                    "errors": r.errors,
                    "warnings": r.warnings,
                    "todos": r.todos,
                },
                ensure_ascii=False,
                indent=2,
            )
        )
    else:
        name = get(data, "merchant", "name", default="(未命名)")
        print(f"商家：{name}")
        print(f"结论：{'通过' if not r.errors else '不通过'}（错误 {len(r.errors)} / 警告 {len(r.warnings)} / TODO {len(r.todos)}）")
        if r.errors:
            print("\n[错误] 必须修复，否则不得进入下一阶段")
            for e in r.errors:
                print(f"  ✗ {e}")
        if r.warnings:
            print("\n[警告] 可继续，但须写入交付的「待确认」")
            for w in r.warnings:
                print(f"  ! {w}")
        if r.todos:
            print("\n[TODO] 未填字段，进入「阻断上线缺口」")
            for t in r.todos[:20]:
                print(f"  - {t}")
            if len(r.todos) > 20:
                print(f"  … 另有 {len(r.todos) - 20} 项")

    return 0 if not r.errors else 1


if __name__ == "__main__":
    sys.exit(main())
