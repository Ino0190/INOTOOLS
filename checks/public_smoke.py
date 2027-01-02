#!/usr/bin/env python3
"""Run browser checks on the INO TOOLS files or on their GitHub Pages deployment."""

import argparse
from contextlib import contextmanager
from functools import partial
from hashlib import sha256
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from time import monotonic, sleep
from urllib.error import URLError
from urllib.parse import urljoin, urlsplit
from urllib.request import Request, urlopen

from playwright.sync_api import expect, sync_playwright

PUBLIC_SITE = 'https://ino0190.github.io/INOTOOLS/'
PICTUREKIT = 'https://github.com/Ino0190/INOTOOLS/blob/main/PictureKit/README.md'
ENTRY = {
    'CadKit': 'CadKit/index.html',
    'SlideKit': 'SlideKit/slide-template.html',
    'BezierKit': 'BezierKit/index.html',
    'PictureKit': PICTUREKIT,
    'SketchKit': 'SketchKit/index.html',
    'CalcKit': 'CalcKit/index.html',
    'MovieKit': 'MovieKit/index.html',
    'CaptureKit': 'CaptureKit/assets.html?samples=1',
}
REVISION_FILES = (
    'index.html',
    *(path.split('?')[0] for kit, path in ENTRY.items() if kit != 'PictureKit'),
    'CadKit/vendor/cadkit/three.js', 'CadKit/vendor/cadkit/manifold.js',
    *(f'CadKit/heian-data/heian-{name}.js' for name in ('sites', 'people', 'robots')),
    'SlideKit/slide-edit.js', 'SlideKit/slide-recolor.js', 'SlideKit/html-edit.js', 'CalcKit/calc.js',
)
PICTURE_FILES = ('README.md', 'PictureKit.command', 'picturekit.py', 'photo_catalog.py', 'photo_project.py', 'export_watermark.py',
                 'focus_stack.py', 'psd_export.py', 'requirements.txt')


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


@contextmanager
def serve(root):
    with ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietHandler, directory=str(root))) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f'http://127.0.0.1:{server.server_port}/'
        finally:
            server.shutdown()
            thread.join()


def response_at(url):
    return urlopen(Request(url, headers={'Cache-Control': 'no-cache', 'User-Agent': 'INO-TOOLS-public-check'}), timeout=12)


def wait_for_revision(root, origin, timeout):
    expected = {path: sha256((root / path).read_bytes()).digest() for path in REVISION_FILES}
    deadline = monotonic() + timeout
    while True:
        mismatches = []
        for path, fingerprint in expected.items():
            try:
                with response_at(urljoin(origin, path)) as response:
                    if sha256(response.read()).digest() != fingerprint:
                        mismatches.append(path)
            except URLError as exc:
                mismatches.append(f'{path} ({exc.reason})')
        if not mismatches:
            print('Published files match the expected GitHub revision.', flush=True)
            return
        if monotonic() >= deadline:
            raise AssertionError('Published files differ from the expected revision: ' + ', '.join(mismatches))
        print('Waiting for Pages to serve this revision: ' + ', '.join(mismatches), flush=True)
        sleep(min(10, max(0, deadline - monotonic())))


@contextmanager
def browser_page(browser, origin, missing=None):
    with browser.new_context(viewport={'width': 1440, 'height': 900}) as context:
        external = []
        failures = []
        page = context.new_page()
        page.set_default_timeout(12_000)

        def route_request(route):
            url = route.request.url
            if not url.startswith(origin):
                external.append(url)
                route.abort()
            elif missing is not None and urlsplit(url).path.endswith('/' + missing):
                route.abort()
            else:
                route.continue_()

        context.route('http://**/*', route_request)
        context.route('https://**/*', route_request)
        page.on('pageerror', lambda error: failures.append(f'JavaScript: {error}'))
        page.on('dialog', lambda dialog: dialog.dismiss())
        # SlideKit probes OPTIONS to detect its optional local save server. A static site can reject it.
        page.on('requestfailed', lambda req: failures.append(f'{req.failure}: {req.url}')
                if req.url.startswith(origin) and req.method in ('GET', 'HEAD') else None)
        page.on('response', lambda res: failures.append(f'HTTP {res.status}: {res.url}')
                if res.status >= 400 and res.request.method in ('GET', 'HEAD') else None)
        yield page, failures, external


