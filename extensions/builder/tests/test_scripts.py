#!/usr/bin/env python3
"""三个脚本的回归测试（仅标准库）。

用法:
    python -m unittest discover -s tests -v
    python tests/test_scripts.py

锁住五条容易被改坏的约定：
1. 示例商家 validate 必须 0 错误。
2. 示例商家 score 基线 87 分 / 最终档位 checkout_redirect。
3. 分数 < 40 时最终档位必须压到 human_only（不能因为接口齐就报可交易）。
4. 重编译会清掉本轮未编译的旧平台目录；utp-manifest 的幂等字段来自真实配置。
5. Agent 支付产品必须与通道匹配，并如实透出到能力卡。
"""

from __future__ import annotations

import copy
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS = ROOT / "scripts"
MERCHANT = ROOT / "templates" / "merchant.json"


def run(script: str, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, str(SCRIPTS / script), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        cwd=str(ROOT),
    )


class TestValidate(unittest.TestCase):
    def test_sample_passes_without_errors(self):
        r = run("validate_merchant.py", str(MERCHANT))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("错误 0", r.stdout)


class TestScore(unittest.TestCase):
    def test_sample_baseline(self):
        r = run("score_readiness.py", str(MERCHANT), "--json")
        self.assertEqual(r.returncode, 0, r.stderr)
        data = json.loads(r.stdout)
        self.assertEqual(data["total"], 87)
        self.assertEqual(data["final_tier"], "checkout_redirect")
        self.assertEqual(sum(1 for x in data["utp"] if x["ok"]), 4)

    def test_low_score_cannot_keep_higher_tier(self):
        data = json.loads(MERCHANT.read_text(encoding="utf-8"))
        bad = copy.deepcopy(data)
        bad["catalog"] = []
        bad["faq"] = []
        bad["policies"] = []
        bad["audit"] = {"order_log": False, "payment_log": False, "actor_id_in_log": False}
        bad["merchant"]["intro"] = "短"
        bad["merchant"]["website"] = ""
        bad["limits"] = {}
        bad["platforms"] = ["web"]

        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "merchant.json"
            p.write_text(json.dumps(bad, ensure_ascii=False), encoding="utf-8")
            r = run("score_readiness.py", str(p), "--json")

        self.assertEqual(r.returncode, 0, r.stderr)
        result = json.loads(r.stdout)
        self.assertLess(result["total"], 40)
        self.assertEqual(result["score_tier"], "human_only")
        self.assertEqual(result["final_tier"], "human_only")


class TestCompile(unittest.TestCase):
    def test_prunes_stale_packs_and_keeps_utp_facts(self):
        data = json.loads(MERCHANT.read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / "dist"
            first = run(
                "compile_packs.py", str(MERCHANT), "--out", str(out), "--platforms", "web,douyin"
            )
            self.assertEqual(first.returncode, 0, first.stderr)
            self.assertTrue((out / "douyin" / "system-prompt.md").exists())

            second = run("compile_packs.py", str(MERCHANT), "--out", str(out), "--platforms", "web")
            self.assertEqual(second.returncode, 0, second.stderr)
            self.assertFalse((out / "douyin").exists(), "未编译的旧平台目录必须被清理")

            manifest = json.loads((out / "web" / "utp-manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(manifest["primitives"]["purchase"]["idempotent"], True)
            self.assertEqual(
                manifest["primitives"]["resolve"]["trigger_states"],
                ["pending_payment", "paid", "fulfilling", "completed"],
            )

            tools = json.loads((out / "web" / "tools.json").read_text(encoding="utf-8"))
            self.assertTrue(tools["permissions"]["forbidden"])
            self.assertTrue(tools["permissions"]["approval_required"])

            # 没有幂等键就不许声称幂等
            no_idem = copy.deepcopy(data)
            no_idem["payments"]["idempotency_key_field"] = ""
            p = Path(td) / "no-idem.json"
            p.write_text(json.dumps(no_idem, ensure_ascii=False), encoding="utf-8")
            out2 = Path(td) / "dist2"
            r = run("compile_packs.py", str(p), "--out", str(out2), "--platforms", "web")
            self.assertEqual(r.returncode, 0, r.stderr)
            m2 = json.loads((out2 / "web" / "utp-manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(m2["primitives"]["purchase"]["idempotent"], False)


class TestAgentPayments(unittest.TestCase):
    def test_product_must_match_kind_and_reach_card(self):
        data = json.loads(MERCHANT.read_text(encoding="utf-8"))

        # 微信通道配 ai_pay：合法，且应出现在能力卡 payment.products
        ok = copy.deepcopy(data)
        ok["payments"]["rails"][0]["product"] = "ai_pay"
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "merchant.json"
            p.write_text(json.dumps(ok, ensure_ascii=False), encoding="utf-8")
            v = run("validate_merchant.py", str(p))
            self.assertEqual(v.returncode, 0, v.stdout + v.stderr)

            out = Path(td) / "dist"
            c = run("compile_packs.py", str(p), "--out", str(out), "--platforms", "web")
            self.assertEqual(c.returncode, 0, c.stderr)
            card = json.loads((out / "web" / "agent-card.json").read_text(encoding="utf-8"))
            self.assertEqual(card["payment"]["products"], ["ai_pay"])

        # 微信通道配支付宝产品：必须报错
        bad = copy.deepcopy(data)
        bad["payments"]["rails"][0]["product"] = "agent_pay"
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "merchant.json"
            p.write_text(json.dumps(bad, ensure_ascii=False), encoding="utf-8")
            v = run("validate_merchant.py", str(p))
            self.assertEqual(v.returncode, 1)
            self.assertIn("product 非法", v.stdout)


if __name__ == "__main__":
    unittest.main()
