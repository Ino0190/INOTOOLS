# INO TOOLS

ブラウザとlocalhostで使える8つのローカルツールです。
[作例からツールを選ぶ](https://ino0190.github.io/INOTOOLS/)

トップで8本の操作動画を再生できます。ブラウザで開けるツールが7本、Macで起動するPictureKitが1本あります。

| キット | 用途 | URL |
|---|---|---|
| SlideKit | HTMLスライドの作成・編集・発表・PPTX変換（PPTXの取り込みも） | <https://ino0190.github.io/INOTOOLS/SlideKit/slide-template.html> |
| CalcKit | 案の比較・目標からの逆算・グラフ・xlsxの読み書きに対応した表計算。サブスクの収支と家計簿のひな形つき | <https://ino0190.github.io/INOTOOLS/CalcKit/> |
| BezierKit | 画像トレース・可変線幅に対応したベジェ描画・資料用アイコン178個 | <https://ino0190.github.io/INOTOOLS/BezierKit/> |
| CadKit | スケッチ拘束・押し出し・回転・STEP入出力・三面図に対応したブラウザ3D CAD | <https://ino0190.github.io/INOTOOLS/CadKit/> |
| SketchKit | iPadとApple Pencil向けの、横に長い巻物に描くスケッチ | <https://ino0190.github.io/INOTOOLS/SketchKit/> |
| MovieKit | 録画のカット編集・字幕・矢印・拡大・MP4書き出し | <https://ino0190.github.io/INOTOOLS/MovieKit/> |
| CaptureKit | 制作フォルダのSVG・画像を横断閲覧、Macでは画面撮影・録画 | <https://ino0190.github.io/INOTOOLS/CaptureKit/assets.html> |
| PictureKit | RAW現像・非破壊補正・JPEG書き出し（Mac用） | <https://ino0190.github.io/INOTOOLS/PictureKit/> |

- SlideKitの見本: [パターン集](https://ino0190.github.io/INOTOOLS/SlideKit/pattern-catalog.html)・[図解集](https://ino0190.github.io/INOTOOLS/SlideKit/diagram-catalog.html)
- BezierKitの[アイコン一覧](https://ino0190.github.io/INOTOOLS/BezierKit/icons.html)
- CaptureKitの制作画像一覧はブラウザで使えます。画面撮影・録画とPictureKitの写真現像はMacで起動します（[CaptureKitの使い方](CaptureKit/README.md)・[PictureKitの使い方](PictureKit/README.md)）。
- 手元に置いて使うときの入口は `kits.html` です。ダブルクリックで開きます。

## AIから使う

CadKit・SlideKit・BezierKit・CalcKit・PictureKit・CaptureKitの6本は、MCPに対応したAIから操作できます。つなぎ方は [kits-mcp](kits-mcp/README.md) を見てください。

## 使い方

各キットの詳しい入口と検証コマンドは `kits.html` にあります。
PPTX・Excel変換の一部機能では `python-pptx` と `openpyxl` を使用します。

CaptureKit の常駐取り込みを使う場合は、`capturekit-app.applescript` と `*.plist` 内の
`/PATH/TO/...` を自分の環境のパスへ変更してください。
Macでは `CadKit/CadKit.command` と `PictureKit/PictureKit.command` をFinderでダブルクリックして起動できます。
PictureKitの環境を自動準備するときはPython 3.12以降とライブラリ取得用のネット接続が必要です。準備済みの環境は次回から再利用します。RAWと書き出し画像は配布物に含みません。

## 外部通信

CadKitはThree.js等をunpkg/jsDelivrから実行時に読み込みます。
BezierKitは描画ライブラリとフォントを `BezierKit/vendor/` に同梱しており、CDNなしで動きます。
PictureKitは画像を外部送信せず、localhost内で処理します。
CDNを制限する環境ではCadKitの一部機能を利用できません。

## ライセンス

MIT（`LICENSE`）。CadKitがCDNから読み込むOCCT WebAssemblyはLGPL-2.1です。
BezierKitに同梱したフォントはSIL Open Font Licenseです（`BezierKit/vendor/fonts/`）。
詳細は `THIRD-PARTY-NOTICES.md` を参照してください。
