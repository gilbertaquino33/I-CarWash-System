import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Animated,
  BackHandler,
  Easing,
  Image,
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { countsAsEarning } from '../../lib/earnings';
import { COLLECTED_COLUMNS, collectedAmount } from '../../lib/pricing';
import { supabase } from '../../lib/supabase';

interface ReservationRow {
  customer_id: string | null;
  shop_id: number;
  vehicle_type: string;
  service_type: string;
  status: string;
  payment_status: string | null;
  created_at: string;
  reservation_date: string;
  price: number | null;
}

const NAVY = '#1A1D21';
const BLUE = '#2563EB';
const BLUE_LIGHT = '#93B4FB';
const ERROR = '#DC2626';

// The DB stores a cancelled reservation as "Voided"; the admin UI always
// shows it as "Cancelled" (red).
function displayStatus(status: string) {
  return status === 'Voided' || status === 'Cancelled' ? 'Cancelled' : status;
}
function statusBadgeColors(status: string): { bg: string; fg: string } {
  if (status === 'Voided' || status === 'Cancelled') return { bg: '#FCECEC', fg: ERROR };
  if (status === 'Completed') return { bg: '#E7F6EC', fg: '#16A34A' };
  if (status === 'Washing') return { bg: '#E4EDFF', fg: BLUE };
  return { bg: '#FBF0DE', fg: '#B7791F' };
}

// Frosted-glass button treatment (same as burger/avatar on the Customer screens)
const GLASS_BG = 'rgba(255,255,255,0.12)';
const GLASS_BORDER = 'rgba(255,255,255,0.25)';


const CARWASH_HERO_IMAGE =
  'https://tse3.mm.bing.net/th/id/OIP.EMfeqny35d1Sk_oL_q8wOwHaE5?r=0&pid=Api&h=220&P=0';

