"""
TEST MODE -- run a recorded video through the EXACT same detection pipeline
as the live CCTV (camera._run_detection_loop), log with source = TEST VIDEO,
and print FPS / per-frame latency.

    python test_video.py ../assets/videos/TestType.mp4
    python test_video.py VIDEO --live-db          # also write walk-ins/bays to Supabase
    python test_video.py VIDEO --camera-dir DIR   # benchmark another camera.py (e.g. the previous commit)

Live CCTV stays the default for the real backend (api.py); this script is
only for testing.

By default the pipeline's own Supabase WRITES (walk-ins, bays, heartbeat)
are intercepted -- reads still hit Supabase -- so a test can never disturb a
running shop (two camera loops writing the same bays). Detection itself is
untouched. The detection logs go to the local SQLite and, unless
--no-log-sync, are synced to Supabase with source = TEST VIDEO.

Reads keys from the environment or backend/.env.pi.
"""

import argparse
import itertools
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))


def load_env_file(path, skip=()):
    if not os.path.exists(path):
        return
    for line in open(path, encoding="utf-8"):
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k, v = k.strip(), v.strip().strip('"').strip("'")
        if k not in skip:
            os.environ.setdefault(k, v)


# ------------------------------------------------------------------
# Supabase write interceptor (reads pass through to the real client)
# ------------------------------------------------------------------

_WRITE_OPS = {"insert", "update", "upsert", "delete"}
_fake_ids = itertools.count(900000000)


class _Resp:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, real, table, ops=()):
        self._real, self._table, self._ops = real, table, list(ops)

    def __getattr__(self, name):
        def call(*a, **k):
            return _Query(self._real, self._table, self._ops + [(name, a, k)])
        return call

    def execute(self):
        first = self._ops[0][0] if self._ops else None
        if first in _WRITE_OPS:
            payload = self._ops[0][1][0] if self._ops[0][1] else {}
            if first == "insert":
                rows = payload if isinstance(payload, list) else [payload]
                out = [dict(r, id=next(_fake_ids)) for r in rows]
                print(f"[TEST] (not written) insert {self._table}: id={[r['id'] for r in out]}")
                return _Resp(out)
            return _Resp([])
        q = self._real.table(self._table)
        for name, a, k in self._ops:
            q = getattr(q, name)(*a, **k)
        return q.execute()


class ReadOnlySupabase:
    def __init__(self, real):
        self._real = real

    def table(self, name):
        return _Query(self._real, name)

    def rpc(self, fn, params=None):
        class _R:
            def execute(self_inner):
                print(f"[TEST] (not called) rpc {fn}({params})")
                return _Resp(None)
        return _R()


