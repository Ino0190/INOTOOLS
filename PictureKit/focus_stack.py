"""Register frames to the first exposure and blend locally focused regions."""
import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFilter


def warp(image, size, scale, dx, dy, resample):
    # dx and dy are the translation of the moving image in reference pixels.
    cx, cy = size[0] / 2, size[1] / 2
    return image.transform(size, Image.Transform.AFFINE,
                           (1/scale, 0, cx-(cx+dx)/scale, 0, 1/scale, cy-(cy+dy)/scale),
                           resample=resample)


def registration(reference, moving):
    """Estimate translation and small focus-breathing magnification on thumbnails."""
    width, height = reference.size
    # Align coarse structure that both frames retain even when their sharp areas differ.
    reference = reference.filter(ImageFilter.GaussianBlur(1.6))
    moving = moving.filter(ImageFilter.GaussianBlur(1.6))
    window = np.outer(np.hanning(height), np.hanning(width))
    ref = np.asarray(reference, dtype=np.float32)
    centered = (ref - ref.mean()) * window
    spectrum = np.fft.rfft2(centered)
    best = (-1, 1, 0, 0)

    def candidate(scale):
        scaled = warp(moving, reference.size, scale, 0, 0, Image.Resampling.BILINEAR)
        arr = np.asarray(scaled, dtype=np.float32)
        cross = spectrum * np.fft.rfft2((arr - arr.mean()) * window).conj()
        corr = np.fft.irfft2(cross / np.maximum(abs(cross), 1e-8)**.7, s=ref.shape, axes=(0,1))
        peak = np.unravel_index(np.argmax(corr), corr.shape)
        shifts = []
        for axis, n in enumerate(corr.shape):
            line = corr[:,peak[1]] if axis == 0 else corr[peak[0],:]
            i = peak[axis]
            left, center, right = line[(i-1)%n], line[i], line[(i+1)%n]
            delta = .5*(right-left)/max(1e-12, 2*center-left-right)
            shifts.append((i if i <= n/2 else i-n) + float(np.clip(delta,-.5,.5)))
        dy, dx = shifts
        if abs(dx)>width*.25 or abs(dy)>height*.25:
            return (-1,scale,dx,dy)
        aligned = warp(moving, reference.size, scale, dx, dy, Image.Resampling.BILINEAR)
        # Ignore borders to compare actual image content.
        box = (width//6,height//6,width-width//6,height-height//6)
        a = np.asarray(reference.crop(box),dtype=np.float32)
        b = np.asarray(aligned.crop(box),dtype=np.float32)
        a -= a.mean()
        b -= b.mean()
        score = np.sum(a*b) / max(1e-8, np.sqrt(np.sum(a*a)*np.sum(b*b)))
        return (float(score),scale,dx,dy)

    for scale in (1,.97,1.03,.94,1.06):
        trial = candidate(scale)
        if trial[0] > best[0]:
            best = trial
    coarse = best[1]
    for offset in (-.015,.015,-.005,.005):
        trial = candidate(coarse+offset)
        if trial[0] > best[0]:
            best = trial
    if best[0] < .35:
        raise ValueError("写真の位置を合わせられません。同じ構図で撮影した写真を選んでください")
    return best[1:]


def sharpness(image):
    gray = image.convert("L")
    detail = ImageChops.difference(gray, gray.filter(ImageFilter.GaussianBlur(1.5)))
    return detail.filter(ImageFilter.BoxBlur(3))


def merge(frames):
    frames = iter(frames)
    first = next(frames)
    size = first.size
    reference = first.convert("L")
    reference.thumbnail((640,640), Image.Resampling.LANCZOS)
    if min(reference.size) < 16:
        raise ValueError("位置合わせに必要な画像の大きさがありません")
    best = sharpness(first)
    composite = first
    for frame in frames:
        if frame.size != size:
            raise ValueError("深度合成には同じ縦横寸法の写真を選んでください")
        small = frame.convert("L").resize(reference.size, Image.Resampling.LANCZOS)
        scale,dx,dy = registration(reference,small)
        dx *= size[0]/reference.width
        dy *= size[1]/reference.height
        aligned = warp(frame,size,scale,dx,dy,Image.Resampling.BICUBIC)
        # Exclude resampling borders from the focus measure and its feathered mask.
        width, height = size
        left, top = (1-scale)*width/2+dx, (1-scale)*height/2+dy
        valid = Image.new("L", size)
        bounds = (int(np.ceil(left+5)), int(np.ceil(top+5)),
                  int(np.floor(left+scale*width-6)), int(np.floor(top+scale*height-6)))
        ImageDraw.Draw(valid).rectangle(bounds,fill=255)
        score = ImageChops.darker(sharpness(aligned),valid)
        wins = ImageChops.subtract(score,best).point(lambda n: 255 if n>0 else 0)
        feathered = ImageChops.darker(wins.filter(ImageFilter.GaussianBlur(1.5)),valid)
        composite = Image.composite(aligned,composite,feathered)
        best = ImageChops.lighter(score,best)
    return composite
