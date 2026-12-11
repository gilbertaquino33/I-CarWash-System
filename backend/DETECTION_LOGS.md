# Vehicle detection logs — deployment notes for the Raspberry Pi

Read this whole file before touching anything. It is written for whoever
deploys this to the Pi (`~/carwash-backend`).

## 1. What this adds (and what it must NOT change)

An **add-on** that records every vehicle the CCTV detects, so the admin app
has a "Detection Logs" screen (entry time, exit time, Reserved / Walk-in).

**Unchanged (do not edit):** detection logic, YOLO model, vehicle classes,
`VEHICLE_CONFIDENCE`, bay ROI / `BAY_OVERLAP_THRESHOLD`, bay status logic,
`bay_status.json` format, every existing API endpoint, and the walk-in flow
(`save_vehicle`, `finalize_vehicle`, `bays.cv_occupied`) that the staff app's
New Walk-in screen and service timer depend on.

## 2. Files in `incoming/`

| File | What to do |
|---|---|
| `detection_logger.py` | **New.** Copy as is. Tracker + logging rules + local SQLite + Supabase sync. |
| `camera_hooks.patch` | **Do NOT replace the Pi's camera.py.** The Pi's camera.py has its own uncommitted performance changes (e.g. `yolo_worker.py`). Add the hooks below to the Pi's CURRENT camera.py by hand. The patch (diff against the repo's camera.py, ~78 added lines, 0 removed) is the reference. |
| `api_endpoints.patch` | **Do NOT replace api.py.** Add the two imports changes + the `/logs/bay`, `/logs/live` endpoints to the Pi's current api.py. |
| `test_video.py` | **New.** Test mode. It calls `camera._run_detection_loop()`; if the Pi's camera.py renamed/restructured that, report it instead of editing camera.py to fit. |
| `replay_logs.py` | **New.** Dev tool: replay recorded observations through the logger. |
| `DETECTION_LOGS.md` | This file. |

The Supabase tables are created separately (`supabase/sql/2026-12_detection_logs.sql`,
run by the admin in the Supabase SQL editor — not on the Pi).

No new pip packages (stdlib `sqlite3` + the existing `supabase`). No new
required `.env` values.

### The camera.py hooks (what each one must do)

All hooks are ADDITIONS. Do not change any existing line. Every call goes
through `_dlog_call(...)`, which swallows errors.

1. **Module block** (put it right before `def _run_detection_loop`): the
   whole "DETECTION LOGS (add-on)" block from the patch — `import
   detection_logger as _dlog_mod` (try/except), `_dlog_start()` and
   `_dlog_call()`. It needs `VIDEO_SOURCE_IS_LIVE`, `SHOP_ID`,
   `COCO_CLASS_FALLBACK`, `SUPABASE_URL`, `SUPABASE_KEY` to exist in camera.py.
2. **Start:** `_dlog_start()` once the capture is open (right after
   `camera_initialized = True`).
3. **Per frame, before the per-vehicle loop:** `_log_obs = []`
4. **Per vehicle, AFTER the bay match is decided (`matched_bay`, None when
   outside every bay / below `BAY_OVERLAP_THRESHOLD`) and BEFORE the
   `if matched_bay is None: continue`:**
   `_log_obs.append((vx1, vy1, vx2, vy2, vehicle_class, vehicle_conf, matched_bay))`
   — pixel box after clamp, the YOLO class name, its confidence. Only the
   vehicles that already passed the existing confidence filter.
5. **Once per frame, after the per-vehicle loop, only on frames where YOLO
   actually ran (not on reused/cached results):**
   `_dlog_call("submit_frame", _log_obs, None if VIDEO_SOURCE_IS_LIVE else cap.get(cv2.CAP_PROP_POS_MSEC))`
   If the Pi runs YOLO in `yolo_worker.py`, hook where the loop receives a
   FRESH result (once per fresh result), never inside the worker process.
6. **Reserved vs walk-in:** in the "VEHICLE CONFIRMED" branch, right after the
   QR/`attach_to_existing_reservation` step and before the walk-in branch:
   `_log_match = "Walk-in" if reservation_id is None else "Reserved"`;
   then right after `bay["reservation_id"] = reservation_id`:
   `_dlog_call("note_bay_match", matched_bay, reservation_id, _log_match, specific_type)`