# ------------------------------------------------------------------

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("video")
    ap.add_argument("--camera-dir", default=HERE, help="folder holding the camera.py to run")
    ap.add_argument("--out", default=None, help="folder for bay_status.json + results (default: backend/test_runs/<ts>)")
    ap.add_argument("--live-db", action="store_true", help="let the pipeline write walk-ins/bays to Supabase")
    ap.add_argument("--no-log-sync", action="store_true", help="keep test logs in local SQLite only")
    ap.add_argument("--max-frames", type=int, default=0)
    ap.add_argument("--env", default=os.path.join(HERE, ".env.pi"))
    args = ap.parse_args()

    video = os.path.abspath(args.video)
    camera_dir = os.path.abspath(args.camera_dir)
    out = os.path.abspath(args.out or os.path.join(HERE, "test_runs", time.strftime("%Y%m%d-%H%M%S")))
    os.makedirs(out, exist_ok=True)

    load_env_file(args.env, skip=("VIDEO_SOURCE",))
    os.environ["VIDEO_SOURCE"] = video
    os.environ["VIDEO_SOURCE_IS_LIVE"] = "false"
    os.environ["LOOP_VIDEO_FILE"] = "false"
    os.environ.setdefault("DETECTION_LOG_SOURCE", "TEST VIDEO")
    mp = os.environ.get("VEHICLE_MODEL_PATH", "best.pt")
    if not os.path.isabs(mp) and os.path.exists(os.path.join(HERE, mp)):
        os.environ["VEHICLE_MODEL_PATH"] = os.path.join(HERE, mp)

    sys.path.insert(0, camera_dir)
    os.chdir(out)  # camera.py writes bay_status.json to the cwd
    import camera  # noqa: E402

    if not args.live_db:
        camera.supabase = ReadOnlySupabase(camera.supabase)
        print("[TEST] Pipeline Supabase writes are intercepted (reads only). Use --live-db to write.")
    if args.no_log_sync and hasattr(camera, "SUPABASE_KEY"):
        camera.SUPABASE_KEY = "SUPABASE_KEY_HERE"  # logger then stays local-only

    # Record what the loop handed to the logger, so the logging rules can be
    # replayed later without re-running YOLO (replay_logs.py).
    recorded = []
    dmod = getattr(camera, "_dlog_mod", None)
    if dmod is not None:
        _orig_submit = dmod.DetectionLogger.submit_frame

        def _rec_submit(self, observations, video_ms=None):
            recorded.append(["frame", video_ms, [list(o) for o in observations]])
            return _orig_submit(self, observations, video_ms)

        _orig_match = dmod.DetectionLogger.note_bay_match

        def _rec_match(self, *a):
            recorded.append(["match", *a])
            return _orig_match(self, *a)

        dmod.DetectionLogger.submit_frame = _rec_submit
        dmod.DetectionLogger.note_bay_match = _rec_match

    gen = camera._run_detection_loop()
    lat, transitions, last_state, keys_seen = [], [], {}, set()
    t_start = time.perf_counter()
    n = 0
    while True:
        t0 = time.perf_counter()
        try:
            next(gen)
        except StopIteration:
            break
        lat.append(time.perf_counter() - t0)
        n += 1
        try:
            st = json.load(open("bay_status.json", encoding="utf-8"))
            for bay, v in st.items():
                keys_seen.add(tuple(sorted(v.keys())))
                cur = (v.get("occupied"), v.get("car_type"))
                if last_state.get(bay) != cur:
                    transitions.append({"frame": n, "bay": bay, "occupied": cur[0], "car_type": cur[1]})
                    last_state[bay] = cur
        except Exception:
            pass
        if args.max_frames and n >= args.max_frames:
            gen.close()
            break
    total = time.perf_counter() - t_start

    dlog = getattr(camera, "_dlog", None)
    if dlog is not None:
        dlog.wait_idle()
        if not args.no_log_sync:
            print("[TEST] Final log sync:", "OK" if dlog.sync_now() else "pending (will retry on next run)")

    lat_sorted = sorted(lat) or [0]
    result = {
        "camera_dir": camera_dir,
        "video": video,
        "frames": n,
        "seconds": round(total, 2),
        "fps": round(n / total, 2) if total else 0,
        "latency_ms_mean": round(1000 * sum(lat) / max(1, len(lat)), 1),
        "latency_ms_p50": round(1000 * lat_sorted[len(lat_sorted) // 2], 1),
        "latency_ms_p95": round(1000 * lat_sorted[int(len(lat_sorted) * 0.95) - 1], 1),
        "bay_status_keys": [list(k) for k in sorted(keys_seen)],
        "bay_status_transitions": transitions,
    }
    json.dump(result, open(os.path.join(out, "result.json"), "w"), indent=2)
    if recorded:
        json.dump(recorded, open(os.path.join(out, "observations.json"), "w"))
    print("\n=== TEST RESULT ===")
    print(json.dumps({k: v for k, v in result.items() if k != "bay_status_transitions"}, indent=2))
    print("transitions:", json.dumps(transitions))
    print("saved:", os.path.join(out, "result.json"))
    os._exit(0)  # don't wait on background sync/classifier threads


if __name__ == "__main__":
    main()
