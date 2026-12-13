# -*- coding: utf-8 -*-
"""逐句合成配音（edge-tts），并生成 timeline.json 供动效与字幕对齐。"""
import asyncio
import json
import pathlib
import subprocess
import sys

import edge_tts

ROOT = pathlib.Path(__file__).parent
AUDIO = ROOT / "audio"
AUDIO.mkdir(exist_ok=True)


def probe_duration(path: pathlib.Path) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=nw=1:nk=1", str(path)],
        capture_output=True, text=True, check=True,
    ).stdout.strip()
    return float(out)


async def synth(text: str, voice: str, rate: str, out: pathlib.Path):
    for attempt in range(4):
        try:
            com = edge_tts.Communicate(text, voice, rate=rate)
            await com.save(str(out))
            if out.exists() and out.stat().st_size > 1000:
                return
        except Exception as exc:  # noqa: BLE001
            print(f"  retry {attempt + 1}: {exc}", file=sys.stderr)
            await asyncio.sleep(1.5 * (attempt + 1))
    raise RuntimeError(f"TTS failed: {text}")


async def main():
    spec = json.loads((ROOT / "script.json").read_text(encoding="utf-8"))
    meta = spec["meta"]
    voice, rate = meta["voice"], meta["rate"]

    t = 0.6  # 片头留白
    timeline = {"meta": meta, "scenes": []}

    for si, scene in enumerate(spec["scenes"]):
        sc = {"id": scene["id"], "name": scene["name"], "start": round(t, 3), "lines": []}
        for li, line in enumerate(scene["lines"]):
            key = f"{scene['id']}_{li + 1}"
            mp3 = AUDIO / f"{key}.mp3"
            if not mp3.exists():
                await synth(line["say"], voice, rate, mp3)
            dur = probe_duration(mp3)
            sc["lines"].append({
                "key": key,
                "file": f"audio/{key}.mp3",
                "sub": line["sub"],
                "say": line["say"],
                "start": round(t, 3),
                "end": round(t + dur, 3),
                "dur": round(dur, 3),
            })
            t += dur + meta["gap_between_lines"]
            print(f"{key}  {dur:5.2f}s  {line['sub']}")
        t += meta["gap_between_scenes"] - meta["gap_between_lines"]
        sc["end"] = round(t, 3)
        timeline["scenes"].append(sc)

    timeline["duration"] = round(t + meta["tail"], 3)
    (ROOT / "timeline.json").write_text(
        json.dumps(timeline, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\nTOTAL {timeline['duration']:.2f}s")


asyncio.run(main())
