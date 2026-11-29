"""Portrait of Swami in his real colours for the studio header (public/images/studio/swami-colour.webp).

The black-and-white photo of the redesign's first portrait (Swami smiling down at the small disc in his
hands), cut out precisely, with more detail at header size, coloured with his real colours: the saffron
robe, his skin and hair as the user's colour photos of him show them.

Sources (scripts/studio-art/sources/):
  swami-photo.png              the photo, its black frame and its lower part (with the watermark) cut away
  swami-photo.portrait.png     soft matte from rembg's birefnet-portrait model (post_process_mask=False)
  swami-photo.region-*.png     soft masks of the skin (face and neck), hands, hair, robe and the disc, from
                               Segment Anything (segment_regions.py, prompts in swami-photo.regions.json)
The masks came from the models (pip install "rembg[cpu]" in its own venv; rembg also brings pymatting and
scikit-image, which this script uses) and are stored:
  python make_portrait.py sources/swami-photo.png sources/swami-photo swami-colour.webp [preview_dir]

  matte    the soft matte keeps the fuzz of the curls. Where the photo shows no edge (dark hair against
           the black cabinet, the robe against the fan) the model's guessed edge is narrowed to its 50 % line
           so it does not spread into a haze; specks off the figure are dropped.
  edges    the old background's light in the soft edges is replaced by the subject's own tones
           (pymatting's foreground estimation).
  detail   the film grain is calmed (non-local means), local contrast is raised at the scales that still
           show at header size (eyes, smile, curls, folds, fingers), the exposure is balanced locally
           (CLAHE); the skin gets a stronger clean-up (in colour, grain on skin reads as blemishes).
  colour   per region, the CIELAB colour as it changes with lightness, measured in the user's colour photos
           (CURVES below); each region's lightness moved to the one measured there (the film had rendered the
           orange robe as a light grey); teeth and glints stay white; a warm golden-hour grade and a little
           of the earlier gold tone, so the colours belong with the page's gold halo and outline.
  framing  head and shoulders with the hands and the disc; the photo's own outline at the sides, the robe
           dissolving at the bottom. The page adds the glowing gold outline and the sun behind the head.
(The earlier gold-toned version: this script before the colour stage, archived outside the repo.)
"""
import os
import sys

import numpy as np
from PIL import Image, ImageFilter
from pymatting import estimate_foreground_ml
from scipy import ndimage
from skimage import color, exposure, restoration

photo, prefix, out = sys.argv[1], sys.argv[2], sys.argv[3]
preview_dir = sys.argv[4] if len(sys.argv) > 4 else None
FACE = (215.0, 205.0)  # the face's centre in the photo (sources/swami-photo.png)


def load_gray(path):
    return np.asarray(Image.open(path).convert("L")).astype(np.float64) / 255.0


def smoothstep(e0, e1, v):
    s = np.clip((v - e0) / (e1 - e0), 0, 1)
    return s * s * (3 - 2 * s)


def gauss(x, s):
    return ndimage.gaussian_filter(x, s)


Y0 = load_gray(photo)
a_portrait = load_gray(prefix + ".portrait.png")
H, W = Y0.shape
yy, xx = np.mgrid[0:H, 0:W].astype(np.float64)

# ---- matte ----------------------------------------------------------------------------------------------
# birefnet-portrait's soft matte (unthresholded: it keeps the fuzz of the curls). Checked against the photo
# with its dark tones stretched: its outline follows where the curls end, also on the lower right, where
# the hair meets the black cabinet and birefnet-general cuts 10 px into it.
a0 = a_portrait
I = gauss(Y0, 0.6)
fg = a0 > 0.97
bg = a0 < 0.03


def local_level(mask, sigma):
    m = mask.astype(np.float64)
    return gauss(I * m, sigma) / np.maximum(gauss(m, sigma), 1e-6)


