# BezierKit の日本語フォント

文字ツールには12本のWOFFフォントを同梱しています。圧縮前と同じ文字、字幅、アウトラインを使えます。各書体は最初に選んだときに読み込みます。ローカルでHTMLを直接開いて自動読み込みが制限される場合は、文字ツールの「追加…」から各フォルダ内のWOFFを選べます。

| フォルダ | 書体 | 容量 |
|---|---|---:|
| noto-sans | Noto Sans CJK JP（標準・太字） | 8.7 MB |
| noto-serif | Noto Serif CJK JP（標準・太字） | 11.6 MB |
| gothic-pop | Zen Maru Gothic（標準・太字）、Mochiy Pop One、RocknRoll One、DotGothic16 | 9.8 MB |
| mincho-handwriting | Shippori Mincho、Klee One、Yusei Magic | 10.7 MB |

GitHubに分けてアップロードする場合は、BezierKit/vendor/fonts/ の下にこの4フォルダをそれぞれ配置し、同じ階層にあるOFLライセンスと説明書も含めてください。

## 再生成

Notoの4本は既存の日本語サブセットです。元の静的OTFを /tmp/noto/ に用意し、このフォルダで sh make_noto_subset.sh を実行すると同じ範囲のWOFFを作れます。スクリプトは .venv-fonttools にインストールしたfonttoolsを使用します。

他の8本はGoogle FontsのOFL版TTFをWOFF 1に可逆圧縮したものです。fonttoolsで元フォントを TTFont(input_path, recalcTimestamp=False) として開き、flavor に "woff" を設定して保存します。ライセンス全文は同じフォルダの各 OFL-*.txt にあります。
