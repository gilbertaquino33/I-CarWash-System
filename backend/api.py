from contextlib import asynccontextmanager

from fastapi import FastAPI, Query
from fastapi.middleware.cors import CORSMiddleware
from typing import Optional

from fastapi.responses import Response, StreamingResponse

from camera import generate_frames

try:
    from camera import ensure_camera_running, is_camera_running
except ImportError:
    # Older camera.py without these helpers -- the worker still auto-starts
    # on the first /video request, so degrade gracefully.
    def ensure_camera_running():
        return None

    def is_camera_running():
        return None


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Start the CV detection loop the moment the API boots -- so the camera
    # heartbeat (cv_heartbeat table) starts immediately and the app's
    # New Walk-in / Reservation screens flip to "camera online" within a
    # few seconds, WITHOUT anyone needing to open /video first.
    try:
        ensure_camera_running()
        print("[API] CV detection loop starting on boot.")
    except Exception as e:
        print(f"[API] Could not auto-start camera worker: {e}")
    yield


app = FastAPI(lifespan=lifespan)

# Allow the mobile app's WebView (any origin) to load the MJPEG stream.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/")
def home():
    return {
        "message": "Carwash CCTV API Running",
        "camera_running": is_camera_running(),
    }


@app.get("/status")
def status():
    # Lightweight liveness/status probe. With a newer camera.py it also says
    # WHY the camera isn't running (last_error).
    try:
        from camera import camera_status

        return camera_status()
    except ImportError:
        return {"camera_running": is_camera_running()}


@app.get("/demo/leave")
def demo_leave(bay: str):
    # DEMO ONLY: pretend the car in `bay` drove out (e.g. /demo/leave?bay=Bay 1).
    from camera import demo_vehicle_left

    ok = demo_vehicle_left(bay, True)
    return {"ok": ok, "bay": bay, "message": "Vehicle left -- Completed in ~5 s" if ok else "Demo mode is off"}


@app.get("/demo/back")
def demo_back(bay: str):
    # DEMO ONLY: let the camera see the car in `bay` again (new walk-in).
    from camera import demo_vehicle_left

    ok = demo_vehicle_left(bay, False)
    return {"ok": ok, "bay": bay, "message": "Vehicle back in the bay" if ok else "Demo mode is off"}


@app.get("/video")
def video():
    # Also (re)start the worker if it somehow isn't running.
    ensure_camera_running()
    return StreamingResponse(
        generate_frames(),
        media_type="multipart/x-mixed-replace; boundary=frame",
    )


# ------------------------------------------------------------------
# Detection logs (new, read-only). Read from the Pi's local SQLite, so they
# work even while the internet is down. Nothing here deletes anything.
# ------------------------------------------------------------------

def _logs_response(table, filters, date_from, date_to, default_days, limit, fmt):
    import detection_logger as dl

    rows = dl.query_logs(table, filters, date_from, date_to, default_days, limit)
    if fmt == "csv":
        return Response(
            dl.rows_to_csv(rows),
            media_type="text/csv",
            headers={"Content-Disposition": f'attachment; filename="{table}.csv"'},
        )
    return {"count": len(rows), "rows": rows}


@app.get("/logs/bay")
def logs_bay(
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    vehicle_type: Optional[str] = None,
    bay: Optional[str] = None,
    status: Optional[str] = None,
    source: Optional[str] = None,
    match_status: Optional[str] = None,
    limit: int = Query(1000, ge=1, le=20000),
    format: str = Query("json", pattern="^(json|csv)$"),
):
    # e.g. /logs/bay?date_from=2026-12-01&date_to=2026-12-11&bay=Bay 1&format=csv
    return _logs_response(
        "bay_logs",
        {"vehicle_type": vehicle_type, "bay": bay, "status": status,
         "source": source, "match_status": match_status},
        date_from, date_to, None, limit, format,
    )


@app.get("/logs/live")
def logs_live(
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    vehicle_type: Optional[str] = None,
    result: Optional[str] = None,
    source: Optional[str] = None,
    limit: int = Query(1000, ge=1, le=20000),
    format: str = Query("json", pattern="^(json|csv)$"),
):
    # No date filter -> last 7 days. Older rows are kept; ask for them with
    # date_from / date_to.
    return _logs_response(
        "live_detections",
        {"vehicle_type": vehicle_type, "result": result, "source": source},
        date_from, date_to, 7, limit, format,
    )