# How clearly the photo itself shows each edge: the levels on either side, measured a little away from it
# (edge pixels are mixtures). Where it shows (hair against the curtain, face and hands against the dark),
# the models' soft edge is kept: it follows the curls. Where it does not (the hair's lower right against
# the black cabinet, the robe against the fan) the models only guessed and spread the edge into a haze:
# there it is narrowed around their own 50 % line, as crisp as the edges the photo does show.
B = local_level(ndimage.binary_erosion(bg, iterations=2), 6.0)
F = local_level(ndimage.binary_erosion(fg, iterations=2), 4.0)
shown = smoothstep(0.05, 0.14, np.abs(B - F))
alpha = shown * a0 + (1 - shown) * smoothstep(0.22, 0.78, a0)
# nothing kept away from the figure
lab, n = ndimage.label(alpha > 0.2)
if n > 1:
    sizes = ndimage.sum(np.ones_like(alpha), lab, index=np.arange(1, n + 1))
    main = lab == (1 + int(np.argmax(sizes)))
    alpha *= gauss(ndimage.binary_dilation(main, iterations=4).astype(np.float64), 1.0) > 0.5
alpha = np.clip(alpha, 0, 1)

# ---- colour: the subject's own tones in the soft edges -----------------------------------------------------
Fg = estimate_foreground_ml(np.dstack([Y0, Y0, Y0]), alpha)[..., 0]
Fg = np.clip(Fg, 0, 1)

# ---- detail ---------------------------------------------------------------------------------------------
# the grain's strength on the figure (Immerkaer's estimator: a mask that cancels smooth tone, keeps noise)
lap = ndimage.convolve(Fg, np.array([[1, -2, 1], [-2, 4, -2], [1, -2, 1]], np.float64))
sigma_n = float(np.sqrt(np.pi / 2) * np.mean(np.abs(lap[ndimage.binary_erosion(alpha > 0.95, iterations=3)])) / 6.0)
Yd = restoration.denoise_nl_means(Fg, h=0.8 * sigma_n, sigma=sigma_n, patch_size=5, patch_distance=6, fast_mode=True)
Yd = 0.82 * Yd + 0.18 * Fg  # keep a little of the photo's own texture
# in colour, film grain on skin reads as blemishes: the skin (face, neck, hands) gets a stronger clean-up and
# less of the finest sharpening; eyes, smile and brows are edges at a larger scale and stay crisp
skin_w = gauss(np.maximum(load_gray(prefix + ".region-skin.png"), load_gray(prefix + ".region-hands.png")), 1.5)
Yd_skin = restoration.denoise_nl_means(Fg, h=1.4 * sigma_n, sigma=sigma_n, patch_size=5, patch_distance=6, fast_mode=True)
Yd = Yd * (1 - skin_w) + Yd_skin * skin_w
g1, g2, g3 = gauss(Yd, 1.0), gauss(Yd, 2.6), gauss(Yd, 7.0)
Ye = Yd + 0.35 * (1 - 0.85 * skin_w) * (Yd - g1) + 0.85 * (1 - 0.4 * skin_w) * (g1 - g2) + 0.45 * (g2 - g3)
Ye = np.clip(Ye, 0, 1)
Yc = exposure.equalize_adapthist(Ye, kernel_size=(56, 56), clip_limit=0.010)
Y = np.clip((0.55 + 0.2 * skin_w) * Ye + (0.45 - 0.2 * skin_w) * Yc, 0, 1)
# a soft light on the face, as in the first portrait (he looks down to his right, into the light of the sun)
face = np.exp(-(((xx - FACE[0]) / 72.0) ** 2 + ((yy - FACE[1]) / 78.0) ** 2))
Y = np.clip(Y * (1.0 + 0.20 * face) + 0.03 * face, 0, 1)
# ---- colour: Swami's real colours, measured in the user's colour photos ------------------------------------
# Regions from Segment Anything (sources/swami-photo.region-*.png, made by segment_regions.py): the skin of the
# face and neck, the hands, the hair, the robe and the small disc. For each region, the CIELAB colour (a*, b*:
# its hue and strength) as it changes with lightness L*, measured in the user's colour photos of Swami: skin,
# palms, hair and the saffron robe in the photo at the microphones; the robe in shadow and a quarter of the
# (warmer) skin from the colour close-up. The photo keeps its own lightness, so every detail and its light
# stay; only the robe, which the black-and-white film rendered as a light grey, comes down to a saffron's
# lightness, its folds a little deeper.
REGIONS = ("skin", "hands", "hair", "robe", "disc")
CURVES = {  # (L*, a*, b*) knots
    "skin": ([5, 15, 30, 40, 50, 60, 70, 80, 95], [3, 10, 16.5, 19.5, 22.5, 23, 22.5, 19.5, 9],
             [5, 11.5, 18, 21.5, 24.5, 25.5, 25.5, 24, 12.5]),
    "hands": ([5, 20, 38.7, 50, 60, 70, 80, 95], [3, 12, 19, 21.5, 21, 20.5, 17, 8],
              [5, 14, 23, 25, 26, 26, 25, 12.5]),  # half skin, half palm (both show)
    "hair": ([0, 5, 10, 24, 40], [0, 1.5, 2.6, 4.5, 6], [1, 3, 6, 11, 14]),  # near black, dark brown lights
    "robe": ([25, 33, 40, 47, 55, 61, 66, 72, 85], [34, 41, 44, 47, 58, 57, 50, 42, 24],
             [30, 38, 42, 47, 51, 52, 51, 48, 36]),  # saffron: red-orange folds, bright saffron in the light
    "disc": ([0, 100], [2, 2], [9, 9]),  # its colour is unknown: a quiet warm cream
}
stack = np.stack([load_gray(f"{prefix}.region-{r}.png") for r in REGIONS])
# pixels no region claims (thin shadows between regions) take the colour of the nearest region
claimed = stack.max(axis=0) > 0.35
_, (iy, ix) = ndimage.distance_transform_edt(~claimed, return_indices=True)
nearest = stack.argmax(axis=0)[iy, ix]
fill = np.clip(1.0 - stack.sum(axis=0), 0, 1)
weights = stack + np.stack([(nearest == i) for i in range(len(REGIONS))]).astype(np.float64) * fill[None]
weights = ndimage.gaussian_filter(weights, (0, 0.8, 0.8))
weights = weights / np.maximum(weights.sum(axis=0), 1e-6)[None]

