"""Swami's cut-out for the redesign's hero and welcome screen (redesign R0.6): public/images/swami/brindavan-*.

Source: "Sri Sathya Sai Baba at Brindavan Ashram" (2330 x 2945), public domain, released by the Sri Sathya Sai
Media Centre on its Flickr account and copied to Wikimedia Commons:
https://commons.wikimedia.org/wiki/File:Sri_Sathya_Sai_Baba_at_Brindavan_Ashram.jpg
(credits: public/images/swami/credits.json). The photo itself is not kept in the repository.

  python make_hero_cutout.py <photo.jpg> <work_dir> <out_dir>

  mattes   two models from rembg (in its own venv: pip install "rembg[cpu]"), run on the upper body:
           birefnet-portrait keeps the soft edge of the curls; birefnet-general separates the red chair behind
           the right shoulder and the gold cloth seen between the left sleeve and the robe, which the portrait
           model keeps. Each pixel takes the smaller of the two, so whatever either model sees as background
           goes, and the hair keeps the portrait model's soft edge (there the general model's edge is wider).
  edges    the old background's colours in the soft edges (the red chair, the garlands) are replaced by the
           subject's own (pymatting's foreground estimation).
  dust     the print's white dust specks on the robe are filled from their surroundings: only small spots much
           lighter than the orange cloth around them; the face, the hands and the letters are not touched.
  framing  head, both raised hands and the letters, down to the waist; transparent around him.
  export   320, 640 and 960 px wide (1x, 2x and 3x of the hero's 320 px), WebP and AVIF, each under 120 KB.
"""
import json
import os
import sys

import numpy as np
from PIL import Image
from pymatting import estimate_foreground_ml
from scipy import ndimage
from skimage import color

photo, work, out_dir = sys.argv[1], sys.argv[2], sys.argv[3]
os.makedirs(work, exist_ok=True)
os.makedirs(out_dir, exist_ok=True)

UPPER_BODY = (430, 330, 2230, 2130)  # x0, y0, x1, y1 in the photo: what the models see
FRAME = (290, 175, 1515, 1420)  # in that crop: hair top to waist, left fingertips to the letters' edge
WIDTHS = (320, 640, 960)
BUDGET = 120 * 1024
# Optional: a folder with one sub-folder per model (each used as rembg's U2NET_HOME); otherwise rembg's own
# folder (~/.u2net), where it downloads a model the first time. A matte already in work_dir is reused.
MODELS_DIR = os.environ.get("BP_MODELS_DIR")

crop = Image.open(photo).convert("RGB").crop(UPPER_BODY)


def matte(model):
    path = os.path.join(work, model + ".png")
    if not os.path.exists(path):
        if MODELS_DIR:
            os.environ["U2NET_HOME"] = os.path.join(MODELS_DIR, model)
        from rembg import new_session, remove  # reads U2NET_HOME when the session is made

        remove(crop, session=new_session(model), only_mask=True, post_process_mask=False).save(path)
    return np.asarray(Image.open(path).convert("L")).astype(np.float64) / 255.0


alpha = np.minimum(matte("birefnet-portrait"), matte("birefnet-general"))
alpha[alpha < 0.02] = 0.0  # specks of background the models were unsure of
alpha[alpha > 0.98] = 1.0

image = np.asarray(crop).astype(np.float64) / 255.0
foreground = estimate_foreground_ml(image, alpha)  # the subject's colours, also where the edge is see-through


def remove_dust(rgb, solid):
    """Small spots much lighter than the robe around them, filled with the robe's local colour."""
    med = ndimage.median_filter(rgb, size=(11, 11, 1))
    hsv = color.rgb2hsv(np.clip(med, 0, 1))
    robe = solid & (hsv[..., 1] > 0.5) & (hsv[..., 0] > 0.02) & (hsv[..., 0] < 0.12) & (hsv[..., 2] > 0.45)
    robe = ndimage.binary_erosion(robe, iterations=4)  # keep clear of the robe's edges, the hands and the face
    weights = np.array([0.299, 0.587, 0.114])
    lighter = rgb @ weights - med @ weights
    spots = robe & (lighter > 0.07)
    labels, count = ndimage.label(spots)
    if count:
        areas = ndimage.sum(spots, labels, index=np.arange(1, count + 1))
        small = np.isin(labels, 1 + np.nonzero(areas <= 80)[0])
        small = ndimage.binary_dilation(small, iterations=2) & robe
        rgb = rgb.copy()
        rgb[small] = med[small]
        print("dust spots filled:", int((areas <= 80).sum()), "pixels:", int(small.sum()))
    return rgb


foreground = remove_dust(foreground, alpha >= 1.0)

x0, y0, x1, y1 = FRAME
rgba = np.dstack([np.clip(foreground, 0, 1), alpha])[y0:y1, x0:x1]
cut = Image.fromarray((rgba * 255 + 0.5).astype(np.uint8), "RGBA")
cut.save(os.path.join(work, "cutout-full.png"))
print("cut-out", cut.size)

report = {}
for width in WIDTHS:
    height = round(cut.size[1] * width / cut.size[0])
    small = cut.resize((width, height), Image.LANCZOS)
    for fmt, opts in (("webp", {"quality": 82, "method": 6, "alpha_quality": 90}), ("avif", {"quality": 60, "speed": 2})):
        name = f"brindavan-{width}.{fmt}"
        path = os.path.join(out_dir, name)
        quality = opts["quality"]
        while True:
            small.save(path, fmt.upper(), **{**opts, "quality": quality})
            size = os.path.getsize(path)
            if size <= BUDGET or quality <= 40:
                break
            quality -= 5
        report[name] = {"size": [width, height], "bytes": size, "quality": quality}
        print(name, width, "x", height, size, "bytes, quality", quality)

with open(os.path.join(work, "export-report.json"), "w", encoding="utf-8") as f:
    json.dump(report, f, indent=1)
