#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""PSDを読み込んでPictureKitの imageLayers に変換する。

  from psd_import import import_psd
  result = import_psd(psd_bytes, store_layer_image)

🔑 PictureKitは相対座標（x,y=中心0〜1／width=画像幅比／aspect=縦横比）。
   PSDは絶対ピクセルなので、PSDのcanvasサイズを1.0として割る。

🚫 取り込めないものは**黙って捨てず notes に出す**。あとで仕上がりが違う理由が分からなくなる。
   ・未対応の調整は理由を通知してスキップ。文字・スマートオブジェクトは画像として取り込む
   ・レイヤースタイル（影・光彩・輪郭）→ 合成後の見た目に含まれる範囲だけ入る
   ・PictureKitに無い20種のブレンドモード → normal に落とす（警告を出す）
   ・クリッピングマスク／グループの入れ子 → 平坦化して取り込む
"""
from PIL import Image, ImageChops, ImageFilter, ImageOps
from psd_tools import PSDImage
from psd_tools.api.layers import AdjustmentLayer
from psd_tools.constants import BlendMode

# PictureKitが実装している7種だけ対応させる（picturekit.py の BLEND_MODES と一致させる）
BLEND_MAP = {
    BlendMode.NORMAL: 'normal', BlendMode.PASS_THROUGH: 'normal',
    BlendMode.MULTIPLY: 'multiply', BlendMode.SCREEN: 'screen',
    BlendMode.OVERLAY: 'overlay', BlendMode.DARKEN: 'darken',
    BlendMode.LIGHTEN: 'lighten', BlendMode.DIFFERENCE: 'difference',
}
MAX_LAYERS = 64          # picturekit.py の image_layer_settings が raw[:64] で切るため
MAX_PIXELS = 100_000_000  # store_layer_image と同じ上限


def _kind_note(layer):
    """この種類のレイヤーは「見た目だけ」取り込むことになる、という注意書き。"""
    kind = getattr(layer, 'kind', '')
    if kind == 'type':
        return '文字を編集できない画像として取り込みます'
    if kind == 'smartobject':
        return 'スマートオブジェクトを画像として取り込みます'
    if kind in {'brightness', 'curves', 'levels', 'hue-saturation', 'color-balance',
                'selective-color', 'gradient-fill', 'solid-color', 'pattern-fill',
                'vibrance', 'exposure', 'channel-mixer', 'photo-filter',
                'black-and-white', 'color-lookup', 'threshold', 'posterize', 'invert'}:
        return '調整レイヤーはPictureKitの現像側で作り直してください（取り込みません）'
    return None


def _is_adjustment(layer):
    return isinstance(layer, AdjustmentLayer) or (_kind_note(layer) or '').startswith('調整レイヤー')


def _flatten(psd, include_hidden):
    """取り込む対象を平坦なリストにする。グループは中身を展開する。
    🚫 グループ自体を1枚に合成すると、中の1枚だけ後で消す・動かすができなくなる。
       ただしクリッピングマスクを持つグループは、崩れるので合成して1枚にする。"""
    out = []

    def walk(node, depth, prefix):
        for layer in node:
            if layer.is_group() and not layer.is_visible() and not include_hidden:
                continue                      # 非表示レイヤーは取り込まない
            # psd-tools can expose supplementary characters as UTF-16 surrogate pairs.
            name = prefix + layer.name.encode('utf-16-be', 'surrogatepass').decode('utf-16-be', 'replace')
            if layer.is_group():
                clipped = any(getattr(c, 'clipping_layer', False) for c in layer)
                if clipped or depth >= 2 or any(_is_adjustment(c) for c in layer.descendants()):
                    # 入れ子が深い／クリッピングありは平坦化して形を保つ
                    out.append((layer, name, True))
                else:
                    walk(layer, depth + 1, name + ' / ')
            else:
                out.append((layer, name, False))

    walk(psd, 0, '')
    return out


def mask_plane(layer, box):
    mask = layer.mask
    result = Image.new("L", (box[2]-box[0], box[3]-box[1]), mask.background_color)
    pixels = mask.topil()
    if pixels is not None:
        result.paste(pixels.convert("L"), (mask.left-box[0], mask.top-box[1]))
    if mask.flags.invert_mask:
        result = ImageOps.invert(result)
    params = mask.parameters
    if params and params.user_mask_feather:
        result = result.filter(ImageFilter.GaussianBlur(params.user_mask_feather))
    if params and params.user_mask_density is not None and params.user_mask_density != 255:
        result = result.point(lambda x: 255-(255-x)*params.user_mask_density/255)
    return result


def adjustment_row(layer):
    if layer.blend_mode != BlendMode.NORMAL or layer.has_vector_mask():
        raise ValueError("描画モードまたはベクトルマスクに未対応")
    if layer.kind == "curves":
        data = layer.data
        if data.is_map:
            raise ValueError("鉛筆モードのカーブに未対応")
        if data.extra:
            parts = [(part.channel_id, part.points) for part in data.extra]
        else:
            channels = [i for i in range(32) if data.count_map & (1 << i)] if data.version == 1 else range(len(data.data))
            parts = zip(channels, data.data)
        curves = {}
        for channel, points in parts:
            if channel > 3 or len(points) > 16:
                raise ValueError("対応範囲はRGBの4チャンネル・各16点まで")
            curves[("rgb","r","g","b")[channel]] = [[x,y] for y,x in points]
        return {"type":"curves","channels":curves}
    if layer.kind == "huesaturation":
        if layer.enable_colorization or any(any(values) for _, values in layer.data):
            raise ValueError("色彩の統一・色域別調整に未対応")
        h,s,l = layer.master
        return {"type":"hue","hue":h,"saturation":s,"lightness":l}
    if layer.kind == "exposure":
        return {"type":"exposure","ev":round(layer.exposure,2),"offset":round(layer.offset,4),"gamma":round(layer.gamma,2)}
    if layer.kind == "levels":
        channels = {}
        for ch, v in zip(("rgb","r","g","b"), layer.data):
            channels[ch] = [v.input_floor,v.input_ceiling,v.gamma/100,v.output_floor,v.output_ceiling]
        return {"type":"levels","levels":channels}
    raise ValueError("この種類の調整には未対応")


def import_psd(data, store_image, max_layers=MAX_LAYERS, include_hidden=False):
    """PSDのbytesを受けて、PictureKitの imageLayers に積める配列を返す。

    store_image: PIL画像を受けて {'assetId','name','width','height'} を返す関数
                 （picturekit.py の store_layer_image を渡す）
    """
    import io
    psd = PSDImage.open(io.BytesIO(data))
    cw, ch = psd.width, psd.height
    if not (1 <= cw <= 16_384 and 1 <= ch <= 16_384 and cw * ch <= MAX_PIXELS):
        raise ValueError('PSDのサイズがPictureKitの上限を超えています')

    notes, layers = [], []
    if len(psd) == 0:
        merged = psd.topil()
        if merged is not None:
            meta = store_image(merged.convert('RGBA'), '統合画像')
            layers.append({'id':'psd0', 'assetId':meta['assetId'], 'name':'統合画像',
                           'visible':True, 'x':.5, 'y':.5, 'width':1, 'aspect':cw/ch,
                           'rotation':0, 'opacity':1, 'blendMode':'normal', 'paintStrokes':[], 'mask':None})
    adjustments = []
    targets = _flatten(psd, include_hidden)
    base_id = None
    base_box = base_parent = None
    last_image = max((i for i,(l,_,_) in enumerate(targets) if not _is_adjustment(l) and (include_hidden or l.is_visible())), default=-1)
    for index, (layer, name, flattened) in enumerate(targets):
        if _is_adjustment(layer):
            # A following clipped row would clip to this adjustment, not the earlier pixel layer.
            if not layer.clipping_layer:
                base_id = None
            try:
                if layer.clipping_layer and (base_id is None or layer.parent != base_parent):
                    raise ValueError("クリッピング先を取り込めません")
                if len(adjustments) >= 64:
                    raise ValueError("調整レイヤーは64段まで")
                row = adjustment_row(layer)
                row.update(target=base_id if layer.clipping_layer else "", enabled=layer.visible,
                           opacity=layer.opacity/255, name=name)
                if not layer.clipping_layer and index < last_image:
                    row["afterLayer"] = layers[-1]["id"] if layers else ""
                if layer.has_mask():
                    box = base_box if layer.clipping_layer else (0,0,cw,ch)
                    meta = store_image(mask_plane(layer, box), "調整マスク")
                    row["mask"] = {"assetId":meta["assetId"], "enabled":not layer.mask.disabled}
                adjustments.append(row)
            except ValueError as error:
                notes.append(f"「{name}」を取り込めません（{error}）")
            continue
        base_id = None
        if not include_hidden and not layer.is_visible():
            continue
        if len(layers) >= max_layers:
            raise ValueError(f"画像レイヤーが上限の{max_layers}枚を超えています")
        note = _kind_note(layer)
        if note:
            notes.append(f'「{name}」— {note}')
        if flattened:
            notes.append(f'「{name}」— グループを1枚に統合しました（中の個別編集はできません）')

        if layer.width > 16384 or layer.height > 16384 or layer.width*layer.height > MAX_PIXELS:
            notes.append(f"「{name}」は画像サイズの上限を超えています")
            continue
        try:
            if layer.kind == "pixel" and not layer.has_vector_mask() and not layer.has_effects():
                image = layer.topil()
                if image is not None and layer.has_mask() and not layer.mask.disabled:
                    image = image.convert("RGBA")
                    image.putalpha(ImageChops.multiply(image.getchannel("A"), mask_plane(layer, layer.bbox)))
            else:
                image = layer.composite(layer_filter=lambda l: (l is layer or l.is_visible()) and
                                        (flattened or not _is_adjustment(l)))
        except Exception as error:
            notes.append(f'「{name}」— 画像を取り出せませんでした（{error}）')
            continue
        if image is None or image.width < 1 or image.height < 1:
            continue
        image = image.convert('RGBA')
        if image.width * image.height > MAX_PIXELS:
            notes.append(f'「{name}」— 大きすぎるので取り込みません')
            continue

        # PSDの絶対座標 → PictureKitの相対座標（中心基準）
        left, top = layer.offset if hasattr(layer, 'offset') else (layer.left, layer.top)
        cx = (left + image.width / 2) / cw
        cy = (top + image.height / 2) / ch

        mode = BLEND_MAP.get(layer.blend_mode)
        if mode is None:
            mode = 'normal'
            notes.append(f'「{name}」— ブレンドモード {layer.blend_mode.name} は'
                         f'PictureKitに無いので normal にしました')

        base_id, base_box, base_parent = f'psd{index}', layer.bbox, layer.parent
        meta = store_image(image, name or f'layer{index}')
        layers.append({
            'id': f'psd{index}',
            'assetId': meta['assetId'],
            'name': (name or f'layer{index}')[:160],
            'visible': layer.is_visible(),
            'x': max(-1, min(2, cx)), 'y': max(-1, min(2, cy)),
            'width': max(.01, min(1, image.width / cw)),
            'rotation': 0,
            'opacity': max(0, min(1, layer.opacity / 255)),
            'blendMode': mode,
            'aspect': image.width / max(1, image.height),
            'paintStrokes': [], 'mask': None,
        })

    # PictureKitは配列の後ろが上に載る。PSDは下から上の順で列挙されるので合わせる
    return {'canvas': {'width': cw, 'height': ch}, 'layers': layers,
            'adjustmentLayers': adjustments, 'count': len(layers), 'notes': notes}