7. **Cleanup:** first line of the loop's `finally:` → `_dlog_call("flush")`

Never add keys to `bay_state` (that would change bay_status.json).

## 3. How it works

* The detection loop only does `queue.put_nowait(...)` — measured **2.4 µs
  per frame**. Tracking, timing and SQLite writes run on the
  `detection-logger` thread; Supabase upload runs on `detection-log-sync`.
* Logging errors are caught and printed once; they can never stop detection.
* **Tracker:** own IoU tracker over the boxes camera.py already kept (after
  the confidence filter). It assigns `track_id`s; it does not alter detection.

### bay_logs — ONE row per vehicle visit (no duplicates)
* Row created (status `ENTRY`) once a vehicle has stayed in a bay ROI for
  `BAY_LOG_ENTRY_SECONDS` (default 8). Uses camera.py's own `matched_bay`
  (same 0.65 overlap rule) → cars passing outside the bays never get a bay log.
* When the bay has been empty for `BAY_LOG_EXIT_SECONDS` (default 5, same as
  `EXIT_CONFIRM_SECONDS`) the **same row** gets `exit_timestamp`,
  `duration_seconds`, status `EXIT`. No second row.
* `reservation_id` + `match_status` (`Reserved` / `Walk-in`) come from
  camera.py's existing decision (QR hold → Reserved, else Walk-in; for a
  walk-in `reservation_id` is the walk-in's `reservation` row that the New
  Walk-in screen shows). `vehicle_type` is updated to camera.py's final
  classified type so it matches the app.
* `transaction_id`: every 30 s the sync thread checks (read-only) whether
  staff processed the car (service picked / Washing / Completed) and links
  `walkin_transactions.id` (walk-in) or the reservation id (reserved).
* After a crash/power loss, visits left open are closed on the next start
  using their last-seen time.
* "Bay empty" / "track lost" always needs 3 consecutive processed frames
  without the vehicle (`DETECTION_LOG_MIN_MISSED_FRAMES`), not only elapsed
  time. A slow frame (YOLO warm-up, the loop blocked while saving a walk-in)
  is NOT treated as the car leaving — otherwise the 8 s dwell restarts and the
  walk-in link is lost (bug found with Test2.mp4, fixed 2026-12-11).

### live_detections — ONE row per tracked vehicle
* `Entered Bay` (written at ENTRY) or `Passed By` (written when the track is
  lost: missed in 3 consecutive processed frames AND for 2 s). Flickers < 3 detections and "shadow" boxes (open door,
  double box on the same car) are not counted as vehicles.

### Labels (English, exact)
`ENTRY`/`EXIT`, `Entered Bay`/`Passed By`, `Reserved`/`Walk-in`,
`LIVE`/`TEST VIDEO`. Timestamps are Asia/Manila (`+08:00`).

### Storage / sync
* Local: `~/carwash-backend/detection_logs.db` (SQLite, WAL, indexed on
  `timestamp`). **Nothing is ever deleted.** Back it up like any data file.
* Supabase: batched upsert every 5 s on `local_uid` (a retry can't
  duplicate). No internet → rows wait locally and go up later. Uses the
  existing `SUPABASE_URL` / `SUPABASE_KEY`.
* `source` = `LIVE` when `VIDEO_SOURCE` is the RTSP camera, `TEST VIDEO`
  for a video file.

## 4. Optional .env knobs (defaults are fine)
```
BAY_LOG_ENTRY_SECONDS=8
BAY_LOG_EXIT_SECONDS=5
DETECTION_LOG_DB=/home/<user>/carwash-backend/detection_logs.db
DETECTION_LOG_SYNC_SECONDS=5
DETECTION_LOG_MIN_MISSED_FRAMES=3
DETECTION_LOG_CLOCK=video   # video files only: "wall" = real time (demo)
```

## 5. API (read local SQLite; work without internet)
```
GET /logs/bay?date_from=2026-12-01&date_to=2026-12-11&vehicle_type=SUV&bay=Bay 1&status=EXIT&source=LIVE&match_status=Walk-in
GET /logs/live?result=Passed By            # no dates → last 7 days
add &format=csv to download CSV; dates: YYYY-MM-DD or ISO datetime
```

