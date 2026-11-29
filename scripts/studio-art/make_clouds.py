"""Drifting clouds for the studio header (public/images/studio/clouds-v3-*.webp), painted after the user's
reference images: soft cloud banks along the bottom of the header and thin high wisps. Each image tiles
seamlessly left-right, so the page can slide it sideways forever (CSS transform, on the compositor).

Like the references, the texture is painterly softness, not detail: a few large billows with broad smooth
shading (no surface texture, no small bubbles), soft outlines that glow lighter where they meet the sky
(light passes through thin cloud), undersides melting into the cloud behind, tones parting the billows.
  night  a smoky nebula: deep blue to magenta-violet drifting across the bank, lavender-pink lit tops with a
         warm rim, a soft haze of light around the outline, fine faint stardust and a few glints
  day    white billows with lavender shadows and warm peach-cream tops
Fixed seeds: the output is the same on every run. (v2's cotton texture and many small billows read as
creepy; v1's billows were blurred balls.)
  python make_clouds.py <out_dir>        (needs Pillow, numpy, scipy)
Written at twice the CSS size (sharp on high-density screens): tiles are 1200 CSS px wide.
"""
import os
import sys

import numpy as np
from PIL import Image
from scipy import ndimage

OUT = sys.argv[1] if len(sys.argv) > 1 else "."
SCALE = 2
TILE_W = 1200 * SCALE


def periodic_noise(h, w, sigma, rng, sx=None):
    """Smooth noise in [-1, 1] that wraps left-right (and top-bottom): blurred white noise, wrap mode."""
    n = rng.standard_normal((h, w))
    n = ndimage.gaussian_filter(n, (sigma, sx if sx else sigma), mode="wrap")
    return n / (np.abs(n).max() + 1e-9)


def fractal(h, w, rng, sigmas=(24, 10, 4, 1.6), weights=(0.55, 0.27, 0.13, 0.05), sx_mult=1.0):
    return sum(wt * periodic_noise(h, w, s, rng, s * sx_mult) for s, wt in zip(sigmas, weights))


def smoothstep(e0, e1, v):
    t = np.clip((v - e0) / (e1 - e0), 0, 1)
    return t * t * (3 - 2 * t)


def ridge_profile(w, rng, lo, hi, waves=6):
    """Periodic hill line in [lo, hi]: integer numbers of waves across the tile so it wraps."""
    x = np.arange(w) / w
    r = np.zeros(w)
    for k in range(1, waves + 1):
        r += rng.uniform(0.4, 1.0) / k ** 0.8 * np.sin(2 * np.pi * (k + rng.integers(0, 2)) * x + rng.uniform(0, 2 * np.pi))
    r = (r - r.min()) / (r.max() - r.min())
    return lo + (hi - lo) * r


