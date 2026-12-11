"""
Vehicle detection logs -- an ADD-ON to camera.py. It only READS what the
detection loop already computed; it never changes detection, classes,
thresholds, bay status logic or bay_status.json.

Two tables (local SQLite first, then synced to Supabase in batches):

  bay_logs         ONE row per vehicle visit to a bay.
                   Created once the vehicle has stayed inside the bay ROI for
                   BAY_LOG_ENTRY_SECONDS (default 8). The SAME row gets its
                   exit_timestamp when the bay is vacant again -- never a 2nd
                   row. status: ENTRY (still inside) / EXIT (left).
  live_detections  ONE row per tracked vehicle (track_id), not per frame.
                   result: Entered Bay / Passed By.

Design:
  * camera.py calls submit_frame()/note_bay_match()/flush() -- each is a
    non-blocking queue.put_nowait(); tracking, dwell timing and all SQLite
    writes happen on the "detection-logger" thread.
  * A second "detection-log-sync" thread pushes unsynced rows to Supabase
    every SYNC_EVERY_SECONDS (upsert on local_uid -> a retry can never make a
    duplicate). No internet -> rows wait in SQLite.
  * NOTHING is ever deleted, locally or remotely.
"""

import csv
import io
import os
import queue
import sqlite3
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone

MANILA = timezone(timedelta(hours=8), "Asia/Manila")

HERE = os.path.dirname(os.path.abspath(__file__))

LOG_DB_PATH = os.getenv("DETECTION_LOG_DB", os.path.join(HERE, "detection_logs.db"))
BAY_LOG_ENTRY_SECONDS = float(os.getenv("BAY_LOG_ENTRY_SECONDS", "8"))
BAY_LOG_EXIT_SECONDS = float(os.getenv("BAY_LOG_EXIT_SECONDS", "5"))  # = camera.EXIT_CONFIRM_SECONDS
# Bay briefly empty (occlusion / missed detection) shorter than this does not
# restart the 8 s entry dwell.
BAY_LOG_GAP_TOLERANCE_SECONDS = float(os.getenv("BAY_LOG_GAP_TOLERANCE_SECONDS", "2"))
TRACK_LOST_SECONDS = float(os.getenv("TRACK_LOST_SECONDS", "2"))
# "Gone" needs this many CONSECUTIVE processed frames without the vehicle,
# on top of the time limits above. A slow frame (YOLO warm-up, the loop
# blocked while saving a walk-in) is a gap in time, not evidence the car left.
MIN_MISSED_FRAMES = int(os.getenv("DETECTION_LOG_MIN_MISSED_FRAMES", "3"))
TRACK_MIN_HITS = int(os.getenv("TRACK_MIN_HITS", "3"))  # ignore 1-2 frame flickers
TRACK_IOU_MATCH = 0.2
# Clock for the dwell/exit timers on a VIDEO FILE: "video" (default) = the
# video's own time, so 8 s means 8 s of footage however fast it's processed;
# "wall" = real time, for a live demo/simulation that should behave exactly
# like the CCTV (run-cv-demo.ps1 sets it). Live CCTV always uses real time.
LOG_CLOCK = os.getenv("DETECTION_LOG_CLOCK", "video").strip().lower()
SYNC_EVERY_SECONDS = float(os.getenv("DETECTION_LOG_SYNC_SECONDS", "5"))
TXN_BACKFILL_EVERY_SECONDS = 30
SYNC_BATCH = 200
DEFAULT_LIVE_DAYS = 7

SOURCE_LIVE = "LIVE"
SOURCE_TEST = "TEST VIDEO"
STATUS_ENTRY = "ENTRY"
STATUS_EXIT = "EXIT"
RESULT_ENTERED = "Entered Bay"
RESULT_PASSED = "Passed By"
MATCH_RESERVED = "Reserved"
MATCH_WALKIN = "Walk-in"

BAY_LOGS = "bay_logs"
LIVE_DETECTIONS = "live_detections"


def _iso(epoch):
    return datetime.fromtimestamp(epoch, MANILA).isoformat(timespec="seconds")


def _now_iso():
    return datetime.now(MANILA).isoformat(timespec="seconds")


# ============================================================
# SQLITE
# ============================================================

