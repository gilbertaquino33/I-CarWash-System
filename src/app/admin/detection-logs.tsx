import { Ionicons } from '@expo/vector-icons';
import { router } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Modal,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';

import { isCancelled, isPaid } from '../../lib/earnings';
import { collectedAmount } from '../../lib/pricing';
import { supabase } from '../../lib/supabase';

// ---------------------------------------------------------------------------
// Detection Logs (admin). One row per vehicle the camera saw parked in a bay
// (>= 8 s): entry time, and exit time once it left. Written by the Pi
// (backend/detection_logger.py) into `bay_logs`. Read-only here: nothing in
// the app can change or delete a log. Default view = last 7 days; older logs
// are still there and show up with the date filter.
// ---------------------------------------------------------------------------

type BayLog = {
  id: number;
  timestamp: string;
  exit_timestamp: string | null;
  duration_seconds: number | null;
  vehicle_type: string;
  bay: string;
  status: 'ENTRY' | 'EXIT';
  confidence: number | null;
  track_id: number | null;
  source: 'LIVE' | 'TEST VIDEO';
  reservation_id: number | null;
  match_status: 'Reserved' | 'Walk-in';
  transaction_id: number | null;
};

type Preset = 'today' | '7d' | '30d' | 'custom';
type MatchFilter = 'all' | 'Reserved' | 'Walk-in';
type StatusFilter = 'all' | 'ENTRY' | 'EXIT';
type SourceFilter = 'LIVE' | 'TEST VIDEO' | 'all';

const NAVY = '#1A1D21';
const BLUE = '#2563EB';
const GREEN = '#16A34A';
const AMBER = '#B7791F';
const RED = '#DC2626';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const PAGE_LIMIT = 500;
const COLUMNS =
  'id, timestamp, exit_timestamp, duration_seconds, vehicle_type, bay, status, confidence, track_id, source, reservation_id, match_status, transaction_id';

// ---------------------------------------------------------------------------
// Payment of the car in a log: read from its reservation (reserved customer
// or walk-in -- both live in `reservation`). Same rule as every earnings
// report (src/lib/earnings.ts + collectedAmount): money counts only when PAID
// and not cancelled; a Premium upgrade not yet collected is not counted.
// ---------------------------------------------------------------------------

type PaymentRecord = {
  price: number | string | null;
  status?: string | null;
  payment_status?: string | null;
  payment_method?: string | null;
  addon_amount?: number | string | null;
  addon_paid_at?: string | null;
  voucher_applied?: number | string | null;
};

type PaymentInfo =
  | { kind: 'paid'; amount: number; method: string | null; credit: number; pendingAddon: number; price: number }
  | { kind: 'unpaid'; amount: number; price: number }
  | { kind: 'cancelled'; price: number }
  | { kind: 'none' };

const PAY_COLUMNS_FULL = 'id, price, status, payment_status, payment_method, addon_amount, addon_paid_at, voucher_applied';
const PAY_COLUMNS_BASE = 'id, price, status, payment_status, payment_method';

