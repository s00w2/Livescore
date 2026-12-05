"""認識しやすい画像に整える（スマホで撮った写真の影・傾き・ムラをとる）

homr 自身も切り抜き・コントラスト補正・五線のゆがみ補正をするので、ここでは
それと重ならない「明るさのムラ（影）の除去」「全体の傾きの補正」「ノイズ除去」を行う。
OpenCV（homr の依存ライブラリ）がなければ何もしない。
"""
from __future__ import annotations

import math
from pathlib import Path

try:
    import cv2  # type: ignore
    import numpy as np  # type: ignore
except Exception:  # noqa: BLE001
    cv2 = None
    np = None


def available() -> bool:
    return cv2 is not None


def _odd(n: int) -> int:
    n = max(3, int(n))
    return n if n % 2 else n + 1


def remove_shading(gray):
    """背景（紙の明るさ）を推定して割り算し、影やムラを消す"""
    h, w = gray.shape
    k = _odd(min(h, w) / 25)
    # 文字や音符を消すために大きめのクロージング → ぼかし
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (k, k))
    bg = cv2.morphologyEx(gray, cv2.MORPH_CLOSE, kernel)
    bg = cv2.GaussianBlur(bg, (_odd(k), _odd(k)), 0)
    norm = cv2.divide(gray, bg, scale=255)
    return norm


def estimate_skew(gray) -> float:
    """五線（長い横線）の傾きを度で返す"""
    h, w = gray.shape
    bw = cv2.adaptiveThreshold(gray, 255, cv2.ADAPTIVE_THRESH_MEAN_C, cv2.THRESH_BINARY_INV, _odd(w / 60), 15)
    # 横に長い線だけを残す
    horiz = cv2.morphologyEx(bw, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_RECT, (max(20, w // 30), 1)))
    lines = cv2.HoughLinesP(horiz, 1, math.pi / 1800, threshold=max(50, w // 10), minLineLength=w // 5, maxLineGap=w // 80)
    if lines is None:
        return 0.0
    angles = []
    weights = []
    for x1, y1, x2, y2 in np.asarray(lines).reshape(-1, 4):
        if x2 == x1:
            continue
        a = math.degrees(math.atan2(y2 - y1, x2 - x1))
        if abs(a) < 10:
            angles.append(a)
            weights.append(math.hypot(x2 - x1, y2 - y1))
    if not angles:
        return 0.0
    order = sorted(range(len(angles)), key=lambda i: angles[i])
    total = sum(weights)
    acc = 0.0
    for i in order:  # 重み付き中央値
        acc += weights[i]
        if acc >= total / 2:
            return angles[i]
    return 0.0


def rotate(gray, angle: float):
    h, w = gray.shape
    m = cv2.getRotationMatrix2D((w / 2, h / 2), angle, 1.0)
    return cv2.warpAffine(gray, m, (w, h), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_CONSTANT, borderValue=255)


def clean_image(src: str, dst: str) -> dict:
    """src を整えて dst（PNG）に保存。何をしたかを返す"""
    info: dict = {"done": False}
    if cv2 is None:
        return info
    gray = cv2.imread(src, cv2.IMREAD_GRAYSCALE)
    if gray is None:
        return info
    # 明るさのムラが大きい（写真）かどうか
    small = cv2.resize(gray, (64, 64), interpolation=cv2.INTER_AREA)
    bg = cv2.morphologyEx(small, cv2.MORPH_CLOSE, np.ones((9, 9), np.uint8))
    shading = float(np.percentile(bg, 95) - np.percentile(bg, 5))
    info["shading"] = round(shading, 1)
    img = remove_shading(gray) if shading > 12 else gray
    angle = estimate_skew(img)
    info["skew"] = round(angle, 2)
    if 0.15 < abs(angle) < 10:
        img = rotate(img, angle)
    # 細かいノイズ（紙の地紋・写真のざらつき）
    if shading > 12:
        img = cv2.fastNlMeansDenoising(img, None, h=7, templateWindowSize=7, searchWindowSize=21)
    # 紙を真っ白に、インクを濃く（レベル補正）
    lo = float(np.percentile(img, 1))
    hi = float(np.percentile(img, 60))
    if hi - lo > 30:
        img = np.clip((img.astype(np.float32) - lo) * (255.0 / (hi - lo)), 0, 255).astype(np.uint8)
    Path(dst).parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(dst, img)
    info["done"] = True
    return info
