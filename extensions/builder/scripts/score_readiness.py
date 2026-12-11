#!/usr/bin/env python3
"""Agent 就绪度五维评分（满分 100）。

用法:
    python3 score_readiness.py merchant.json
    python3 score_readiness.py merchant.json --out readiness.md
    python3 score_readiness.py merchant.json --json

维度: D1 可发现 / D2 可理解 / D3 可交易 / D4 可履约 / D5 可审计
档位: 最终档位 = min(就绪档位, 工具门槛档位, 申报档位)
仅依赖 Python 标准库。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from compile_packs import (  # noqa: E402
    PLATFORMS,
    TIER_LABEL,
    UTP_PRIMITIVE_ZH,
    gate_tier,
    tier_rank,
    tools_for,
    utp_supported,
)

FULFILLMENT_MATCH = {
    "physical": {"shipping"},
    "digital": {"download", "account_activation"},
    "subscription": {"shipping", "account_activation", "manual_service"},
    "service": {"manual_service"},
    "appointment": {"booking"},
    "custom": {"shipping", "manual_service"},
}

DIMS = [
    ("D1", "可发现", "Discoverability"),
    ("D2", "可理解", "Machine-Readability"),
    ("D3", "可交易", "Transactability"),
    ("D4", "可履约", "Fulfillability"),
    ("D5", "可审计", "Auditability"),
]


class Check:
    """一条检查项。

    points 为实得分，maxp 为该检查的满分（部分达成时两者不等）。
    """

    def __init__(
        self, dim: str, text: str, points: int, ok: bool, gap: str = "", blocking: bool = False, maxp: int | None = None
    ):
        self.dim = dim
        self.text = text
        self.maxp = points if maxp is None else maxp
        # 未达成且未显式给部分分时，实得分为 0
        self.points = points if (ok or maxp is not None) else 0
        self.ok = ok
        self.gap = gap
        self.blocking = blocking


def money(v) -> str:
    try:
        return f"{float(v):.2f}"
    except (TypeError, ValueError):
        return str(v)


def run_checks(data: dict) -> list[Check]:
    m = data.get("merchant") or {}
    cap = data.get("capabilities") or {}
    pay = data.get("payments") or {}
    lim = data.get("limits") or {}
    audit = data.get("audit") or {}
    comp = data.get("compliance") or {}
    sup = m.get("support") or {}
    catalog = data.get("catalog") or []
    policies = data.get("policies") or []
    faq = data.get("faq") or []
    tools = set(cap.get("tools") or [])
    plats = data.get("platforms") or []

    c: list[Check] = []

    # ---------- D1 ----------
    intro = m.get("intro") or ""
    c.append(Check("D1", "简介 ≥40 字", 4, len(intro) >= 40, f"简介仅 {len(intro)} 字，Agent 无法理解你做什么", False))
    c.append(Check("D1", "有官网/落地页", 3, bool(m.get("website")), "无落地页，导购型缺兜底入口", False))
    c.append(Check("D1", "对 Agent 开门（platforms 含 api）", 5, "api" in plats, "未暴露 api 入口，Agent 找不到你", True))
    all_desc = bool(catalog) and all(i.get("description") for i in catalog)
    c.append(Check("D1", "每个 SKU 有描述", 4, all_desc, "存在无描述 SKU，Agent 无法判断适用场景", False))
    card_ok = bool(m.get("id")) and bool(cap.get("tier"))
    c.append(Check("D1", "可生成能力卡", 4, card_ok, "merchant.id 或 capabilities.tier 缺失，无法生成 agent-card", True))

    # ---------- D2 ----------
    fields_ok = bool(catalog) and all(
        i.get("type") and (i.get("price") or {}).get("currency") and i.get("fulfillment") for i in catalog
    )
    c.append(Check("D2", "SKU 三要素齐全（type/币种/履约）", 5, fields_ok, "存在缺 type/币种/履约的 SKU", True))
    match_ok = bool(catalog) and all(
        i.get("fulfillment") in FULFILLMENT_MATCH.get(i.get("type"), set()) for i in catalog
    )
    c.append(Check("D2", "类型与履约方式匹配", 3, match_ok, "存在类型与履约不匹配的 SKU", False))
    ctx_ok = bool(m.get("currency")) and bool(m.get("timezone")) and bool(m.get("languages"))
    c.append(Check("D2", "币种/时区/语言显式声明", 4, ctx_ok, "缺失币种/时区/语言中的至少一项", False))
    c.append(Check("D2", "FAQ ≥3 条", 4, len(faq) >= 3, f"FAQ 仅 {len(faq)} 条，Agent 无法自助解决常见问题", False))
    c.append(Check("D2", "政策 ≥2 条", 4, len(policies) >= 2, f"政策仅 {len(policies)} 条", False))

    # ---------- D3 ----------
    c.append(Check("D3", "有建单能力 create_order", 4, "create_order" in tools, "无 create_order，无法建单", True))
    c.append(Check("D3", "有结账能力 create_checkout", 4, "create_checkout" in tools, "无 create_checkout，无法收款", True))
    c.append(Check("D3", "有支付状态查询", 3, "get_payment_status" in tools, "无 get_payment_status，只能依赖回调（会丢）", True))
    need_quote = any((i.get("price") or {}).get("pricing_type") == "quote_required" for i in catalog)
    quote_ok = ("calculate_quote" in tools) if need_quote else True
    c.append(
        Check("D3", "报价能力（有需报价项时必须）", 3, quote_ok, "存在 quote_required 项但无 calculate_quote", False)
    )
    limits_ok = all(lim.get(k) not in (None, "") for k in ("max_order_amount", "max_discount_pct", "refund_requires_approval_above"))
    c.append(Check("D3", "三个限额阈值齐备", 3, limits_ok, "限额阈值不全（没有阈值的授权等于无限授权）", True))
    c.append(Check("D3", "幂等键已定义", 3, bool(pay.get("idempotency_key_field")), "无幂等键，重复下单风险", True))

    # ---------- D4 ----------
    if not catalog:
        c.append(Check("D4", "履约自动化率", 5, False, "无商品，无法评估履约", True))
        c.append(Check("D4", "库存/档期实时来源", 4, False, "无商品，无法评估", False))
    else:
        auto = sum(1 for i in catalog if i.get("fulfillment") != "manual_service")
        ratio = auto / len(catalog)
        if ratio == 1:
            c.append(Check("D4", "履约自动化率 100%", 5, True, maxp=5))
        elif ratio > 0:
            c.append(Check("D4", f"履约自动化率 {ratio:.0%}", 3, True, f"{(1 - ratio):.0%} 的 SKU 依赖人工履约", False, maxp=5))
        else:
            c.append(Check("D4", "履约自动化率 0%", 1, False, "全部 SKU 依赖人工履约，无法规模承接 Agent 客户", False, maxp=5))
        rt = sum(1 for i in catalog if (i.get("availability") or {}).get("source") == "realtime_tool")
        rr = rt / len(catalog)
        if rr == 1:
            c.append(Check("D4", "库存/档期全部实时", 4, True, maxp=4))
        elif rr > 0:
            c.append(Check("D4", f"库存/档期实时率 {rr:.0%}", 2, True, "部分 SKU 使用静态快照，可能超卖", False, maxp=4))
        else:
            c.append(Check("D4", "库存/档期全部静态", 0, False, "全部使用静态目录，必然超卖或报价失准", False, maxp=4))
    c.append(Check("D4", "转人工规则已定义", 4, bool(sup.get("handoff_rules")), "无转人工规则，Agent 不知道该何时停", True))
    pids = {p.get("policy_id") for p in policies}
    terms_ok = bool(catalog) and all(i.get("terms_ref") in pids for i in catalog)
    c.append(Check("D4", "每个 SKU 都有有效政策引用", 4, terms_ok, "存在悬空 terms_ref", False))
    c.append(Check("D4", "客服时间已定义", 3, bool(sup.get("hours")), "无客服时间，承诺无法兑现", False))

    # ---------- D5 ----------
    c.append(Check("D5", "订单日志", 5, bool(audit.get("order_log")), "无订单日志，争议时无法举证", True))
    c.append(Check("D5", "支付日志", 5, bool(audit.get("payment_log")), "无支付日志，资金链路不可追溯", True))
    c.append(Check("D5", "日志含操作者身份", 4, bool(audit.get("actor_id_in_log")), "日志不含 Agent 身份与授权，A2A 无法定责", False))
    rd = audit.get("retention_days")
    c.append(Check("D5", "日志留存 ≥180 天", 3, isinstance(rd, int) and rd >= 180, f"留存 {rd!r} 天，建议 ≥180"))
    dispute = any("争议" in (p.get("name") or "") or "dispute" in (p.get("policy_id") or "").lower() for p in policies)
    c.append(Check("D5", "争议处理政策", 3, dispute, "无争议/投诉处理条目", False))

    return c


def utp_checks(data: dict) -> list[dict]:
    """UTP 对接就绪度（不计入 100 分五维模型，单独一组通过项）。"""
    utp = data.get("utp") or {}
    if utp.get("enabled") is not True:
        return []
    tier = gate_tier(data)
    cap = data.get("capabilities") or {}
    avail = set(t for t in tools_for(tier) if t in set(cap.get("tools") or []))
    declared = utp.get("primitives") or {}
    mode = utp.get("transaction_mode") or {}
    mc = utp.get("mandate_chain") or {}
    rb = utp.get("rollback") or {}
    dp = utp.get("dispute") or {}

    ok_prims = utp_supported(tier, avail, declared)
    lacking = [UTP_PRIMITIVE_ZH[p] for p in UTP_PRIMITIVE_ZH if p not in ok_prims]

    mode_keys = [
        "pricing_mode",
        "decision",
        "payment_structure",
        "fulfillment_structure",
        "relationship_mode",
        "compliance_level",
    ]
    mode_missing = [k for k in mode_keys if not mode.get(k)]

    chain_keys = ["intent_ref", "order_commitment_ref", "payment_authorization_ref", "wysiwys"]
    chain_missing = [k for k in chain_keys if mc.get(k) is not True]

    out = [
        {
            "name": "六原语全覆盖",
            "ok": not lacking,
            "gap": f"仅支持 {len(ok_prims)}/6，缺：{'、'.join(lacking)}" if lacking else "",
        },
        {
            "name": "六维交易模式齐备",
            "ok": not mode_missing,
            "gap": f"缺参数：{'、'.join(mode_missing)}" if mode_missing else "",
        },
        {
            "name": "三层授权凭证链完整",
            "ok": not chain_missing,
            "gap": f"缺：{'、'.join(chain_missing)}" if chain_missing else "",
        },
        {
            "name": "人机协同档位已设定",
            "ok": utp.get("human_control") in ("auto", "confirm_on_threshold", "confirm_always"),
            "gap": "human_control 未设定或非法",
        },
        {
            "name": "回滚 Saga 与补偿动作已定义",
            "ok": rb.get("saga") is True and rb.get("compensation_defined") is True,
            "gap": "saga/compensation_defined 未就绪，失败无法逆序回滚",
        },
        {
            "name": "争议一级自动补偿已启用",
            "ok": dp.get("level1_auto_compensation") is True,
            "gap": "自动补偿缺失，纠纷将全部沉到平台调解",
        },
        {
            "name": "对外可访问（platforms 含 api）",
            "ok": "api" in (data.get("platforms") or []),
            "gap": "无 api 入口，买方 Agent 无法访问 UTP-M 接口",
        },
        {
            "name": "未自行声明通过认证",
            "ok": not utp.get("certified"),
            "gap": "不得自行声明认证：UTP 认证需官方流程",
        },
    ]
    for x in out:
        if x["ok"]:
            x["gap"] = ""
    return out


def score(data: dict) -> dict:
    checks = run_checks(data)
    dim_scores: dict[str, dict] = {}
    for code, zh, en in DIMS:
        items = [x for x in checks if x.dim == code]
        got = sum(x.points for x in items)
        full = sum(x.maxp for x in items)
        dim_scores[code] = {"zh": zh, "en": en, "score": got, "max": full, "items": items}

    total = sum(d["score"] for d in dim_scores.values())
    if total >= 80:
        score_tier = "full_transaction"
    elif total >= 60:
        score_tier = "checkout_redirect"
    elif total >= 40:
        score_tier = "guided_sales"
    else:
        score_tier = "human_only"

    declared = (data.get("capabilities") or {}).get("tier") or "guided_sales"
    gated = gate_tier(data)

    final = min([declared, gated], key=tier_rank)
    # 总分 < 40 时就绪档位是 human_only，必须压住申报档位与工具门槛：
    # 没有目录、政策、审计日志的商家不能因为"接口齐"被报成可交易。
    if score_tier == "human_only":
        final = "human_only"

    # 缺口
    gaps = []
    for x in checks:
        if x.maxp > x.points:
            gaps.append(
                {
                    "dim": x.dim,
                    "text": x.gap or x.text,
                    "lost": x.maxp - x.points,
                    "blocking": x.blocking,
                }
            )
    gaps.sort(key=lambda g: (not g["blocking"], -g["lost"]))

    return {
        "total": total,
        "score_tier": score_tier,
        "declared_tier": declared,
        "gate_tier": gated,
        "final_tier": final,
        "dims": dim_scores,
        "gaps": gaps,
        "utp": utp_checks(data),
    }


def bar(score: int, maxv: int, width: int = 20) -> str:
    filled = round(score / maxv * width) if maxv else 0
    return "█" * filled + "░" * (width - filled)


def render_md(data: dict, result: dict) -> str:
    m = data.get("merchant") or {}
    total = result["total"]
    lines = [
        f"# Agent 就绪度报告｜{m.get('name')}",
        "",
        f"**总分 {total} / 100 → {TIER_LABEL.get(result['final_tier'], '尚未就绪')}**",
        "",
        f"- 就绪档位（按分数）：{TIER_LABEL.get(result['score_tier'], 'human_only')}",
        f"- 工具门槛档位（按实际接口）：{TIER_LABEL.get(result['gate_tier'])}",
        f"- 商家申报档位：{TIER_LABEL.get(result['declared_tier'])}",
        f"- **最终可用档位：{TIER_LABEL.get(result['final_tier'], '仅服务人类')}**",
        "",
        "> 最终档位取三者最小值。申报高于实际，即为能力虚报，必须先改申报再上线。",
        "",
        "## 五维得分",
        "",
        "| 维度 | 得分 | 进度 |",
        "|---|---|---|",
    ]
    for code, _, _ in DIMS:
        d = result["dims"][code]
        lines.append(f"| {code} {d['zh']} | {d['score']}/{d['max']} | `{bar(d['score'], d['max'])}` |")

    lines += ["", "## 缺口清单", ""]
    if not result["gaps"]:
        lines.append("无缺口。")
    else:
        lines.append("| # | 维度 | 缺口 | 失分 | 是否阻断升档 |")
        lines.append("|---|---|---|---|---|")
        for i, g in enumerate(result["gaps"], 1):
            lines.append(f"| {i} | {g['dim']} | {g['text']} | -{g['lost']} | {'是' if g['blocking'] else '否'} |")

    lines += ["", "## 各平台实际档位", "", "| 平台 | 上限 | 该平台落地档位 |", "|---|---|---|"]
    for k, v in PLATFORMS.items():
        if k not in (data.get("platforms") or []):
            continue
        eff = min([result["final_tier"], v["max_tier"]], key=tier_rank)
        lines.append(f"| {v['label']} `{k}` | {TIER_LABEL[v['max_tier']]} | {TIER_LABEL[eff]} |")

    utp_items = result.get("utp") or []
    if utp_items:
        passed = sum(1 for x in utp_items if x["ok"])
        lines += [
            "",
            "## UTP 六原语对接就绪度",
            "",
            f"**{passed} / {len(utp_items)} 项通过** —— 此项独立于五维 100 分，不参与总分计算。",
            "",
            "| 检查项 | 结果 | 缺口 |",
            "|---|---|---|",
        ]
        for x in utp_items:
            lines.append(f"| {x['name']} | {'✅' if x['ok'] else '❌'} | {x['gap'] or '—'} |")

    lines += ["", "## 下一步", ""]
    if result["gaps"]:
        blocking = [g for g in result["gaps"] if g["blocking"]]
        if blocking:
            lines.append("**先修阻断项（不修不能上线）：**")
            for g in blocking[:5]:
                lines.append(f"1. {g['text']}")
        quick = [g for g in result["gaps"] if not g["blocking"]][:3]
        if quick:
            lines.append("")
            lines.append("**再做快赢项（改起来快，直接加分）：**")
            for g in quick:
                lines.append(f"- {g['text']}")
    lines += [
        "",
        "---",
        "",
        "> 分数是诊断工具，不是营销素材。不得对外宣称「就绪度 N 分」作为资质。",
        "",
    ]
    return "\n".join(lines)


def main() -> int:
    ap = argparse.ArgumentParser(description="Agent 就绪度五维评分")
    ap.add_argument("path", help="merchant.json 路径")
    ap.add_argument("--out", default="", help="输出 markdown 路径")
    ap.add_argument("--json", action="store_true", help="以 JSON 输出")
    args = ap.parse_args()

    p = Path(args.path)
    if not p.exists():
        print(f"找不到文件：{p}", file=sys.stderr)
        return 2
    data = json.loads(p.read_text(encoding="utf-8"))
    result = score(data)

    if args.json:
        payload = {k: v for k, v in result.items() if k != "dims"}
        payload["dims"] = {k: {"zh": v["zh"], "score": v["score"], "max": v["max"]} for k, v in result["dims"].items()}
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        md = render_md(data, result)
        if args.out:
            Path(args.out).write_text(md, encoding="utf-8")
            print(f"已写入 {args.out}")
            print(f"总分 {result['total']}/100 → {TIER_LABEL.get(result['final_tier'], '尚未就绪')}")
        else:
            print(md)

    return 0


if __name__ == "__main__":
    sys.exit(main())
