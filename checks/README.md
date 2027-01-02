# INO TOOLS 公開点検

`.github/workflows/public-check.yml` と `checks/` を INOTOOLS の同じパスに置く。初回は BezierKit・CadKit・SlideKit の修正も反映した状態で入れる。

- `main` への更新とプルリクエストで、対象コミットをローカル配信し、入口とブラウザーの動作を調べる。
- `github-pages` 環境で `main` の公開に成功したときは、公開ファイルがデプロイされたコミットと一致するまで待ち、公開URLで同じ動作を調べる。
- 手動実行では **Actions → INO TOOLS 公開点検 → Run workflow** を開く。「公開URLも点検する」を選ぶと、対象ブランチの公開状態も確認する。
- `FAIL` があれば、Actions のログに失敗したKit、JavaScriptエラー、または見つからなかったファイルのURLが出る。

BezierKitは12書体の読み込み、日本語のアウトライン、フォント同梱を検査する。CadKitは外部サイトを遮断した状態で起動と形状演算を確認し、2種類のエンジン部品の欠損時に再読み込みの案内が出ることも調べる。SlideKitは実際に文字を編集してAI向けの文章がコピーされることを確かめる。CalcKitは数式と逆算、SketchKit・MovieKitは編集画面の起動、CaptureKitは見本画像を確認する。PictureKitは公開リンクとMac版の起動に必要なファイルを確認する。

ローカルで動かす場合は、INOTOOLSのルートから実行する。

```sh
python3 -m pip install 'playwright==1.58.0'
python3 -m playwright install chromium
python3 checks/public_smoke.py
```

すでにインストールされているChromeを使う場合は、`python3 checks/public_smoke.py --channel chrome` を実行する。GitHub Pagesの公開版も確認する場合は、公開されたコミットのファイルを手元に用意し、`--live` を付けて実行する。
