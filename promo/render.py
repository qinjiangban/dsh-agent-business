# -*- coding: utf-8 -*-
"""用 Chrome DevTools Protocol 逐帧渲染 video/index.html（不依赖 playwright）。"""
import argparse
import asyncio
import base64
import json
import os
import pathlib
import shutil
import subprocess
import sys
import time
import urllib.request

import aiohttp

ROOT = pathlib.Path(__file__).parent
HTML = ROOT / "video" / "index.html"
FRAMES = ROOT / "frames"

CHROME_CANDIDATES = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
]


def find_chrome():
    for c in CHROME_CANDIDATES:
        if os.path.exists(c):
            return c
    raise SystemExit("找不到 Chrome / Edge")


class CDP:
    def __init__(self, ws):
        self.ws = ws
        self._id = 0
        self._pending = {}
        self._reader = asyncio.create_task(self._read())

    async def _read(self):
        async for msg in self.ws:
            if msg.type != aiohttp.WSMsgType.TEXT:
                continue
            data = json.loads(msg.data)
            fut = self._pending.pop(data.get("id"), None)
            if fut and not fut.done():
                fut.set_result(data)

    async def send(self, method, **params):
        self._id += 1
        fut = asyncio.get_event_loop().create_future()
        self._pending[self._id] = fut
        await self.ws.send_json({"id": self._id, "method": method, "params": params})
        res = await asyncio.wait_for(fut, 60)
        if "error" in res:
            raise RuntimeError(f"{method}: {res['error']}")
        return res.get("result", {})

    async def evaluate(self, expr):
        r = await self.send("Runtime.evaluate", expression=expr, returnByValue=True,
                            awaitPromise=True)
        return r.get("result", {}).get("value")


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--fps", type=int, default=30)
    ap.add_argument("--start", type=float, default=0.0)
    ap.add_argument("--end", type=float, default=None)
    ap.add_argument("--step", type=int, default=1, help="每隔 N 帧截一张（预览用）")
    ap.add_argument("--out", default=str(FRAMES))
    ap.add_argument("--port", type=int, default=9333)
    ap.add_argument("--quality", type=int, default=92)
    args = ap.parse_args()

    tl = json.loads((ROOT / "timeline.json").read_text(encoding="utf-8"))
    dur = tl["duration"]
    end = args.end if args.end is not None else dur

    out = pathlib.Path(args.out)
    if out.exists() and args.start == 0.0 and args.step == 1:
        shutil.rmtree(out)
    out.mkdir(parents=True, exist_ok=True)

    chrome = find_chrome()
    profile = ROOT / ".chrome-profile"
    if profile.exists():
        shutil.rmtree(profile, ignore_errors=True)
    proc = subprocess.Popen(
        [chrome, "--headless=new", f"--remote-debugging-port={args.port}",
         f"--user-data-dir={profile}", "--window-size=1920,1080", "--hide-scrollbars",
         "--force-device-scale-factor=1", "--disable-gpu", "--no-first-run",
         "--no-default-browser-check", "--allow-file-access-from-files",
         "--font-render-hinting=none", "about:blank"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    ws_url = None
    for _ in range(60):
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{args.port}/json") as r:
                for t in json.load(r):
                    if t.get("type") == "page":
                        ws_url = t["webSocketDebuggerUrl"]
                        break
            if ws_url:
                break
        except Exception:
            pass
        time.sleep(0.4)
    if not ws_url:
        proc.kill()
        raise SystemExit("Chrome 调试端口未就绪")

    total = int(round(end * args.fps))
    first = int(round(args.start * args.fps))
    n = 0

    async with aiohttp.ClientSession() as session:
        async with session.ws_connect(ws_url, max_msg_size=0) as ws:
            cdp = CDP(ws)
            await cdp.send("Page.enable")
            await cdp.send("Runtime.enable")
            await cdp.send("Emulation.setDeviceMetricsOverride", width=1920, height=1080,
                           deviceScaleFactor=1, mobile=False)
            await cdp.send("Page.navigate", url=HTML.as_uri())
            for _ in range(80):
                if await cdp.evaluate("window.__ready === true"):
                    break
                await asyncio.sleep(0.25)
            else:
                raise SystemExit("页面未就绪")
            await cdp.evaluate("document.fonts.ready.then(()=>1)")
            await asyncio.sleep(0.4)
            n_anim = await cdp.evaluate("window.__seek(0)")
            print(f"animations: {n_anim}  frames: {total}  dur: {dur:.2f}s")

            t0 = time.time()
            for f in range(first, total, args.step):
                t = f / args.fps
                await cdp.evaluate(f"window.__seek({t})")
                res = await cdp.send("Page.captureScreenshot", format="jpeg",
                                     quality=args.quality,
                                     clip={"x": 0, "y": 0, "width": 1920, "height": 1080, "scale": 1})
                (out / f"f{f:06d}.jpg").write_bytes(base64.b64decode(res["data"]))
                n += 1
                if n % 150 == 0:
                    el = time.time() - t0
                    print(f"  {n} frames  {el:.0f}s  {n/el:.1f} fps")
            print(f"done: {n} frames in {time.time()-t0:.0f}s -> {out}")

    proc.terminate()
    try:
        proc.wait(timeout=10)
    except Exception:
        proc.kill()
    shutil.rmtree(profile, ignore_errors=True)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(1)