## 6. Deploy steps (Pi)
1. Supabase SQL must already be applied (the admin does this). Check: the
   service log must NOT keep printing `Could not find the table 'public.bay_logs'`.
2. Back up the current `camera.py`, `api.py` (and `yolo_worker.py`) to
   `backup-<date>/`.
3. Copy `detection_logger.py`, `test_video.py`, `replay_logs.py` into
   `~/carwash-backend/`.
4. Add the camera.py hooks (Section 2) and the api.py endpoints by hand.
   Then `diff backup-<date>/camera.py camera.py` and the same for api.py:
   camera.py must show ONLY added lines; api.py only the added endpoints plus
   the import lines (`FastAPI, Query`, `Optional`, `Response`). If a hook
   can't be placed without changing existing code, STOP and report.
5. `.venv/bin/python -m py_compile camera.py api.py detection_logger.py`
6. Restart the existing auto-start (systemd / cron / rc.local — find which).
   Do not start a second uvicorn by hand.
7. Verify:
   * service log shows `[LOGS] Detection logs ON -> ... (source=LIVE, entry after 8s, exit after 5s)`
   * `curl -s localhost:8001/status` → `camera_running: true`
   * `curl -s localhost:8001/logs/bay` and `/logs/live` → JSON with `count`
   * a car parked ≥ 8 s → `[LOGS] ENTRY Bay N <type> ...`, then
     `[LOGS] Bay N: linked to reservation <id> (Walk-in, <type>)`
     (or the link already shown on the ENTRY line if camera.py confirmed first);
     after it leaves → `[LOGS] EXIT Bay N after <s>s`
   * the New Walk-in screen still shows the walk-in and its timer still stops
     when the car leaves (unchanged flow)
   * detection speed unchanged: compare FPS / `[YOLO]` lines per minute
     (or whatever speed log the Pi's camera.py prints) before vs after
8. Rollback: restore the backed-up files, restart.

## 7. Test mode on the Pi (only when the shop is CLOSED or the service is stopped)
```
.venv/bin/python test_video.py /path/to/video.mp4
```
* Same `_run_detection_loop()` as live. By default the pipeline's own
  Supabase **writes** (walk-ins, bays, heartbeat) are intercepted so a test
  can't disturb a running shop; reads still happen. `--live-db` writes for
  real. Logs are saved with `source = TEST VIDEO` and synced
  (`--no-log-sync` keeps them local).
* Prints FPS / latency and the bay_status.json transitions; saves
  `test_runs/<time>/result.json` + `observations.json`.
* Note: the Pi model (`best_ncnn_model`, imgsz 320) detects nothing in the
  repo's sample videos (`assets/videos/*.mp4`); use real CCTV recordings.

## 7b. Live simulation on the PC (backend/run-cv-demo.ps1)
`powershell -ExecutionPolicy Bypass -File .\backend\run-cv-demo.ps1` (default
video Test2.mp4) runs the full backend on a looping video: walk-ins appear in
the staff app, logs appear in Detection Logs (Source: Test video) 8 real
seconds after a car is seen (`DETECTION_LOG_CLOCK=wall`), `/demo/leave?bay=Bay 1`
makes the car "leave" (EXIT after 5 s). Ctrl+C deletes the demo walk-ins.
It writes to the live Supabase (bays, heartbeat) — don't run it while the Pi
is serving an open shop.

## 8. Verified on the PC (2026-12-11, TestType.mp4, yolov8m 640, CPU)
* bay_status.json: identical keys and identical transitions vs. the previous
  commit (both bays occupied at frame 12, both `SUV`, nothing else).
* Speed (944 frames, same video/settings; laptop CPU, noisy):
  previous commit 1.78 fps / p50 497 ms; new 1.61–1.67 fps / p50 465–515 ms.
  Measured hook cost: 2.4 µs per frame (0.0005 % of a frame) — the run-to-run
  spread is CPU noise, not the logger.
* bay_logs: 2 rows (one per car), ENTRY → EXIT on the same row, 31 s, linked
  to the walk-in record (`match_status` Walk-in), type SUV = camera.py's type.
* live_detections: 2 × Entered Bay (one per car) + 2 × Passed By (a real car
  half-visible at the frame edge, outside the bays). Open car doors and boxes
  wrapped around a parked car are not counted.
* Supabase sync verified (rows arrived, upsert on local_uid).
