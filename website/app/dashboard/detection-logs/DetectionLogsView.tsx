"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowRight,
  CalendarClock,
  Download,
  Footprints,
  Loader2,
  RefreshCw,
  ScanLine,
} from "lucide-react";
import { Badge, PageHeader } from "@/components/dashboard/ui";
import { Modal } from "@/components/account/ui";
import { collectedAmount, peso } from "@/lib/reports";
import { createClient } from "@/lib/supabase/client";

type SupabaseBrowser = ReturnType<typeof createClient>;

// One row per vehicle the CCTV saw parked in a bay (>= 8 s): entry time, and
// exit time once it left. Written by the Pi (backend/detection_logger.py)
// into `bay_logs`. Read-only: nothing here changes or deletes a log. Default
// view = last 7 days; older logs stay and show up with the date filter.

interface BayLog {
  id: number;
  timestamp: string;
  exit_timestamp: string | null;
  duration_seconds: number | null;
  vehicle_type: string;
  bay: string;
  status: "ENTRY" | "EXIT";
  confidence: number | null;
  track_id: number | null;
  source: "LIVE" | "TEST VIDEO";
  reservation_id: number | null;
  match_status: "Reserved" | "Walk-in";
  transaction_id: number | null;
}

const COLUMNS =
  "id, timestamp, exit_timestamp, duration_seconds, vehicle_type, bay, status, confidence, track_id, source, reservation_id, match_status, transaction_id";
const PAGE_LIMIT = 1000;
const TZ = "Asia/Manila";

type Preset = "today" | "7d" | "30d" | "custom";
type MatchFilter = "all" | "Reserved" | "Walk-in";
type StatusFilter = "all" | "ENTRY" | "EXIT";
type SourceFilter = "LIVE" | "TEST VIDEO" | "all";

const fmtDate = (iso: string) =>
  new Date(iso).toLocaleDateString("en-PH", { timeZone: TZ, month: "short", day: "numeric", year: "numeric" });
const fmtTime = (iso: string) =>
  new Date(iso).toLocaleTimeString("en-PH", { timeZone: TZ, hour: "numeric", minute: "2-digit" });
const fmtDateTime = (iso: string) => `${fmtDate(iso)} ${fmtTime(iso)}`;

// Payment of the car in a log, read from its reservation (reserved customer
// or walk-in -- both live in `reservation`). Same rule as the earnings
// reports: money counts only when PAID and not cancelled, and a Premium
// upgrade not yet collected is not counted (collectedAmount).
interface PaymentRecord {
  price: number | string | null;
  status?: string | null;
  payment_status?: string | null;
  payment_method?: string | null;
  addon_amount?: number | string | null;
  addon_paid_at?: string | null;
  voucher_applied?: number | string | null;
}

type PaymentInfo =
  | { kind: "paid"; amount: number; method: string | null; credit: number; pendingAddon: number; price: number }
  | { kind: "unpaid"; amount: number; price: number }
  | { kind: "cancelled"; price: number }
  | { kind: "none" };

const PAY_COLUMNS_FULL = "id, price, status, payment_status, payment_method, addon_amount, addon_paid_at, voucher_applied";
const PAY_COLUMNS_BASE = "id, price, status, payment_status, payment_method";

const toNum = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

function paymentOf(r: PaymentRecord | null | undefined, walkinPrice?: number | string | null): PaymentInfo {
  if (!r) return { kind: "none" };
  const price = toNum(r.price) > 0 ? toNum(r.price) : toNum(walkinPrice);
  const status = (r.status ?? "").toLowerCase();
  if (status === "cancelled" || status === "voided") return { kind: "cancelled", price };
  if ((r.payment_status ?? "").toLowerCase() === "paid") {
    const addon = toNum(r.addon_amount);
    return {
      kind: "paid",
      amount: collectedAmount({ price, addon_amount: r.addon_amount, addon_paid_at: r.addon_paid_at }),
      method: r.payment_method ?? null,
      credit: Math.min(toNum(r.voucher_applied), price),
      pendingAddon: addon > 0 && !r.addon_paid_at ? addon : 0,
      price,
    };
  }
  if (price > 0) return { kind: "unpaid", amount: price, price };
  return { kind: "none" };
}

