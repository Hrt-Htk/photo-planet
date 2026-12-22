# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = ["torch", "transformers>=4.51,<5", "pillow", "numpy", "sentencepiece", "protobuf"]
#
# [[tool.uv.index]]
# name = "pytorch-cpu"
# url = "https://download.pytorch.org/whl/cpu"
# explicit = true
#
# [tool.uv.sources]
# torch = { index = "pytorch-cpu" }
# ///
"""Flag likely junk photos for the review page.

    uv run server/scripts/prefilter.py --data-dir <DATA_DIR> [--limit N] [--threads N]

Looks at the thumbnails of game-eligible photos with a local SigLIP 2 model
(zero-shot, on the CPU; only the model is downloaded, nothing is sent) and a
sharpness measure. Reads the database read-only and writes only
DATA_DIR/prefilter.json. Re-running continues where it stopped; flags are
recomputed from the stored measures, so changing a threshold costs nothing.
"""
import argparse
import json
import os
import sqlite3
import sys
import time
from collections import Counter
from pathlib import Path

os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")

import numpy as np
from PIL import Image

MODEL = "google/siglip2-base-patch16-224"
# Each label's best-matching caption competes with the other labels' best.
PROMPTS = {
    "photo": [
        "a family photo of people",
        "a photo of a child",
        "a group of people at a party",
        "a landscape photo",
        "a photo of a building or a street",
        "a photo of an animal",
        "a photo of food on a table",
        "a photo of a room",
        "a photo of an object or a vehicle",
        "an old family photograph",
        "a black and white photograph",
        "a close-up photo of a drink or an object",
    ],
    "document": [
        "a scanned document full of text",
        "a photo of a receipt",
        "a photo of an invoice or an administrative form",
        "a photo of a page of printed or handwritten text",
    ],
    "screenshot": [
        "a screenshot of a mobile phone app",
        "a screenshot of a computer screen",
        "a screenshot of chat messages or a website",
    ],
    "graphic": [
        "an internet meme with a text caption",
        "a greeting card graphic with text",
        "a digital drawing, logo or clip art",
    ],
    "accidental": [
        "a completely black picture",
        "a completely white picture",
        "a finger covering the camera lens",
    ],
}
MIN_PROB = 0.6  # flag a junk label only when it clearly beats "photo"
BLUR_BELOW = 60.0  # variance of the Laplacian in the sharpest part of the thumbnail
BATCH = 8


def sharpness(image: Image.Image) -> float:
    """Of the sharpest of 16 tiles, so a sharp subject on a soft background passes."""
    g = np.asarray(image.convert("L"), dtype=np.float32)
    lap = g[:-2, 1:-1] + g[2:, 1:-1] + g[1:-1, :-2] + g[1:-1, 2:] - 4 * g[1:-1, 1:-1]
    return float(max(tile.var() for band in np.array_split(lap, 4) for tile in np.array_split(band, 4, axis=1)))


def flag(item_id: str, measure: dict) -> dict | None:
    label, prob = max(measure["probs"].items(), key=lambda kv: kv[1])
    if label != "photo" and prob >= MIN_PROB:
        return {"id": item_id, "reason": label, "score": round(prob, 3)}
    if measure["sharpness"] < BLUR_BELOW:
        return {"id": item_id, "reason": "blurry", "score": round(1 - measure["sharpness"] / BLUR_BELOW, 3)}
    return None


def load_classifier(threads: int):
    """Returns a function: images → one {label: probability} per image."""
    import torch
    from transformers import AutoModel, AutoProcessor

    torch.set_num_threads(threads)
    processor = AutoProcessor.from_pretrained(MODEL, use_fast=False)
    model = AutoModel.from_pretrained(MODEL).eval()
    captions = [c for group in PROMPTS.values() for c in group]
    with torch.inference_mode():
        text = model.get_text_features(**processor(text=captions, padding="max_length", max_length=64, return_tensors="pt"))
        text = text / text.norm(dim=-1, keepdim=True)

    def classify(images):
        with torch.inference_mode():
            emb = model.get_image_features(**processor(images=images, return_tensors="pt"))
            emb = emb / emb.norm(dim=-1, keepdim=True)
            logits = emb @ text.T * model.logit_scale.exp() + model.logit_bias
            best = [part.max(dim=1).values for part in logits.split([len(g) for g in PROMPTS.values()], dim=1)]
            probs = torch.stack(best, dim=1).softmax(dim=1)
        return [{label: round(p, 4) for label, p in zip(PROMPTS, row)} for row in probs.tolist()]

    return classify


def save(out: Path, items: dict) -> list[dict]:
    flagged = [f for item_id, m in items.items() if (f := flag(item_id, m))]
    tmp = out.with_name(f"{out.name}.part.{os.getpid()}")
    tmp.write_text(json.dumps({"model": MODEL, "prompts": PROMPTS, "flagged": flagged, "items": items}))
    tmp.replace(out)
    return flagged


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--data-dir", default=os.environ.get("DATA_DIR"), help="default: $DATA_DIR")
    parser.add_argument("--limit", type=int, help="scan at most N new photos")
    parser.add_argument("--threads", type=int, default=os.cpu_count())
    args = parser.parse_args()
    if not args.data_dir:
        parser.error("--data-dir or DATA_DIR is required")
    data = Path(args.data_dir).resolve()
    out = data / "prefilter.json"

    state = json.loads(out.read_text()) if out.exists() else {}
    # Measures from another model or other captions can't be compared: scan again.
    items = state["items"] if state.get("model") == MODEL and state.get("prompts") == PROMPTS else {}

    db = sqlite3.connect(f"{(data / 'photo-planet.db').as_uri()}?mode=ro", uri=True, timeout=10)
    rows = db.execute(
        "SELECT id, thumb_path FROM media WHERE kind = 'photo' AND status = 'ready'"
        " AND thumb_path IS NOT NULL AND game_eligible = 1 ORDER BY id"  # ids are hashes: a random sample
    ).fetchall()
    db.close()
    pending = [r for r in rows if r[0] not in items]
    todo = pending[: args.limit]

    failed = 0
    per_item = None
    load_seconds = 0.0
    if todo:
        start = time.monotonic()
        classify = load_classifier(args.threads)
        load_seconds = time.monotonic() - start
        start = time.monotonic()
        for n, i in enumerate(range(0, len(todo), BATCH)):
            ids, images = [], []
            for item_id, thumb in todo[i : i + BATCH]:
                try:
                    images.append(Image.open(data / thumb).convert("RGB"))
                    ids.append(item_id)
                except OSError as err:
                    failed += 1
                    print(f"[fail] id={item_id} {type(err).__name__}", file=sys.stderr)
            if not images:
                continue
            for item_id, image, probs in zip(ids, images, classify(images)):
                items[item_id] = {"sharpness": round(sharpness(image), 1), "probs": probs}
            if n % 10 == 9:
                save(out, items)
                print(f"{i + len(ids)}/{len(todo)}", file=sys.stderr)
        per_item = (time.monotonic() - start) / len(todo)

    flagged = save(out, items)
    summary = {
        "scannedNow": len(todo) - failed,
        "failed": failed,
        "scannedTotal": len(items),
        "remaining": len(pending) - len(todo) + failed,
        "flagged": dict(Counter(f["reason"] for f in flagged)),
        "modelLoadSeconds": round(load_seconds, 1),
    }
    if per_item:
        summary["secondsPerItem"] = round(per_item, 3)
        summary["fullRunMinutes"] = round(per_item * len(set(items) | {r[0] for r in rows}) / 60, 1)
    print(json.dumps(summary))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
