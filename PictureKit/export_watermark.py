"""Place an export-only watermark in the final sRGB image, at its actual output size."""
from pathlib import Path
import re

import numpy as np
from PIL import Image, ImageDraw, ImageFont


def options(value):
    if value is None:
        return None
    if not isinstance(value, dict) or value.get("type") not in ("text", "png", "svg"):
        raise ValueError("透かしの種類を選んでください")
    mark = {"type": value["type"], "detailOnly": value.get("detailOnly", True) is True}
    if mark["type"] == "text":
        text = value.get("text")
        if not isinstance(text, str) or not text.strip() or len(text) > 120:
            raise ValueError("透かしの文字を1〜120文字で入力してください")
        mark["text"] = text.strip()
    else:
        key = value.get("assetId")
        if not isinstance(key, str) or not re.fullmatch("[0-9a-f]{64}", key):
            raise ValueError("透かしに使うロゴを選んでください")
        mark.update(assetId=key, name=str(value.get("name") or "ロゴ")[:160])
    for key, default, low, high in (("x",1,0,1), ("y",1,0,1), ("size",18,1,80),
                                    ("margin",2,0,20), ("opacity",70,1,100)):
        number = value.get(key, default)
        if type(number) not in (float, int) or not low <= number <= high:
            raise ValueError("透かしの位置・大きさ・余白・不透明度を確認してください")
        mark[key] = number
    return mark


def text_image(text, width, height):
    font_path = Path("/System/Library/Fonts/ヒラギノ角ゴシック W3.ttc")

    def font(size):
        if font_path.is_file():
            return ImageFont.truetype(str(font_path), size)
        return ImageFont.load_default(size=size)

    sample = font(100)
    x0, y0, x1, y1 = sample.getbbox(text)
    scale = min(width / max(1, x1-x0+4), height / max(1, y1-y0+4))
    face = font(max(1, round(100*scale)))
    x0, y0, x1, y1 = face.getbbox(text)
    shadow = max(1, round(2*scale))
    img = Image.new("RGBA", (max(1,x1-x0+shadow), max(1,y1-y0+shadow)))
    draw = ImageDraw.Draw(img)
    draw.text((shadow-x0,shadow-y0), text, font=face, fill=(0,0,0,175))
    draw.text((-x0,-y0), text, font=face, fill="white")
    return img


def composite(rgb, mark, logo, boxes, part, canvas_alpha=None):
    if not mark or (part == "thumb" and mark["detailOnly"]):
        return rgb
    h, w = rgb.shape[:2]
    margin = round(min(w,h)*mark["margin"]/100)
    max_w = max(1, min(w-2*margin, round(w*mark["size"]/100)))
    max_h = max(1, min(h-2*margin, round(h*mark["size"]/100)))
    stamp = text_image(mark["text"], max_w, max_h) if mark["type"] == "text" else logo
    scale = min(max_w/stamp.width, max_h/stamp.height)
    width = max(1, min(max_w, round(stamp.width*scale)))
    height = max(1, min(max_h, round(stamp.height*scale)))
    if stamp.size != (width,height):
        stamp = stamp.resize((width,height), Image.Resampling.LANCZOS)
    travel_x, travel_y = max(0,w-2*margin-width), max(0,h-2*margin-height)
    x = margin + round(mark["x"]*travel_x)
    y = margin + round(mark["y"]*travel_y)
    if boxes is not None:
        boxes[part] = [x,y,width,height,travel_x,travel_y]
    out = rgb.copy()
    region = out[y:y+height,x:x+width]
    rgba = np.asarray(stamp)
    # Blend only the covered rectangle in 16-bit; the other pixels stay bit-exact.
    # Work in strips to limit temporary buffers for a large logo on a full-size RAW.
    for row in range(0,height,128):
        ink = rgba[row:row+128].astype(np.uint32)
        alpha = np.rint(ink[:,:,3:] * (mark["opacity"]/100)).astype(np.uint32)
        dest = region[row:row+128]
        if canvas_alpha is None:
            dest[:] = (ink[:,:,:3]*257*alpha + dest*(255-alpha) + 127)//255
        else:
            target_alpha = canvas_alpha[y+row:y+row+len(dest),x:x+width]
            prior = target_alpha[:,:,None].astype(np.uint32)*(255-alpha)
            weight = alpha*255 + prior
            dest[:] = (ink[:,:,:3]*257*alpha*255 + dest*prior + weight//2)//np.maximum(weight,1)
            target_alpha[:] = ((weight[:,:,0]+127)//255).astype(np.uint8)
    return out