function toNum(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function paymentOf(r: PaymentRecord | null | undefined, walkinPrice?: number | string | null): PaymentInfo {
  if (!r) return { kind: 'none' };
  // Walk-in price normally lives on the reservation too; fall back to the
  // synced walkin_transactions copy if it's missing there.
  const price = toNum(r.price) > 0 ? toNum(r.price) : toNum(walkinPrice);
  if (isCancelled(r.status)) return { kind: 'cancelled', price };
  if (isPaid(r.payment_status)) {
    const addon = toNum(r.addon_amount);
    const pendingAddon = addon > 0 && !r.addon_paid_at ? addon : 0;
    return {
      kind: 'paid',
      amount: collectedAmount({ price, addon_amount: r.addon_amount, addon_paid_at: r.addon_paid_at }),
      method: r.payment_method ?? null,
      credit: Math.min(toNum(r.voucher_applied), price),
      pendingAddon,
      price,
    };
  }
  if (price > 0) return { kind: 'unpaid', amount: price, price };
  return { kind: 'none' };
}

function fmtPeso(n: number) {
  return `₱${n.toLocaleString('en-PH', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

// Payments for many logs at once (200 ids per request). Errors leave the
// map empty for those ids -- the list still shows, just without amounts.
async function fetchPayments(ids: number[]): Promise<Map<number, PaymentInfo>> {
  const out = new Map<number, PaymentInfo>();
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += 200) {
    const chunk = unique.slice(i, i + 200);
    const query = (cols: string) => supabase.from('reservation').select(cols).in('id', chunk);
    let res = await query(PAY_COLUMNS_FULL);
    // Older database without the upgrade/voucher columns.
    if (res.error?.code === '42703') res = await query(PAY_COLUMNS_BASE);
    if (res.error) {
      console.log('[detection-logs] could not load payments:', res.error.message);
      continue;
    }
    const rows = (res.data ?? []) as unknown as (PaymentRecord & { id: number })[];

    // Walk-ins with no price on the reservation: use walkin_transactions.
    const noPrice = rows.filter((r) => toNum(r.price) <= 0).map((r) => r.id);
    const walkinPrice = new Map<number, number>();
    if (noPrice.length) {
      const { data: wt } = await supabase
        .from('walkin_transactions')
        .select('reservation_id, price')
        .in('reservation_id', noPrice);
      ((wt ?? []) as { reservation_id: number | null; price: number | null }[]).forEach((w) => {
        if (w.reservation_id != null && toNum(w.price) > 0) walkinPrice.set(w.reservation_id, toNum(w.price));
      });
    }
    rows.forEach((r) => out.set(r.id, paymentOf(r, walkinPrice.get(r.id))));
  }
  return out;
}

function fmtDate(d: Date) {
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}
function fmtTime(d: Date) {
  const h = d.getHours();
  return `${h % 12 === 0 ? 12 : h % 12}:${String(d.getMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}
function fmtDuration(totalSeconds: number) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}
function startOfDay(d: Date) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}
function addDays(d: Date, n: number) {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
}
function addHours(d: Date, n: number) {
  const x = new Date(d);
  x.setHours(x.getHours() + n);
  return x;
}

function presetRange(preset: Exclude<Preset, 'custom'>, nowMs: number): { from: Date; to: Date | null } {
  const now = new Date(nowMs);
  if (preset === 'today') return { from: startOfDay(now), to: null };
  if (preset === '30d') return { from: addDays(now, -30), to: null };
  return { from: addDays(now, -7), to: null };
}

export default function DetectionLogsScreen(): React.ReactElement {
  const [shopId, setShopId] = useState<number | null>(null);
  const [shopError, setShopError] = useState<string | null>(null);

  const [preset, setPreset] = useState<Preset>('7d');
  const [customFrom, setCustomFrom] = useState<Date>(() => startOfDay(addDays(new Date(), -7)));
  const [customTo, setCustomTo] = useState<Date>(() => addHours(startOfDay(new Date()), 24));
  const [matchFilter, setMatchFilter] = useState<MatchFilter>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [bayFilter, setBayFilter] = useState<string>('all');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('LIVE');
  const [filterOpen, setFilterOpen] = useState(false);

  const [logs, setLogs] = useState<BayLog[]>([]);
  const [payments, setPayments] = useState<Map<number, PaymentInfo>>(() => new Map());
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [selected, setSelected] = useState<BayLog | null>(null);

  // Presets are relative to "now": move them along once a minute.
  const minuteNow = Math.floor(now / 60000) * 60000;
  const range = useMemo(
    () => (preset === 'custom' ? { from: customFrom, to: customTo as Date | null } : presetRange(preset, minuteNow)),
    [preset, customFrom, customTo, minuteNow]
  );

  // ---- shop of the logged-in admin (same rule as the dashboard) ----------
  useEffect(() => {
    (async () => {
      const { data: auth } = await supabase.auth.getUser();
      const uid = auth?.user?.id;
      if (!uid) {
        setShopError('Not signed in.');
        setLoading(false);
        return;
      }
      const { data, error: e } = await supabase
        .from('shop_profile_setup')
        .select('id')
        .eq('owner_id', uid)
        .maybeSingle();
      if (e || !data) {
        setShopError('No shop found for this account.');
        setLoading(false);
        return;
      }
      setShopId(data.id);
    })();
  }, []);

  // ---- fetch -------------------------------------------------------------
  const fetchLogs = useCallback(async () => {
    if (!shopId) return;
    let q = supabase
      .from('bay_logs')
      .select(COLUMNS)
      .eq('shop_id', shopId)
      .gte('timestamp', range.from.toISOString())
      .order('timestamp', { ascending: false })
      .order('id', { ascending: false })
      .limit(PAGE_LIMIT);
    if (range.to) q = q.lt('timestamp', range.to.toISOString());
    if (matchFilter !== 'all') q = q.eq('match_status', matchFilter);
    if (statusFilter !== 'all') q = q.eq('status', statusFilter);
    if (bayFilter !== 'all') q = q.eq('bay', bayFilter);
    if (sourceFilter !== 'all') q = q.eq('source', sourceFilter);

    const { data, error: e } = await q;
    if (e) {
      setError(
        e.code === '42P01' || e.code === 'PGRST205'
          ? 'Detection logs are not set up yet (run supabase/sql/2026-12_detection_logs.sql).'
          : e.message
      );
    } else {
      const rows = (data ?? []) as unknown as BayLog[];
      const pay = await fetchPayments(rows.map((l) => l.reservation_id).filter((id): id is number => id != null));
      setError(null);
      setPayments(pay);
      setLogs(rows);
    }
    setLoading(false);
    setRefreshing(false);
  }, [shopId, range, matchFilter, statusFilter, bayFilter, sourceFilter]);

  // Fetch whenever the filters change (deferred so state is only set from
  // the async callback, never synchronously inside the effect).
  useEffect(() => {
    const t = setTimeout(fetchLogs, 0);
    return () => clearTimeout(t);
  }, [fetchLogs]);

  // Live: the Pi syncs every ~5 s; realtime + a slow poll as a fallback.
  useEffect(() => {
    if (!shopId) return;
    const channel = supabase
      .channel('admin-detection-logs')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'bay_logs' }, () => fetchLogs())
      // a payment marked paid / an upgrade collected shows up right away
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'reservation', filter: `shop_id=eq.${shopId}` },
        () => fetchLogs()
      )
      .subscribe();
    const poll = setInterval(fetchLogs, 15000);
    return () => {
      clearInterval(poll);
      supabase.removeChannel(channel);
    };
  }, [shopId, fetchLogs]);

  // "Inside for ..." ticks without refetching.
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(id);
  }, []);

  const bayOptions = useMemo(() => {
    const names = Array.from(new Set(logs.map((l) => l.bay)));
    if (bayFilter !== 'all' && !names.includes(bayFilter)) names.push(bayFilter);
    return names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }, [logs, bayFilter]);

  const summary = useMemo(() => {
    const reserved = logs.filter((l) => l.match_status === 'Reserved').length;
    const inside = logs.filter((l) => l.status === 'ENTRY').length;
    // one reservation can have more than one log (car left and came back):
    // count its payment once
    let collected = 0;
    new Set(logs.map((l) => l.reservation_id).filter((id): id is number => id != null)).forEach((id) => {
      const p = payments.get(id);
      if (p?.kind === 'paid') collected += p.amount;
    });
    return { total: logs.length, reserved, walkin: logs.length - reserved, inside, collected };
  }, [logs, payments]);

  const rangeLabel =
    preset === 'today'
      ? 'Today'
      : preset === '7d'
        ? 'Last 7 days'
        : preset === '30d'
          ? 'Last 30 days'
          : `${fmtDate(customFrom)} ${fmtTime(customFrom)} – ${fmtDate(customTo)} ${fmtTime(customTo)}`;

  // ---- render ------------------------------------------------------------
  const renderItem = ({ item }: { item: BayLog }) => {
    const entered = new Date(item.timestamp);
    const left = item.exit_timestamp ? new Date(item.exit_timestamp) : null;
    const inside = item.status === 'ENTRY';
    const duration = inside
      ? fmtDuration((now - entered.getTime()) / 1000)
      : item.duration_seconds != null
        ? fmtDuration(item.duration_seconds)
        : '—';
    const reserved = item.match_status === 'Reserved';
    const pay: PaymentInfo | undefined = item.reservation_id != null ? payments.get(item.reservation_id) : undefined;

    return (
      <View style={styles.card}>
        <View style={styles.cardTop}>
          <View style={styles.bayPill}>
            <Ionicons name="car-sport-outline" size={14} color={BLUE} />
            <Text style={styles.bayPillText}>{item.bay}</Text>
          </View>
          <Text style={styles.vehicleText}>{item.vehicle_type}</Text>
          <View style={[styles.badge, { backgroundColor: (reserved ? BLUE : AMBER) + '1A' }]}>
            <Text style={[styles.badgeText, { color: reserved ? BLUE : AMBER }]}>
              {reserved ? 'Reserved' : 'Walk-in'}
            </Text>
          </View>
        </View>

        <Text style={styles.dateText}>{fmtDate(entered)}</Text>

        <View style={styles.timesRow}>
          <View style={styles.timeCol}>
            <Text style={styles.timeLabel}>Entry</Text>
            <Text style={styles.timeValue}>{fmtTime(entered)}</Text>
          </View>
          <Ionicons name="arrow-forward" size={16} color="#9CA3AF" />
          <View style={styles.timeCol}>
            <Text style={styles.timeLabel}>Exit</Text>
            {left ? (
              <Text style={styles.timeValue}>{fmtTime(left)}</Text>
            ) : (
              <Text style={[styles.timeValue, { color: GREEN }]}>Still in bay</Text>
            )}
          </View>
          <View style={styles.timeCol}>
            <Text style={styles.timeLabel}>Duration</Text>
            <Text style={styles.timeValue}>{duration}</Text>
          </View>
        </View>

        <View style={styles.payRow}>
          <Text style={styles.timeLabel}>Amount paid</Text>
          <PaymentText pay={pay} />
        </View>

        <TouchableOpacity style={styles.detailsBtn} onPress={() => setSelected(item)}>
          <Text style={styles.detailsBtnText}>View details</Text>
          <Ionicons name="chevron-forward" size={16} color={BLUE} />
        </TouchableOpacity>
      </View>
    );
  };

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <TouchableOpacity style={styles.backButton} onPress={() => router.back()}>
          <Ionicons name="arrow-back" size={24} color="#FFFFFF" />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Detection Logs</Text>
        <TouchableOpacity style={styles.backButton} onPress={() => setFilterOpen(true)}>
          <Ionicons name="options-outline" size={22} color="#FFFFFF" />
        </TouchableOpacity>
      </View>

      {/* quick range chips */}
      <View style={styles.chipsRow}>
        {(
          [
            ['today', 'Today'],
            ['7d', '7 days'],
            ['30d', '30 days'],
            ['custom', 'Custom'],
          ] as [Preset, string][]
        ).map(([key, label]) => (
          <TouchableOpacity
            key={key}
            style={[styles.chip, preset === key && styles.chipActive]}
            onPress={() => {
              setPreset(key);
              if (key === 'custom') setFilterOpen(true);
            }}
          >
            <Text style={[styles.chipText, preset === key && styles.chipTextActive]}>{label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <View style={styles.summaryRow}>
        <Text style={styles.rangeText} numberOfLines={1}>
          {rangeLabel}
          {sourceFilter !== 'LIVE' ? ` · ${sourceFilter === 'all' ? 'All sources' : 'Test video'}` : ''}
        </Text>
        <Text style={styles.summaryText}>
          {summary.total} vehicles · {summary.reserved} reserved · {summary.walkin} walk-in
          {summary.inside ? ` · ${summary.inside} in bay now` : ''}
        </Text>
        <Text style={styles.summaryText}>
          Total paid: <Text style={styles.summaryStrong}>{fmtPeso(summary.collected)}</Text>
        </Text>
      </View>

      {shopError || error ? (
        <View style={styles.center}>
          <Ionicons name="alert-circle-outline" size={36} color="#DC2626" />
          <Text style={styles.errorText}>{shopError || error}</Text>
        </View>
      ) : loading ? (
        <View style={styles.center}>
          <ActivityIndicator color={BLUE} />
        </View>
      ) : (
        <FlatList
          data={logs}
          keyExtractor={(l) => String(l.id)}
          renderItem={renderItem}
          contentContainerStyle={{ padding: 16, paddingBottom: 40 }}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => {
                setRefreshing(true);
                fetchLogs();
              }}
            />
          }
          ListEmptyComponent={
            <View style={styles.center}>
              <Ionicons name="videocam-off-outline" size={36} color="#9CA3AF" />
              <Text style={styles.emptyText}>No vehicles detected in this period.</Text>
            </View>
          }
          ListFooterComponent={
            logs.length >= PAGE_LIMIT ? (
              <Text style={styles.footerText}>
                Showing the latest {PAGE_LIMIT}. Narrow the date filter to see older ones.
              </Text>
            ) : null
          }
        />
      )}

      <FilterModal
        visible={filterOpen}
        onClose={() => setFilterOpen(false)}
        preset={preset}
        setPreset={setPreset}
        customFrom={customFrom}
        setCustomFrom={setCustomFrom}
        customTo={customTo}
        setCustomTo={setCustomTo}
        matchFilter={matchFilter}
        setMatchFilter={setMatchFilter}
        statusFilter={statusFilter}
        setStatusFilter={setStatusFilter}
        bayFilter={bayFilter}
        setBayFilter={setBayFilter}
        bayOptions={bayOptions}
        sourceFilter={sourceFilter}
        setSourceFilter={setSourceFilter}
      />

      {/* keyed by log id: a new log mounts a fresh modal with fresh state */}
      <DetailsModal key={selected?.id ?? 'none'} log={selected} now={now} onClose={() => setSelected(null)} />
    </View>
  );
}