const payText = (p: PaymentInfo | undefined) =>
  !p || p.kind === "none"
    ? "—"
    : p.kind === "paid"
      ? `${peso(p.amount)}${p.method ? ` · ${p.method}` : ""}`
      : p.kind === "unpaid"
        ? `Unpaid · ${peso(p.amount)}`
        : "Cancelled";

// Payments for many logs at once (200 ids per request). On an error those
// rows just show "—"; the log list itself still loads.
async function fetchPayments(supabase: SupabaseBrowser, ids: number[]): Promise<Map<number, PaymentInfo>> {
  const out = new Map<number, PaymentInfo>();
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += 200) {
    const chunk = unique.slice(i, i + 200);
    const query = (cols: string) => supabase.from("reservation").select(cols).in("id", chunk);
    let res = await query(PAY_COLUMNS_FULL);
    if (res.error?.code === "42703") res = await query(PAY_COLUMNS_BASE); // older DB
    if (res.error) continue;
    const rows = (res.data ?? []) as unknown as (PaymentRecord & { id: number })[];

    const noPrice = rows.filter((r) => toNum(r.price) <= 0).map((r) => r.id);
    const walkinPrice = new Map<number, number>();
    if (noPrice.length) {
      const { data: wt } = await supabase
        .from("walkin_transactions")
        .select("reservation_id, price")
        .in("reservation_id", noPrice);
      ((wt ?? []) as { reservation_id: number | null; price: number | null }[]).forEach((w) => {
        if (w.reservation_id != null && toNum(w.price) > 0) walkinPrice.set(w.reservation_id, toNum(w.price));
      });
    }
    rows.forEach((r) => out.set(r.id, paymentOf(r, walkinPrice.get(r.id))));
  }
  return out;
}

function fmtDuration(totalSeconds: number) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

// Philippine wall-clock "YYYY-MM-DDTHH:mm" (value of a datetime-local input).
function phInputValue(d: Date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour") === "24" ? "00" : get("hour")}:${get("minute")}`;
}
// datetime-local value, read as Philippine time -> ISO (UTC).
const phInputToIso = (v: string) => new Date(`${v}:00+08:00`).toISOString();

function presetFrom(preset: Exclude<Preset, "custom">, now: number) {
  if (preset === "today") return new Date(`${phInputValue(new Date(now)).slice(0, 10)}T00:00:00+08:00`);
  return new Date(now - (preset === "30d" ? 30 : 7) * 86_400_000);
}