const formatPeso = (amount: number) => {
  return `₱${amount.toLocaleString('en-PH', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
};

function createFreshChannel(channelName: string) {
  const topic = `realtime:${channelName}`;
  const existing = supabase.getChannels().find((ch) => ch.topic === topic);
  if (existing) {
    supabase.removeChannel(existing);
  }
  return supabase.channel(channelName);
}

interface ConfirmState {
  visible: boolean;
  title: string;
  message: string;
  confirmLabel: string;
  destructive?: boolean;
  onConfirm: () => void;
}

const initialConfirm: ConfirmState = {
  visible: false,
  title: '',
  message: '',
  confirmLabel: 'OK',
  onConfirm: () => {},
};

interface FeedbackState {
  visible: boolean;
  title: string;
  message: string;
}

const initialFeedback: FeedbackState = { visible: false, title: '', message: '' };

function ConfirmModal({ state, onCancel }: { state: ConfirmState; onCancel: () => void }) {
  return (
    <Modal visible={state.visible} transparent animationType="fade" statusBarTranslucent>
      <View style={styles.confirmOverlay}>
        <View style={styles.confirmCard}>
          <View style={[styles.confirmIconWrap, { backgroundColor: state.destructive ? '#FCECEC' : '#E4EDFF' }]}>
            <Ionicons
              name={state.destructive ? 'alert-circle' : 'help-circle'}
              size={28}
              color={state.destructive ? ERROR : BLUE}
            />
          </View>
          <Text style={styles.confirmTitle}>{state.title}</Text>
          <Text style={styles.confirmMessage}>{state.message}</Text>
          <View style={styles.confirmBtnRow}>
            <TouchableOpacity style={[styles.confirmBtn, styles.confirmBtnGhost]} onPress={onCancel} activeOpacity={0.8}>
              <Text style={styles.confirmBtnGhostText}>Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.confirmBtn, { backgroundColor: state.destructive ? ERROR : BLUE }]}
              onPress={state.onConfirm}
              activeOpacity={0.85}
            >
              <Text style={styles.confirmBtnText}>{state.confirmLabel}</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

function FeedbackModal({ state, onClose }: { state: FeedbackState; onClose: () => void }) {
  return (
    <Modal visible={state.visible} transparent animationType="fade" statusBarTranslucent>
      <View style={styles.confirmOverlay}>
        <View style={styles.confirmCard}>
          <View style={[styles.confirmIconWrap, { backgroundColor: '#FCECEC' }]}>
            <Ionicons name="close" size={26} color={ERROR} />
          </View>
          <Text style={styles.confirmTitle}>{state.title}</Text>
          <Text style={styles.confirmMessage}>{state.message}</Text>
          <TouchableOpacity style={[styles.confirmBtn, { backgroundColor: BLUE, flex: 0, alignSelf: 'stretch' }]} onPress={onClose} activeOpacity={0.85}>
            <Text style={styles.confirmBtnText}>OK</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

// ─────────────────────────────────────────
//  REUSABLE: Fade + slide-in wrapper for the dashboard body —
//  same entrance animation used on the Customer Registration card
//  and Customer Dashboard, so every "login → home" transition in
//  the app feels consistent.
// ─────────────────────────────────────────
function AnimatedCard({ children, style }: { children: React.ReactNode; style?: any }) {
  const cardOpacity = useRef(new Animated.Value(0)).current;
  const cardY = useRef(new Animated.Value(24)).current;

  useEffect(() => {
    Animated.parallel([
      Animated.timing(cardOpacity, {
        toValue: 1,
        duration: 420,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }),
      Animated.timing(cardY, {
        toValue: 0,
        duration: 420,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }),
    ]).start();
  }, []);

  return (
    <Animated.View style={[style, { opacity: cardOpacity, transform: [{ translateY: cardY }] }]}>
      {children}
    </Animated.View>
  );
}

// Dynamic Banner Slides
const PROMO_SLIDES = [
  {
    id: '1',
    label: 'SYSTEM STATUS',
    title: 'Active Monitoring',
    color: '#1A1D21',
    accentColor: '#F5C518',
    items: [
      { icon: 'car-outline', text: 'Dynamic Bays Active' },
      { icon: 'people-outline', text: 'Real-time Slots Tracking' },
    ],
  },
  {
    id: '2',
    label: 'PROMO',
    title: 'Full Wash ₱199',
    color: '#1E3A5F',
    accentColor: '#93B4FB',
    items: [
      { icon: 'water-outline', text: 'Exterior + Interior' },
      { icon: 'star-outline', text: 'Valid until July 31' },
    ],
  },
  {
    id: '3',
    label: 'NEW SERVICE',
    title: 'Engine Degreasing',
    color: '#3B1F6A',
    accentColor: '#C084FC',
    items: [
      { icon: 'build-outline', text: 'Deep clean engine bay' },
      { icon: 'pricetag-outline', text: 'Starting at ₱350' },
    ],
  },
  {
    id: '4',
    label: 'LOYALTY REWARD',
    title: '10th Wash Free!',
    color: '#14532D',
    accentColor: '#3FBE6E',
    items: [
      { icon: 'gift-outline', text: 'Stamp card program' },
      { icon: 'checkmark-circle-outline', text: 'Ask staff for details' },
    ],
  },
];

// Categories & Tools -- dating hiwalay na grid sa dashboard, ngayon
// nasa loob na ng burger menu drawer para mas malinis ang dashboard.
const ADMIN_CATEGORIES = [
  { icon: 'business-outline', label: 'Shop Setup', route: 'admin/shop-setup', color: BLUE },
  { icon: 'people-outline', label: 'Staff Management', route: 'admin/staff-management', color: '#16A34A' },
  { icon: 'bar-chart-outline', label: 'Reports', route: 'admin/reports', color: '#B7791F' },
  { icon: 'pricetags-outline', label: 'Service Packages', route: 'admin/services-management', color: '#7C3AED' },
] as const;

// LOCAL (PH) day. toISOString() is UTC, so "today" used to run 8 AM-8 AM PH time.
function localDateKey(d: Date = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function localStartOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

export default function HomeScreen() {

const ADMIN_CATEGORIES = [
  {
    icon: 'videocam-outline',
    label: 'Live Video',
    route: 'admin/live-video',
    color: '#DC2626',
  },

  {
    icon: 'list-outline',
    label: 'Detection Logs',
    route: 'admin/detection-logs',
    color: '#0EA5E9',
  },

  {
    icon: 'business-outline',
    label: 'Shop Setup',
    route: 'admin/shop-setup',
    color: BLUE,
  },

  {
    icon: 'people-outline',
    label: 'Staff Management',
    route: 'admin/staff-management',
    color: '#16A34A',
  },

  {
    icon: 'bar-chart-outline',
    label: 'Reports',
    route: 'admin/reports',
    color: '#B7791F',
  },

  {
    icon: 'pricetags-outline',
    label: 'Service Packages',
    route: 'admin/services-management',
    color: '#7C3AED',
  },
] as const;


  const { width } = useWindowDimensions();
  const CARD_WIDTH = width - 32;
  const DRAWER_WIDTH = width * 0.8;

  const scrollRef = useRef<ScrollView>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const autoScrollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const [profile, setProfile] = useState<{ full_name: string } | null>(null);

  
  const [ownerId, setOwnerId] = useState<string | null>(null);

  const [shopSetup, setShopSetup] = useState({
    shopId: null as number | null,
    shopName: 'I-CarWash System',
    location: 'Not Configured Yet',
    totalBays: 0,
  });

  const [hasShop, setHasShop] = useState(true); // optimistic default habang naglo-load pa

  const [occupiedBaysCount, setOccupiedBaysCount] = useState(0);
  const [reservations, setReservations] = useState<ReservationRow[]>([]);
  const [shops, setShops] = useState<{ id: number; name: string }[]>([]);
  const [loadingReservations, setLoadingReservations] = useState(true);

  // Drawer Visible States
  const [menuDrawerOpen, setMenuDrawerOpen] = useState(false);
  const [reservationDrawerOpen, setReservationDrawerOpen] = useState(false);
  const [profileDrawerOpen, setProfileDrawerOpen] = useState(false);

  // Animated Values for Horizontal Drawer Slide from Right (Pakaliwa)
  const menuAnim = useRef(new Animated.Value(DRAWER_WIDTH)).current;
  const reservationAnim = useRef(new Animated.Value(DRAWER_WIDTH)).current;
  const profileAnim = useRef(new Animated.Value(DRAWER_WIDTH)).current;
  const overlayFadeAnim = useRef(new Animated.Value(0)).current;

  const [homeServiceEarnings, setHomeServiceEarnings] = useState(0);
  const [homeServiceCarsToday, setHomeServiceCarsToday] = useState(0);

  // Modal States
  const [confirm, setConfirm] = useState<ConfirmState>(initialConfirm);
  const [feedback, setFeedback] = useState<FeedbackState>(initialFeedback);

  const closeConfirm = () => setConfirm((c) => ({ ...c, visible: false }));
  const closeFeedback = () => setFeedback((f) => ({ ...f, visible: false }));

  // Helper Smooth Drawer Animators
  const animateDrawer = (animVar: Animated.Value, toValue: number, callback?: () => void) => {
    Animated.parallel([
      Animated.timing(animVar, {
        toValue,
        duration: 280,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }),
      Animated.timing(overlayFadeAnim, {
        toValue: toValue === 0 ? 1 : 0,
        duration: 250,
        useNativeDriver: true,
      }),
    ]).start(() => {
      if (callback) callback();
    });
  };

  const openMenu = () => {
    setMenuDrawerOpen(true);
    animateDrawer(menuAnim, 0);
  };

  const closeMenu = (callback?: () => void) => {
    animateDrawer(menuAnim, DRAWER_WIDTH, () => {
      setMenuDrawerOpen(false);
      if (callback) callback();
    });
  };

  const openReservation = () => {
    setReservationDrawerOpen(true);
    animateDrawer(reservationAnim, 0);
  };

  const closeReservation = () => {
    animateDrawer(reservationAnim, DRAWER_WIDTH, () => {
      setReservationDrawerOpen(false);
    });
  };

  const openProfile = () => {
    setProfileDrawerOpen(true);
    animateDrawer(profileAnim, 0);
  };

  const closeProfile = (callback?: () => void) => {
    animateDrawer(profileAnim, DRAWER_WIDTH, () => {
      setProfileDrawerOpen(false);
      if (callback) callback();
    });
  };

  // Auto Banner Scroll
  useEffect(() => {
    autoScrollTimer.current = setInterval(() => {
      setActiveIndex((prev) => {
        const next = (prev + 1) % PROMO_SLIDES.length;
        scrollRef.current?.scrollTo({ x: next * CARD_WIDTH, animated: true });
        return next;
      });
    }, 3000);

    return () => {
      if (autoScrollTimer.current) clearInterval(autoScrollTimer.current);
    };
  }, [CARD_WIDTH]);

  const handleScrollEnd = (e: any) => {
    const index = Math.round(e.nativeEvent.contentOffset.x / CARD_WIDTH);
    setActiveIndex(index);
    if (autoScrollTimer.current) clearInterval(autoScrollTimer.current);
  };

  // FIX: `reservations` ay kinukuha gamit ang mas malawak na OR query (para
  // sa "Live Reservations" feed, na sadyang gustong ipakita kahit yung mga
  // kababa lang i-book kanina mismo kahit para pa sa susunod na araw ang
  // scheduled_date). Pero para sa mga per-shop stat/earnings dito, dapat
  // "reservation_date === today" lang ang basehan -- ibig sabihin,
  // reservation na TALAGANG para ngayong araw ang serbisyo -- kasing-tama
  // ng staff/staff-dashboard.tsx (dati, may extra na "booked today pero
  // scheduled sa ibang araw" na naisasama dito kaya mas mataas ang bilang
  // kumpara sa staff dashboard).
  const todayStr = localDateKey();
  const shopReservationsToday = reservations.filter(
    (r) => r.shop_id === shopSetup.shopId && r.reservation_date === todayStr
  );
  // Only cars actually washed today -- a cancelled / no-show booking or one
  // still waiting is not a washed car.
  // Finished home services are washed cars too.
  const totalCarsToday =
    shopReservationsToday.filter((r) => r.status === 'Completed').length + homeServiceCarsToday;
  const queueCount = shopReservationsToday.filter((r) => r.status === 'Waiting').length;
  // Customer reservations (may customer_id) ay binibilang na sa Today's
  // Earnings sa sandaling ma-mark itong "paid", hindi na hinihintay munang
  // maging "Completed" ang status ng paghuhugas -- parehong logic ito ng
  // staff/staff-dashboard.tsx, para consistent ang parehong dashboard.
  // Walk-ins (walang customer_id) ay nananatiling naka-batay sa
  // "Completed" status, dahil doon talaga pinapasok ng camera.py ang
  // huling presyo.
  const walkInEarningsToday = shopReservationsToday
    // Only once actually paid -- an UNPAID walk-in is not earnings yet.
    .filter((r) => !r.customer_id && r.status === 'Completed' && countsAsEarning(r))
    .reduce((sum, r) => sum + (r.price ?? 0), 0);

  const customerReservationEarningsToday = shopReservationsToday
    // Paid AND not cancelled -- a cancelled booking became store credit, not earnings.
    .filter((r) => !!r.customer_id && countsAsEarning(r))
    .reduce((sum, r) => sum + (r.price ?? 0), 0);

  const todayEarnings = walkInEarningsToday + customerReservationEarningsToday + homeServiceEarnings;
  const occupiedBays = occupiedBaysCount;
  const totalBays = shopSetup.totalBays;
  const isShopFullyBooked = totalBays > 0 && occupiedBays >= totalBays;

  // Profile Fetch (kunin din dito ang ownerId mula sa session, isang
  // beses lang, para magamit ng lahat ng ibang shop-related fetches)
  useEffect(() => {
    const fetchAdminProfile = async () => {
      const { data: { session } } = await supabase.auth.getSession();
      if (session) {
        setOwnerId(session.user.id);

        const { data } = await supabase
          .from('profiles')
          .select('full_name')
          .eq('id', session.user.id)
          .single();
        if (data) setProfile(data);
      }
    };
    fetchAdminProfile();
  }, []);

  // Kunin ang shop na PAG-AARI ng kasalukuyang naka-login na Admin
  // (owner_id-based), hindi na yung "latest shop sa buong system".
  const fetchShopConfig = useCallback(async (currentOwnerId?: string | null) => {
    const effectiveOwnerId = currentOwnerId ?? ownerId;
    if (!effectiveOwnerId) return null;

    const { data, error } = await supabase
      .from('shop_profile_setup')
      .select('id, shop_name, city, total_bays')
      .eq('owner_id', effectiveOwnerId)
      .maybeSingle();

    if (!error) {
      if (data) {
        setHasShop(true);
        setShopSetup((prev) => ({
          ...prev,
          shopId: data.id ?? prev.shopId,
          shopName: data.shop_name ?? prev.shopName,
          location: data.city ?? prev.location,
          totalBays: data.total_bays ?? prev.totalBays,
        }));
      } else {
        // Walang shop pa itong admin na ito -- panahon na para
        // pumunta sa Shop Setup at gumawa ng sarili niyang shop.
        setHasShop(false);
        setShopSetup({
          shopId: null,
          shopName: 'No Shop Yet',
          location: 'Set up your shop first',
          totalBays: 0,
        });
      }
    }
    return data;
  }, [ownerId]);

  const fetchBaysStatus = useCallback(async (shopId: number | null) => {
    if (!shopId) {
      setOccupiedBaysCount(0);
      return;
    }
    const { data } = await supabase.from('bays').select('occupied').eq('shop_id', shopId);
    const occupied = (data ?? []).filter((row: any) => row.occupied).length;
    setOccupiedBaysCount(occupied);
  }, []);

  const fetchReservations = useCallback(async () => {
    setLoadingReservations(true);
    const todayStr = localDateKey();
    const startOfTodayIso = localStartOfToday().toISOString();
    const startOfTomorrowIso = new Date(localStartOfToday().getTime() + 86400000).toISOString();

    const [reservationResult, shopResult] = await Promise.all([
      supabase
        .from('reservation')
        .select(`customer_id, shop_id, vehicle_type, service_type, status, payment_status, created_at, reservation_date, ${COLLECTED_COLUMNS}`)
        .or(`reservation_date.eq.${todayStr},and(created_at.gte.${startOfTodayIso},created_at.lt.${startOfTomorrowIso})`)
        .order('created_at', { ascending: false }),
      supabase.from('shop_profile_setup').select('id, shop_name').order('id', { ascending: false }),
    ]);

    // Earnings count an upgrade only once staff marked it Collected.
    if (!reservationResult.error) {
      setReservations(
        ((reservationResult.data ?? []) as any[]).map((r) => ({ ...r, price: collectedAmount(r) })) as ReservationRow[]
      );
    }
    if (!shopResult.error) {
      setShops((shopResult.data as any[]).map((shop) => ({ id: shop.id, name: shop.shop_name })) ?? []);
    }
    setLoadingReservations(false);
  }, []);

  const fetchHomeServiceEarnings = useCallback(async (shopId: number | null) => {
    if (!shopId) {
      setHomeServiceEarnings(0);
      return;
    }
    const todayStr = localDateKey();
    const startOfTodayIso = localStartOfToday().toISOString();
    const startOfTomorrowIso = new Date(localStartOfToday().getTime() + 86400000).toISOString();

    const { data } = await supabase
      .from('home_service')
      .select('price, payment_status, status, paid_at')
      .eq('shop_id', shopId)
      .eq('status', 'Completed')
      .ilike('payment_status', 'paid')
      .gte('paid_at', startOfTodayIso)
      .lt('paid_at', startOfTomorrowIso)
      .not('price', 'is', null);

    const total = (data ?? []).reduce((sum: number, row: any) => sum + (row.price ?? 0), 0);
    setHomeServiceEarnings(total);
    setHomeServiceCarsToday((data ?? []).length);
  }, []);

  useEffect(() => {
    fetchReservations();
    const channel = createFreshChannel('admin-reservation-changes')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'reservation' }, () => fetchReservations())
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [fetchReservations]);

  useEffect(() => {
    if (!ownerId) return;
    fetchShopConfig(ownerId);
    const channel = createFreshChannel('admin-shop-config-changes')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'shop_profile_setup' }, () => fetchShopConfig(ownerId))
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [ownerId, fetchShopConfig]);

  useEffect(() => {
    fetchBaysStatus(shopSetup.shopId);
    const channel = createFreshChannel('admin-bays-live')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'bays' }, () => fetchBaysStatus(shopSetup.shopId))
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [shopSetup.shopId, fetchBaysStatus]);

  useEffect(() => {
    fetchHomeServiceEarnings(shopSetup.shopId);
    const channel = createFreshChannel('admin-home-service-earnings-live')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'home_service' }, () => fetchHomeServiceEarnings(shopSetup.shopId))
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [shopSetup.shopId, fetchHomeServiceEarnings]);

  useFocusEffect(
    useCallback(() => {
      let isActive = true;
      (async () => {
        const { data: { session } } = await supabase.auth.getSession();
        if (!isActive || !session) return;

        if (!ownerId) setOwnerId(session.user.id);

        const config = await fetchShopConfig(session.user.id);
        if (!isActive) return;
        const shopId = config?.id ?? shopSetup.shopId;
        await fetchBaysStatus(shopId);
        await fetchReservations();
        await fetchHomeServiceEarnings(shopId);
      })();

      const onBackPress = () => {
        if (reservationDrawerOpen) {
          closeReservation();
          return true;
        }
        if (profileDrawerOpen) {
          closeProfile();
          return true;
        }
        if (menuDrawerOpen) {
          closeMenu();
          return true;
        }

        setConfirm({
          visible: true,
          title: 'Exit App?',
          message: 'Are you sure you want to exit the app?',
          confirmLabel: 'Exit',
          destructive: true,
          onConfirm: () => {
            closeConfirm();
            BackHandler.exitApp();
          },
        });
        return true;
      };

      const subscription = BackHandler.addEventListener('hardwareBackPress', onBackPress);

      return () => {
        isActive = false;
        subscription.remove();
      };
    }, [ownerId, fetchShopConfig, fetchBaysStatus, fetchReservations, fetchHomeServiceEarnings, reservationDrawerOpen, profileDrawerOpen, menuDrawerOpen])
  );

  // Logout Trigger
  const handleLogout = () => {
    setConfirm({
      visible: true,
      title: 'Logout Confirmation',
      message: 'Are you sure you want to log out of your account?',
      confirmLabel: 'Logout',
      destructive: true,
      onConfirm: async () => {
        closeConfirm();
        await supabase.auth.signOut();
        router.replace('/auth');
      },
    });
  };

  // Navigate to a Category/Tool screen (Shop Setup, Staff Roster, Reports, Service Packages)
  const handleCategoryPress = (route: string) => {
    closeMenu(() => router.push(route as any));
  };

  return (
    <View style={{ flex: 1 }}>
      <ScrollView style={styles.container} showsVerticalScrollIndicator={false}>
        {/* HEADER — photo hero + gradient scrim, same treatment as the Customer screens */}
        <View style={styles.header}>
          <Image source={{ uri: CARWASH_HERO_IMAGE }} style={styles.headerImage} resizeMode="cover" />
          <LinearGradient
            colors={['rgba(15,23,42,0.15)', 'rgba(15,23,42,0.55)', NAVY]}
            style={styles.headerScrim}
          />

          <TouchableOpacity
            style={styles.profileTouchable}
            onPress={openProfile}
            activeOpacity={0.8}
          >
            <View style={styles.headerAvatar}>
              <Ionicons name="car-sport-outline" size={22} color="#F5C518" />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.greeting}>Good Morning,</Text>
              <Text style={styles.name}>{profile?.full_name ?? 'Admin'}</Text>
              <View style={styles.roleContainer}>
                <View style={styles.onlineDot} />
                <Text style={styles.role}>System Administrator</Text>
              </View>
              <Text style={styles.shopName} numberOfLines={1}>
                {shopSetup.shopName} • {shopSetup.location}
              </Text>
            </View>
          </TouchableOpacity>

          {/* BURGER MENU BUTTON */}
          <TouchableOpacity
            style={styles.burgerBtn}
            onPress={openMenu}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            activeOpacity={0.7}
          >
            <Ionicons name="menu-outline" size={26} color="#fff" />
            {reservations.length > 0 && <View style={styles.burgerBadgeDot} />}
          </TouchableOpacity>
        </View>

        {/* BODY — fades + slides in on mount, same entrance motion as the Customer screens */}
        <AnimatedCard style={styles.body}>

          {/* NO SHOP YET BANNER -- kapag walang shop pa itong admin na ito */}
          {!hasShop && (
            <View style={{ paddingHorizontal: 16, marginTop: 16 }}>
              <TouchableOpacity
                style={styles.noShopBanner}
                activeOpacity={0.85}
                onPress={() => router.push('admin/shop-setup' as any)}
              >
                <Ionicons name="alert-circle-outline" size={20} color="#B45309" />
                <Text style={styles.noShopBannerText}>
                  You haven't set up your shop yet. Tap here to create your shop profile.
                </Text>
                <Ionicons name="chevron-forward" size={18} color="#B45309" />
              </TouchableOpacity>
            </View>
          )}

          {/* STATUS BANNER */}
          {hasShop && (
            <View style={{ paddingHorizontal: 16, marginTop: 16 }}>
              <View style={[styles.statusBanner, isShopFullyBooked ? styles.statusBannerFull : styles.statusBannerOpen]}>
                <Ionicons
                  name={isShopFullyBooked ? 'alert-circle-outline' : 'checkmark-circle-outline'}
                  size={18}
                  color={isShopFullyBooked ? '#DC2626' : '#16A34A'}
                />
                <Text style={[styles.statusBannerText, { color: isShopFullyBooked ? '#DC2626' : '#16A34A' }]}>
                  {isShopFullyBooked
                    ? 'SHOP LIVE STATUS: FULL (Reservations Auto-Disabled)'
                    : `SHOP LIVE STATUS: AVAILABLE (${totalBays - occupiedBays} Bays Left)`}
                </Text>
              </View>
            </View>
          )}

          {/* PROMO CAROUSEL */}
          <ScrollView
            ref={scrollRef}
            horizontal
            pagingEnabled
            showsHorizontalScrollIndicator={false}
            onMomentumScrollEnd={handleScrollEnd}
            snapToInterval={CARD_WIDTH}
            decelerationRate="fast"
            style={{ paddingHorizontal: 16, marginBottom: 12 }}
          >
            {PROMO_SLIDES.map((slide) => (
              <View key={slide.id} style={[styles.banner, { backgroundColor: slide.color, width: CARD_WIDTH }]}>
                <Text style={[styles.bannerLabel, { color: slide.accentColor }]}>{slide.label}</Text>
                <Text style={styles.bannerTitle}>{slide.title}</Text>
                <View style={styles.bannerItems}>
                  {slide.items.map((item, i) => (
                    <View key={i} style={styles.bannerItem}>
                      <View style={[styles.bannerIconBox, { backgroundColor: slide.accentColor + '25' }]}>
                        <Ionicons name={item.icon as any} size={20} color={slide.accentColor} />
                      </View>
                      <Text style={styles.bannerItemText}>{item.text}</Text>
                    </View>
                  ))}
                </View>
              </View>
            ))}
          </ScrollView>

          <View style={styles.dotsRow}>
            {PROMO_SLIDES.map((_, i) => (
              <View key={i} style={[styles.dot, { backgroundColor: i === activeIndex ? '#1A1D21' : '#D5D8DE' }]} />
            ))}
          </View>

          {/* DASHBOARD OVERVIEW */}
          <Text style={styles.sectionTitle}>Dashboard Overview</Text>

          <View style={styles.cardsGrid}>
            <View style={styles.statCard}>
              <Ionicons name="car-outline" size={26} color={BLUE} style={styles.cardIcon} />
              <Text style={styles.statValue}>{totalCarsToday}</Text>
              <Text style={styles.statLabel}>Cars Washed Today</Text>
            </View>

            <View style={styles.statCard}>
              <Ionicons name="business-outline" size={26} color="#B7791F" style={styles.cardIcon} />
              <Text style={styles.statValue}>
                {occupiedBays} / {totalBays}
              </Text>
              <Text style={styles.statLabel}>Active Bays</Text>
            </View>

            <View style={[styles.statCard, { width: '100%' }]}>
              <Ionicons name="time-outline" size={26} color="#16A34A" style={styles.cardIcon} />
              <Text style={styles.statValue}>{queueCount}</Text>
              <Text style={styles.statLabel}>Queue Status (Waiting Slots)</Text>
            </View>
          </View>

          {/* TODAY'S EARNINGS CARD */}
          <View style={styles.earningsCard}>
            <View style={styles.earningsCardLeft}>
              <View style={styles.earningsIconWrap}>
                <Ionicons name="cash-outline" size={22} color="#16A34A" />
              </View>

              <View style={{ flexShrink: 1, width: '100%' }}>
                <Text style={styles.earningsLabel}>Today's Earnings Summary</Text>

                <View style={styles.breakdownContainer}>
                  <View style={styles.earningsRow}>
                    <Text style={styles.earningsSubLabel}>Reservations</Text>
                    <Text style={styles.earningsSubValue}>{formatPeso(customerReservationEarningsToday)}</Text>
                  </View>

                  <View style={styles.earningsRow}>
                    <Text style={styles.earningsSubLabel}>Home Service</Text>
                    <Text style={styles.earningsSubValue}>{formatPeso(homeServiceEarnings)}</Text>
                  </View>

                  <View style={styles.earningsRow}>
                    <Text style={styles.earningsSubLabel}>Walk-ins</Text>
                    <Text style={styles.earningsSubValue}>{formatPeso(walkInEarningsToday)}</Text>
                  </View>
                </View>
              </View>
            </View>

            <View style={styles.totalDivider} />

            <View style={styles.earningsRow}>
              <Text style={styles.earningsTotalLabel}>Total Cash Collected</Text>
              <Text style={styles.earningsValue}>{formatPeso(todayEarnings)}</Text>
            </View>
          </View>

          <View style={{ height: 40 }} />
        </AnimatedCard>
      </ScrollView>

      {/* BURGER MENU DRAWER — Live Reservations, Categories & Tools, Profile, Logout */}
      <Modal
        visible={menuDrawerOpen}
        animationType="none"
        transparent
        onRequestClose={() => closeMenu()}
      >
        <View style={styles.drawerOverlay}>
          <Animated.View style={[styles.drawerBackdrop, { opacity: overlayFadeAnim }]}>
            <TouchableOpacity style={{ flex: 1 }} activeOpacity={1} onPress={() => closeMenu()} />
          </Animated.View>

          <Animated.View
            style={[
              styles.rightDrawerContainer,
              { width: DRAWER_WIDTH, transform: [{ translateX: menuAnim }] },
            ]}
          >
            <View style={styles.modalHeader}>
              <Text style={styles.menuTitle}>Navigation Menu</Text>
              <TouchableOpacity style={styles.headerCloseBtn} onPress={() => closeMenu()}>
                <Ionicons name="close" size={16} color="#1A1D21" />
                <Text style={styles.headerCloseBtnText}>Close</Text>
              </TouchableOpacity>
            </View>

            <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false}>
              {/* LIVE RESERVATIONS */}
              <TouchableOpacity
                style={styles.drawerMenuItem}
                onPress={() => {
                  closeMenu(() => openReservation());
                }}
              >
                <View style={styles.drawerMenuIconBox}>
                  <Ionicons name="receipt-outline" size={20} color={BLUE} />
                </View>
                <Text style={styles.drawerMenuText}>Live Reservations</Text>
                <View style={styles.drawerCountBadge}>
                  <Text style={styles.drawerCountText}>{reservations.length}</Text>
                </View>
              </TouchableOpacity>

              {/* SECTION LABEL */}
              <Text style={styles.drawerSectionLabel}>Categories & Tools</Text>

              {/* CATEGORIES & TOOLS -- Shop Setup, Staff Roster, Reports, Service Packages */}
              {ADMIN_CATEGORIES.map((cat) => (
                <TouchableOpacity
                  key={cat.route}
                  style={styles.drawerMenuItem}
                  onPress={() => handleCategoryPress(cat.route)}
                >
                  <View style={[styles.drawerMenuIconBox, { backgroundColor: `${cat.color}15` }]}>
                    <Ionicons name={cat.icon as any} size={20} color={cat.color} />
                  </View>
                  <Text style={styles.drawerMenuText}>{cat.label}</Text>
                  <Ionicons name="chevron-forward" size={18} color="#9AA1AC" />
                </TouchableOpacity>
              ))}

              {/* SECTION LABEL */}
              <Text style={styles.drawerSectionLabel}>Account</Text>

              <TouchableOpacity
                style={styles.drawerMenuItem}
                onPress={() => {
                  closeMenu(() => openProfile());
                }}
              >
                <View style={styles.drawerMenuIconBox}>
                  <Ionicons name="person-outline" size={20} color="#16A34A" />
                </View>
                <Text style={styles.drawerMenuText}>Admin Profile</Text>
                <Ionicons name="chevron-forward" size={18} color="#9AA1AC" />
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.drawerMenuItem, { borderBottomWidth: 0 }]}
                onPress={() => {
                  closeMenu(() => handleLogout());
                }}
              >
                <View style={[styles.drawerMenuIconBox, { backgroundColor: '#FCECEC' }]}>
                  <Ionicons name="log-out-outline" size={20} color={ERROR} />
                </View>
                <Text style={[styles.drawerMenuText, { color: ERROR }]}>Logout</Text>
              </TouchableOpacity>

              <View style={{ height: 20 }} />
            </ScrollView>
          </Animated.View>
        </View>
      </Modal>

      {/* LIVE RESERVATIONS DRAWER */}
      <Modal
        visible={reservationDrawerOpen}
        animationType="none"
        transparent
        onRequestClose={() => closeReservation()}
      >
        <View style={styles.drawerOverlay}>
          <Animated.View style={[styles.drawerBackdrop, { opacity: overlayFadeAnim }]}>
            <TouchableOpacity style={{ flex: 1 }} activeOpacity={1} onPress={() => closeReservation()} />
          </Animated.View>

          <Animated.View
            style={[
              styles.rightDrawerContainer,
              { width: DRAWER_WIDTH, transform: [{ translateX: reservationAnim }] },
            ]}
          >
            <View style={styles.modalHeader}>
              <Text style={styles.menuTitle}>Live Reservations</Text>
              <TouchableOpacity style={styles.headerCloseBtn} onPress={() => closeReservation()}>
                <Ionicons name="close" size={16} color="#1A1D21" />
                <Text style={styles.headerCloseBtnText}>Close</Text>
              </TouchableOpacity>
            </View>

            <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false}>
              {loadingReservations ? (
                <Text style={{ color: '#6B7280' }}>Loading reservations...</Text>
              ) : reservations.length === 0 ? (
                <Text style={{ color: '#6B7280' }}>No reservations recorded yet.</Text>
              ) : (
                reservations.map((item) => (
                  <View key={`${item.customer_id}-${item.created_at}`} style={styles.reservationCard}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.reservationTitle}>{item.vehicle_type}</Text>
                      <Text style={styles.reservationMeta}>{item.service_type}</Text>
                      <Text style={styles.reservationShop}>
                        {shops.find((shop) => shop.id === item.shop_id)?.name ?? `Shop ID ${item.shop_id}`}
                        {'  •  '}
                        {item.customer_id ? 'Customer Reservation' : 'Walk-in'}
                      </Text>
                      {/* A paid app booking that got cancelled is not lost
                          money -- issue_voucher_on_void returned it as store
                          credit. `price` here is already the paid amount. */}
                      {!!item.customer_id &&
                        item.payment_status === 'paid' &&
                        (item.status === 'Voided' || item.status === 'Cancelled') && (
                          <Text style={styles.reservationCreditNote}>
                            ₱{item.price ?? 0} returned to the customer as store credit
                          </Text>
                        )}
                    </View>
                    <View
                      style={[
                        styles.reservationBadge,
                        { backgroundColor: statusBadgeColors(item.status).bg },
                      ]}
                    >
                      <Text
                        style={[
                          styles.reservationBadgeText,
                          { color: statusBadgeColors(item.status).fg },
                        ]}
                      >
                        {displayStatus(item.status)}
                      </Text>
                    </View>
                  </View>
                ))
              )}
              <View style={{ height: 24 }} />
            </ScrollView>
          </Animated.View>
        </View>
      </Modal>

      {/* ADMIN PROFILE DRAWER */}
      <Modal
        visible={profileDrawerOpen}
        animationType="none"
        transparent
        onRequestClose={() => closeProfile()}
      >
        <View style={styles.drawerOverlay}>
          <Animated.View style={[styles.drawerBackdrop, { opacity: overlayFadeAnim }]}>
            <TouchableOpacity style={{ flex: 1 }} activeOpacity={1} onPress={() => closeProfile()} />
          </Animated.View>

          <Animated.View
            style={[
              styles.rightDrawerContainer,
              { width: DRAWER_WIDTH, transform: [{ translateX: profileAnim }] },
            ]}
          >
            <View style={styles.modalHeader}>
              <Text style={styles.menuTitle}>Admin Profile</Text>
              <TouchableOpacity style={styles.headerCloseBtn} onPress={() => closeProfile()}>
                <Ionicons name="close" size={16} color="#1A1D21" />
                <Text style={styles.headerCloseBtnText}>Close</Text>
              </TouchableOpacity>
            </View>

            <View style={styles.profileCard}>
              <View style={styles.profileCardAvatar}>
                <Ionicons name="person" size={28} color="#fff" />
              </View>
              <Text style={styles.profileCardName}>{profile?.full_name ?? 'Admin User'}</Text>
              <Text style={styles.profileCardRole}>{shopSetup.shopName}</Text>
            </View>

            <TouchableOpacity
              style={[styles.profileMenuItem, { borderBottomWidth: 0 }]}
              onPress={() => {
                closeProfile(() => handleLogout());
              }}
            >
              <Ionicons name="log-out-outline" size={20} color={ERROR} />
              <Text style={[styles.profileMenuItemText, { color: ERROR }]}>Logout</Text>
            </TouchableOpacity>
          </Animated.View>
        </View>
      </Modal>

      {/* CONFIRMATION & FEEDBACK MODALS */}
      <ConfirmModal state={confirm} onCancel={closeConfirm} />
      <FeedbackModal state={feedback} onClose={closeFeedback} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#F4F5F7',
  },
  header: {
    minHeight: 200,
    padding: 24,
    paddingTop: 60,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    overflow: 'hidden',
    borderBottomLeftRadius: 20,
    borderBottomRightRadius: 20,
  },
  headerImage: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  headerScrim: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  body: {
    // wraps everything below the header; fades + slides in on mount
  },
  profileTouchable: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    flex: 1,
  },
  headerAvatar: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: GLASS_BG,
    borderWidth: 1,
    borderColor: GLASS_BORDER,
    alignItems: 'center',
    justifyContent: 'center',
  },
  greeting: {
    color: '#9AA1AC',
    fontSize: 13,
    fontWeight: '500',
  },
  name: {
    color: '#fff',
    fontSize: 20,
    fontWeight: '700',
    marginTop: 2,
  },
  roleContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 4,
  },
  onlineDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#16A34A',
    marginRight: 6,
  },
  role: {
    color: BLUE_LIGHT,
    fontSize: 12,
    fontWeight: '600',
  },
  shopName: {
    color: '#D5D8DE',
    fontSize: 11,
    marginTop: 3,
    fontWeight: '500',
  },
  burgerBtn: {
    width: 42,
    height: 42,
    borderRadius: 21,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: GLASS_BG,
    borderWidth: 1,
    borderColor: GLASS_BORDER,
    position: 'relative',
  },
  burgerBadgeDot: {
    position: 'absolute',
    top: 9,
    right: 9,
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#DC2626',
  },
  noShopBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    backgroundColor: '#FBF0DE',
    borderColor: '#EAD9AE',
  },
  noShopBannerText: {
    flex: 1,
    fontSize: 12,
    fontWeight: '700',
    color: '#B45309',
  },
  statusBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    marginBottom: 16,
  },
  statusBannerOpen: {
    backgroundColor: '#E7F6EC',
    borderColor: '#BBF7D0',
  },
  statusBannerFull: {
    backgroundColor: '#FCECEC',
    borderColor: '#E8A6A6',
  },
  statusBannerText: {
    fontSize: 12,
    fontWeight: '700',
  },
  banner: {
    borderRadius: 20,
    padding: 20,
  },
  bannerLabel: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 1,
    marginBottom: 4,
  },
  bannerTitle: {
    color: '#FFFFFF',
    fontSize: 22,
    fontWeight: '800',
    marginBottom: 16,
  },
  bannerItems: {
    gap: 10,
  },
  bannerItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  bannerIconBox: {
    width: 36,
    height: 36,
    borderRadius: 10,
    justifyContent: 'center',
    alignItems: 'center',
  },
  bannerItemText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '500',
  },
  dotsRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 6,
    marginBottom: 16,
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: '#1A1D21',
    paddingHorizontal: 16,
    paddingTop: 8,
    paddingBottom: 10,
  },
  cardsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    paddingHorizontal: 16,
    justifyContent: 'space-between',
  },
  statCard: {
    backgroundColor: '#fff',
    borderRadius: 16,
    padding: 16,
    width: '48%',
    alignItems: 'flex-start',
    marginBottom: 12,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.05,
    shadowRadius: 8,
    elevation: 2,
  },
  cardIcon: {
    marginBottom: 8,
  },
  statValue: {
    fontSize: 22,
    fontWeight: '800',
    color: '#1A1D21',
  },
  statLabel: {
    fontSize: 12,
    color: '#6B7280',
    marginTop: 2,
  },
  earningsCard: {
    backgroundColor: '#FFFFFF',
    marginHorizontal: 16,
    marginBottom: 16,
    borderRadius: 16,
    padding: 16,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.05,
    shadowRadius: 8,
    elevation: 2,
    borderWidth: 1,
    borderColor: '#E7F6EC',
  },
  earningsCardLeft: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
  },
  earningsIconWrap: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: '#F0FDF4',
    alignItems: 'center',
    justifyContent: 'center',
  },
  earningsLabel: {
    fontSize: 14,
    fontWeight: '700',
    color: '#1A1D21',
    marginBottom: 6,
  },
  breakdownContainer: {
    gap: 4,
  },
  earningsRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  earningsSubLabel: {
    fontSize: 12,
    color: '#6B7280',
  },
  earningsSubValue: {
    fontSize: 12,
    color: '#3A3F47',
    fontWeight: '600',
  },
  totalDivider: {
    height: 1,
    backgroundColor: '#ECEEF1',
    marginVertical: 12,
  },
  earningsTotalLabel: {
    fontSize: 13,
    fontWeight: '700',
    color: '#1A1D21',
  },
  earningsValue: {
    fontSize: 18,
    fontWeight: '800',
    color: '#16A34A',
  },
  drawerOverlay: {
    flex: 1,
    position: 'relative',
  },
  drawerBackdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0, 0, 0, 0.5)',
  },
  rightDrawerContainer: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    right: 0,
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 20,
    borderBottomLeftRadius: 20,
    padding: 24,
    paddingTop: 50,
    shadowColor: '#000',
    shadowOffset: { width: -4, height: 0 },
    shadowOpacity: 0.15,
    shadowRadius: 12,
    elevation: 10,
  },
  modalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 20,
  },
  menuTitle: {
    fontSize: 18,
    fontWeight: '800',
    color: '#1A1D21',
  },
  headerCloseBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 4,
    paddingHorizontal: 8,
    borderRadius: 8,
    backgroundColor: '#F7F8FA',
  },
  headerCloseBtnText: { fontSize: 12.5, fontWeight: '700', color: '#1A1D21' },
  drawerSectionLabel: {
    fontSize: 11,
    fontWeight: '800',
    color: '#9AA1AC',
    letterSpacing: 0.6,
    textTransform: 'uppercase',
    marginTop: 18,
    marginBottom: 6,
  },
  drawerMenuItem: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: '#F7F8FA',
    gap: 12,
  },
  drawerMenuIconBox: {
    width: 38,
    height: 38,
    borderRadius: 10,
    backgroundColor: '#EEF4FF',
    alignItems: 'center',
    justifyContent: 'center',
  },
  drawerMenuText: {
    flex: 1,
    fontSize: 15,
    fontWeight: '700',
    color: '#1A1D21',
  },
  drawerCountBadge: {
    backgroundColor: BLUE,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 12,
  },
  drawerCountText: {
    color: '#fff',
    fontSize: 12,
    fontWeight: '800',
  },
  reservationCard: {
    backgroundColor: '#F4F5F7',
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    borderColor: '#ECEEF1',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginBottom: 10,
  },
  reservationTitle: {
    fontSize: 14,
    fontWeight: '800',
    color: '#1A1D21',
  },
  reservationMeta: {
    fontSize: 12,
    color: '#6B7280',
    marginTop: 2,
  },
  reservationShop: {
    fontSize: 11,
    color: '#9AA1AC',
    marginTop: 2,
  },
  reservationCreditNote: {
    fontSize: 11,
    color: BLUE,
    fontWeight: '700',
    marginTop: 4,
  },
  reservationBadge: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
  },
  reservationBadgeText: {
    fontSize: 11,
    fontWeight: '700',
  },
  profileCard: {
    alignItems: 'center',
    paddingVertical: 10,
    marginBottom: 8,
  },
  profileCardAvatar: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: NAVY,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 10,
  },
  profileCardName: {
    fontSize: 17,
    fontWeight: '800',
    color: '#1A1D21',
  },
  profileCardRole: {
    fontSize: 12,
    color: '#6B7280',
    marginTop: 2,
  },
  profileMenuItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: '#F7F8FA',
  },
  profileMenuItemText: {
    flex: 1,
    fontSize: 14,
    fontWeight: '600',
    color: '#1A1D21',
  },
  confirmOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.4)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  confirmCard: {
    width: '100%',
    maxWidth: 340,
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    paddingVertical: 26,
    paddingHorizontal: 22,
    alignItems: 'center',
  },
  confirmIconWrap: {
    width: 52,
    height: 52,
    borderRadius: 26,
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 14,
  },
  confirmTitle: {
    fontSize: 17,
    fontWeight: '800',
    color: NAVY,
    marginBottom: 6,
    textAlign: 'center',
  },
  confirmMessage: {
    fontSize: 13.5,
    color: '#4B5563',
    textAlign: 'center',
    lineHeight: 19,
    marginBottom: 20,
  },
  confirmBtnRow: {
    flexDirection: 'row',
    width: '100%',
    gap: 10,
  },
  confirmBtn: {
    flex: 1,
    paddingVertical: 13,
    borderRadius: 12,
    alignItems: 'center',
  },
  confirmBtnGhost: {
    backgroundColor: '#F7F8FA',
  },
  confirmBtnGhostText: {
    color: '#4B5563',
    fontWeight: '700',
    fontSize: 13.5,
  },
  confirmBtnText: {
    color: '#FFFFFF',
    fontWeight: '800',
    fontSize: 13.5,
  },
});