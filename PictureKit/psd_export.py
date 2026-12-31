"""Write classic 8-bit RGB PSDs with raw channel data and a merged preview."""
from dataclasses import dataclass
import io
import shutil
import struct
import tempfile

from PIL import Image


BLENDS = {"normal": b"norm", "multiply": b"mul ", "screen": b"scrn", "overlay": b"over",
          "darken": b"dark", "lighten": b"lite", "difference": b"diff"}
MAX_FILE = 2**31 - 1


@dataclass
class PixelLayer:
    name: str
    image: Image.Image
    left: int = 0
    top: int = 0
    blend: str = "normal"
    opacity: float = 1
    visible: bool = True
    mask: Image.Image | None = None
    mask_enabled: bool = True


@dataclass
class AdjustmentLayer:
    name: str
    key: bytes
    data: bytes
    visible: bool
    clipped: bool
    mask: Image.Image | None = None
    mask_left: int = 0
    mask_top: int = 0
    mask_enabled: bool = True
    opacity: float = 1


def curves_data(channels):
    # PSD curve points are stored as (output, input), master channel first.
    active = [(i, points) for i, points in enumerate(channels) if points]
    if not active:
        active = [(0, ((0, 0), (255, 255)))]
    mask = sum(1 << i for i, _ in active)
    original = bytearray(struct.pack(">BHI", 0, 1, mask))
    extended = bytearray(struct.pack(">4sHI", b"Crv ", 4, len(active)))
    for channel, points in active:
        block = struct.pack(">H", len(points)) + b"".join(
            struct.pack(">HH", int(y + .5), int(x + .5)) for x, y in points)
        original.extend(block)
        extended.extend(struct.pack(">H", channel) + block)
    return bytes(original + extended)


def hue_saturation_data(hue, saturation, lightness):
    data = bytearray(struct.pack(">HBx6h", 2, 0, 0, 25, 0, round(hue), saturation, lightness))
    for center in range(0, 360, 60):
        limits = [(center + delta) % 360 for delta in (-45, -15, 15, 45)]
        data.extend(struct.pack(">7h", *limits, 0, 0, 0))
    return bytes(data)


def tagged_block(key, data):
    padded = data + bytes(-len(data) % 4)
    return b"8BIM" + key + struct.pack(">I", len(padded)) + padded


def layer_name_block(name):
    name = name.replace("\0", "") or "Layer"
    legacy = name.encode("mac_roman", errors="replace")[:255]
    pascal = bytes([len(legacy)]) + legacy
    unicode_name = name.encode("utf-16-be")
    return (pascal + bytes(-len(pascal) % 4) +
            tagged_block(b"luni", struct.pack(">I", len(unicode_name) // 2) + unicode_name))


def check_canvas(size):
    w, h = size
    if not (1 <= w <= 30000 and 1 <= h <= 30000 and 3*w*h < MAX_FILE):
        raise ValueError("PSD v1の上限は各辺30000px、ファイルサイズ2GBです")


def resource(key, data):
    return (struct.pack(">4sH2xI", b"8BIM", key, len(data)) + data + bytes(len(data) % 2))


def write_plane(target, image, band):
    for y in range(0, image.height, 256):
        strip = image.crop((0, y, image.width, min(image.height, y+256)))
        target.write(strip.getchannel(band).tobytes())


def write_layers(out, layers, merged_bytes):
    records = io.BytesIO()
    with tempfile.TemporaryFile() as pixels:
        count = 0
        for layer in layers:
            mask_info = b""
            flags = 0 if layer.visible else 2
            if isinstance(layer, AdjustmentLayer):
                # Photoshop writes empty RGBA planes for a non-pixel adjustment.
                bounds = bytes(16)
                channels = [(i, None, None) for i in (-1, 0, 1, 2)]
                flags |= 24  # Photoshop 5+ layer, pixel data irrelevant.
                blend, opacity, clipped = b"norm", round(255*layer.opacity), layer.clipped
                if layer.mask is not None:
                    plane = layer.mask
                    check_canvas(plane.size)
                    mask_info = struct.pack(">4iBB2x", layer.mask_top, layer.mask_left,
                        layer.mask_top + plane.height, layer.mask_left + plane.width, 0,
                        0 if layer.mask_enabled else 2)
                    channels.append((-2, plane, "L"))
                blocks = tagged_block(layer.key, layer.data)
            else:
                image = layer.image
                check_canvas(image.size)
                if image.mode not in ("RGB", "RGBA"):
                    raise ValueError("PSDのレイヤーにはRGB画像が必要です")
                channels = [(i, image, band) for i, band in enumerate("RGB")]
                if image.mode == "RGBA":
                    channels.append((-1, image, "A"))
                bounds = struct.pack(">4i", layer.top, layer.left,
                                     layer.top + image.height, layer.left + image.width)
                if layer.mask is not None:
                    if layer.mask.size != image.size or layer.mask.mode != "L":
                        raise ValueError("PSDマスクの寸法が一致しません")
                    channels.append((-2, layer.mask, "L"))
                    mask_info = bounds + struct.pack(">BB2x", 255, 0 if layer.mask_enabled else 2)
                blend, opacity, clipped = BLENDS[layer.blend], round(255 * layer.opacity), False
                blocks = b""
            records.write(bounds + struct.pack(">H", len(channels)))
            lengths = [2 + src.width*src.height if src is not None else 2 for _,src,_ in channels]
            for (cid, _, _), channel_length in zip(channels, lengths):
                records.write(struct.pack(">hI", cid, channel_length))
            records.write(struct.pack(">4s4sBBBB", b"8BIM", blend, opacity, clipped, flags, 0))
            extra = (struct.pack(">I", len(mask_info)) + mask_info + bytes(4) +
                     layer_name_block(layer.name) + blocks)
            records.write(struct.pack(">I", len(extra)) + extra)
            count += 1
            info_len = 2 + records.tell() + pixels.tell() + sum(lengths)
            if count > 32767 or out.tell()+12+info_len+(info_len%2)+merged_bytes > MAX_FILE:
                raise ValueError("レイヤー付きPSDが2GBを超えます。レイヤーを減らすか統合PSDを選んでください")
            for _, source, band in channels:
                pixels.write(bytes(2))  # Compression=0, per channel.
                if source is not None:
                    write_plane(pixels, source, band)
        if not count:
            out.write(bytes(4))
            return
        info_len = 2 + records.tell() + pixels.tell()
        padded = info_len + info_len%2
        out.write(struct.pack(">IIh", padded+8, padded, count))
        out.write(records.getbuffer())
        pixels.seek(0)
        shutil.copyfileobj(pixels, out, length=1024*1024)
        out.write(bytes(info_len%2 + 4))  # Alignment and empty global layer mask.


def write(out, merged, profile, exif=None, layers=None):
    check_canvas(merged.size)
    w, h = merged.size
    out.write(struct.pack(">4sH6xHIIHH", b"8BPS", 1, 3, h, w, 8, 3))
    out.write(bytes(4))  # RGB has no color-mode data.
    resources = resource(1039, profile)
    if exif:
        resources += resource(1058, exif.removeprefix(b"Exif\0\0"))
    out.write(struct.pack(">I",len(resources))+resources)
    merged_bytes = 2 + w*h*3
    if out.tell()+4+merged_bytes > MAX_FILE:
        raise ValueError("PSDが2GBを超えます。書き出しサイズを小さくしてください")
    if layers is None:
        out.write(bytes(4))
    else:
        write_layers(out, layers, merged_bytes)
    out.write(bytes(2))  # Uncompressed merged image, planar RGB.
    for band in "RGB":
        write_plane(out, merged, band)