SCHEMA = """
CREATE TABLE IF NOT EXISTS bay_logs (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    local_uid        TEXT NOT NULL UNIQUE,
    timestamp        TEXT NOT NULL,          -- entry time, Asia/Manila ISO
    exit_timestamp   TEXT,
    duration_seconds INTEGER,
    vehicle_type     TEXT NOT NULL,
    bay              TEXT NOT NULL,
    status           TEXT NOT NULL,          -- ENTRY / EXIT
    confidence       REAL,
    track_id         INTEGER,
    source           TEXT NOT NULL,          -- LIVE / TEST VIDEO
    reservation_id   INTEGER,
    match_status     TEXT NOT NULL DEFAULT 'Walk-in',  -- Reserved / Walk-in
    transaction_id   INTEGER,
    shop_id          INTEGER,
    updated_at       TEXT NOT NULL,
    last_seen        TEXT,                   -- local only: crash recovery
    version          INTEGER NOT NULL DEFAULT 1,
    synced_version   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS bay_logs_timestamp_idx ON bay_logs (timestamp);
CREATE INDEX IF NOT EXISTS bay_logs_unsynced_idx ON bay_logs (synced_version, version);

CREATE TABLE IF NOT EXISTS live_detections (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    local_uid        TEXT NOT NULL UNIQUE,
    timestamp        TEXT NOT NULL,          -- first seen, Asia/Manila ISO
    vehicle_type     TEXT NOT NULL,
    confidence       REAL,
    track_id         INTEGER,
    result           TEXT NOT NULL,          -- Entered Bay / Passed By
    bay              TEXT,
    source           TEXT NOT NULL,
    shop_id          INTEGER,
    version          INTEGER NOT NULL DEFAULT 1,
    synced_version   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS live_detections_timestamp_idx ON live_detections (timestamp);
CREATE INDEX IF NOT EXISTS live_detections_unsynced_idx ON live_detections (synced_version, version);
"""


