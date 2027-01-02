# kits-mcp：AIから使う

INO TOOLSを、MCPに対応したAIから操作するためのサーバーです。AIに「この寸法で箱を作って」「この表をスライドにして」と頼むと、キットを開いて作業します。

| キット | AIに頼めることの例 |
|---|---|
| CadKit | 立体を作る、寸法を変える、画像に書き出す |
| SlideKit | PPTXと相互に変換する、文字を読み出す、全体を検査する |
| BezierKit | 図を描く、アイコンを探す、SVGに書き出す |
| CalcKit | 表を読む、値や式を入れる、目標の利益から必要な客数を逆算する、値上げ案と客数増の案を比べる、間違いを点検する、書き出す |
| PictureKit | 写真を探す、現像する、一覧を作る |
| CaptureKit | 撮った画像を探す、タグを付ける |

SketchKitとMovieKitは対応していません。

## つなぎ方

Python 3とGoogle Chromeが必要です。このリポジトリを手元に置き、依存を入れます。

```sh
cd kits-mcp/kits-mcp
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

お使いのAIのMCP設定に、次を足します。`/PATH/TO/INOTOOLS` は置いた場所に変えてください。

```json
{
  "mcpServers": {
    "kits": {
      "command": "/PATH/TO/INOTOOLS/kits-mcp/kits-mcp/.venv/bin/python",
      "args": ["/PATH/TO/INOTOOLS/kits-mcp/kits-mcp/server.py"]
    }
  }
}
```

Chromeの場所はMacの標準にしてあります。ほかの場所にあるときは、環境変数 `KITS_MCP_CHROME` で指定します。