# each region at its real lightness: its median moved to the one measured in the colour photos, its own
# light and shade kept around it (the robe's folds a little deeper: the film had flattened the orange)
TARGET = {"skin": (50.0, 0.85), "hands": (58.0, 0.9), "hair": (8.0, 0.85), "robe": (60.0, 1.15), "disc": (None, 1.0)}
L_photo = color.rgb2lab(np.dstack([Y, Y, Y]))[..., 0]
L = np.zeros_like(Y)
A = np.zeros_like(Y)
Bc = np.zeros_like(Y)
for i, r in enumerate(REGIONS):
    target, gain = TARGET[r]
    if target is None:
        Lr = L_photo
    else:
        med = float(np.median(L_photo[weights[i] > 0.6]))
        Lr = np.clip(target + (L_photo - med) * gain, 0, 100)
    kn, ka, kb = CURVES[r]
    L += weights[i] * Lr
    A += weights[i] * np.interp(Lr, kn, ka)
    Bc += weights[i] * np.interp(Lr, kn, kb)
# teeth and glints stay nearly white
bright = smoothstep(72.0, 86.0, L) * weights[0]  # the face only (teeth, glints): lit hands keep their colour
A *= 1.0 - 0.7 * bright
Bc *= 1.0 - 0.6 * bright
# colour is gentler than detail: a touch softer than the lightness (as the eye sees it)
A, Bc = gauss(A, 0.7), gauss(Bc, 0.7)
# in the page's light: a warm, golden-hour grade
A += 1.5
Bc += 3.0 + 4.0 * L / 100.0
rgb = np.clip(color.lab2rgb(np.dstack([L, A, Bc])), 0, 1)
# a little of the first portrait's gold tone, so the colours belong with the gold halo and outline
Yg = np.clip(Y ** 0.86, 0, 1)
stops = np.array([0.0, 0.26, 0.52, 0.78, 1.0])
golds = np.array([[38, 14, 26], [112, 52, 22], [206, 130, 52], [246, 198, 118], [255, 244, 214]], np.float64) / 255.0
gold = np.stack([np.interp(Yg, stops, golds[:, c]) for c in range(3)], axis=-1)
rgb = 0.88 * rgb + 0.12 * gold