def _connect(path=None):
    conn = sqlite3.connect(path or LOG_DB_PATH, timeout=10, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=10000")
    conn.execute("PRAGMA synchronous=NORMAL")
    return conn


def init_db(path=None):
    conn = _connect(path)
    conn.executescript(SCHEMA)
    conn.commit()
    return conn


# ============================================================
# TRACKER (read-only over camera.py's vehicle list)
# ============================================================

def _iou(a, b):
    ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
    ix2, iy2 = min(a[2], b[2]), min(a[3], b[3])
    inter = max(0, ix2 - ix1) * max(0, iy2 - iy1)
    if inter <= 0:
        return 0.0
    ua = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / ua if ua > 0 else 0.0


def _contained(small, big):
    # share of `small` that lies inside `big`
    ix1, iy1 = max(small[0], big[0]), max(small[1], big[1])
    ix2, iy2 = min(small[2], big[2]), min(small[3], big[3])
    inter = max(0, ix2 - ix1) * max(0, iy2 - iy1)
    area = max(1, (small[2] - small[0]) * (small[3] - small[1]))
    return inter / area


def _center_close(a, b):
    acx, acy = (a[0] + a[2]) / 2, (a[1] + a[3]) / 2
    bcx, bcy = (b[0] + b[2]) / 2, (b[1] + b[3]) / 2
    size = max(a[2] - a[0], a[3] - a[1], b[2] - b[0], b[3] - b[1], 1)
    return ((acx - bcx) ** 2 + (acy - bcy) ** 2) ** 0.5 < 0.5 * size


class _Track:
    __slots__ = ("tid", "box", "first", "last", "hits", "classes", "confs",
                 "bays", "entered_bay", "logged", "shadow", "live_uid", "misses")

    def __init__(self, tid, box, t):
        self.tid = tid
        self.box = box
        self.first = t
        self.last = t
        self.hits = 0
        self.classes = {}
        self.confs = []
        self.bays = set()
        self.entered_bay = None
        self.logged = False
        self.shadow = 0      # frames where this box was part of another vehicle
        self.misses = 0      # consecutive processed frames without this track
        self.live_uid = None


# ============================================================
# LOGGER
# ============================================================

class DetectionLogger:

    def __init__(self, *, source, shop_id, type_map=None,
                 supabase_url=None, supabase_key=None, db_path=None):
        self.source = source
        self.shop_id = shop_id
        self.type_map = type_map or {}
        self.db_path = db_path or LOG_DB_PATH
        self._q = queue.Queue(maxsize=5000)
        self.dropped = 0
        self._idle = threading.Event()
        self._idle.set()

        self._conn = init_db(self.db_path)
        self._close_orphans()
        row = self._conn.execute(
            "SELECT MAX(m) FROM (SELECT MAX(track_id) m FROM bay_logs "
            "UNION ALL SELECT MAX(track_id) FROM live_detections)"
        ).fetchone()
        self._next_tid = (row[0] or 0) + 1

        self._tracks = {}
        self._bays = {}          # bay -> dwell/visit state
        self._pending_match = {}  # bay -> (clock, reservation_id, match, vtype)
        self._clock_offset = 0.0
        self._last_raw_clock = None
        self._clock = None
        self._base_clock = None
        self._base_wall = None

        self._thread = threading.Thread(target=self._run, name="detection-logger", daemon=True)
        self._thread.start()

        self._sync = None
        if supabase_url and supabase_key and not supabase_key.endswith("_HERE"):
            self._sync = _SyncWorker(self.db_path, supabase_url, supabase_key)
            self._sync.start()
        else:
            print("[LOGS] Supabase credentials missing -- logs stay in local SQLite only.")

        print(f"[LOGS] Detection logs ON -> {self.db_path} (source={source}, "
              f"entry after {BAY_LOG_ENTRY_SECONDS:g}s, exit after {BAY_LOG_EXIT_SECONDS:g}s)")

    # ---------------- public, called from the detection loop -------------

    def _put(self, item):
        try:
            self._idle.clear()
            self._q.put_nowait(item)
        except queue.Full:
            self.dropped += 1

    def submit_frame(self, observations, video_ms=None):
        # observations: list of (x1, y1, x2, y2, class, conf, bay_or_None)
        raw = time.time() if video_ms is None or LOG_CLOCK == "wall" else video_ms / 1000.0
        self._put(("frame", raw, observations))

    def note_bay_match(self, bay, reservation_id, match_status, vehicle_type):
        self._put(("match", bay, reservation_id, match_status, vehicle_type))

    def flush(self):
        # Detection loop ended: finish every open track / visit.
        self._put(("flush",))

    def wait_idle(self, timeout=30):
        end = time.time() + timeout
        while time.time() < end:
            if self._q.empty() and self._idle.is_set():
                return True
            time.sleep(0.05)
        return False

    def sync_now(self, timeout=30):
        if self._sync:
            return self._sync.sync_once(timeout=timeout)
        return False

    # ---------------- worker thread -------------------------------------

    def _run(self):
        while True:
            item = self._q.get()
            try:
                kind = item[0]
                if kind == "frame":
                    self._on_frame(item[1], item[2])
                elif kind == "match":
                    self._on_match(*item[1:])
                elif kind == "flush":
                    self._on_flush()
                self._conn.commit()
            except Exception as e:
                # Never let a logging problem reach the detection loop.
                print(f"[LOGS] logger error (ignored): {e}")
                try:
                    self._conn.rollback()
                except Exception:
                    pass
            finally:
                if self._q.empty():
                    self._idle.set()

    def _advance_clock(self, raw):
        # A looping test video jumps back to 0 -- keep our clock monotonic.
        if self._last_raw_clock is not None and raw < self._last_raw_clock:
            self._clock_offset += self._last_raw_clock - raw
        self._last_raw_clock = raw
        t = raw + self._clock_offset
        if self._base_clock is None:
            self._base_clock = t
            self._base_wall = time.time()
        self._clock = t
        return t

    def _wall(self, t):
        # Live: t is already epoch seconds. Test video: video time mapped onto
        # the wall clock at the moment the run started.
        return self._base_wall + (t - self._base_clock)

    def _vehicle_type(self, cls):
        return self.type_map.get(cls, cls)

    def _on_frame(self, raw, observations):
        t = self._advance_clock(raw)

        # ---- 1. match observations to tracks ---------------------------
        unmatched = set(self._tracks)
        seen_in_bay = {}
        frame_tracks = []
        for (x1, y1, x2, y2, cls, conf, bay) in observations:
            box = (x1, y1, x2, y2)
            best, best_score = None, 0.0
            for tid in unmatched:
                tr = self._tracks[tid]
                score = _iou(box, tr.box)
                if score < TRACK_IOU_MATCH and _center_close(box, tr.box):
                    score = TRACK_IOU_MATCH
                if score >= TRACK_IOU_MATCH and score > best_score:
                    best, best_score = tid, score
            if best is None:
                best = self._next_tid
                self._next_tid += 1
                self._tracks[best] = _Track(best, box, t)
            else:
                unmatched.discard(best)
            tr = self._tracks[best]
            tr.box = box
            tr.last = t
            tr.misses = 0
            tr.hits += 1
            tr.classes[cls] = tr.classes.get(cls, 0) + 1
            tr.confs.append(conf)
            frame_tracks.append((tr, box, bay))
            if bay:
                tr.bays.add(bay)
                seen_in_bay.setdefault(bay, []).append((tr, conf))

        # ---- 1b. "shadow" boxes ------------------------------------------
        # An open car door, a half box or a 2nd box on the same car is not
        # another vehicle: a box mostly inside / on top of another vehicle's
        # box this frame, or a 2nd vehicle in a bay that already has its
        # visit, is counted as part of that vehicle (never "Passed By").
        visit_tracks = {
            id(st["track"]) for st in self._bays.values() if st["visit"] and st["track"] is not None
        }
        for tr, box, bay in frame_tracks:
            area = (box[2] - box[0]) * (box[3] - box[1])
            for other, obox, _ in frame_tracks:
                if other is tr:
                    continue
                oarea = (obox[2] - obox[0]) * (obox[3] - obox[1])
                overlaps = _iou(box, obox) >= 0.3 or _contained(box, obox) >= 0.6
                # smaller box on/inside another vehicle (door, half box)
                if oarea >= area and overlaps:
                    tr.shadow += 1
                    break
                # big box wrapped around a car that is already parked in a bay
                if (id(other) in visit_tracks and id(tr) not in visit_tracks
                        and (overlaps or _contained(obox, box) >= 0.6)):
                    tr.shadow += 1
                    break
            else:
                st = self._bays.get(bay) if bay else None
                if st and st["visit"] and st["track"] is not None and st["track"] is not tr:
                    tr.shadow += 1

        # ---- 2. bay dwell / visits --------------------------------------
        for bay in set(self._bays) | set(seen_in_bay):
            self._update_bay(bay, seen_in_bay.get(bay, []), t)

        # ---- 3. lost tracks -> one live_detections row ----------------
        for tid in unmatched:
            self._tracks[tid].misses += 1
        lost = [tid for tid, tr in self._tracks.items()
                if tr.misses >= MIN_MISSED_FRAMES and t - tr.last > TRACK_LOST_SECONDS]
        for tid in lost:
            self._finish_track(self._tracks.pop(tid))

    def _update_bay(self, bay, present, t):
        st = self._bays.setdefault(bay, {
            "since": None, "last": None, "confs": [], "classes": {}, "visit": None, "track": None,
            "empty_n": 0,
        })
        visit = st["visit"]

        if present:
            if st["since"] is None:
                st["since"], st["confs"], st["classes"] = t, [], {}
            st["last"] = t
            st["empty_n"] = 0
            for tr, conf in present:
                st["confs"].append(conf)
                for c, n in tr.classes.items():
                    st["classes"][c] = st["classes"].get(c, 0) + n
            # the biggest box in the bay is "the" vehicle (not a door / half box)
            if st["visit"] is None or st["track"] is None or st["track"] not in [tr for tr, _ in present]:
                st["track"] = max((tr for tr, _ in present),
                                  key=lambda tr: (tr.box[2] - tr.box[0]) * (tr.box[3] - tr.box[1]))

            if visit is None and t - st["since"] >= BAY_LOG_ENTRY_SECONDS:
                self._open_visit(bay, st, t)
            elif visit is not None:
                visit["last_seen"] = t
                if t - visit["saved"] >= 10:
                    visit["saved"] = t
                    self._conn.execute("UPDATE bay_logs SET last_seen=? WHERE local_uid=?",
                                       (_iso(self._wall(t)), visit["uid"]))
            return

        # bay empty this frame
        st["empty_n"] += 1
        if st["empty_n"] < MIN_MISSED_FRAMES:
            return
        if visit is not None:
            if t - visit["last_seen"] > BAY_LOG_EXIT_SECONDS:
                self._close_visit(bay, st, visit["last_seen"])
        elif st["last"] is not None and t - st["last"] > BAY_LOG_GAP_TOLERANCE_SECONDS:
            st["since"], st["confs"], st["classes"] = None, [], {}

    def _open_visit(self, bay, st, t):
        tr = st["track"]
        cls = max(st["classes"].items(), key=lambda kv: kv[1])[0] if st["classes"] else "vehicle"
        vtype = self._vehicle_type(cls)
        conf = round(sum(st["confs"]) / len(st["confs"]), 4) if st["confs"] else None
        reservation_id, match = None, MATCH_WALKIN

        pend = self._pending_match.pop(bay, None)
        if pend and pend[0] >= st["since"] - BAY_LOG_GAP_TOLERANCE_SECONDS:
            _, reservation_id, match, ptype = pend
            vtype = ptype or vtype

        uid = str(uuid.uuid4())
        entered = st["since"]
        self._conn.execute(
            "INSERT INTO bay_logs (local_uid, timestamp, vehicle_type, bay, status, confidence,"
            " track_id, source, reservation_id, match_status, shop_id, updated_at)"
            " VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            (uid, _iso(self._wall(entered)), vtype, bay, STATUS_ENTRY, conf, tr.tid if tr else None,
             self.source, reservation_id, match, self.shop_id, _now_iso()),
        )
        self._conn.execute("UPDATE bay_logs SET last_seen=? WHERE local_uid=?", (_iso(self._wall(t)), uid))
        st["visit"] = {"uid": uid, "entered": entered, "last_seen": t, "saved": t,
                       "has_match": reservation_id is not None}
        if tr:
            tr.entered_bay = bay
            self._write_live(tr, RESULT_ENTERED, bay, vtype)
            st["visit"]["live_uid"] = tr.live_uid
        print(f"[LOGS] ENTRY {bay} {vtype} track={tr.tid if tr else '-'} conf={conf} ({match})")

    def _close_visit(self, bay, st, exit_t):
        visit = st["visit"]
        duration = int(max(0, exit_t - visit["entered"]))
        self._conn.execute(
            "UPDATE bay_logs SET status=?, exit_timestamp=?, duration_seconds=?, updated_at=?,"
            " version=version+1 WHERE local_uid=?",
            (STATUS_EXIT, _iso(self._wall(exit_t)), duration, _now_iso(), visit["uid"]),
        )
        st.update(visit=None, since=None, last=None, confs=[], classes={}, track=None, empty_n=0)
        self._pending_match.pop(bay, None)
        print(f"[LOGS] EXIT  {bay} after {duration}s")

    def _on_match(self, bay, reservation_id, match_status, vehicle_type):
        # camera.py just confirmed a vehicle in `bay` and recorded it as a
        # reserved arrival or a walk-in. Attach that to the visit.
        st = self._bays.get(bay)
        visit = st and st["visit"]
        if visit and not visit["has_match"]:
            sets, args = ["reservation_id=?", "match_status=?"], [reservation_id, match_status]
            if vehicle_type:
                sets.append("vehicle_type=?")
                args.append(vehicle_type)
            self._conn.execute(
                f"UPDATE bay_logs SET {', '.join(sets)}, updated_at=?, version=version+1 WHERE local_uid=?",
                (*args, _now_iso(), visit["uid"]),
            )
            visit["has_match"] = True
            if vehicle_type and visit.get("live_uid"):
                # keep the Entered Bay row's type identical to the bay log
                self._conn.execute(
                    "UPDATE live_detections SET vehicle_type=?, version=version+1 WHERE local_uid=?",
                    (vehicle_type, visit["live_uid"]),
                )
            print(f"[LOGS] {bay}: linked to reservation {reservation_id} ({match_status}, {vehicle_type})")
        else:
            # Confirmed before our 8 s dwell finished -> apply at ENTRY.
            self._pending_match[bay] = (self._clock or 0.0, reservation_id, match_status, vehicle_type)

    def _finish_track(self, tr):
        if tr.logged or tr.hits < TRACK_MIN_HITS:
            return
        if tr.shadow * 2 >= tr.hits:
            return  # part of another vehicle, not a separate one
        self._write_live(tr, RESULT_PASSED, None)

    def _write_live(self, tr, result, bay, vtype=None):
        if tr.logged:
            return
        tr.logged = True
        tr.live_uid = str(uuid.uuid4())
        cls = max(tr.classes.items(), key=lambda kv: kv[1])[0] if tr.classes else "vehicle"
        conf = round(sum(tr.confs) / len(tr.confs), 4) if tr.confs else None
        self._conn.execute(
            "INSERT INTO live_detections (local_uid, timestamp, vehicle_type, confidence, track_id,"
            " result, bay, source, shop_id) VALUES (?,?,?,?,?,?,?,?,?)",
            (tr.live_uid, _iso(self._wall(tr.first)), vtype or self._vehicle_type(cls), conf, tr.tid,
             result, bay, self.source, self.shop_id),
        )

    def _on_flush(self):
        for tr in list(self._tracks.values()):
            self._finish_track(tr)
        self._tracks.clear()
        for bay, st in self._bays.items():
            if st["visit"]:
                self._close_visit(bay, st, st["visit"]["last_seen"])
        self._bays.clear()
        self._pending_match.clear()

    def _close_orphans(self):
        # Visits left open by a crash / power loss: the camera can't vouch for
        # them anymore, so close them at the time they were last updated.
        rows = self._conn.execute(
            "SELECT local_uid, timestamp, COALESCE(last_seen, timestamp) AS seen FROM bay_logs WHERE status=?",
            (STATUS_ENTRY,)
        ).fetchall()
        for r in rows:
            try:
                ent = datetime.fromisoformat(r["timestamp"])
                ext = datetime.fromisoformat(r["seen"])
                dur = int(max(0, (ext - ent).total_seconds()))
            except Exception:
                dur = None
            self._conn.execute(
                "UPDATE bay_logs SET status=?, exit_timestamp=?, duration_seconds=?, updated_at=?,"
                " version=version+1 WHERE local_uid=?",
                (STATUS_EXIT, r["seen"], dur, _now_iso(), r["local_uid"]),
            )
        self._conn.commit()
        if rows:
            print(f"[LOGS] Closed {len(rows)} visit(s) left open by the previous session.")


