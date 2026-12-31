"""Portable PictureKit work files. Only named archive members are read."""
import hashlib
import io
import json
from pathlib import Path
import warnings
import zipfile

from PIL import Image

MAX_PROJECT = 512 * 1024 * 1024
MAX_MANIFEST = 4 * 1024 * 1024


def asset_ids(recipe):
    layers = recipe.get("imageLayers", [])
    if not isinstance(layers, list) or len(layers) > 64 or not all(isinstance(layer, dict) for layer in layers):
        raise ValueError("レイヤー情報が不正です")
    ids = [layer.get("assetId") for layer in layers]
    adjustments = recipe.get("adjustmentLayers", [])
    if not isinstance(adjustments,list) or len(adjustments)>64 or not all(isinstance(a,dict) for a in adjustments):
        raise ValueError("調整レイヤー情報が不正です")
    for row in adjustments:
        if isinstance(row.get("mask"),dict):
            ids.append(row["mask"].get("assetId"))
    if isinstance(recipe.get("savedCutout"), dict):
        ids.append(recipe["savedCutout"].get("assetId"))
    mark = recipe.get("exportWatermark")
    if isinstance(mark, dict) and mark.get("type") in ("png","svg"):
        ids.append(mark.get("assetId"))
    if not all(isinstance(key, str) and len(key) == 64 and all(c in "0123456789abcdef" for c in key) for key in ids):
        raise ValueError("素材IDが不正です")
    return set(ids)


def lut_name(recipe):
    name = recipe.get("lut") or ""
    if not isinstance(name, str) or name and (Path(name).name != name or not name.lower().endswith(".cube")):
        raise ValueError("LUT名が不正です")
    return name


def pack(item, recipe, asset_path, lut_dir):
    recipe = dict(recipe, pictureKit=2, pipeline="libraw-linear-v1")
    if "rawFraming" in item:
        recipe["rawFraming"] = item["rawFraming"]
    manifest = json.dumps({"version": 1, "name": item["name"], "recipe": recipe}, ensure_ascii=False).encode()
    if len(manifest) > MAX_MANIFEST:
        raise ValueError("作品の設定が大きすぎます")
    files = {"original": Path(item.get("project_original", item["source"]))}
    files.update({f"assets/{key}.png": asset_path(key) for key in asset_ids(recipe)})
    lut = lut_name(recipe)
    if lut:
        files["look.cube"] = lut_dir / lut
    if sum(p.stat().st_size for p in files.values()) + len(manifest) + 65536 > MAX_PROJECT:
        raise ValueError("作品が512MBを超えます")
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_STORED) as archive:
        archive.writestr("project.json", manifest)
        for member, path in files.items():
            archive.write(path, member)
    return out.getvalue()


def unpack(data, extensions, max_original, asset_path, lut_dir, atomic_write, parse_lut):
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            entries = archive.infolist()
            names = {f.filename for f in entries}
            if (len(entries) > 133 or len(entries) != len(names) or
                    sum(f.file_size for f in entries) > MAX_PROJECT or
                    any(f.flag_bits & 1 or f.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED) for f in entries) or
                    archive.getinfo("project.json").file_size > MAX_MANIFEST):
                raise ValueError("作品の構成またはサイズが不正です")
            doc = json.loads(archive.read("project.json"))
            if not isinstance(doc, dict) or doc.get("version") != 1:
                raise ValueError("未対応の作品形式です")
            name, recipe = doc.get("name"), doc.get("recipe")
            if (not isinstance(name, str) or name != Path(name).name or Path(name).suffix.lower() not in extensions
                    or not isinstance(recipe, dict) or recipe.get("pictureKit") != 2 or recipe.get("pipeline") != "libraw-linear-v1"):
                raise ValueError("元写真または現像設定が不正です")
            ids = asset_ids(recipe)
            lut = lut_name(recipe)
            expected = {"project.json", "original"} | {f"assets/{key}.png" for key in ids}
            if lut:
                expected.add("look.cube")
            if names != expected or not 0 < archive.getinfo("original").file_size <= max_original:
                raise ValueError("作品の素材または元写真を確認してください")
            assets = {}
            mapping = {}
            for key in ids:
                blob = archive.read(f"assets/{key}.png")
                with warnings.catch_warnings():
                    warnings.simplefilter("error", Image.DecompressionBombWarning)
                    with Image.open(io.BytesIO(blob)) as im:
                        if im.format != "PNG" or getattr(im, "n_frames", 1) != 1 or max(im.size) > 16384:
                            raise ValueError("レイヤー素材が不正です")
                        im.verify()
                digest = hashlib.sha256(blob).hexdigest()
                mapping[key] = digest
                assets[asset_path(digest)] = blob
            for layer in recipe.get("imageLayers", []):
                layer["assetId"] = mapping[layer["assetId"]]
            for row in recipe.get("adjustmentLayers", []):
                if isinstance(row.get("mask"), dict):
                    row["mask"]["assetId"] = mapping[row["mask"]["assetId"]]
            if isinstance(recipe.get("savedCutout"), dict):
                cutout = recipe["savedCutout"]
                cutout["assetId"] = mapping[cutout["assetId"]]
            mark = recipe.get("exportWatermark")
            if isinstance(mark, dict) and mark.get("type") in ("png","svg"):
                mark["assetId"] = mapping[mark["assetId"]]
            if lut:
                blob = archive.read("look.cube")
                parse_lut(blob.decode("utf-8", errors="replace"))
                # Content-based name permits different projects to use a LUT with the same display name.
                recipe["lut"] = hashlib.sha256(blob).hexdigest() + ".cube"
                assets[lut_dir / recipe["lut"]] = blob
            original = archive.read("original")
    except (zipfile.BadZipFile, KeyError, Image.DecompressionBombError, Image.DecompressionBombWarning) as error:
        raise ValueError("作品ファイルを読み込めません") from error
    for path, blob in assets.items():
        if not path.exists():
            atomic_write(path, blob)
    return name, original, recipe