def check_landing(page):
    cards = page.locator('a.card')
    hrefs = cards.evaluate_all('(cards) => cards.map(card => card.getAttribute("href"))')
    assert len(hrefs) == len(ENTRY) and set(hrefs) == set(ENTRY.values()), hrefs
    thumbs = cards.locator('img')
    thumbs.evaluate_all('(images) => images.forEach(img => img.loading = "eager")')
    page.wait_for_function("""count => {
      const imgs = [...document.querySelectorAll('a.card img')];
      return imgs.length === count && imgs.every(img => img.complete && img.naturalWidth);
    }""", arg=len(ENTRY))


def check_bezier(page, root):
    page.locator('button[data-tool="text"]').click()
    page.wait_for_function("!!fontRegistry.get('noto-sans-r').font")
    page.locator('#workspace').click(position={'x': 400, 'y': 300})
    page.locator('#textInput').fill('藤沢カフェ')
    page.locator('#textInput').press('Control+Enter')
    page.wait_for_function("state.paths.some(p => p.type === 'text' && p.text === '藤沢カフェ' && p.cmds.length > 5)")
    fonts = page.evaluate("""async () => {
      const files = [];
      for (const [key, item] of fontRegistry) {
        const font = await ensureFont(key);
        if (font.getPath('藤沢', 0, 0, 40).commands.length < 5) throw Error(`Invalid font: ${key}`);
        files.push(item.url.split('/').pop() + '.js');
      }
      return files;
    }""")
    assert len(fonts) == len(set(fonts)) == 12, fonts
    assert page.evaluate("typeof window.BKPostScript?.parse === 'function'")
    missing = [file for file in fonts if not (root / 'BezierKit' / 'font-data' / file).is_file()]
    assert not missing, f'Missing file:// font data: {missing}'


def check_cadkit(page):
    page.wait_for_function("document.querySelector('#busyOverlay').hidden || document.querySelector('#busyOverlay').classList.contains('failed')", timeout=22_000)
    assert page.locator('#busyOverlay').is_hidden(), page.locator('#busyOverlay').inner_text()
    expect(page.locator('#viewport canvas').first).to_be_visible()
    volume = page.evaluate("""async () => {
      const engine = await window.CadKitManifold.create();
      engine.setup();
      const outer = engine.Manifold.cube([20, 20, 20], true);
      const inner = engine.Manifold.cube([10, 10, 10], true);
      const hollow = outer.subtract(inner);
      const volume = hollow.volume();
      hollow.delete(); inner.delete(); outer.delete();
      return volume;
    }""")
    assert abs(volume - 7000) < 1e-6, volume


def check_cadkit_errors(browser, origin):
    for file, message in (('three.js', '3D描画'), ('manifold.js', '形状演算')):
        with browser_page(browser, origin, missing=f'vendor/cadkit/{file}') as (page, _, external):
            page.goto(urljoin(origin, ENTRY['CadKit']), wait_until='load')
            expect(page.locator('#busyRetry')).to_be_visible(timeout=17_000)
            expect(page.locator('#busyOverlay')).to_have_attribute('aria-busy', 'false')
            expect(page.locator('#busyDetail')).to_contain_text(message)
            assert not external, external


def check_slidekit(page):
    page.locator('#seEdit').click()
    expect(page.locator('#seCopy')).to_contain_text('AIへ渡す')
    expect(page.locator('#seRef')).to_contain_text('場所をAIへ')
    page.wait_for_function('window.__skRecolor === true')
    title = page.locator('.slide .tb[data-x]').first
    title.dblclick()
    title.fill('自動点検の編集')
    page.locator('#seCopy').click()
    page.wait_for_function("window.copiedText?.includes('スライド編集パッチ（AIに貼り付け）')")
    copied = page.evaluate('window.copiedText')
    assert '自動点検の編集' in copied and 'Kiro' not in copied, copied