# ============================================================
# SUPABASE SYNC
# ============================================================

_BAY_COLS = ["local_uid", "timestamp", "exit_timestamp", "duration_seconds", "vehicle_type", "bay",
             "status", "confidence", "track_id", "source", "reservation_id", "match_status",
             "transaction_id", "shop_id"]
_LIVE_COLS = ["local_uid", "timestamp", "vehicle_type", "confidence", "track_id", "result", "bay",
              "source", "shop_id"]


class _SyncWorker:

    def __init__(self, db_path, url, key):
        self.db_path = db_path
        self.url = url
        self.key = key
        self._client = None
        self._lock = threading.Lock()
        self._last_err_print = 0.0
        self._last_backfill = 0.0

    def start(self):
        threading.Thread(target=self._loop, name="detection-log-sync", daemon=True).start()

    def _sb(self):
        if self._client is None:
            from supabase import create_client
            self._client = create_client(self.url, self.key)
        return self._client

    def _loop(self):
        conn = _connect(self.db_path)
        while True:
            time.sleep(SYNC_EVERY_SECONDS)
            self._cycle(conn)

    def sync_once(self, timeout=30):
        conn = _connect(self.db_path)
        try:
            self._cycle(conn, force_backfill=True)
            left = conn.execute(
                "SELECT (SELECT COUNT(*) FROM bay_logs WHERE synced_version<version)"
                " + (SELECT COUNT(*) FROM live_detections WHERE synced_version<version)"
            ).fetchone()[0]
            return left == 0
        finally:
            conn.close()

    def _cycle(self, conn, force_backfill=False):
        with self._lock:
            try:
                for table, cols in ((BAY_LOGS, _BAY_COLS), (LIVE_DETECTIONS, _LIVE_COLS)):
                    self._push(conn, table, cols)
                if force_backfill or time.time() - self._last_backfill > TXN_BACKFILL_EVERY_SECONDS:
                    self._last_backfill = time.time()
                    self._backfill_transactions(conn)
            except Exception as e:
                if time.time() - self._last_err_print > 60:
                    self._last_err_print = time.time()
                    print(f"[LOGS] Supabase sync waiting (will retry): {e}")

    def _push(self, conn, table, cols):
        while True:
            rows = conn.execute(
                f"SELECT {', '.join(cols)}, version FROM {table}"
                " WHERE synced_version < version ORDER BY id LIMIT ?", (SYNC_BATCH,)
            ).fetchall()
            if not rows:
                return
            payload = [{c: r[c] for c in cols} for r in rows]
            self._sb().table(table).upsert(payload, on_conflict="local_uid").execute()
            conn.executemany(
                f"UPDATE {table} SET synced_version=? WHERE local_uid=? AND version=?",
                [(r["version"], r["local_uid"], r["version"]) for r in rows],
            )
            conn.commit()
            if len(rows) < SYNC_BATCH:
                return

    def _backfill_transactions(self, conn):
        # Staff's processing is the official record: once staff picked the
        # service (walk-in) or the reserved car is being washed, link the
        # log to that transaction. Read-only on reservation tables.
        since = (datetime.now(MANILA) - timedelta(days=3)).isoformat(timespec="seconds")
        rows = conn.execute(
            "SELECT local_uid, reservation_id, match_status FROM bay_logs"
            " WHERE reservation_id IS NOT NULL AND transaction_id IS NULL AND timestamp >= ?",
            (since,),
        ).fetchall()
        if not rows:
            return
        ids = sorted({r["reservation_id"] for r in rows})
        sb = self._sb()
        res = sb.table("reservation").select("id, status, service_type").in_("id", ids).execute().data or []
        res = {r["id"]: r for r in res}
        wt = sb.table("walkin_transactions").select("id, reservation_id").in_("reservation_id", ids).execute().data or []
        wt = {r["reservation_id"]: r["id"] for r in wt}

        updates = []
        for r in rows:
            rv = res.get(r["reservation_id"])
            if not rv:
                continue
            processed = bool(rv.get("service_type")) or rv.get("status") in ("Washing", "Completed")
            if not processed:
                continue
            if r["match_status"] == MATCH_WALKIN and r["reservation_id"] in wt:
                txn = wt[r["reservation_id"]]
            else:
                txn = r["reservation_id"]
            updates.append((txn, _now_iso(), r["local_uid"]))
        if updates:
            conn.executemany(
                "UPDATE bay_logs SET transaction_id=?, updated_at=?, version=version+1"
                " WHERE local_uid=? AND transaction_id IS NULL",
                updates,
            )
            conn.commit()
            print(f"[LOGS] Linked {len(updates)} bay log(s) to staff transactions.")