def render_bank(h, w, seed, top_lo, top_hi, r_lo, r_hi, fill_rows, feather_px, base_alpha=0.6, depth_dark=0.38,
                light=(0.12, -0.8, 0.58)):
    """A cloud bank sitting on the bottom edge. Returns (alpha, shade, rim) arrays.

    Painted like the reference images: a few large billows with broad, smooth shading (no surface texture),
    edges softened by feather_px (a soft but defined outline against the sky), each billow's underside
    melting into the cloud behind it, billows told apart by gentle changes of tone, the sunlit tops rimmed.
    """
    rng = np.random.default_rng(seed)
    ridge = ridge_profile(w, rng, top_lo * h, top_hi * h)  # cloud height above the bottom, per column
    puffs = []  # (sort key, x, y, r)
    x = 0.0
    while x < w:  # the skyline: billows whose tops follow the hill line
        xi = int(x) % w
        hill = (ridge[xi] - top_lo * h) / max(1.0, (top_hi - top_lo) * h)
        r = rng.uniform(r_lo, r_hi) * (0.6 + 0.8 * hill) * rng.choice([0.8, 1.0, 1.0, 1.3])
        r = min(r, (h - 4) / 2.3)
        cy = max(h - ridge[xi] + r * rng.uniform(0.85, 1.05), r * 1.2 + 3)
        puffs.append((cy, x, cy, r))
        for k in range(int(rng.integers(0, 3))):  # a lobe or two on its upper arc: a rounder, more varied top
            ang = rng.uniform(-2.6, -0.55)
            rr = r * rng.uniform(0.45, 0.65)
            off = r - rr * rng.uniform(0.4, 0.65)
            ly = max(cy + np.sin(ang) * off, rr * 1.2 + 3)
            puffs.append((cy + 0.01 * (k + 1), x + np.cos(ang) * off, ly, rr))
        x += r * rng.uniform(0.7, 1.05)
    for row in range(fill_rows):  # the body: billows below the skyline, nearer, overlapping
        x = rng.uniform(0, 40)
        while x < w:
            xi = int(x) % w
            r = rng.uniform(r_lo, r_hi) * rng.uniform(0.8, 1.2)
            depth = (row + 1) / (fill_rows + 1)
            cy = h - ridge[xi] * (1 - depth) + r * 0.9 + rng.uniform(-0.15, 0.15) * r
            puffs.append((cy, x, cy, r))
            x += r * rng.uniform(1.0, 1.6)
    puffs.sort(key=lambda p: p[0])  # back (higher) first, front (lower) last

    warp = periodic_noise(h, w, 11, rng)  # broad lumps along each outline
    alpha = np.zeros((h, w))
    shade = np.zeros((h, w))
    rim = np.zeros((h, w))
    L = np.array(light) / np.linalg.norm(light)
    for _, cx, cy, r in puffs:
        pad = int(r * 1.6) + 10
        y0, y1 = max(0, int(cy - pad)), min(h, int(cy + pad))
        if y0 >= y1:
            continue
        cols = np.arange(int(cx - pad), int(cx + pad))
        xs = cols % w  # wraps around the tile
        yy = np.arange(y0, y1)[:, None]
        dx = (cols[None, :] - cx) / r
        dy = (yy - cy) / r
        d = np.sqrt(dx * dx + dy * dy)
        edge = 1.0 + 0.08 * warp[y0:y1][:, xs]
        old_a = alpha[y0:y1][:, xs]
        # soft against the sky (feather_px), softer below and wherever it overlaps cloud
        soft = feather_px / r + 0.45 * smoothstep(-0.1, 0.9, dy / edge) + 0.35 * old_a
        a = smoothstep(edge, edge - soft, d)
        q = np.clip(1 - (d / edge) ** 2, 0, 1)
        nz = np.sqrt(q)
        nx, ny = dx / edge, dy / edge
        ndl = nx * L[0] + ny * L[1] + nz * L[2]
        diffuse = np.clip((ndl + 0.45) / 1.45, 0, 1)  # wrapped light: clouds scatter, no hard terminator
        top = np.clip(0.55 - 0.65 * ny, 0, 1)
        depth = np.clip((cy - (h - ridge[int(cx) % w])) / max(h * 0.9, 1), 0, 1)
        s = (0.28 + 0.72 * (0.5 * diffuse + 0.5 * top)) * (1.0 - depth_dark * depth)
        limb = smoothstep(0.7, 1.0, d / edge) * (1 - old_a)  # the outline, where it meets the sky
        s = s * (1 - 0.5 * limb) + 0.86 * 0.5 * limb  # thin cloud at the edge glows: light passes through it
        rm = np.clip(-ny, 0, 1) ** 2 * smoothstep(0.6, 1.0, d / edge)  # the sunlit top edge
        ring = smoothstep(edge + 0.45, edge, d) * (1 - a)  # a gentle shade on the cloud just behind it
        old_s, old_r = shade[y0:y1][:, xs], rim[y0:y1][:, xs]
        old_s = old_s * (1 - 0.08 * ring)
        alpha[y0:y1, xs] = a + old_a * (1 - a)
        shade[y0:y1, xs] = s * a + old_s * (1 - a)
        rim[y0:y1, xs] = rm * a + old_r * (1 - a)
    shade = ndimage.gaussian_filter(shade, 1.2, mode=("nearest", "wrap"))  # broad, painted gradients
    rim = ndimage.gaussian_filter(rim, 1.0, mode=("nearest", "wrap"))
    yy = np.arange(h)[:, None] / h
    alpha = alpha * (base_alpha + (1 - base_alpha) * smoothstep(1.0, 0.45, yy))
    return alpha, shade, rim


