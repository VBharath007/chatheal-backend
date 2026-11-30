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
from nutriscan.config import DEFAULT_IOU, DEFAULT_WEIGHTS  # type: ignore[import-not-found] # noqa: E402
from nutriscan.detector import FoodDetector, resolve_weights  # type: ignore[import-not-found] # noqa: E402
from nutriscan.nutrition import Nutrients, default_database  # type: ignore[import-not-found] # noqa: E402
from nutriscan.overlay import display_name  # type: ignore[import-not-found] # noqa: E402

COCO_FOOD_FALLBACK = {
    "banana": ("Banana", 118.0, 105.0, 1.3, 27.0, 0.4, 3.1),
    "apple": ("Apple", 182.0, 95.0, 0.5, 25.0, 0.3, 4.4),
    "orange": ("Orange", 131.0, 62.0, 1.2, 15.4, 0.2, 3.1),
    "broccoli": ("Broccoli", 150.0, 51.0, 4.2, 10.0, 0.6, 3.9),
    "carrot": ("Carrot", 100.0, 41.0, 0.9, 9.6, 0.2, 2.8),
    "sandwich": ("Sandwich", 180.0, 350.0, 14.0, 42.0, 13.0, 3.0),
    "pizza": ("Pizza", 200.0, 520.0, 22.0, 58.0, 22.0, 3.2),
    "donut": ("Donut", 70.0, 260.0, 3.5, 31.0, 14.0, 1.0),
    "cake": ("Cake", 120.0, 380.0, 5.0, 52.0, 17.0, 1.2),
    "hot dog": ("Hot Dog", 110.0, 290.0, 11.0, 24.0, 17.0, 1.0),
    "bowl": ("Meal Bowl", 280.0, 320.0, 12.0, 44.0, 9.0, 5.5),
    "cup": ("Drink / Juice", 250.0, 75.0, 1.5, 16.0, 0.4, 2.0),
    "wine glass": ("Drink / Juice", 220.0, 70.0, 1.0, 15.0, 0.3, 1.5),
    "bottle": ("Beverage", 250.0, 80.0, 1.0, 18.0, 0.2, 1.0),
}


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
    iou = float(os.environ.get("NUTRISCAN_IOU", DEFAULT_IOU))
    device = os.environ.get("NUTRISCAN_DEVICE") or "cpu"

    detector = FoodDetector(
        weights_path,
        conf=float(os.environ.get("NUTRISCAN_CONF", 0.20)),
        iou=iou,
        device=device,
    )
    soft_detector = FoodDetector(
        weights_path,
        conf=0.04,
        iou=iou,
        device=device,
    )
    coco_weights = NUTRISCAN_ROOT / "models" / "yolov8n.pt"
    coco_detector = (
        FoodDetector(coco_weights, conf=0.20, iou=iou, device=device)
        if coco_weights.is_file()
        else None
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
            if req.get("action") == "lookup":
                query = str(req.get("query") or "").strip()
                parts = [p.strip() for p in re.split(r"[,+&]+|\band\b", query, flags=re.I) if p.strip()]
                totals = Nutrients()
                names: list[str] = []
                seen: set[str] = set()
                grams = 0.0
                for part in parts:
                    item = db.lookup(part)
                    if item is not None:
                        totals += item.nutrients
                        grams += _parse_grams(item.serving_desc)
                        if item.name not in seen:
                            seen.add(item.name)
                            names.append(item.name)
                payload = {
                    "isFood": bool(names),
                    "foodName": ", ".join(names) or query,
                    "portionGrams": round(grams, 1),
                    "calories": round(totals.calories, 1),
                    "protein": round(totals.protein_g, 1),
                    "carbs": round(totals.carbs_g, 1),
                    "fat": round(totals.fat_g, 1),
                    "fiber": round(totals.fiber_g, 1),
                    "confidence": 1.0 if names else 0.0,
                    "assumptions": ["Matched from NutriScan South & North Indian nutrition database."],
                }
                print(json.dumps({"id": req_id, "ok": True, "data": payload}), flush=True)
                continue

            frame = _decode_data_url(req["image"])
            if frame is None:
                raise ValueError("Unsupported or unreadable image.")

            detections = detector.detect(frame)
            used_soft = False
            if not detections and coco_detector is not None:
                coco_dets = [
                    d for d in coco_detector.detect(frame)
                    if d.label.lower() in COCO_FOOD_FALLBACK
                ]
                if coco_dets:
                    top = sorted(coco_dets, key=lambda d: d.confidence, reverse=True)[:2]
                    names = []
                    seen = set()
                    grams = cal = pro = carb = fat = fib = conf_sum = 0.0
                    for det in top:
                        conf_sum += float(det.confidence)
                        lbl = det.label.lower()
                        lookup_key = det.label
                        if lbl in ("cup", "wine glass", "bottle"):
                            x1, y1, x2, y2 = [int(v) for v in det.box]
                            crop = frame[max(0, y1):max(1, y2), max(0, x1):max(1, x2)]
                            if crop.size > 0:
                                b, g, r = crop.mean(axis=(0, 1))
                                if g > r + 4 and g > b + 4:
                                    lookup_key = "white pumpkin juice"
                        item = db.lookup(lookup_key)
                        if item is not None:
                            g = _parse_grams(item.serving_desc)
                            c, p, cb, f, fb = (
                                item.nutrients.calories,
                                item.nutrients.protein_g,
                                item.nutrients.carbs_g,
                                item.nutrients.fat_g,
                                item.nutrients.fiber_g,
                            )
                            nm = item.name
                        else:
                            nm, g, c, p, cb, f, fb = COCO_FOOD_FALLBACK[det.label.lower()]
                        grams += g
                        cal += c
                        pro += p
                        carb += cb
                        fat += f
                        fib += fb
                        if nm not in seen:
                            seen.add(nm)
                            names.append(nm)
                    payload = {
                        "isFood": True,
                        "foodName": ", ".join(names),
                        "portionGrams": round(grams, 1),
                        "calories": round(cal, 1),
                        "protein": round(pro, 1),
                        "carbs": round(carb, 1),
                        "fat": round(fat, 1),
                        "fiber": round(fib, 1),
                        "confidence": round(max(0.0, min(1.0, conf_sum / len(top))), 3),
                        "assumptions": [
                            "Detected via NutriScan COCO fallback. Please review food name and macros before saving."
                        ],
                    }
                    print(json.dumps({"id": req_id, "ok": True, "data": payload}), flush=True)
                    continue

            if not detections:
                soft_dets = soft_detector.detect(frame)
                if soft_dets:
                    detections = sorted(soft_dets, key=lambda d: d.confidence, reverse=True)[:2]
                    used_soft = True

            if detections:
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
                    f"Detected locally with NutriScan YOLOv8 ({len(detections)} item(s))"
                    + (" using low-confidence fallback." if used_soft else ".")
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
                continue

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
        except Exception as exc:
            print(
                json.dumps({"id": req_id, "ok": False, "error": str(exc)}),
                flush=True,
            )

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
