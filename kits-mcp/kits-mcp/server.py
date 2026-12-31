#!/usr/bin/env python3
"""kits-mcp — 自作キット群を Kiro（と他のAI）から道具として呼べるようにする MCP サーバー。

- 1本のサーバーに全キットの道具をぶら下げる（calckit_* / bezierkit_* / cadkit_* / … / kits_*）。
- stdio の MCP サーバー（公式 mcp SDK の FastMCP）。
- 絶対パスはコードに埋めない。相対パスは KITS_ROOT から解く
  （既定はこの server.py の親フォルダ＝KiroProjects）。
- 外へは出ない。localhost の headless Chrome とローカルファイルにしか触らない。
- 書く道具は必ず控えを取ってから書く。

登録（README 参照）:
  { "kits": { "command": ".../kits-mcp/.venv/bin/python", "args": [".../kits-mcp/server.py"] } }
"""
from __future__ import annotations

import atexit
import os
import sys

# このファイルのフォルダを import パスに入れる（どこから起動されても kits/ を読めるように）
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from mcp.server.fastmcp import FastMCP  # noqa: E402

from kits import (  # noqa: E402
    archkit,
    bezierkit,
    bezierkit_cmd,
    cadkit,
    cadkit_cmd,
    cadkit_slide,
    calckit,
    capturekit,
    classroomkit,
    dashboardkit,
    dockit,
    ganttkit,
    kits_meta,
    picturekit,
    researchkit,
    sheetmetal,
    slidekit,
)
from kits._chrome import POOL  # noqa: E402

mcp = FastMCP("kits")

for mod in (kits_meta, calckit, bezierkit, bezierkit_cmd, cadkit, cadkit_cmd, cadkit_slide, capturekit, slidekit, ganttkit, dockit, archkit, dashboardkit, researchkit, classroomkit, sheetmetal, picturekit):
    mod.register(mcp)

atexit.register(POOL.shutdown)


if __name__ == "__main__":
    mcp.run(transport="stdio")