def render_wisps(h, w, seed, coverage, stretch):
    """Thin high clouds: noise stretched sideways, kept where it is densest."""
    rng = np.random.default_rng(seed)
    n = fractal(h, w, rng, sigmas=(14, 6, 2.5), weights=(0.6, 0.3, 0.1), sx_mult=stretch)
    yy = np.arange(h)[:, None] / h
    band = np.exp(-((yy - 0.45) / 0.26) ** 2)  # a band across the middle, thinning up and down
    v = n * band
    a = smoothstep(1 - coverage, 1 - coverage + 0.35, (v - v.min()) / (v.max() - v.min()))
    shade = smoothstep(0.0, 1.0, a) * 0.6 + 0.4 * (0.5 + 0.5 * fractal(h, w, rng, sigmas=(5, 2), weights=(0.7, 0.3), sx_mult=stretch))
    return a, np.clip(shade, 0, 1)


def colourise(shade, rim, stops, colours, rim_colour, rim_amount):
    c = np.array(colours, np.float64) / 255.0
    rgb = np.stack([np.interp(shade, stops, c[:, i]) for i in range(3)], axis=-1)
    rc = np.array(rim_colour, np.float64) / 255.0
    k = (rim * rim_amount)[..., None]
    return rgb * (1 - k) + rc * k


def sparkles(rgb, alpha, rng, count, colour, lo=0.4, hi=1.0, size=0.9):
    """A few tiny stars caught in the night clouds (the reference's nebula glitter)."""
    h, w = alpha.shape
    ys, xs = rng.integers(0, h, count), rng.integers(0, w, count)
    layer = np.zeros((h, w))
    layer[ys, xs] = rng.uniform(lo, hi, count)
    layer = ndimage.gaussian_filter(layer, size, mode="wrap") * (6 * (0.9 / size) ** 2)
    k = np.clip(layer, 0, 1)[..., None] * np.clip(alpha[..., None] * 1.6, 0, 1)
    return rgb * (1 - k) + np.array(colour) / 255.0 * k


def save(rgb, alpha, name, quality=92):
    img = Image.fromarray((np.dstack([np.clip(rgb, 0, 1), np.clip(alpha, 0, 1)]) * 255).round().astype(np.uint8))
    path = os.path.join(OUT, name)
    img.save(path, "WEBP", quality=quality, method=6)
    print(name, img.size, os.path.getsize(path), "bytes")


NIGHT_BLUE = [[10, 14, 48], [24, 30, 92], [46, 56, 156], [104, 116, 222], [196, 196, 252]]
NIGHT = {  # deep blue bases, violet body, lavender-pink lit tops, a warm rim where the light catches
    "stops": [0.0, 0.3, 0.58, 0.82, 1.0],
    "colours": [[14, 12, 48], [34, 22, 88], [78, 40, 148], [150, 84, 208], [226, 160, 242]],
    "rim": [255, 182, 150],
}
DAY = {  # lavender shadows, white body, warm peach-cream lit tops
    "stops": [0.0, 0.3, 0.6, 0.85, 1.0],
    "colours": [[176, 166, 230], [208, 200, 244], [238, 234, 252], [255, 247, 244], [255, 233, 212]],
    "rim": [255, 228, 202],
}