# ============================================================
# QUERIES (used by api.py)
# ============================================================

def _day_bounds(date_from, date_to, default_days=None):
    # Accepts YYYY-MM-DD or full ISO datetimes (Asia/Manila if no offset).
    def parse(v, end=False):
        if len(v) == 10:
            d = datetime.fromisoformat(v).replace(tzinfo=MANILA)
            return d + timedelta(days=1) if end else d
        d = datetime.fromisoformat(v.replace("Z", "+00:00"))
        return d if d.tzinfo else d.replace(tzinfo=MANILA)

    lo = parse(date_from) if date_from else None
    hi = parse(date_to, end=True) if date_to else None
    if lo is None and hi is None and default_days:
        lo = datetime.now(MANILA) - timedelta(days=default_days)
    fmt = lambda d: d.astimezone(MANILA).isoformat(timespec="seconds")
    return (fmt(lo) if lo else None), (fmt(hi) if hi else None)


def query_logs(table, filters, date_from=None, date_to=None, default_days=None, limit=1000):
    cols = _BAY_COLS if table == BAY_LOGS else _LIVE_COLS
    where, args = [], []
    lo, hi = _day_bounds(date_from, date_to, default_days)
    if lo:
        where.append("timestamp >= ?")
        args.append(lo)
    if hi:
        where.append("timestamp < ?")
        args.append(hi)
    for col, val in filters.items():
        if val:
            where.append(f"LOWER({col}) = LOWER(?)")
            args.append(val)
    sql = f"SELECT id, {', '.join(cols)} FROM {table}"
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY timestamp DESC, id DESC LIMIT ?"
    args.append(int(limit))
    conn = init_db()
    try:
        return [dict(r) for r in conn.execute(sql, args).fetchall()]
    finally:
        conn.close()


def rows_to_csv(rows):
    buf = io.StringIO()
    if rows:
        w = csv.DictWriter(buf, fieldnames=list(rows[0].keys()))
        w.writeheader()
        w.writerows(rows)
    return buf.getvalue()


# ============================================================
# MODULE SINGLETON (camera.py)
# ============================================================

_instance = None


def get_logger(**kwargs):
    global _instance
    if _instance is None:
        _instance = DetectionLogger(**kwargs)
    return _instance