export function DetectionLogsView({ shopId, shopName }: { shopId: number; shopName: string }) {
  const [preset, setPreset] = useState<Preset>("7d");
  const [customFrom, setCustomFrom] = useState(() => phInputValue(new Date(Date.now() - 7 * 86_400_000)));
  const [customTo, setCustomTo] = useState(() => phInputValue(new Date()));
  const [matchFilter, setMatchFilter] = useState<MatchFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [bayFilter, setBayFilter] = useState("all");
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("LIVE");

  const [logs, setLogs] = useState<BayLog[]>([]);
  const [payments, setPayments] = useState<Map<number, PaymentInfo>>(() => new Map());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [selected, setSelected] = useState<BayLog | null>(null);

  const minuteNow = Math.floor(now / 60_000) * 60_000;
  const range = useMemo(() => {
    if (preset === "custom") {
      return { from: customFrom ? phInputToIso(customFrom) : null, to: customTo ? phInputToIso(customTo) : null };
    }
    return { from: presetFrom(preset, minuteNow).toISOString(), to: null as string | null };
  }, [preset, customFrom, customTo, minuteNow]);

  const fetchLogs = useCallback(async () => {
    const supabase = createClient();
    let q = supabase
      .from("bay_logs")
      .select(COLUMNS)
      .eq("shop_id", shopId)
      .order("timestamp", { ascending: false })
      .order("id", { ascending: false })
      .limit(PAGE_LIMIT);
    if (range.from) q = q.gte("timestamp", range.from);
    if (range.to) q = q.lt("timestamp", range.to);
    if (matchFilter !== "all") q = q.eq("match_status", matchFilter);
    if (statusFilter !== "all") q = q.eq("status", statusFilter);
    if (bayFilter !== "all") q = q.eq("bay", bayFilter);
    if (sourceFilter !== "all") q = q.eq("source", sourceFilter);

    const { data, error: e } = await q;
    if (e) {
      setError(
        e.code === "42P01" || e.code === "PGRST205"
          ? "Detection logs are not set up yet (run supabase/sql/2026-12_detection_logs.sql)."
          : e.message
      );
    } else {
      const rows = (data ?? []) as unknown as BayLog[];
      const pay = await fetchPayments(
        supabase,
        rows.map((l) => l.reservation_id).filter((id): id is number => id != null)
      );
      setError(null);
      setPayments(pay);
      setLogs(rows);
    }
    setLoading(false);
  }, [shopId, range, matchFilter, statusFilter, bayFilter, sourceFilter]);

  // Fetch whenever the filters change (deferred so state is only set from
  // the async callback, never synchronously inside the effect).
  useEffect(() => {
    const t = setTimeout(fetchLogs, 0);
    return () => clearTimeout(t);
  }, [fetchLogs]);

  // Live: the Pi syncs every ~5 s; realtime + a slow poll as a fallback.
  useEffect(() => {
    const supabase = createClient();
    const channel = supabase
      .channel("web-detection-logs")
      .on("postgres_changes", { event: "*", schema: "public", table: "bay_logs" }, () => fetchLogs())
      // a payment marked paid / an upgrade collected shows up right away
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "reservation", filter: `shop_id=eq.${shopId}` },
        () => fetchLogs()
      )
      .subscribe();
    const poll = setInterval(fetchLogs, 15_000);
    return () => {
      clearInterval(poll);
      supabase.removeChannel(channel);
    };
  }, [fetchLogs, shopId]);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  const bayOptions = useMemo(() => {
    const names = Array.from(new Set(logs.map((l) => l.bay)));
    if (bayFilter !== "all" && !names.includes(bayFilter)) names.push(bayFilter);
    return names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }, [logs, bayFilter]);

  const summary = useMemo(() => {
    const reserved = logs.filter((l) => l.match_status === "Reserved").length;
    const inside = logs.filter((l) => l.status === "ENTRY").length;
    // one reservation can have several logs (car left and came back):
    // count its payment once
    let collected = 0;
    new Set(logs.map((l) => l.reservation_id).filter((id): id is number => id != null)).forEach((id) => {
      const p = payments.get(id);
      if (p?.kind === "paid") collected += p.amount;
    });
    return { total: logs.length, reserved, walkin: logs.length - reserved, inside, collected };
  }, [logs, payments]);

  const payOf = (l: BayLog) => (l.reservation_id != null ? payments.get(l.reservation_id) : undefined);

  const durationOf = (l: BayLog) =>
    l.status === "ENTRY"
      ? fmtDuration((now - new Date(l.timestamp).getTime()) / 1000)
      : l.duration_seconds != null
        ? fmtDuration(l.duration_seconds)
        : "—";

  const exportCsv = () => {
    const head = ["Date", "Entry", "Exit", "Duration", "Bay", "Vehicle", "Customer", "Status", "Amount paid", "Payment", "Confidence", "Source", "Record #", "Transaction #"];
    const esc = (v: string | number | null) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = logs.map((l) =>
      [
        fmtDate(l.timestamp),
        fmtTime(l.timestamp),
        l.exit_timestamp ? fmtTime(l.exit_timestamp) : "Still in bay",
        durationOf(l),
        l.bay,
        l.vehicle_type,
        l.match_status,
        l.status,
        (() => {
          const p = payOf(l);
          return p?.kind === "paid" ? p.amount : "";
        })(),
        (() => {
          const p = payOf(l);
          if (!p || p.kind === "none") return "";
          if (p.kind === "paid") return `Paid${p.method ? ` (${p.method})` : ""}`;
          return p.kind === "unpaid" ? `Unpaid (${p.amount} due)` : "Cancelled";
        })(),
        l.confidence != null ? `${Math.round(l.confidence * 100)}%` : "",
        l.source,
        l.reservation_id,
        l.transaction_id,
      ]
        .map(esc)
        .join(",")
    );
    const blob = new Blob([[head.map(esc).join(","), ...lines].join("\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `detection-logs-${phInputValue(new Date()).slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const chip = (active: boolean) =>
    `rounded-xl px-3.5 py-2 text-sm font-semibold transition ${
      active ? "bg-ink-950 text-white" : "border border-ink-200 bg-white text-ink-600 hover:bg-ink-50"
    }`;

  return (
    <div>
      <PageHeader
        title="Detection Logs"
        description={`Every vehicle the CCTV saw parked in a bay at ${shopName} — entry, exit, and whether it was a reservation or a walk-in.`}
        action={
          <div className="flex gap-2">
            <button type="button" onClick={() => fetchLogs()} className="btn-outline inline-flex items-center gap-1.5">
              <RefreshCw size={15} /> Refresh
            </button>
            <button
              type="button"
              onClick={exportCsv}
              disabled={logs.length === 0}
              className="btn-outline inline-flex items-center gap-1.5 disabled:opacity-50"
            >
              <Download size={15} /> CSV
            </button>
          </div>
        }
      />

      {/* filters */}
      <div className="mt-6 rounded-2xl border border-ink-100 bg-white p-4 sm:p-5">
        <div className="flex flex-wrap gap-2">
          {(
            [
              ["today", "Today"],
              ["7d", "Last 7 days"],
              ["30d", "Last 30 days"],
              ["custom", "Custom"],
            ] as [Preset, string][]
          ).map(([key, label]) => (
            <button key={key} type="button" onClick={() => setPreset(key)} className={chip(preset === key)}>
              {label}
            </button>
          ))}
        </div>

        {preset === "custom" && (
          <div className="mt-4 flex flex-wrap items-end gap-3">
            <label className="min-w-[200px] flex-1 text-sm font-medium text-ink-700">
              From (date & time)
              <input
                type="datetime-local"
                value={customFrom}
                onChange={(e) => setCustomFrom(e.target.value)}
                className="field"
              />
            </label>
            <label className="min-w-[200px] flex-1 text-sm font-medium text-ink-700">
              To (date & time)
              <input
                type="datetime-local"
                value={customTo}
                onChange={(e) => setCustomTo(e.target.value)}
                className="field"
              />
            </label>
          </div>
        )}

        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="text-sm font-medium text-ink-700">
            Customer
            <select value={matchFilter} onChange={(e) => setMatchFilter(e.target.value as MatchFilter)} className="field">
              <option value="all">All</option>
              <option value="Reserved">Reserved</option>
              <option value="Walk-in">Walk-in</option>
            </select>
          </label>
          <label className="text-sm font-medium text-ink-700">
            Status
            <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as StatusFilter)} className="field">
              <option value="all">All</option>
              <option value="ENTRY">Still in bay</option>
              <option value="EXIT">Left</option>
            </select>
          </label>
          <label className="text-sm font-medium text-ink-700">
            Bay
            <select value={bayFilter} onChange={(e) => setBayFilter(e.target.value)} className="field">
              <option value="all">All bays</option>
              {bayOptions.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
          </label>
          <label className="text-sm font-medium text-ink-700">
            Source
            <select value={sourceFilter} onChange={(e) => setSourceFilter(e.target.value as SourceFilter)} className="field">
              <option value="LIVE">Live CCTV</option>
              <option value="TEST VIDEO">Test video</option>
              <option value="all">All</option>
            </select>
          </label>
        </div>

        <p className="mt-3 text-xs text-ink-400">
          {preset === "7d"
            ? "Showing the last 7 days. Older logs are kept — choose Last 30 days or Custom to see them."
            : `${summary.total} vehicle(s) in this view.`}
        </p>
      </div>

      {/* summary */}
      <div className="mt-6 flex flex-wrap gap-2 text-sm">
        <Badge>{summary.total} vehicles</Badge>
        <Badge tone="brand">{summary.reserved} reserved</Badge>
        <Badge tone="warning">{summary.walkin} walk-in</Badge>
        {summary.inside > 0 && <Badge tone="success">{summary.inside} in a bay now</Badge>}
        <Badge tone="success">Total paid: {peso(summary.collected)}</Badge>
      </div>

      {/* list */}
      {loading ? (
        <div className="mt-5 flex items-center justify-center gap-2 rounded-2xl border border-ink-100 bg-white px-6 py-16 text-sm text-ink-500">
          <Loader2 size={16} className="animate-spin" /> Loading logs...
        </div>
      ) : error ? (
        <div className="mt-5 rounded-2xl border border-red-100 bg-red-50 px-6 py-10 text-center text-sm text-red-700">{error}</div>
      ) : logs.length === 0 ? (
        <div className="mt-5 rounded-2xl border border-dashed border-ink-200 bg-white px-6 py-16 text-center">
          <ScanLine className="mx-auto text-ink-300" size={22} />
          <p className="mt-4 font-display font-semibold text-ink-950">No vehicles detected in this period</p>
        </div>
      ) : (
        <div className="mt-5 overflow-x-auto rounded-2xl border border-ink-100 bg-white">
          <table className="w-full min-w-[880px] text-left text-sm">
            <thead className="border-b border-ink-100 bg-ink-50/60 text-xs uppercase tracking-wide text-ink-500">
              <tr>
                <th className="px-5 py-3 font-semibold">Date</th>
                <th className="px-3 py-3 font-semibold">Entry</th>
                <th className="px-3 py-3 font-semibold">Exit</th>
                <th className="px-3 py-3 font-semibold">Duration</th>
                <th className="px-3 py-3 font-semibold">Bay</th>
                <th className="px-3 py-3 font-semibold">Vehicle</th>
                <th className="px-3 py-3 font-semibold">Customer</th>
                <th className="px-3 py-3 font-semibold">Amount paid</th>
                <th className="px-5 py-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-ink-100">
              {logs.map((l) => (
                <tr key={l.id} className="hover:bg-ink-50/50">
                  <td className="whitespace-nowrap px-5 py-3.5 text-ink-600">{fmtDate(l.timestamp)}</td>
                  <td className="whitespace-nowrap px-3 py-3.5 font-semibold text-ink-950">{fmtTime(l.timestamp)}</td>
                  <td className="whitespace-nowrap px-3 py-3.5">
                    {l.exit_timestamp ? (
                      <span className="font-semibold text-ink-950">{fmtTime(l.exit_timestamp)}</span>
                    ) : (
                      <span className="font-semibold text-emerald-600">Still in bay</span>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-3 py-3.5 text-ink-600">{durationOf(l)}</td>
                  <td className="whitespace-nowrap px-3 py-3.5 text-ink-950">{l.bay}</td>
                  <td className="whitespace-nowrap px-3 py-3.5 text-ink-950">{l.vehicle_type}</td>
                  <td className="whitespace-nowrap px-3 py-3.5">
                    <Badge tone={l.match_status === "Reserved" ? "brand" : "warning"}>
                      {l.match_status === "Reserved" ? "Reserved" : "Walk-in"}
                    </Badge>
                  </td>
                  <td
                    className={`whitespace-nowrap px-3 py-3.5 font-semibold ${
                      payOf(l)?.kind === "paid"
                        ? "text-emerald-600"
                        : payOf(l)?.kind === "unpaid"
                          ? "text-red-600"
                          : "text-ink-400"
                    }`}
                  >
                    {payText(payOf(l))}
                  </td>
                  <td className="whitespace-nowrap px-5 py-3.5 text-right">
                    <button
                      type="button"
                      onClick={() => setSelected(l)}
                      className="inline-flex items-center gap-1 text-sm font-semibold text-brand-600 hover:text-brand-700"
                    >
                      View details <ArrowRight size={14} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {logs.length >= PAGE_LIMIT && (
            <p className="border-t border-ink-100 px-5 py-3 text-center text-xs text-ink-400">
              Showing the latest {PAGE_LIMIT}. Narrow the date filter to see older ones.
            </p>
          )}
        </div>
      )}

      {/* keyed by log id: a new log mounts a fresh modal with fresh state */}
      <DetailsModal key={selected?.id ?? "none"} log={selected} now={now} onClose={() => setSelected(null)} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// View details: the camera record + what staff recorded for that car (the
// official record): reserved customer & booking, or the walk-in's service.
// ---------------------------------------------------------------------------

interface ReservationInfo extends PaymentRecord {
  customer_name: string | null;
  service_type: string | null;
  scheduled_at: string | null;
}

function Row({ label, value, tone }: { label: string; value: React.ReactNode; tone?: string }) {
  return (
    <div className="flex justify-between gap-4 border-b border-ink-100 py-2.5 text-sm last:border-0">
      <span className="text-ink-500">{label}</span>
      <span className={`text-right font-semibold ${tone ?? "text-ink-950"}`}>{value}</span>
    </div>
  );
}

function DetailsModal({ log, now, onClose }: { log: BayLog | null; now: number; onClose: () => void }) {
  const [res, setRes] = useState<ReservationInfo | null>(null);
  const [walkin, setWalkin] = useState<{ service_type: string | null; price: number | null } | null>(null);
  const [loading, setLoading] = useState(() => !!log?.reservation_id);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    if (!log?.reservation_id) return;
    let alive = true;
    (async () => {
      const supabase = createClient();
      const { data } = await supabase.from("reservation").select("*").eq("id", log.reservation_id).maybeSingle();
      if (!alive) return;
      if (!data) setMissing(true);
      else setRes(data as ReservationInfo);
      if (log.match_status === "Walk-in") {
        const { data: wt } = await supabase
          .from("walkin_transactions")
          .select("*")
          .eq("reservation_id", log.reservation_id)
          .maybeSingle();
        if (!alive) return;
        if (wt) setWalkin({ service_type: wt.service_type ?? null, price: wt.price ?? null });
      }
      setLoading(false);
    })();
    return () => {
      alive = false;
    };
  }, [log]);

  if (!log) return null;
  const reserved = log.match_status === "Reserved";
  const service = res?.service_type || walkin?.service_type;
  const pay = paymentOf(res, walkin?.price);
  const price = pay.kind === "none" ? 0 : pay.price;
  const duration =
    log.status === "ENTRY"
      ? fmtDuration((now - new Date(log.timestamp).getTime()) / 1000)
      : log.duration_seconds != null
        ? fmtDuration(log.duration_seconds)
        : "—";

  return (
    <Modal open onClose={onClose} labelledBy="detection-details-title">
      <h2 id="detection-details-title" className="pr-8 text-lg font-bold text-ink-950">
        Detection details
      </h2>

      <div
        className={`mt-4 flex items-center gap-3 rounded-2xl p-4 ${
          reserved ? "bg-brand-50 text-brand-700" : "bg-amber-50 text-amber-700"
        }`}
      >
        {reserved ? <CalendarClock size={20} /> : <Footprints size={20} />}
        <span className="font-display text-base font-bold">{reserved ? "Reserved customer" : "New walk-in"}</span>
      </div>

      <p className="mt-5 text-xs font-semibold uppercase tracking-wide text-ink-400">Camera record</p>
      <div className="mt-1">
        <Row label="Bay" value={log.bay} />
        <Row label="Vehicle" value={log.vehicle_type} />
        <Row label="Entry" value={fmtDateTime(log.timestamp)} />
        <Row
          label="Exit"
          value={log.exit_timestamp ? fmtDateTime(log.exit_timestamp) : "Still in bay"}
          tone={log.exit_timestamp ? undefined : "text-emerald-600"}
        />
        <Row label="Duration" value={duration} />
        <Row label="Confidence" value={log.confidence != null ? `${Math.round(log.confidence * 100)}%` : "—"} />
        <Row label="Source" value={log.source === "LIVE" ? "Live CCTV" : "Test video"} />
        <Row label="Log #" value={`${log.id}${log.track_id != null ? ` · track ${log.track_id}` : ""}`} />
      </div>

      <p className="mt-5 text-xs font-semibold uppercase tracking-wide text-ink-400">
        {reserved ? "Reservation" : "Walk-in"}
      </p>
      <div className="mt-1">
        {!log.reservation_id ? (
          <p className="py-2 text-sm text-ink-500">No reservation or walk-in record was linked to this detection.</p>
        ) : loading ? (
          <div className="flex items-center gap-2 py-3 text-sm text-ink-500">
            <Loader2 size={15} className="animate-spin" /> Loading...
          </div>
        ) : missing ? (
          <p className="py-2 text-sm text-ink-500">Record #{log.reservation_id} no longer exists.</p>
        ) : (
          <>
            {reserved && <Row label="Customer" value={res?.customer_name || "—"} />}
            {reserved && res?.scheduled_at && <Row label="Booked for" value={fmtDateTime(res.scheduled_at)} />}
            <Row label="Record #" value={log.reservation_id} />
            <Row label="Service" value={service || "Not yet processed by staff"} tone={service ? undefined : "text-ink-400"} />
            {price > 0 && <Row label="Price" value={peso(price)} />}
            <Row
              label="Amount paid"
              value={
                pay.kind === "paid"
                  ? peso(pay.amount)
                  : pay.kind === "unpaid"
                    ? `Unpaid (${peso(pay.amount)} due)`
                    : pay.kind === "cancelled"
                      ? "Cancelled — not counted"
                      : "—"
              }
              tone={pay.kind === "paid" ? "text-emerald-600" : pay.kind === "unpaid" ? "text-red-600" : undefined}
            />
            {pay.kind === "paid" && pay.credit > 0 && (
              <>
                <Row label="Paid with store credit" value={peso(pay.credit)} />
                <Row
                  label={`Paid via ${pay.method && pay.method !== "Store Credit" ? pay.method : "GCash"}`}
                  value={peso(Math.max(0, pay.amount - pay.credit))}
                />
              </>
            )}
            {pay.kind === "paid" && pay.pendingAddon > 0 && (
              <Row label="Premium upgrade" value={`${peso(pay.pendingAddon)} not yet collected`} tone="text-amber-600" />
            )}
            {res?.status && <Row label="Status" value={res.status === "Voided" ? "Cancelled" : res.status} />}
            {res?.payment_status && (
              <Row
                label="Payment"
                value={`${res.payment_status}${res.payment_method ? ` · ${res.payment_method}` : ""}`}
              />
            )}
            {log.transaction_id != null && <Row label="Transaction #" value={log.transaction_id} />}
          </>
        )}
      </div>
    </Modal>
  );
}
