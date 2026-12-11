"""
Replay a test run's recorded observations (test_runs/<run>/observations.json)
through detection_logger into a throw-away SQLite, and print the rows.
Lets you tune the logging rules without re-running YOLO.

    python replay_logs.py test_runs/<run>/observations.json
"""

import json
import os
import sqlite3
import sys
import tempfile

import detection_logger as dl
# Same as camera.COCO_CLASS_FALLBACK (copied so this tool doesn't load YOLO).
COCO_CLASS_FALLBACK = {"car": "Sedan", "truck": os.getenv("COCO_TRUCK_FALLBACK", "Pickup"), "bus": "Van",
                       "motorcycle": "Motorcycle", "Motorcycle": "Motorcycle", "SUV": "SUV", "Van": "Van",
                       "sedan": "Sedan", "Pickup": "Pickup"}

obs = json.load(open(sys.argv[1]))
db = os.path.join(tempfile.mkdtemp(), "replay.db")
lg = dl.DetectionLogger(source=dl.SOURCE_TEST, shop_id=2, type_map=COCO_CLASS_FALLBACK, db_path=db)
for item in obs:
    if item[0] == "frame":
        lg.submit_frame([tuple(o) for o in item[2]], item[1])
    else:
        lg.note_bay_match(*item[1:])
lg.flush()
lg.wait_idle()
c = sqlite3.connect(db)
c.row_factory = sqlite3.Row
for t, cols in (("bay_logs", "id, timestamp, exit_timestamp, duration_seconds, vehicle_type, bay, status, "
                 "confidence, track_id, source, reservation_id, match_status"),
                ("live_detections", "id, timestamp, vehicle_type, confidence, track_id, result, bay, source")):
    print(f"== {t}")
    for r in c.execute(f"SELECT {cols} FROM {t} ORDER BY id"):
        print(dict(r))