# ---- framing --------------------------------------------------------------------------------------------
rows = np.where(alpha.max(axis=1) > 0.5)[0]
top = int(rows.min())
hair_cols = np.where(alpha[top:top + 140].max(axis=0) > 0.5)[0]
hair_w = int(hair_cols.max() - hair_cols.min())
y0 = top - int(round(hair_w * 0.07))
y1 = min(H, y0 + int(round(hair_w * 1.50)))
ys, xs = np.where(alpha[max(0, y0):y1] > 0.02)
x0, x1 = max(0, int(xs.min()) - 3), min(W, int(xs.max()) + 4)
fade_end = float(y1 - 1)
fade_start = fade_end - 0.30 * (y1 - y0)
alpha = alpha * smoothstep(fade_end, fade_start, yy)


def crop_pad(arr):
    out_a = np.zeros((y1 - y0, x1 - x0) + arr.shape[2:], arr.dtype)
    sy0 = max(0, y0)
    out_a[sy0 - y0:, :] = arr[sy0:y1, x0:x1]
    return out_a


rgb_c, a_c = crop_pad(rgb), crop_pad(alpha)
img = Image.fromarray((np.dstack([rgb_c, a_c]) * 255).round().astype(np.uint8))
rgb_i = img.convert("RGB").filter(ImageFilter.UnsharpMask(radius=0.7, percent=40, threshold=1))
img = Image.merge("RGBA", (*rgb_i.split(), img.split()[3]))
img.save(out, "WEBP", quality=94, method=6)

# where the head's centre falls in the picture (the page centres the sun behind it): the middle of the hair's
# width, and halfway from the top of the hair to the chin (in this photo 1.04 hair widths below the top)
hair = (alpha > 0.5) & (gauss(Y0, 2.0) < 0.22) & (yy < top + hair_w * 0.95)
hy, hx = np.where(hair)
chin = top + hair_w * 1.04
cx = 0.5 * (float(hx.min()) + float(hx.max()))
cy = 0.5 * (float(top) + chin)
print("portrait", img.size, "crop", (x0, y0, x1, y1), "hair width", hair_w, "noise sigma", round(sigma_n, 4),
      "head centre", round((cx - x0) / (x1 - x0), 3), round((cy - y0) / (y1 - y0), 3))

if preview_dir:  # stages for checking
    os.makedirs(preview_dir, exist_ok=True)
    def save_gray(x, name):
        Image.fromarray((np.clip(x, 0, 1) * 255).round().astype(np.uint8)).save(os.path.join(preview_dir, name))
    save_gray(alpha, "alpha.png")
    save_gray(a0, "alpha-models.png")
    save_gray(shown, "edge-shown.png")
    save_gray(Fg, "foreground.png")
    save_gray(Ye, "detail.png")
    save_gray(Y, "tone-input.png")
    for name, al in (("cut-models.png", a0), ("cut-refined.png", alpha)):
        Image.fromarray((np.dstack([Y0, Y0, Y0, al]) * 255).round().astype(np.uint8)).save(os.path.join(preview_dir, name))
    Image.fromarray((np.dstack([Fg, Fg, Fg, alpha]) * 255).round().astype(np.uint8)).save(os.path.join(preview_dir, "cut-clean.png"))
