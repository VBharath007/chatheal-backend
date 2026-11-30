"""Persistent stdin/stdout JSON worker for local NutriScan food & nutrition detection."""

from __future__ import annotations

import base64
import json
import os
import re
import sys
from pathlib import Path

os.environ.setdefault("YOLO_VERBOSE", "False")

NUTRISCAN_ROOT = Path(
    os.environ.get(
        "NUTRISCAN_ROOT",
        str(Path(__file__).resolve().parents[3] / "NutriScan-main"),
    )
)
SRC_DIR = NUTRISCAN_ROOT / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

import cv2  # noqa: E402
import numpy as np  # noqa: E402
from nutriscan.config import DEFAULT_CONF, DEFAULT_IOU, DEFAULT_WEIGHTS  # noqa: E402
from nutriscan.detector import FoodDetector, resolve_weights  # noqa: E402
from nutriscan.nutrition import Nutrients, default_database  # noqa: E402
from nutriscan.overlay import display_name  # noqa: E402


def _parse_grams(serving_desc: str) -> float:
    m = re.search(r"(\d+(?:\.\d+)?)\s*(?:g|gm|gms|grams|ml)\b", serving_desc or "", re.I)
    if m:
        return float(m.group(1))
    return 150.0


def _decode_data_url(image: str) -> np.ndarray | None:
    encoded = image.split(",", 1)[1] if "," in image else image
    raw = base64.b64decode(encoded)
    arr = np.frombuffer(raw, dtype=np.uint8)
    return cv2.imdecode(arr, cv2.IMREAD_COLOR)


def main() -> int:
    weights_path = resolve_weights(NUTRISCAN_ROOT / DEFAULT_WEIGHTS)
    detector = FoodDetector(
        weights_path,
        conf=float(os.environ.get("NUTRISCAN_CONF", 0.15)),
        iou=float(os.environ.get("NUTRISCAN_IOU", DEFAULT_IOU)),
        device=os.environ.get("NUTRISCAN_DEVICE") or "cpu",
    )
    db = default_database()

    print(json.dumps({"ready": True}), flush=True)

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            frame = _decode_data_url(req["image"])
            if frame is None:
                raise ValueError("Unsupported or unreadable image.")

            detections = detector.detect(frame)
            if not detections:
                payload = {
                    "isFood": False,
                    "foodName": "Not food",
                    "portionGrams": 0,
                    "calories": 0,
                    "protein": 0,
                    "carbs": 0,
                    "fat": 0,
                    "fiber": 0,
                    "confidence": 0,
                    "assumptions": ["No recognizable dish detected by NutriScan."],
                }
                print(json.dumps({"id": req_id, "ok": True, "data": payload}), flush=True)
                continue

            totals = Nutrients()
            names: list[str] = []
            seen: set[str] = set()
            total_grams = 0.0
            conf_sum = 0.0
            matched_count = 0

            for det in detections:
                conf_sum += float(det.confidence)
                item = db.lookup(det.label)
                label_clean = display_name(det.label)
                if item is not None:
                    totals += item.nutrients
                    total_grams += _parse_grams(item.serving_desc)
                    matched_count += 1
                    if item.name not in seen:
                        seen.add(item.name)
                        names.append(item.name)
                elif label_clean not in seen:
                    seen.add(label_clean)
                    names.append(label_clean)
                    total_grams += 150.0

            avg_conf = conf_sum / len(detections)
            assumptions = [
                f"Detected locally with NutriScan YOLOv8 ({len(detections)} item(s))."
            ]
            if matched_count < len(detections):
                assumptions.append(
                    "Some detected items had no exact nutrition match in foods.csv; review macros before saving."
                )

            payload = {
                "isFood": True,
                "foodName": ", ".join(names) or "Identified food",
                "portionGrams": round(total_grams, 1),
                "calories": round(totals.calories, 1),
                "protein": round(totals.protein_g, 1),
                "carbs": round(totals.carbs_g, 1),
                "fat": round(totals.fat_g, 1),
                "fiber": round(totals.fiber_g, 1),
                "confidence": round(max(0.0, min(1.0, avg_conf)), 3),
                "assumptions": assumptions,
            }
            print(json.dumps({"id": req_id, "ok": True, "data": payload}), flush=True)
        except Exception as exc:
            print(
                json.dumps({"id": req_id, "ok": False, "error": str(exc)}),
                flush=True,
            )

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