def nebula(rgb, alpha, rng, glow_colour):
    """Night clouds glow like the reference's nebula: smoky light and dark across them (broad, no texture),
    and a soft haze of light around their outline."""
    h, w = alpha.shape
    smoke = 0.5 + 0.5 * fractal(h, w, rng, sigmas=(22, 10), weights=(0.7, 0.3))
    rgb = rgb * (0.82 + 0.36 * smoke)[..., None]
    halo = ndimage.gaussian_filter(alpha, 7, mode=("constant", "wrap")) * 0.45
    out_a = alpha + halo * (1 - alpha)
    g = np.array(glow_colour, np.float64) / 255.0
    rgb = (rgb * alpha[..., None] + g * (halo * (1 - alpha))[..., None]) / np.maximum(out_a, 1e-6)[..., None]
    return rgb, out_a


os.makedirs(OUT, exist_ok=True)
H_FAR, H_NEAR, H_WISP = 96 * SCALE, 64 * SCALE, 64 * SCALE
wisp_a, wisp_s = render_wisps(H_WISP, TILE_W, 37, 0.30, 5.0)

for theme, P in (("night", NIGHT), ("day", DAY)):
    rng = np.random.default_rng(5 if theme == "night" else 6)
    soft_px = 5.0 * SCALE if theme == "night" else 2.5 * SCALE  # night: nebula-soft; day: soft but clean
    far_a, far_s, far_r = render_bank(H_FAR, TILE_W, 11, 0.22, 0.95, 24 * SCALE, 40 * SCALE, 1, soft_px, base_alpha=0.35)
    near_a, near_s, near_r = render_bank(H_NEAR, TILE_W, 23, 0.04, 0.95, 18 * SCALE, 30 * SCALE, 1, soft_px, base_alpha=0.55)
    if theme == "night":
        def two_tone(sh, rm, amount, h):
            mag = colourise(sh, rm, P["stops"], P["colours"], P["rim"], amount)
            blue = colourise(sh, rm, P["stops"], NIGHT_BLUE, P["rim"], amount)
            m = smoothstep(-0.35, 0.35, periodic_noise(h, TILE_W, 60, rng, 180))[..., None]
            return blue * (1 - m) + mag * m
        far_rgb = two_tone(far_s * 0.8, far_r, 0.5, H_FAR)
        near_rgb = two_tone(near_s * 0.95, near_r, 0.6, H_NEAR)
        far_rgb, far_a = nebula(far_rgb, far_a * 0.85, rng, (104, 58, 184))
        near_rgb, near_a = nebula(near_rgb, near_a * 0.9, rng, (120, 66, 200))
        far_rgb = sparkles(far_rgb, far_a, rng, 700, (226, 214, 255), 0.06, 0.26, 0.55)  # stardust: fine and faint
        near_rgb = sparkles(near_rgb, near_a, rng, 450, (226, 214, 255), 0.06, 0.26, 0.55)
        far_rgb = sparkles(far_rgb, far_a, rng, 60, (255, 240, 225))  # brighter glints
        near_rgb = sparkles(near_rgb, near_a, rng, 40, (255, 236, 210))
        wisp_rgb = colourise(wisp_s, np.zeros_like(wisp_s), [0, 0.5, 1], [[70, 40, 150], [128, 84, 214], [196, 150, 255]], [0, 0, 0], 0)
        wisp_alpha = wisp_a * 0.55
    else:
        far_rgb = colourise(0.14 + 0.84 * far_s, far_r, P["stops"], P["colours"], P["rim"], 0.36)
        near_rgb = colourise(0.14 + 0.86 * near_s, near_r, P["stops"], P["colours"], P["rim"], 0.4)
        wisp_rgb = colourise(wisp_s, np.zeros_like(wisp_s), [0, 0.5, 1], [[226, 216, 250], [246, 240, 255], [255, 255, 255]], [0, 0, 0], 0)
        wisp_alpha = wisp_a * 0.75
    save(far_rgb, far_a, f"clouds-v3-{theme}-far.webp")
    save(near_rgb, near_a, f"clouds-v3-{theme}-near.webp")
    save(wisp_rgb, wisp_alpha, f"clouds-v3-{theme}-wisps.webp")
