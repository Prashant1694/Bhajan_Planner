"""Soft region masks with Segment Anything (rembg's SAM ONNX), one per region, from point and box prompts:
the regions make_portrait.py colours (skin, hands, hair, robe, disc).

  python -I segment_regions.py <photo> <prompts.json> <out_prefix> <sam_model>
  python -I segment_regions.py sources/swami-photo.png sources/swami-photo.regions.json sources/swami-photo sam_vit_l_0b3195
prompts.json: {"region": {"pos": [[x, y], ...], "neg": [[x, y], ...], "box": [x0, y0, x1, y1]}, ...}
(pos: points on the region, neg: points on what it must leave out, box: around it; photo pixels)
Writes <out_prefix>.region-<region>.png (soft: the sigmoid of SAM's logits, not a hard mask). The image is
encoded once and every region is decoded from the same embedding. The SAM model is rembg's (U2NET_HOME).
"""
import json
import sys

import numpy as np
from PIL import Image
from rembg import new_session
from rembg.sessions import sam as samlib

photo, prompts_path, prefix, model = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
img = Image.open(photo).convert("RGB")
prompts = json.load(open(prompts_path, encoding="utf-8"))
sess = new_session("sam", sam_model=model)

# as rembg's SamSession.predict: the photo scaled into a 684 x 1024 frame, encoded once
target_size = 1024
input_size = (684, 1024)
cv_image = np.array(img)
original_size = cv_image.shape[:2]
scale = min(input_size[1] / cv_image.shape[1], input_size[0] / cv_image.shape[0])
transform_matrix = np.array([[scale, 0, 0], [0, scale, 0], [0, 0, 1]])
warped = samlib.warp_affine(cv_image, transform_matrix[:2], (input_size[0], input_size[1]))
emb = sess.encoder.run(None, {sess.encoder.get_inputs()[0].name: warped.astype(np.float32)})[0]
inv = np.linalg.inv(transform_matrix)

for region, p in prompts.items():
    pos, neg, box = p.get("pos", []), p.get("neg", []), p.get("box")
    pts = [list(q) for q in pos] + [list(q) for q in neg]
    lbl = [1] * len(pos) + [0] * len(neg)
    if box:
        pts += [[box[0], box[1]], [box[2], box[3]]]
        lbl += [2, 3]
    coord = np.concatenate([np.array(pts, float), np.array([[0.0, 0.0]])], axis=0)[None, :, :]
    label = np.concatenate([np.array(lbl, float), np.array([-1])], axis=0)[None, :].astype(np.float32)
    coord = samlib.apply_coords(coord, input_size, target_size).astype(np.float32)
    coord = np.concatenate([coord, np.ones((1, coord.shape[1], 1), np.float32)], axis=2)
    coord = np.matmul(coord, transform_matrix.T)[:, :, :2].astype(np.float32)
    masks, scores, _ = sess.decoder.run(None, {
        "image_embeddings": emb,
        "point_coords": coord,
        "point_labels": label,
        "mask_input": np.zeros((1, 1, 256, 256), np.float32),
        "has_mask_input": np.zeros(1, np.float32),
        "orig_im_size": np.array(input_size, np.float32),
    })
    lg = samlib.warp_affine(masks[0, 0].astype(np.float32), inv[:2], (original_size[0], original_size[1]))
    soft = 1.0 / (1.0 + np.exp(-np.clip(lg, -30, 30) * 1.6))
    Image.fromarray((soft * 255).round().astype(np.uint8)).save(f"{prefix}.region-{region}.png")
    print(region, "score", np.round(np.asarray(scores).ravel(), 3), "coverage", round(float((soft > 0.5).mean()), 4), flush=True)