def check_calckit(page):
    page.wait_for_function('!!window.CalcKit')
    page.locator('#btmpl').select_option('blank')
    result = page.evaluate("""() => {
      CalcKit.setCell('A1', '10');
      CalcKit.setCell('B1', '=A1*2');
      const calculated = CalcKit.val('B1');
      return [calculated, CalcKit.goalSeek('B1', 30, 'A1').result, CalcKit.val('B1')];
    }""")
    assert result == [20, 30, 20], result


def check_sketchkit(page):
    expect(page.locator('canvas#base')).to_be_visible()
    page.locator('#menuBtn').click()
    expect(page.locator('#menu.open')).to_be_visible()


def check_moviekit(page):
    expect(page.locator('#screen')).to_be_visible()
    expect(page.locator('#add')).to_be_enabled()
    expect(page.locator('#format')).to_be_enabled()


def check_capturekit(page):
    images = page.locator('#grid img')
    expect(images.first).to_be_visible()
    images.evaluate_all('(images) => images.forEach(img => img.loading = "eager")')
    page.wait_for_function("""() => {
      const imgs = [...document.querySelectorAll('#grid img')];
      return imgs.length >= 8 && imgs.every(img => img.complete && img.naturalWidth);
    }""")


def check_picturekit(root, live):
    missing = [file for file in PICTURE_FILES if not (root / 'PictureKit' / file).is_file()]
    assert not missing, f'Missing PictureKit files: {missing}'
    assert '# PictureKit' in (root / 'PictureKit/README.md').read_text(encoding='utf-8')
    if live:
        with response_at(PICTUREKIT) as response:
            assert response.status == 200, f'HTTP {response.status}: {PICTUREKIT}'


def run_checks(origin, root, channel, live):
    checks = {
        '一覧': check_landing,
        'CadKit': check_cadkit,
        'SlideKit': check_slidekit,
        'BezierKit': partial(check_bezier, root=root),
        'SketchKit': check_sketchkit,
        'CalcKit': check_calckit,
        'MovieKit': check_moviekit,
        'CaptureKit': check_capturekit,
    }
    errors = []

    def run(label, task):
        try:
            task()
        except Exception as error:
            errors.append(label)
            print(f'FAIL {label}: {error}', flush=True)
        else:
            print(f'OK {label}', flush=True)

    def visit(kit, check):
        with browser_page(browser, origin) as (page, failures, external):
            if kit == 'SlideKit':
                page.add_init_script("Object.defineProperty(navigator, 'clipboard', {value: {writeText: async text => { window.copiedText = text; }}})")
            try:
                page.goto(urljoin(origin, ENTRY.get(kit, 'index.html')), wait_until='load')
                check(page)
            except Exception as error:
                raise AssertionError(f'{error}\nPage errors and missing files: {failures}\nBlocked external requests: {external}') from error
            assert not failures, failures
            if kit == 'CadKit':
                assert not external, f'CadKit contacted an external site at startup: {external}'

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel=channel, chromium_sandbox=bool(channel), args=[
            '--mute-audio', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
        ])
        for kit, check in checks.items():
            run(kit, lambda: visit(kit, check))
        run('PictureKit', lambda: check_picturekit(root, live))
        run('CadKitの部品欠損時の案内', lambda: check_cadkit_errors(browser, origin))
        browser.close()
    if errors:
        print('Failed checks: ' + ', '.join(errors), flush=True)
    return bool(errors)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument('--channel', help='Use an installed browser, for example chrome')
    parser.add_argument('--live', action='store_true', help='Check GitHub Pages against the local revision')
    args = parser.parse_args()
    if args.live:
        try:
            wait_for_revision(args.root, PUBLIC_SITE, timeout=90)
        except (AssertionError, OSError) as error:
            print(f'FAIL GitHub Pages: {error}', flush=True)
            return 1
        return run_checks(PUBLIC_SITE, args.root, args.channel, live=True)
    with serve(args.root) as origin:
        return run_checks(origin, args.root, args.channel, live=False)


if __name__ == '__main__':
    raise SystemExit(main())
