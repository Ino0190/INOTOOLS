"""Compare a full-size PictureKit render with a reference export of the same RAW."""
import argparse
import io
from pathlib import Path
import tempfile

import numpy as np
import rawpy
from PIL import Image, ImageCms, ImageDraw, ImageOps

import picturekit
from photo_catalog import capture_info as photo_capture_info


def capture_info(path):
    try:
        return photo_capture_info(path)
    except (OSError, ValueError, IndexError, SyntaxError):
        if path.suffix.lower() not in picturekit.RAW_EXTENSIONS:
            raise
        return {"camera":picturekit.camera_model(path), "date":"", "software":""}


def srgb_reference(opened):
    oriented = ImageOps.exif_transpose(opened)
    profile = oriented.info.get("icc_profile")
    if profile:
        return ImageCms.profileToProfile(oriented, ImageCms.ImageCmsProfile(io.BytesIO(profile)),
                                         ImageCms.createProfile("sRGB"), outputMode="RGB")
    return oriented.convert("RGB")


def common_pixels(picture, reference, offset=None):
    if offset is None:
        if picture.size != reference.size:
            raise ValueError(f"等倍比較の寸法が異なります。PictureKit {picture.size}、参照 {reference.size}")
        return picture, reference
    dx, dy = offset  # Pixel in PictureKit corresponding to the reference origin.
    px, py, rx, ry = max(dx, 0), max(dy, 0), max(-dx, 0), max(-dy, 0)
    w, h = min(picture.width-px, reference.width-rx), min(picture.height-py, reference.height-ry)
    if w <= 0 or h <= 0:
        raise ValueError("指定した画素位置では共通の比較範囲がありません")
    print(f"PictureKit {picture.size} @ ({px}, {py}), reference {reference.size} @ ({rx}, {ry}), overlap {w} × {h}")
    return picture.crop((px,py,px+w,py+h)), reference.crop((rx,ry,rx+w,ry+h))


def compare(raw, export, destination, *, offset=None):
    if raw.suffix.lower() not in picturekit.RAW_EXTENSIONS:
        raise ValueError("PEF・DNG・ARWのどれかを指定してください")
    raw_meta = capture_info(raw)
    if export is None:
        with rawpy.imread(str(raw)) as source:
            thumb = source.extract_thumb()
            if thumb.format != rawpy.ThumbFormat.JPEG:
                raise ValueError("このRAWにはカメラ内JPEGがありません")
            orientation = {3:3, 5:8, 6:6}.get(source.sizes.flip, 1)
        with Image.open(io.BytesIO(thumb.data)) as opened:
            if opened.getexif().get(274, 1) == 1:
                opened.getexif()[274] = orientation
            reference = srgb_reference(opened)
        reference_name, reference_label = raw.name, "Embedded camera JPEG"
    else:
        ref_meta = capture_info(export)
        for key in ("camera", "date"):
            if raw_meta[key] and ref_meta[key] and raw_meta[key].casefold() != ref_meta[key].casefold():
                raise ValueError("RAWと参照画像の撮影情報が一致しません: " + key)
        with Image.open(export) as opened:
            reference = srgb_reference(opened)
        reference_name, reference_label = export.name, ref_meta["software"] or "Reference export"
    with tempfile.TemporaryDirectory() as cache:
        item = picturekit.prepare_item({"source": raw, "dir": Path(cache), "name": raw.name})
        picture = picturekit.developed_image(item, {"cameraProfile": picturekit.KIT_STANDARD,
                                                    "colorNoise": 25, "cropAspect": "original"})
    picture, reference = common_pixels(picture, reference, offset)
    images = ((picture, "PictureKit Standard"), (reference, reference_label))
    width, height = picture.size
    w = min(width, 600)
    h = max(1, round(height * w / width))
    overview = Image.new("RGB", (2*w, h+26), "#182028")
    draw = ImageDraw.Draw(overview)
    for col, (im, label) in enumerate(images):
        overview.paste(im.resize((w, h), Image.Resampling.LANCZOS), (col*w, 26))
        draw.text((col*w+8, 7), label, fill="white")
    # Select comparable full-resolution patches using the reference only.
    small = np.asarray(reference.resize((60, 40), Image.Resampling.BOX), dtype=float).mean(axis=2)
    gy, gx = np.gradient(small)
    pw, ph = min(width, 320), min(height, 160)
    detail = Image.new("RGB", (3*pw, 2*(ph+18)), "#182028")
    draw = ImageDraw.Draw(detail)
    for col, (region, score) in enumerate((("Bright", small), ("Dark", -small), ("Edge", gx**2+gy**2))):
        y, x = np.unravel_index(score[2:-2, 2:-2].argmax(), score[2:-2, 2:-2].shape)
        left = max(0, min(width-pw, round((x+2.5)*width/60)-pw//2))
        top = max(0, min(height-ph, round((y+2.5)*height/40)-ph//2))
        for row, (im, label) in enumerate(images):
            dx, dy = col*pw, row*(ph+18)
            detail.paste(im.crop((left, top, left+pw, top+ph)), (dx, dy+18))
            draw.text((dx+3, dy+2), f"{label} / {region} ({left+pw//2}, {top+ph//2})", fill="white")
    destination.mkdir(parents=True, exist_ok=True)
    overview.save(destination / "overview.jpg", quality=94)
    detail.save(destination / "detail-1to1.png")
    print(raw.name, raw_meta["camera"], raw_meta["date"], picture.size, "/", reference_name, reference_label)
    for im, label in images:
        rgb = np.asarray(im)
        print(f"{label}: RGB 255 {100*np.all(rgb==255,axis=2).mean():.4f}% / RGB 0 {100*np.all(rgb==0,axis=2).mean():.4f}%")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("raw", type=Path)
    parser.add_argument("reference", nargs="?", type=Path)
    parser.add_argument("output_folder", type=Path)
    parser.add_argument("--camera-jpeg", action="store_true", help="同じRAWに格納されたJPEGを参照にする")
    parser.add_argument("--picture-offset", nargs=2, type=int, metavar=("X", "Y"),
                        help="参照左上に対応するPictureKitの画素座標。共通部分を原寸で比較する")
    args = parser.parse_args()
    if args.camera_jpeg != (args.reference is None):
        parser.error("参照画像のパスまたは --camera-jpeg のどちらかを指定してください")
    compare(args.raw, args.reference, args.output_folder, offset=args.picture_offset)
