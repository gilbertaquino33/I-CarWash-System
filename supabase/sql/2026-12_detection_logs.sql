-- ============================================================
-- Vehicle detection logs (written by backend/detection_logger.py on the Pi)
--
--   bay_logs         ONE row per vehicle visit to a bay: entry time, and the
--                    SAME row gets exit_timestamp when the car leaves.
--                    status: ENTRY (still in the bay) / EXIT (left).
--                    match_status: Reserved / Walk-in.
--                    transaction_id: filled in once staff has processed the
--                    car (walk-in -> walkin_transactions.id, reserved ->
--                    reservation.id).
--   live_detections  ONE row per tracked vehicle (not per frame).
--                    result: Entered Bay / Passed By.
--
-- The Pi writes with the service/secret key (bypasses RLS) and upserts on
-- local_uid, so a retried sync can never create a duplicate row.
-- Nothing deletes from these tables. The admin app shows the last 7 days by
-- default; older rows stay and are reachable with the date filter.
--
-- Paste into the Supabase SQL editor to apply (safe to run again).
-- ============================================================

create table if not exists public.bay_logs (
  id               bigint generated always as identity primary key,
  local_uid        text not null unique,
  "timestamp"      timestamptz not null,
  exit_timestamp   timestamptz,
  duration_seconds integer,
  vehicle_type     text not null,
  bay              text not null,
  status           text not null check (status in ('ENTRY', 'EXIT')),
  confidence       real,
  track_id         bigint,
  source           text not null default 'LIVE' check (source in ('LIVE', 'TEST VIDEO')),
  reservation_id   bigint,
  match_status     text not null default 'Walk-in' check (match_status in ('Reserved', 'Walk-in')),
  transaction_id   bigint,
  shop_id          bigint,
  created_at       timestamptz not null default now()
);

create index if not exists bay_logs_timestamp_idx on public.bay_logs ("timestamp" desc);
create index if not exists bay_logs_shop_timestamp_idx on public.bay_logs (shop_id, "timestamp" desc);
create index if not exists bay_logs_reservation_idx on public.bay_logs (reservation_id);

create table if not exists public.live_detections (
  id           bigint generated always as identity primary key,
  local_uid    text not null unique,
  "timestamp"  timestamptz not null,
  vehicle_type text not null,
  confidence   real,
  track_id     bigint,
  result       text not null check (result in ('Entered Bay', 'Passed By')),
  bay          text,
  source       text not null default 'LIVE' check (source in ('LIVE', 'TEST VIDEO')),
  shop_id      bigint,
  created_at   timestamptz not null default now()
);

create index if not exists live_detections_timestamp_idx on public.live_detections ("timestamp" desc);
create index if not exists live_detections_shop_timestamp_idx on public.live_detections (shop_id, "timestamp" desc);

-- ---------------------------------------------------------------
-- Read access: the shop's admin (shop_profile_setup.owner_id) reads its
-- own shop's logs. No insert/update/delete policies -> app users can't
-- change or delete logs; only the Pi's service key writes.
-- ---------------------------------------------------------------
alter table public.bay_logs enable row level security;
alter table public.live_detections enable row level security;

drop policy if exists bay_logs_select_shop_admin on public.bay_logs;
create policy bay_logs_select_shop_admin on public.bay_logs
  for select to authenticated
  using (
    exists (
      select 1 from public.shop_profile_setup s
      where s.id = bay_logs.shop_id and s.owner_id = auth.uid()
    )
  );

drop policy if exists live_detections_select_shop_admin on public.live_detections;
create policy live_detections_select_shop_admin on public.live_detections
  for select to authenticated
  using (
    exists (
      select 1 from public.shop_profile_setup s
      where s.id = live_detections.shop_id and s.owner_id = auth.uid()
    )
  );

-- Live updates in the admin Detection Logs screen.
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'bay_logs'
  ) then
    alter publication supabase_realtime add table public.bay_logs;
  end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'live_detections'
  ) then
    alter publication supabase_realtime add table public.live_detections;
  end if;
end $$;
