# -*- coding: utf-8 -*-
"""抓取指定时间点的静帧，用于检查视觉效果。"""
import argparse
import asyncio
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import render  # noqa: E402

ROOT = pathlib.Path(__file__).parent


async def shot(times, outdir):
    import aiohttp, base64, json, os, shutil, subprocess, time, urllib.request
    chrome = render.find_chrome()
    port = 9344
    profile = ROOT / ".chrome-profile-shot"
    shutil.rmtree(profile, ignore_errors=True)
    proc = subprocess.Popen(
        [chrome, "--headless=new", f"--remote-debugging-port={port}",
         f"--user-data-dir={profile}", "--window-size=1920,1080", "--hide-scrollbars",
         "--force-device-scale-factor=1", "--disable-gpu", "--no-first-run",
         "--allow-file-access-from-files", "--font-render-hinting=none", "about:blank"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    ws_url = None
    for _ in range(60):
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/json") as r:
                for t in json.load(r):
                    if t.get("type") == "page":
                        ws_url = t["webSocketDebuggerUrl"]; break
            if ws_url: break
        except Exception:
            pass
        time.sleep(0.4)
    outdir = pathlib.Path(outdir); outdir.mkdir(parents=True, exist_ok=True)
    async with aiohttp.ClientSession() as session:
        async with session.ws_connect(ws_url, max_msg_size=0) as ws:
            cdp = render.CDP(ws)
            await cdp.send("Page.enable"); await cdp.send("Runtime.enable")
            await cdp.send("Emulation.setDeviceMetricsOverride", width=1920, height=1080,
                           deviceScaleFactor=1, mobile=False)
            await cdp.send("Page.navigate", url=(ROOT / "video" / "index.html").as_uri())
            for _ in range(80):
                if await cdp.evaluate("window.__ready === true"): break
                await asyncio.sleep(0.25)
            await cdp.evaluate("document.fonts.ready.then(()=>1)")
            await asyncio.sleep(0.4)
            for t in times:
                await cdp.evaluate(f"window.__seek({t})")
                res = await cdp.send("Page.captureScreenshot", format="png",
                                     clip={"x": 0, "y": 0, "width": 1920, "height": 1080, "scale": 1})
                p = outdir / f"shot_{t:07.2f}.png"
                p.write_bytes(base64.b64decode(res["data"]))
                print(p)
    proc.terminate()
    shutil.rmtree(profile, ignore_errors=True)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("times", nargs="+", type=float)
    ap.add_argument("--out", default=str(ROOT / "shots"))
    a = ap.parse_args()
    asyncio.run(shot(a.times, a.out))
