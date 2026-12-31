#!/usr/bin/env python3
# kits.html の DashboardKit の写真（2026-11-15 利用者「一覧ページのものに替えて」）。ワークスペース直下で:
#   python3 kits-img/shoot_dashboardkit.py
# グラフの型の一覧（DashboardKit/chart-gallery.html）を 2560×1600 で撮る。ほかのキットの写真（1280×800・2倍）と同じ大きさ。
# 1280 幅だと2列で2型しか入らないので、2560 幅・4列にして8型（折れ線〜サンキー）を1枚に入れる。
# file:// では dashboard-kit.js を読めない環境があるので、127.0.0.1 の一時サーバーで開く
import functools, http.server, os, threading
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(
    http.server.SimpleHTTPRequestHandler, directory=os.path.join(ROOT, "DashboardKit")))
threading.Thread(target=srv.serve_forever, daemon=True).start()
out = os.path.join(ROOT, "kits-img", "dashboardkit.png")
with sync_playwright() as p:
    b = p.chromium.launch(executable_path=CHROME, headless=True, args=["--mute-audio"])
    pg = b.new_page(viewport={"width": 2560, "height": 1600}, device_scale_factor=1)
    pg.goto(f"http://127.0.0.1:{srv.server_address[1]}/chart-gallery.html")
    pg.wait_for_timeout(800)
    pg.add_style_tag(content="main{max-width:none!important}.theme-row{max-width:none!important}"
                             ".grid{grid-template-columns:repeat(4,1fr)!important}")
    pg.wait_for_timeout(300)
    pg.evaluate("DK.applyTheme(DK.getTheme ? (DK.getTheme().id||'seiryoku') : 'seiryoku')")  # 幅が変わったので描き直す
    pg.wait_for_timeout(1200)
    pg.screenshot(path=out)
    b.close()
srv.shutdown()
print(f"dashboardkit: {os.path.getsize(out):,} bytes")
