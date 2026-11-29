#!/usr/bin/env python3
"""Dump the existing Python exporter's logged-in session as storageState JSON.

The Playwright profile at ~/weread-book-exporter/cache/browser_profile already
holds a WeRead login. This script opens that same profile headlessly, exports
`context.storage_state()` and keeps only weread/qq.com cookies, so the Electron
app can import them with `session.cookies.set()` and skip a second QR scan.

It never writes to the profile (a browser opening it read-write leaves the
existing cookies untouched) and it is strictly read-only with respect to the
upstream project's files.

Usage:
    ~/weread-book-exporter/venv/bin/python tools/dump_storage_state.py \
        [--out ~/.weread-assets/storage-state.json]
"""

import argparse
import json
import os
import sys
import time

PROFILE = os.path.expanduser("~/weread-book-exporter/cache/browser_profile")
DEFAULT_OUT = os.path.expanduser("~/.weread-assets/storage-state.json")
HOSTS = ("weread.qq.com", "qq.com")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--profile", default=PROFILE)
    ap.add_argument("--out", default=DEFAULT_OUT)
    ap.add_argument("--headless", action="store_true", default=True)
    args = ap.parse_args()

    if not os.path.isdir(args.profile):
        print(f"❌ 找不到浏览器 profile: {args.profile}", file=sys.stderr)
        return 2

    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print("❌ 这个 Python 环境没有 playwright，请用 ~/weread-book-exporter/venv/bin/python", file=sys.stderr)
        return 2

    # Same trick as the upstream tool: reuse the installed Chrome/Edge instead of
    # downloading Playwright's own Chromium.
    channels = [None, "chrome", "msedge"]
    with sync_playwright() as p:
        ctx = None
        last_err = None
        for ch in channels:
            try:
                kwargs = {
                    "headless": args.headless,
                    "args": ["--disable-blink-features=AutomationControlled"],
                }
                if ch:
                    kwargs["channel"] = ch
                ctx = p.chromium.launch_persistent_context(args.profile, **kwargs)
                print(f"浏览器: {ch or 'playwright chromium'}")
                break
            except Exception as err:
                last_err = err
                continue
        if ctx is None:
            print(f"❌ 启动浏览器失败: {last_err}", file=sys.stderr)
            return 2
        # touch the domain so lazy cookies settle, then dump
        page = ctx.new_page()
        try:
            page.goto("https://weread.qq.com/", wait_until="domcontentloaded", timeout=30000)
            time.sleep(2)
        except Exception as err:  # network hiccup should not lose the cookies
            print(f"⚠️ 打开首页失败（继续导出 cookie）: {err}", file=sys.stderr)
        state = ctx.storage_state()
        ctx.close()

    def keep(c):
        d = (c.get("domain") or "").lstrip(".")
        return any(d == h or d.endswith("." + h) for h in HOSTS)

    cookies = [c for c in state.get("cookies", []) if keep(c)]
    out = {"cookies": cookies, "origins": []}

    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)

    names = [c["name"] for c in cookies]
    print(f"✅ 已导出 {len(cookies)} 条 cookie -> {args.out}")
    print("   cookies:", ", ".join(names))
    print("   含 wr_vid:", "wr_vid" in names)
    return 0 if "wr_vid" in names else 1


if __name__ == "__main__":
    sys.exit(main())