function PaymentText({ pay }: { pay: PaymentInfo | undefined }) {
  if (!pay || pay.kind === 'none') {
    return <Text style={[styles.payValue, { color: '#9CA3AF' }]}>—</Text>;
  }
  if (pay.kind === 'paid') {
    return (
      <Text style={[styles.payValue, { color: GREEN }]} numberOfLines={1}>
        {fmtPeso(pay.amount)}
        {pay.method ? <Text style={styles.payMethod}>{` · ${pay.method}`}</Text> : null}
      </Text>
    );
  }
  if (pay.kind === 'unpaid') {
    return <Text style={[styles.payValue, { color: RED }]}>Unpaid · {fmtPeso(pay.amount)}</Text>;
  }
  return <Text style={[styles.payValue, { color: '#6B7280' }]}>Cancelled</Text>;
}

// ---------------------------------------------------------------------------
// Filter modal (date + time range, bay, reserved/walk-in, inside/left, source)
// ---------------------------------------------------------------------------

function Stepper({
  label,
  value,
  onMinus,
  onPlus,
}: {
  label: string;
  value: string;
  onMinus: () => void;
  onPlus: () => void;
}) {
  return (
    <View style={styles.stepper}>
      <Text style={styles.stepperLabel}>{label}</Text>
      <View style={styles.stepperRow}>
        <TouchableOpacity style={styles.stepBtn} onPress={onMinus}>
          <Ionicons name="chevron-back" size={18} color={NAVY} />
        </TouchableOpacity>
        <Text style={styles.stepValue}>{value}</Text>
        <TouchableOpacity style={styles.stepBtn} onPress={onPlus}>
          <Ionicons name="chevron-forward" size={18} color={NAVY} />
        </TouchableOpacity>
      </View>
    </View>
  );
}

function Segments<T extends string>({
  options,
  value,
  onChange,
}: {
  options: [T, string][];
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <View style={styles.segments}>
      {options.map(([key, label]) => (
        <TouchableOpacity
          key={key}
          style={[styles.chip, value === key && styles.chipActive]}
          onPress={() => onChange(key)}
        >
          <Text style={[styles.chipText, value === key && styles.chipTextActive]}>{label}</Text>
        </TouchableOpacity>
      ))}
    </View>
  );
}

function FilterModal(props: {
  visible: boolean;
  onClose: () => void;
  preset: Preset;
  setPreset: (p: Preset) => void;
  customFrom: Date;
  setCustomFrom: (d: Date) => void;
  customTo: Date;
  setCustomTo: (d: Date) => void;
  matchFilter: MatchFilter;
  setMatchFilter: (v: MatchFilter) => void;
  statusFilter: StatusFilter;
  setStatusFilter: (v: StatusFilter) => void;
  bayFilter: string;
  setBayFilter: (v: string) => void;
  bayOptions: string[];
  sourceFilter: SourceFilter;
  setSourceFilter: (v: SourceFilter) => void;
}) {
  const { customFrom, customTo, setCustomFrom, setCustomTo } = props;

  // keep From before To
  const setFrom = (d: Date) => {
    props.setPreset('custom');
    setCustomFrom(d);
    if (d >= customTo) setCustomTo(addHours(d, 1));
  };
  const setTo = (d: Date) => {
    props.setPreset('custom');
    setCustomTo(d);
    if (d <= customFrom) setCustomFrom(addHours(d, -1));
  };

  return (
    <Modal visible={props.visible} transparent animationType="slide" onRequestClose={props.onClose} statusBarTranslucent>
      <View style={styles.modalBackdrop}>
        <View style={styles.sheet}>
          <View style={styles.sheetHeader}>
            <Text style={styles.sheetTitle}>Filter logs</Text>
            <TouchableOpacity onPress={props.onClose}>
              <Ionicons name="close" size={24} color={NAVY} />
            </TouchableOpacity>
          </View>
          <ScrollView showsVerticalScrollIndicator={false}>
            <Text style={styles.sectionLabel}>Date & time</Text>
            <Segments
              options={[
                ['today', 'Today'],
                ['7d', '7 days'],
                ['30d', '30 days'],
                ['custom', 'Custom'],
              ]}
              value={props.preset}
              onChange={props.setPreset}
            />
            {props.preset === 'custom' && (
              <View style={styles.customBox}>
                <Text style={styles.customHeading}>From</Text>
                <View style={styles.stepperPair}>
                  <Stepper
                    label="Date"
                    value={fmtDate(customFrom)}
                    onMinus={() => setFrom(addDays(customFrom, -1))}
                    onPlus={() => setFrom(addDays(customFrom, 1))}
                  />
                  <Stepper
                    label="Time"
                    value={fmtTime(customFrom)}
                    onMinus={() => setFrom(addHours(customFrom, -1))}
                    onPlus={() => setFrom(addHours(customFrom, 1))}
                  />
                </View>
                <Text style={styles.customHeading}>To</Text>
                <View style={styles.stepperPair}>
                  <Stepper
                    label="Date"
                    value={fmtDate(customTo)}
                    onMinus={() => setTo(addDays(customTo, -1))}
                    onPlus={() => setTo(addDays(customTo, 1))}
                  />
                  <Stepper
                    label="Time"
                    value={fmtTime(customTo)}
                    onMinus={() => setTo(addHours(customTo, -1))}
                    onPlus={() => setTo(addHours(customTo, 1))}
                  />
                </View>
              </View>
            )}

            <Text style={styles.sectionLabel}>Customer</Text>
            <Segments
              options={[
                ['all', 'All'],
                ['Reserved', 'Reserved'],
                ['Walk-in', 'Walk-in'],
              ]}
              value={props.matchFilter}
              onChange={props.setMatchFilter}
            />

            <Text style={styles.sectionLabel}>Status</Text>
            <Segments
              options={[
                ['all', 'All'],
                ['ENTRY', 'Still in bay'],
                ['EXIT', 'Left'],
              ]}
              value={props.statusFilter}
              onChange={props.setStatusFilter}
            />

            <Text style={styles.sectionLabel}>Bay</Text>
            <Segments
              options={[['all', 'All bays'] as [string, string], ...props.bayOptions.map((b) => [b, b] as [string, string])]}
              value={props.bayFilter}
              onChange={props.setBayFilter}
            />

            <Text style={styles.sectionLabel}>Source</Text>
            <Segments
              options={[
                ['LIVE', 'Live CCTV'],
                ['TEST VIDEO', 'Test video'],
                ['all', 'All'],
              ]}
              value={props.sourceFilter}
              onChange={props.setSourceFilter}
            />
          </ScrollView>
          <TouchableOpacity style={styles.applyBtn} onPress={props.onClose}>
            <Text style={styles.applyBtnText}>Done</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// View details: the log + what staff recorded for that car (the official
// record): reserved customer & booking, or the walk-in's service & price.
// ---------------------------------------------------------------------------

type ReservationInfo = PaymentRecord & {
  id: number;
  customer_id: string | null;
  customer_name: string | null;
  vehicle_type: string | null;
  service_type: string | null;
  scheduled_at: string | null;
};

function DetailRow({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <View style={styles.detailRow}>
      <Text style={styles.detailLabel}>{label}</Text>
      <Text style={[styles.detailValue, color ? { color } : null]}>{value}</Text>
    </View>
  );
}

function DetailsModal({ log, now, onClose }: { log: BayLog | null; now: number; onClose: () => void }) {
  const [res, setRes] = useState<ReservationInfo | null>(null);
  const [walkinPrice, setWalkinPrice] = useState<number | null>(null);
  const [walkinService, setWalkinService] = useState<string | null>(null);
  const [loading, setLoading] = useState(() => !!log?.reservation_id);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    if (!log?.reservation_id) return;
    let alive = true;
    (async () => {
      const { data } = await supabase.from('reservation').select('*').eq('id', log.reservation_id).maybeSingle();
      if (!alive) return;
      if (!data) setMissing(true);
      else setRes(data as ReservationInfo);
      if (log.match_status === 'Walk-in') {
        const { data: wt } = await supabase
          .from('walkin_transactions')
          .select('*')
          .eq('reservation_id', log.reservation_id)
          .maybeSingle();
        if (!alive) return;
        if (wt) {
          setWalkinPrice((wt as any).price ?? null);
          setWalkinService((wt as any).service_type ?? null);
        }
      }
      setLoading(false);
    })();
    return () => {
      alive = false;
    };
  }, [log]);

  if (!log) return null;
  const entered = new Date(log.timestamp);
  const left = log.exit_timestamp ? new Date(log.exit_timestamp) : null;
  const reserved = log.match_status === 'Reserved';
  const service = res?.service_type || walkinService;
  const pay = paymentOf(res, walkinPrice);
  const price = pay.kind === 'none' ? 0 : pay.price;
  const processed = !!service || log.transaction_id != null;

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <View style={styles.modalBackdrop}>
        <View style={styles.sheet}>
          <View style={styles.sheetHeader}>
            <Text style={styles.sheetTitle}>Detection details</Text>
            <TouchableOpacity onPress={onClose}>
              <Ionicons name="close" size={24} color={NAVY} />
            </TouchableOpacity>
          </View>
          <ScrollView showsVerticalScrollIndicator={false}>
            <View style={[styles.typeBanner, { backgroundColor: (reserved ? BLUE : AMBER) + '14' }]}>
              <Ionicons
                name={reserved ? 'calendar-outline' : 'walk-outline'}
                size={22}
                color={reserved ? BLUE : AMBER}
              />
              <Text style={[styles.typeBannerText, { color: reserved ? BLUE : AMBER }]}>
                {reserved ? 'Reserved customer' : 'New walk-in'}
              </Text>
            </View>

            <Text style={styles.sectionLabel}>Camera record</Text>
            <DetailRow label="Bay" value={log.bay} />
            <DetailRow label="Vehicle" value={log.vehicle_type} />
            <DetailRow label="Entry" value={`${fmtDate(entered)} ${fmtTime(entered)}`} />
            <DetailRow
              label="Exit"
              value={left ? `${fmtDate(left)} ${fmtTime(left)}` : 'Still in bay'}
              color={left ? undefined : GREEN}
            />
            <DetailRow
              label="Duration"
              value={
                left
                  ? log.duration_seconds != null
                    ? fmtDuration(log.duration_seconds)
                    : '—'
                  : fmtDuration((now - entered.getTime()) / 1000)
              }
            />
            <DetailRow
              label="Confidence"
              value={log.confidence != null ? `${Math.round(log.confidence * 100)}%` : '—'}
            />
            <DetailRow label="Source" value={log.source === 'LIVE' ? 'Live CCTV' : 'Test video'} />
            <DetailRow label="Log #" value={`${log.id}${log.track_id != null ? ` · track ${log.track_id}` : ''}`} />

            <Text style={styles.sectionLabel}>{reserved ? 'Reservation' : 'Walk-in'}</Text>
            {!log.reservation_id ? (
              <Text style={styles.noteText}>No reservation or walk-in record was linked to this detection.</Text>
            ) : loading ? (
              <ActivityIndicator color={BLUE} style={{ marginVertical: 12 }} />
            ) : missing ? (
              <Text style={styles.noteText}>Record #{log.reservation_id} no longer exists.</Text>
            ) : (
              <>
                {reserved && <DetailRow label="Customer" value={res?.customer_name || '—'} />}
                {reserved && res?.scheduled_at && (
                  <DetailRow
                    label="Booked for"
                    value={`${fmtDate(new Date(res.scheduled_at))} ${fmtTime(new Date(res.scheduled_at))}`}
                  />
                )}
                <DetailRow label="Record #" value={String(log.reservation_id)} />
                <DetailRow label="Service" value={service || 'Not yet processed by staff'} />
                {price > 0 && <DetailRow label="Price" value={fmtPeso(price)} />}
                <DetailRow
                  label="Amount paid"
                  value={
                    pay.kind === 'paid'
                      ? fmtPeso(pay.amount)
                      : pay.kind === 'unpaid'
                        ? `Unpaid (${fmtPeso(pay.amount)} due)`
                        : pay.kind === 'cancelled'
                          ? 'Cancelled — not counted'
                          : '—'
                  }
                  color={pay.kind === 'paid' ? GREEN : pay.kind === 'unpaid' ? RED : undefined}
                />
                {pay.kind === 'paid' && pay.credit > 0 && (
                  <>
                    <DetailRow label="Paid with store credit" value={fmtPeso(pay.credit)} />
                    <DetailRow
                      label={`Paid via ${pay.method && pay.method !== 'Store Credit' ? pay.method : 'GCash'}`}
                      value={fmtPeso(Math.max(0, pay.amount - pay.credit))}
                    />
                  </>
                )}
                {pay.kind === 'paid' && pay.pendingAddon > 0 && (
                  <DetailRow
                    label="Premium upgrade"
                    value={`${fmtPeso(pay.pendingAddon)} not yet collected`}
                    color={AMBER}
                  />
                )}
                {res?.status && <DetailRow label="Status" value={res.status} />}
                {res?.payment_status && (
                  <DetailRow
                    label="Payment"
                    value={`${res.payment_status}${res.payment_method ? ` · ${res.payment_method}` : ''}`}
                  />
                )}
                {log.transaction_id != null && (
                  <DetailRow label="Transaction #" value={String(log.transaction_id)} />
                )}
                {!processed && (
                  <Text style={styles.noteText}>Staff hasn&apos;t entered the service for this car yet.</Text>
                )}
              </>
            )}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#F4F5F7' },
  header: {
    backgroundColor: NAVY,
    paddingTop: 50,
    paddingBottom: 20,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomLeftRadius: 20,
    borderBottomRightRadius: 20,
  },
  backButton: { width: 40, height: 40, justifyContent: 'center', alignItems: 'center' },
  headerTitle: { fontSize: 18, fontWeight: '700', color: '#FFFFFF' },

  chipsRow: { flexDirection: 'row', paddingHorizontal: 16, paddingTop: 14, gap: 8 },
  chip: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 20,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E5E7EB',
  },
  chipActive: { backgroundColor: NAVY, borderColor: NAVY },
  chipText: { fontSize: 13, fontWeight: '600', color: '#4B5563' },
  chipTextActive: { color: '#FFFFFF' },

  summaryRow: { paddingHorizontal: 16, paddingTop: 12 },
  rangeText: { fontSize: 13, fontWeight: '700', color: NAVY },
  summaryText: { fontSize: 12, color: '#6B7280', marginTop: 2 },
  summaryStrong: { fontWeight: '700', color: GREEN },

  center: { alignItems: 'center', justifyContent: 'center', padding: 40, gap: 10 },
  errorText: { color: '#DC2626', textAlign: 'center', fontSize: 13 },
  emptyText: { color: '#6B7280', fontSize: 13 },
  footerText: { color: '#6B7280', fontSize: 12, textAlign: 'center', marginTop: 8 },

  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 14,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: '#ECEEF1',
  },
  cardTop: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  bayPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: BLUE + '14',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
  },
  bayPillText: { color: BLUE, fontWeight: '700', fontSize: 12 },
  vehicleText: { flex: 1, fontWeight: '700', fontSize: 15, color: NAVY },
  badge: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 12 },
  badgeText: { fontWeight: '700', fontSize: 12 },
  dateText: { color: '#6B7280', fontSize: 12, marginTop: 8 },
  timesRow: { flexDirection: 'row', alignItems: 'center', marginTop: 6, gap: 10 },
  timeCol: { flex: 1 },
  timeLabel: { fontSize: 11, color: '#9CA3AF' },
  timeValue: { fontSize: 14, fontWeight: '600', color: NAVY, marginTop: 2 },
  payRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 10,
    gap: 10,
  },
  payValue: { fontSize: 14, fontWeight: '700', flexShrink: 1, textAlign: 'right' },
  payMethod: { fontSize: 12, fontWeight: '600', color: '#6B7280' },
  detailsBtn: {
    marginTop: 12,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: '#F1F2F4',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 4,
  },
  detailsBtnText: { color: BLUE, fontWeight: '700', fontSize: 13 },

  modalBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'flex-end' },
  sheet: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    padding: 20,
    paddingBottom: 32,
    maxHeight: '88%',
  },
  sheetHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  sheetTitle: { fontSize: 17, fontWeight: '700', color: NAVY },
  sectionLabel: { fontSize: 12, fontWeight: '700', color: '#6B7280', marginTop: 16, marginBottom: 8, textTransform: 'uppercase' },
  segments: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  customBox: { marginTop: 12, backgroundColor: '#F9FAFB', borderRadius: 12, padding: 12 },
  customHeading: { fontSize: 13, fontWeight: '700', color: NAVY, marginTop: 4, marginBottom: 6 },
  stepperPair: { flexDirection: 'row', gap: 10, marginBottom: 6 },
  stepper: { flex: 1 },
  stepperLabel: { fontSize: 11, color: '#9CA3AF', marginBottom: 4 },
  stepperRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#E5E7EB',
  },
  stepBtn: { padding: 8 },
  stepValue: { flex: 1, textAlign: 'center', fontSize: 13, fontWeight: '600', color: NAVY },
  applyBtn: { backgroundColor: NAVY, borderRadius: 12, paddingVertical: 14, alignItems: 'center', marginTop: 16 },
  applyBtnText: { color: '#FFFFFF', fontWeight: '700', fontSize: 15 },

  typeBanner: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 14, borderRadius: 12, marginTop: 4 },
  typeBannerText: { fontSize: 16, fontWeight: '700' },
  detailRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: '#F3F4F6',
    gap: 12,
  },
  detailLabel: { color: '#6B7280', fontSize: 13 },
  detailValue: { color: NAVY, fontSize: 13, fontWeight: '600', flexShrink: 1, textAlign: 'right' },
  noteText: { color: '#6B7280', fontSize: 12, marginTop: 8 },
});
