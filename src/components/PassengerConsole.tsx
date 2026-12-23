import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bike,
  Check,
  CheckCircle2,
  Compass,
  Copy,
  Download,
  Edit3,
  LocateFixed,
  MessageSquare,
  Navigation,
  Plus,
  QrCode,
  RotateCcw,
  Share2,
  Smartphone,
  Star,
  Store,
  Truck,
  UserCheck,
  Wallet as WalletIcon,
  X,
  Zap,
} from 'lucide-react';
import {
  ChatMessage,
  Delivery,
  Department,
  Merchant,
  QrTopup,
  RiderProfile,
  ServiceCategory,
  ServiceType,
  TariffSettings,
  Wallet,
} from '../types';
import {
  DEFAULT_DEPARTMENTS,
  MIN_FAIR_FARE_NIO,
  SERVICE_CATEGORY_LABELS,
  STATUS_LABELS,
  formatCurrency,
  getFairFareRange,
  haversineKm,
  recalculateFromCustomFare,
} from '../utils/tariffs';
import {
  RADAR_BANDS,
  exactRadarDistanceKm,
  formatRadarKm,
  getRadarBand,
} from '../utils/radar';
import { LiveFleetMap, MapsConfiguredContext, usePlaceAutocomplete } from './LiveFleetMap';
import { MOTO_UNIT_PHOTO, MotoPhotoBadge, MotoTricolorBadge, TRICOLOR_MOTO_PALETTE, UserAvatar } from './MotoBrandMark';
import { ProximityRadarPanel } from './ProximityRadarPanel';
import { ChatTarget } from './ChatDrawer';
import type { CreateBankTopupInput } from './WalletQrPanel';
import {
  MERCHANT_COVERAGE_RADIUS_KM,
  describeOutOfCoveragePoint,
  evaluateOrderCoverage,
} from '../utils/merchantCoverage';
import {
  TRIP_PROGRESS_STEPS,
  downloadTextReceipt,
  formatTripReceiptText,
  getTripProgressStage,
  shareOrCopyTripReceipt,
} from '../utils/tripSharing';

interface PassengerConsoleProps {
  currentUser: RiderProfile;
  allRiders: RiderProfile[];
  deliveries: Delivery[];
  tariffs: TariffSettings;
  wallet: Wallet;
  topups: QrTopup[];
  isAdminUser?: boolean;
  departments: Department[];
  merchants: Merchant[];
  messages: ChatMessage[];
  selectedDepartmentId: string;
  onSelectDepartment: (id: string) => void;
  onDispatch: (payload: {
    title: string;
    serviceCategory: ServiceCategory;
    serviceType: ServiceType;
    isUrgent: boolean;
    departmentId: string;
    departmentName: string;
    merchantName: string;
    cashOnDelivery: number;
    pickupAddress: string;
    pickupLat: number;
    pickupLng: number;
    dropoffAddress: string;
    dropoffLat: number;
    dropoffLng: number;
    customerName: string;
    notes: string;
    distanceKm: number;
    estimatedMinutes: number;
    customTotalFare?: number;
    preferredRiderUid?: string;
    preferredRiderName?: string;
  }) => Promise<void>;
  onUpdateDeliveryFare: (delivery: Delivery, newTotalFare: number) => Promise<void>;
  onOpenChat: (target: ChatTarget) => void;
  onRateDelivery: (delivery: Delivery) => void;
  onConfirmAssignedDriver?: (delivery: Delivery) => Promise<void>;
  onRejectAssignedDriver?: (delivery: Delivery) => Promise<void>;
  onCancelDelivery?: (delivery: Delivery) => Promise<void>;
  onCreateTopup: (amount: number) => Promise<QrTopup | null>;
  onCreateBankTopup?: (input: CreateBankTopupInput) => Promise<QrTopup | null>;
  onApproveTopup?: (topup: QrTopup) => Promise<void>;
  onOpenWallet?: () => void;
}

const CLIENT_RECHARGE_PRESETS = [100, 200, 500, 1000];

const PASSENGER_QUICK_DESTINATIONS = [
  { label: 'Metrocentro · Rotonda Rubén Darío', lat: 12.1269, lng: -86.2654 },
  { label: 'Galerías Santo Domingo · Carretera a Masaya', lat: 12.1045, lng: -86.2471 },
  { label: 'Mercado Roberto Huembes · Managua', lat: 12.1243, lng: -86.2408 },
  { label: 'Puerto Salvador Allende · Malecón', lat: 12.1592, lng: -86.2715 },
];

export const PassengerConsole: React.FC<PassengerConsoleProps> = ({
  currentUser,
  allRiders,
  deliveries,
  tariffs,
  wallet,
  topups,
  isAdminUser = false,
  departments,
  merchants,
  messages,
  selectedDepartmentId,
  onSelectDepartment,
  onDispatch,
  onUpdateDeliveryFare,
  onOpenChat,
  onRateDelivery,
  onConfirmAssignedDriver,
  onRejectAssignedDriver,
  onCancelDelivery,
  onCreateTopup,
  onCreateBankTopup,
  onApproveTopup,
  onOpenWallet,
}) => {
  const deptList = departments.length > 0 ? departments : DEFAULT_DEPARTMENTS;
  const activeDept =
    deptList.find((d) => d.id === selectedDepartmentId) ||
    deptList.find((d) => d.id === currentUser.departmentId) ||
    deptList[0];

  const [serviceCategory, setServiceCategory] = useState<ServiceCategory>('pasajero');
  const [pickupAddress, setPickupAddress] = useState(
    `Mi Ubicación · ${activeDept.name}`
  );
  const [pickupCoords, setPickupCoords] = useState({
    lat: currentUser.lat || activeDept.centerLat,
    lng: currentUser.lng || activeDept.centerLng,
  });
  const [dropoffAddress, setDropoffAddress] = useState(
    'Metrocentro · Rotonda Rubén Darío'
  );
  const [dropoffCoords, setDropoffCoords] = useState({
    lat: 12.1269,
    lng: -86.2654,
  });
  const [passengerName, setPassengerName] = useState(currentUser.displayName);
  const [notes, setNotes] = useState('');
  const [customFareInput, setCustomFareInput] = useState<string>('');
  const [isPriceManuallyEdited, setIsPriceManuallyEdited] = useState(false);
  const [preferredDriver, setPreferredDriver] = useState<RiderProfile | null>(null);
  const [gpsRefreshing, setGpsRefreshing] = useState(false);
  const [respondingDeliveryId, setRespondingDeliveryId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);

  const [editingDeliveryId, setEditingDeliveryId] = useState<string | null>(null);
  const [inlineFareValue, setInlineFareValue] = useState<string>('');
  const [savingInlineFare, setSavingInlineFare] = useState(false);

  // Client Wallet ("Mi billetera") state
  const [walletRechargeOpen, setWalletRechargeOpen] = useState(false);
  const [clientRechargeMethod, setClientRechargeMethod] = useState<'banpro_wallet' | 'qr'>(
    'banpro_wallet'
  );
  const [clientBanproPhone, setClientBanproPhone] = useState('');
  const [clientBanproRef, setClientBanproRef] = useState('');
  const [rechargeAmount, setRechargeAmount] = useState<string>('500');
  const [customRechargeActive, setCustomRechargeActive] = useState(false);
  const [submittingTopup, setSubmittingTopup] = useState(false);
  const [approvingTopupId, setApprovingTopupId] = useState<string | null>(null);
  const [walletError, setWalletError] = useState<string | null>(null);
  const [walletFeedback, setWalletFeedback] = useState<string | null>(null);
  const customRechargeInputRef = useRef<HTMLInputElement>(null);
  const [dismissedReceiptId, setDismissedReceiptId] = useState<string | null>(null);
  const [confirmCancelId, setConfirmCancelId] = useState<string | null>(null);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [copiedReceiptId, setCopiedReceiptId] = useState<string | null>(null);
  const [sharingReceiptId, setSharingReceiptId] = useState<string | null>(null);

  const handleShareReceipt = async (delivery: Delivery) => {
    setSharingReceiptId(delivery.id);
    try {
      const text = formatTripReceiptText(
        delivery,
        tariffs.currency,
        tariffs.platformFeePct
      );
      const result = await shareOrCopyTripReceipt({
        title: `Comprobante Moto Mandados · ${delivery.title}`,
        text,
      });
      if (result === 'copied') {
        setCopiedReceiptId(delivery.id);
        window.setTimeout(() => {
          setCopiedReceiptId((cur) => (cur === delivery.id ? null : cur));
        }, 2200);
      }
    } finally {
      setSharingReceiptId(null);
    }
  };

  const handleDownloadReceipt = (delivery: Delivery) => {
    const text = formatTripReceiptText(
      delivery,
      tariffs.currency,
      tariffs.platformFeePct
    );
    downloadTextReceipt(`recibo-${delivery.id}.txt`, text);
  };

  const mapsConfigured = useContext(MapsConfiguredContext);
  const pickupAuto = usePlaceAutocomplete(pickupAddress);
  const dropoffAuto = usePlaceAutocomplete(dropoffAddress);
  const [showPickupSuggestions, setShowPickupSuggestions] = useState(false);
  const [showDropoffSuggestions, setShowDropoffSuggestions] = useState(false);
  const [followTrackedRider, setFollowTrackedRider] = useState(true);
  const [riderFollowTrigger, setRiderFollowTrigger] = useState(0);
  const lastDeptSyncRef = useRef<string>(activeDept.id);

  useEffect(() => {
    if (lastDeptSyncRef.current === activeDept.id) return;
    lastDeptSyncRef.current = activeDept.id;
    setPickupAddress(`Mi Ubicación · ${activeDept.name}`);
    setPickupCoords({ lat: activeDept.centerLat, lng: activeDept.centerLng });
    if (activeDept.id === 'dept_centro') {
      setDropoffAddress('Metrocentro · Rotonda Rubén Darío');
      setDropoffCoords({ lat: 12.1269, lng: -86.2654 });
    } else {
      setDropoffAddress(`Centro Urbano · ${activeDept.name}`);
      setDropoffCoords({
        lat: Number((activeDept.centerLat + 0.0085).toFixed(4)),
        lng: Number((activeDept.centerLng - 0.0085).toFixed(4)),
      });
    }
  }, [activeDept]);

  const deptQuickDestinations = useMemo(() => {
    if (activeDept.id === 'dept_centro') {
      return PASSENGER_QUICK_DESTINATIONS;
    }
    return [
      {
        label: `Parque Central · ${activeDept.name}`,
        lat: activeDept.centerLat,
        lng: activeDept.centerLng,
      },
      {
        label: `Mercado Municipal · ${activeDept.name}`,
        lat: Number((activeDept.centerLat + 0.008).toFixed(4)),
        lng: Number((activeDept.centerLng - 0.007).toFixed(4)),
      },
      {
        label: `Terminal / Zona Comercial · ${activeDept.name}`,
        lat: Number((activeDept.centerLat - 0.009).toFixed(4)),
        lng: Number((activeDept.centerLng + 0.009).toFixed(4)),
      },
    ];
  }, [activeDept]);

  const distanceKm = useMemo(
    () =>
      haversineKm(
        pickupCoords.lat,
        pickupCoords.lng,
        dropoffCoords.lat,
        dropoffCoords.lng
      ),
    [pickupCoords, dropoffCoords]
  );

  const isUrgent = serviceCategory === 'super_expres';
  const serviceType: ServiceType =
    serviceCategory === 'pasajero'
      ? 'pasajero_moto'
      : serviceCategory === 'super_expres'
      ? 'super_expres'
      : serviceCategory === 'comercio'
      ? 'comercio_local'
      : 'standard';

  const scopedMerchants = useMemo(
    () =>
      merchants.filter(
        (m) =>
          selectedDepartmentId === 'all' || m.departmentId === selectedDepartmentId
      ),
    [merchants, selectedDepartmentId]
  );

  const orderCoverage = useMemo(
    () =>
      evaluateOrderCoverage(
        pickupCoords,
        dropoffCoords,
        merchants,
        MERCHANT_COVERAGE_RADIUS_KM
      ),
    [pickupCoords, dropoffCoords, merchants]
  );

  const estimatedMinutes = useMemo(() => {
    const base = Math.round((distanceKm / 26) * 60) + 4;
    return isUrgent ? Math.max(8, base - 4) : Math.max(10, base);
  }, [distanceKm, isUrgent]);

  const defaultFare = useMemo(
    () =>
      getFairFareRange(
        distanceKm,
        isUrgent,
        tariffs,
        activeDept.baseFareMultiplier,
        serviceCategory
      ),
    [distanceKm, isUrgent, tariffs, activeDept.baseFareMultiplier, serviceCategory]
  );

  const effectiveTotalFare = useMemo(() => {
    if (!isPriceManuallyEdited) return defaultFare.totalFare;
    const parsed = Number(customFareInput);
    if (!Number.isFinite(parsed) || parsed < MIN_FAIR_FARE_NIO) {
      return Math.max(MIN_FAIR_FARE_NIO, defaultFare.totalFare);
    }
    return Number(Math.min(50000, parsed).toFixed(2));
  }, [isPriceManuallyEdited, customFareInput, defaultFare.totalFare]);

  const fareBreakdown = useMemo(
    () => recalculateFromCustomFare(effectiveTotalFare, tariffs.platformFeePct),
    [effectiveTotalFare, tariffs.platformFeePct]
  );

  const myPassengerRequests = useMemo(
    () =>
      deliveries.filter(
        (d) =>
          d.createdByUid === currentUser.uid &&
          (selectedDepartmentId === 'all' || d.departmentId === selectedDepartmentId)
      ),
    [deliveries, currentUser.uid, selectedDepartmentId]
  );

  const latestCompletedTrip = useMemo(
    () =>
      myPassengerRequests.find(
        (d) => d.status === 'delivered' && d.id !== dismissedReceiptId
      ) || null,
    [myPassengerRequests, dismissedReceiptId]
  );

  const pendingClientTopups = useMemo(
    () => topups.filter((t) => t.status === 'pending'),
    [topups]
  );

  const availableDrivers = useMemo(
    () =>
      allRiders.filter(
        (r) =>
          r.uid !== currentUser.uid &&
          (r.status === 'available' || r.status === 'on_route')
      ),
    [allRiders, currentUser.uid]
  );

  const activeTrackedTrip = useMemo(
    () =>
      myPassengerRequests.find(
        (d) =>
          Boolean(d.assignedRiderUid) &&
          ['assigned', 'en_route', 'picked_up'].includes(d.status)
      ) || null,
    [myPassengerRequests]
  );

  const trackedDriver = useMemo(
    () =>
      activeTrackedTrip?.assignedRiderUid
        ? allRiders.find((r) => r.uid === activeTrackedTrip.assignedRiderUid) ||
          null
        : null,
    [allRiders, activeTrackedTrip]
  );

  const trackedTargetInfo = useMemo(() => {
    if (!activeTrackedTrip || !trackedDriver) return null;
    const headingToDropoff = activeTrackedTrip.status === 'picked_up';
    const targetLat = headingToDropoff
      ? activeTrackedTrip.dropoffLat
      : activeTrackedTrip.pickupLat;
    const targetLng = headingToDropoff
      ? activeTrackedTrip.dropoffLng
      : activeTrackedTrip.pickupLng;
    const distKm = exactRadarDistanceKm(
      trackedDriver.lat,
      trackedDriver.lng,
      targetLat,
      targetLng
    );
    const speed = Math.max(18, Math.min(60, trackedDriver.speedKmh || 26));
    const etaMins = Math.max(1, Math.round((distKm / speed) * 60));
    return {
      headingToDropoff,
      phaseLabel: headingToDropoff
        ? 'En camino hacia tu destino final'
        : 'Yendo hacia tu punto de recogida',
      distKm,
      etaMins,
    };
  }, [activeTrackedTrip, trackedDriver]);

  const handleSubmitClientTopup = async (e: React.FormEvent) => {
    e.preventDefault();
    const numeric = Number(rechargeAmount);
    if (!Number.isFinite(numeric) || numeric < 10 || numeric > 50000) {
      setWalletError('Ingresa un monto válido entre C$10 y C$50,000.');
      return;
    }

    if (clientRechargeMethod === 'banpro_wallet') {
      const phoneDigits = clientBanproPhone.replace(/\D/g, '');
      if (phoneDigits.length !== 8) {
        setWalletError(
          'Ingresa tu celular de 8 dígitos de Billetera Móvil Banpro (ej. 88881234).'
        );
        return;
      }
      if (!onCreateBankTopup) {
        setWalletError('Servicio de recarga Billetera Móvil Banpro no disponible.');
        return;
      }
      setWalletError(null);
      setWalletFeedback(null);
      setSubmittingTopup(true);
      try {
        const created = await onCreateBankTopup({
          amount: Number(numeric.toFixed(2)),
          method: 'banpro_wallet',
          bankName: 'Billetera Móvil Banpro',
          accountHolder: currentUser.displayName,
          accountLast4: phoneDigits.slice(-4),
          transferReference:
            clientBanproRef.trim() || `BPW-${Date.now().toString().slice(-8)}`,
          destinationBank: 'Billetera Móvil Banpro (Moto Mandados)',
        });
        if (created) {
          setClientBanproRef('');
          setWalletFeedback(
            `Recarga Billetera Móvil Banpro ${created.referenceCode} (Cel •••• ${
              created.accountLast4 || phoneDigits.slice(-4)
            }) por ${formatCurrency(created.amount, tariffs.currency)} registrada en revisión.`
          );
        }
      } finally {
        setSubmittingTopup(false);
      }
      return;
    }

    setWalletError(null);
    setWalletFeedback(null);
    setSubmittingTopup(true);
    try {
      const created = await onCreateTopup(Number(numeric.toFixed(2)));
      if (created) {
        setWalletFeedback(
          `Recarga ${created.referenceCode} por ${formatCurrency(
            created.amount,
            tariffs.currency
          )} registrada para acreditación.`
        );
      }
    } finally {
      setSubmittingTopup(false);
    }
  };

  const handleUseMyGps = () => {
    if (!navigator.geolocation) {
      setFormError('Tu navegador no soporta GPS; puedes escribir la dirección.');
      return;
    }
    setGpsRefreshing(true);
    setFormError(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const coords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        setPickupCoords(coords);
        setPickupAddress(
          `GPS Pasajero (${coords.lat.toFixed(4)}, ${coords.lng.toFixed(4)})`
        );
        setGpsRefreshing(false);
      },
      () => {
        setFormError('No se pudo obtener ubicación GPS. Verifica permisos.');
        setGpsRefreshing(false);
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 10000 }
    );
  };

  const handleAdjustPrice = (delta: number) => {
    const next = Math.max(
      MIN_FAIR_FARE_NIO,
      Number((effectiveTotalFare + delta).toFixed(2))
    );
    setIsPriceManuallyEdited(true);
    setCustomFareInput(String(next));
  };

  const handleCreateRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pickupAddress.trim().length < 3 || dropoffAddress.trim().length < 3) {
      setFormError('Indica direcciones válidas de recogida y destino.');
      return;
    }
    setFormError(null);
    setSubmitting(true);
    try {
      const titleMap: Record<ServiceCategory, string> = {
        pasajero: 'Viaje Pasajero en Moto',
        super_expres: 'Envío Súper Exprés',
        comercio: 'Pedido Comercio Local',
        delivery: 'Envío Delivery Urbano',
      };
      await onDispatch({
        title: titleMap[serviceCategory],
        serviceCategory,
        serviceType,
        isUrgent,
        departmentId: activeDept.id,
        departmentName: activeDept.name,
        merchantName: '',
        cashOnDelivery: 0,
        pickupAddress: pickupAddress.trim(),
        pickupLat: pickupCoords.lat,
        pickupLng: pickupCoords.lng,
        dropoffAddress: dropoffAddress.trim(),
        dropoffLat: dropoffCoords.lat,
        dropoffLng: dropoffCoords.lng,
        customerName: passengerName.trim() || currentUser.displayName,
        notes: notes.trim(),
        distanceKm,
        estimatedMinutes,
        customTotalFare: isPriceManuallyEdited ? effectiveTotalFare : undefined,
        preferredRiderUid: preferredDriver?.uid || '',
        preferredRiderName: preferredDriver
          ? `${preferredDriver.displayName} · ${preferredDriver.motoName}`
          : '',
      });
      setNotes('');
      setIsPriceManuallyEdited(false);
      setCustomFareInput('');
      setPreferredDriver(null);
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : 'No se pudo enviar tu solicitud.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveInlineFare = async (del: Delivery) => {
    const parsed = Number(inlineFareValue);
    if (!Number.isFinite(parsed)) return;
    const safeFare = Math.max(MIN_FAIR_FARE_NIO, parsed);
    setSavingInlineFare(true);
    try {
      await onUpdateDeliveryFare(del, safeFare);
      setEditingDeliveryId(null);
    } finally {
      setSavingInlineFare(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Portada principal del pasajero */}
      <section className="relative overflow-hidden rounded-2xl bg-gradient-to-br from-slate-950 via-slate-900 to-slate-800 p-5 sm:p-7 text-white shadow-xl">
        <div className="pointer-events-none absolute -right-10 -top-16 h-48 w-48 rounded-full bg-orange-500/20 blur-3xl" />
        <div className="relative flex flex-col gap-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="text-xs font-semibold uppercase tracking-[0.18em] text-orange-300">MotoSegura · Área de pasajero</p>
              <h2 className="mt-2 text-2xl sm:text-3xl font-black tracking-tight">¡Hola, {currentUser.displayName.split(' ')[0]}!</h2>
              <p className="mt-1 max-w-xl text-sm text-slate-300">Muévete con confianza. Solicita un viaje o envía lo que necesitas, de forma rápida y segura.</p>
            </div>
            <div className="rounded-xl border border-white/10 bg-white/[0.08] p-2">
              <UserAvatar photoUrl={currentUser.photoUrl} name={currentUser.displayName} color={currentUser.motoColor} size={48} />
            </div>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            <div className="rounded-xl border border-white/10 bg-white/[0.07] p-3">
              <p className="text-[11px] text-slate-300">Saldo disponible</p>
              <p className="mt-1 text-lg sm:text-xl font-extrabold tabular-nums">{formatCurrency(wallet.balance, tariffs.currency)}</p>
            </div>
            <div className="rounded-xl border border-white/10 bg-white/[0.07] p-3">
              <p className="text-[11px] text-slate-300">Conductores disponibles</p>
              <p className="mt-1 text-lg sm:text-xl font-extrabold tabular-nums">{availableDrivers.length}</p>
            </div>
            <div className="col-span-2 sm:col-span-1 rounded-xl border border-white/10 bg-white/[0.07] p-3">
              <p className="text-[11px] text-slate-300">Solicitudes activas</p>
              <p className="mt-1 text-lg sm:text-xl font-extrabold tabular-nums">{myPassengerRequests.filter((d) => d.status !== 'delivered' && d.status !== 'cancelled').length}</p>
            </div>
          </div>
          <div className="flex items-center gap-3 rounded-2xl border border-white/10 bg-slate-950/45 p-3 sm:p-4">
            <div className="flex h-24 w-32 sm:h-28 sm:w-40 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-white">
              <img src={MOTO_UNIT_PHOTO} alt="Motocicleta oficial MotoSegura" className="h-full w-full object-contain" />
            </div>
            <div className="min-w-0">
              <p className="text-[10px] font-bold uppercase tracking-[0.18em] text-orange-300">Viaja con confianza</p>
              <p className="mt-1 text-base sm:text-lg font-extrabold text-white">Tu ciudad, a un viaje de distancia</p>
              <p className="mt-1 text-xs leading-relaxed text-slate-300">Solicita una moto y sigue el servicio desde el mapa en vivo.</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-slate-400">Servicio en {activeDept.name}</p>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => { formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }} className="inline-flex min-h-10 items-center justify-center gap-2 rounded-xl bg-orange-500 px-4 py-2 text-xs font-bold text-white shadow-lg shadow-orange-950/30 transition hover:bg-orange-400">
                <Bike className="h-4 w-4" /> Solicitar un viaje
              </button>
              {onOpenWallet && (
                <button type="button" onClick={onOpenWallet} className="inline-flex min-h-10 items-center justify-center gap-2 rounded-xl border border-white/20 bg-white/10 px-4 py-2 text-xs font-bold text-white transition hover:bg-white/15">
                  <WalletIcon className="h-4 w-4" /> Mi billetera
                </button>
              )}
            </div>
          </div>
        </div>
      </section>
      {/* Summary Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-4 flex items-center justify-between gap-3">
          <div>
            <div className="text-xs text-slate-500">Modo Activo</div>
            <div className="font-display text-base font-bold text-slate-900">
              Pasajero / Cliente
            </div>
            <div className="text-xs text-slate-500">
              Tarifa sugerida automática + precio editable
            </div>
          </div>
          <UserAvatar
            photoUrl={currentUser.photoUrl}
            name={currentUser.displayName}
            color={currentUser.motoColor}
            size={46}
          />
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 flex items-center justify-between gap-3">
          <div>
            <div className="text-xs text-slate-500">Motos en Servicio</div>
            <div className="font-mono tabular-nums text-2xl font-bold text-slate-900">
              {availableDrivers.length}
            </div>
            <div className="text-xs text-slate-500">
              Conductores listos para comunicarse
            </div>
          </div>
          <MotoPhotoBadge size={48} />
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 flex items-center justify-between gap-3">
          <div>
            <div className="text-xs text-slate-500">Mis Viajes y Envíos</div>
            <div className="font-mono tabular-nums text-2xl font-bold text-slate-900">
              {myPassengerRequests.length}
            </div>
            <div className="text-xs text-slate-500">
              {
                myPassengerRequests.filter(
                  (d) => d.status !== 'delivered' && d.status !== 'cancelled'
                ).length
              }{' '}
              activos ahora
            </div>
          </div>
          <MessageSquare className="w-6 h-6 text-sky-600 shrink-0" />
        </div>
      </div>

      {/* Cliente: Mi billetera */}
      <section className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-orange-50 border border-orange-200 flex items-center justify-center shrink-0">
              <WalletIcon className="w-5 h-5 text-orange-600" />
            </div>
            <div className="min-w-0">
              <div className="text-xs font-semibold text-slate-500">
                Cliente · Mi billetera
              </div>
              <div className="flex flex-wrap items-baseline gap-2">
                <span className="text-xs text-slate-500">Saldo:</span>
                <span className="font-mono tabular-nums text-2xl font-bold text-slate-900">
                  {formatCurrency(wallet.balance, tariffs.currency)}
                </span>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setWalletRechargeOpen((v) => !v);
                setWalletError(null);
              }}
              aria-expanded={walletRechargeOpen}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2 min-h-[40px] rounded-lg bg-orange-600 hover:bg-orange-700 text-white text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap"
            >
              <Plus className="w-4 h-4 shrink-0" />
              <span>+ Recargar</span>
            </button>
            {onOpenWallet && (
              <button
                type="button"
                onClick={onOpenWallet}
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 min-h-[40px] rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap"
              >
                <QrCode className="w-4 h-4 text-orange-600 shrink-0" />
                <span>Bancos y QR</span>
              </button>
            )}
          </div>
        </div>

        {/* Quick presets always accessible when + Recargar is expanded */}
        {walletRechargeOpen && (
          <form
            onSubmit={handleSubmitClientTopup}
            className="pt-4 border-t border-slate-200 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-slate-800">
                Selecciona método y monto ({tariffs.currency})
              </span>
              <div className="flex items-center p-0.5 bg-slate-100 rounded-lg">
                <button
                  type="button"
                  onClick={() => {
                    setClientRechargeMethod('banpro_wallet');
                    setWalletError(null);
                  }}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold cursor-pointer whitespace-nowrap ${
                    clientRechargeMethod === 'banpro_wallet'
                      ? 'bg-white text-emerald-800 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Smartphone className="w-3 h-3" />
                  <span>Billetera Banpro</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setClientRechargeMethod('qr');
                    setWalletError(null);
                  }}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold cursor-pointer whitespace-nowrap ${
                    clientRechargeMethod === 'qr'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <QrCode className="w-3 h-3" />
                  <span>Código QR</span>
                </button>
              </div>
            </div>

            {clientRechargeMethod === 'banpro_wallet' && (
              <div className="p-3 rounded-lg bg-emerald-50/70 border border-emerald-200 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
                  <span className="font-bold text-emerald-950">
                    Envía por Billetera Móvil Banpro al número oficial de administración
                  </span>
                  <span className="text-emerald-800 font-medium">
                    Moto Mandados
                  </span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    type="tel"
                    inputMode="numeric"
                    maxLength={12}
                    required
                    placeholder="Tu celular Banpro (8 dígitos)"
                    value={clientBanproPhone}
                    onChange={(e) => setClientBanproPhone(e.target.value)}
                    className="px-3 py-2 rounded-lg border border-emerald-300 bg-white text-xs font-mono text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-600"
                  />
                  <input
                    type="text"
                    maxLength={60}
                    placeholder="Ref / SMS Banpro (opcional)"
                    value={clientBanproRef}
                    onChange={(e) => setClientBanproRef(e.target.value)}
                    className="px-3 py-2 rounded-lg border border-emerald-300 bg-white text-xs font-mono text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-600"
                  />
                </div>
              </div>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              {CLIENT_RECHARGE_PRESETS.map((amt) => {
                const isSelected = !customRechargeActive && Number(rechargeAmount) === amt;
                return (
                  <button
                    key={amt}
                    type="button"
                    onClick={() => {
                      setCustomRechargeActive(false);
                      setRechargeAmount(String(amt));
                      setWalletError(null);
                    }}
                    className={`min-h-[42px] px-3 py-2 rounded-lg border text-xs font-mono tabular-nums font-bold transition-colors cursor-pointer whitespace-nowrap ${
                      isSelected
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-slate-50 text-slate-800 border-slate-200 hover:border-slate-300'
                    }`}
                  >
                    C${amt.toLocaleString('es-NI')}
                  </button>
                );
              })}

              <button
                type="button"
                onClick={() => {
                  setCustomRechargeActive(true);
                  setWalletError(null);
                  window.setTimeout(() => customRechargeInputRef.current?.focus(), 20);
                }}
                className={`min-h-[42px] px-3 py-2 rounded-lg border text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                  customRechargeActive
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                }`}
              >
                Otro monto
              </button>
            </div>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
              <div className="relative flex-1">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 font-mono text-xs font-bold text-slate-500 pointer-events-none">
                  C$
                </span>
                <input
                  ref={customRechargeInputRef}
                  type="number"
                  min={10}
                  max={50000}
                  step="10"
                  required
                  value={rechargeAmount}
                  onChange={(e) => {
                    setCustomRechargeActive(true);
                    setRechargeAmount(e.target.value);
                  }}
                  aria-label="Monto personalizado en córdobas"
                  placeholder="Ingresa otro monto"
                  className="w-full min-h-[42px] pl-9 pr-3 py-2 rounded-lg border border-slate-300 bg-white font-mono tabular-nums text-sm font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>

              <button
                type="submit"
                disabled={submittingTopup}
                className="min-h-[42px] px-5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap"
              >
                {submittingTopup
                  ? 'Registrando...'
                  : clientRechargeMethod === 'banpro_wallet'
                  ? `Registrar Billetera Banpro ${formatCurrency(
                      Math.max(0, Number(rechargeAmount) || 0),
                      tariffs.currency
                    )}`
                  : `Solicitar Recarga ${formatCurrency(
                      Math.max(0, Number(rechargeAmount) || 0),
                      tariffs.currency
                    )}`}
              </button>
            </div>

            {walletError && (
              <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
                {walletError}
              </div>
            )}

            {walletFeedback && (
              <div className="text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2">
                {walletFeedback}
              </div>
            )}
          </form>
        )}

        {pendingClientTopups.length > 0 && (
          <div className="pt-3 border-t border-slate-200 space-y-2">
            <div className="text-xs font-semibold text-slate-600">
              Recargas pendientes de acreditación ({pendingClientTopups.length})
            </div>
            <div className="divide-y divide-slate-200 border border-slate-200 rounded-lg overflow-hidden">
              {pendingClientTopups.slice(0, 3).map((t) => (
                <div
                  key={t.id}
                  className="px-3.5 py-2.5 bg-slate-50 flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0">
                    <span className="font-mono font-bold text-slate-900">
                      {t.referenceCode}
                    </span>
                    <span className="text-slate-500"> · En revisión</span>
                  </div>
                  <div className="flex items-center gap-2.5 shrink-0">
                    <span className="font-mono tabular-nums font-bold text-slate-900">
                      {formatCurrency(t.amount, tariffs.currency)}
                    </span>
                    {isAdminUser && onApproveTopup && (
                      t.uid === currentUser.uid ? (
                        <span className="text-[11px] font-semibold text-amber-700">
                          Auto-aprobación bloqueada
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={approvingTopupId === t.id}
                          onClick={async () => {
                            setApprovingTopupId(t.id);
                            try {
                              await onApproveTopup(t);
                            } finally {
                              setApprovingTopupId(null);
                            }
                          }}
                          className="px-2.5 py-1 rounded-md bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-[11px] font-semibold cursor-pointer"
                        >
                          {approvingTopupId === t.id ? 'Acreditando...' : 'Acreditar'}
                        </button>
                      )
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* Al terminar un viaje: Viaje completado */}
      {latestCompletedTrip && (
        <section className="bg-white border border-emerald-200 rounded-xl p-4 sm:p-5 space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-9 h-9 rounded-lg bg-emerald-50 border border-emerald-200 flex items-center justify-center shrink-0">
                <CheckCircle2 className="w-5 h-5 text-emerald-600" />
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="font-display text-base font-bold text-slate-900">
                    Viaje completado
                  </h3>
                  {latestCompletedTrip.settlementStatus === 'pending_offline' && (
                    <span className="text-[11px] font-semibold px-2 py-0.5 rounded-md bg-amber-100 text-amber-900">
                      Pendiente de validación
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-500 truncate">
                  {latestCompletedTrip.title} · {latestCompletedTrip.dropoffAddress}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={sharingReceiptId === latestCompletedTrip.id}
                onClick={() => void handleShareReceipt(latestCompletedTrip)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-50 text-xs font-semibold text-slate-700 cursor-pointer whitespace-nowrap"
              >
                {copiedReceiptId === latestCompletedTrip.id ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-600" />
                    <span>Copiado</span>
                  </>
                ) : (
                  <>
                    <Share2 className="w-3.5 h-3.5 text-slate-600" />
                    <span>Compartir</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => handleDownloadReceipt(latestCompletedTrip)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5 text-slate-600" />
                <span>Recibo .txt</span>
              </button>
              {!latestCompletedTrip.rated && (
                <button
                  type="button"
                  onClick={() => onRateDelivery(latestCompletedTrip)}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-amber-300 bg-amber-50 hover:bg-amber-100 text-xs font-semibold text-amber-900 cursor-pointer whitespace-nowrap"
                >
                  <Star className="w-3.5 h-3.5 text-amber-600" />
                  <span>Calificar</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setDismissedReceiptId(latestCompletedTrip.id)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
                aria-label="Ocultar resumen de viaje completado"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
            <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
              <div className="text-xs text-slate-500">Total</div>
              <div className="font-mono tabular-nums text-lg font-bold text-slate-900">
                {formatCurrency(latestCompletedTrip.totalFare, tariffs.currency)}
              </div>
            </div>
            <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
              <div className="text-xs text-slate-500">
                Comisión Moto Mandados{' '}
                {latestCompletedTrip.usedFreeTrip
                  ? '(0% Bono)'
                  : `(${tariffs.platformFeePct}%)`}
              </div>
              <div className="font-mono tabular-nums text-lg font-bold text-orange-700">
                {formatCurrency(latestCompletedTrip.platformFee, tariffs.currency)}
              </div>
            </div>
            <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200">
              <div className="text-xs text-emerald-800">Conductor</div>
              <div className="font-mono tabular-nums text-lg font-bold text-emerald-700">
                {formatCurrency(latestCompletedTrip.riderEarnings, tariffs.currency)}
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Live Proximity Radar for Passengers */}
      <ProximityRadarPanel
        mode="passenger"
        observerCoords={pickupCoords}
        observerLabel={pickupAddress}
        currency={tariffs.currency}
        currentUserUid={currentUser.uid}
        availableRiders={allRiders}
        preferredRiderUid={preferredDriver?.uid || ''}
        onSelectPreferredDriver={(rider) => {
          setPreferredDriver(rider);
          if (rider) {
            formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          }
        }}
        onOpenChat={onOpenChat}
        onRefreshGps={handleUseMyGps}
        gpsRefreshing={gpsRefreshing}
      />

      {/* Main Split: Passenger Request + Editable Price | Live Fleet Map */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <form
          ref={formRef}
          onSubmit={handleCreateRequest}
          className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4"
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div>
              <h2 className="font-display text-base font-bold text-slate-900">
                Solicitar Moto o Envío
              </h2>
              <p className="text-xs text-slate-500">
                La app calcula un precio por defecto y tú puedes editarlo
              </p>
            </div>
            <select
              value={activeDept.id}
              onChange={(e) => onSelectDepartment(e.target.value)}
              className="w-full sm:w-auto min-h-[40px] sm:min-h-0 px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-700"
              aria-label="Departamento"
            >
              {deptList.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.code} · {d.name}
                </option>
              ))}
            </select>
          </div>

          {/* Service Category Tabs */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
            {(
              [
                { id: 'pasajero', label: 'Pasajero', icon: <Bike className="w-3.5 h-3.5" /> },
                { id: 'super_expres', label: 'Exprés', icon: <Zap className="w-3.5 h-3.5" /> },
                { id: 'delivery', label: 'Delivery', icon: <Truck className="w-3.5 h-3.5" /> },
                { id: 'comercio', label: 'Comercio', icon: <Store className="w-3.5 h-3.5" /> },
              ] as const
            ).map((cat) => (
              <button
                key={cat.id}
                type="button"
                onClick={() => setServiceCategory(cat.id)}
                className={`inline-flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-lg border text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                  serviceCategory === cat.id
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-white text-slate-700 border-slate-200 hover:border-slate-300'
                }`}
              >
                {cat.icon}
                <span>{cat.label}</span>
              </button>
            ))}
          </div>

          {/* Pickup */}
          <div className="relative">
            <div className="flex items-center justify-between mb-1">
              <label className="text-xs font-semibold text-slate-700">
                Punto de Recogida
              </label>
              <button
                type="button"
                onClick={handleUseMyGps}
                className="inline-flex items-center gap-1 text-xs font-semibold text-orange-600 hover:text-orange-700 cursor-pointer"
              >
                <LocateFixed className="w-3.5 h-3.5" />
                <span>Usar mi GPS</span>
              </button>
            </div>
            <input
              type="text"
              required
              maxLength={240}
              value={pickupAddress}
              onFocus={() => setShowPickupSuggestions(true)}
              onChange={(e) => {
                setPickupAddress(e.target.value);
                setShowPickupSuggestions(true);
              }}
              className="w-full px-3 py-2.5 sm:py-2 rounded-lg border border-slate-300 text-base sm:text-xs focus:outline-none focus:ring-2 focus:ring-orange-500"
            />
            {showPickupSuggestions &&
              mapsConfigured &&
              pickupAuto.suggestions.length > 0 && (
                <ul className="absolute z-20 left-0 right-0 mt-1 bg-white border border-slate-200 rounded-lg shadow-lg max-h-40 overflow-y-auto divide-y divide-slate-100">
                  {pickupAuto.suggestions.map((s, idx) => (
                    <li key={idx}>
                      <button
                        type="button"
                        onClick={async () => {
                          const res = await pickupAuto.selectSuggestion(s);
                          if (res) {
                            setPickupAddress(res.address);
                            setPickupCoords({ lat: res.lat, lng: res.lng });
                          }
                          setShowPickupSuggestions(false);
                        }}
                        className="w-full text-left px-3 py-2 text-xs text-slate-700 hover:bg-slate-50 cursor-pointer"
                      >
                        {s.placePrediction?.text.text}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
          </div>

          {/* Dropoff */}
          <div className="relative">
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Destino
            </label>
            <input
              type="text"
              required
              maxLength={240}
              value={dropoffAddress}
              onFocus={() => setShowDropoffSuggestions(true)}
              onChange={(e) => {
                setDropoffAddress(e.target.value);
                setShowDropoffSuggestions(true);
              }}
              className="w-full px-3 py-2.5 sm:py-2 rounded-lg border border-slate-300 text-base sm:text-xs focus:outline-none focus:ring-2 focus:ring-orange-500"
            />
            {showDropoffSuggestions &&
              mapsConfigured &&
              dropoffAuto.suggestions.length > 0 && (
                <ul className="absolute z-20 left-0 right-0 mt-1 bg-white border border-slate-200 rounded-lg shadow-lg max-h-40 overflow-y-auto divide-y divide-slate-100">
                  {dropoffAuto.suggestions.map((s, idx) => (
                    <li key={idx}>
                      <button
                        type="button"
                        onClick={async () => {
                          const res = await dropoffAuto.selectSuggestion(s);
                          if (res) {
                            setDropoffAddress(res.address);
                            setDropoffCoords({ lat: res.lat, lng: res.lng });
                          }
                          setShowDropoffSuggestions(false);
                        }}
                        className="w-full text-left px-3 py-2 text-xs text-slate-700 hover:bg-slate-50 cursor-pointer"
                      >
                        {s.placePrediction?.text.text}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            <div className="mt-2 flex flex-wrap gap-1.5">
              {deptQuickDestinations.map((dest) => (
                <button
                  key={dest.label}
                  type="button"
                  onClick={() => {
                    setDropoffAddress(dest.label);
                    setDropoffCoords({ lat: dest.lat, lng: dest.lng });
                    setShowDropoffSuggestions(false);
                  }}
                  className="px-2 py-1 rounded-md border border-slate-200 bg-slate-50 hover:bg-slate-100 text-[11px] font-medium text-slate-700 cursor-pointer"
                >
                  {dest.label.split(' · ')[0]}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Tu Nombre
              </label>
              <input
                type="text"
                required
                maxLength={80}
                value={passengerName}
                onChange={(e) => setPassengerName(e.target.value)}
                className="w-full px-3 py-2.5 sm:py-2 rounded-lg border border-slate-300 text-base sm:text-xs"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Nota para el Conductor
              </label>
              <input
                type="text"
                maxLength={300}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Ej. Llevo mochila, esquina norte"
                className="w-full px-3 py-2.5 sm:py-2 rounded-lg border border-slate-300 text-base sm:text-xs"
              />
            </div>
          </div>

          {/* Fair Distance Price + Editable Córdoba Price Box */}
          <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-slate-600">
                Precio justo por distancia ({distanceKm.toFixed(1)} km · ~{estimatedMinutes} min)
              </span>
              <span className="font-mono tabular-nums font-bold text-slate-900">
                {formatCurrency(defaultFare.totalFare, tariffs.currency)}
              </span>
            </div>

            <div className="text-[11px] text-slate-600 flex flex-wrap items-center justify-between gap-1 bg-white border border-slate-200 rounded-lg px-2.5 py-1.5">
              <span>Tarifa base mínima: <strong className="text-slate-900">C$ 50.00</strong></span>
              <span className="font-mono tabular-nums text-slate-700">
                Rango justo: {formatCurrency(defaultFare.minFair, tariffs.currency)} – {formatCurrency(defaultFare.maxFair, tariffs.currency)}
              </span>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="passenger-editable-fare"
                  className="text-xs font-bold text-slate-900"
                >
                  Tu Oferta en Córdobas (C$ · mínimo C$ 50)
                </label>
                {isPriceManuallyEdited && (
                  <button
                    type="button"
                    onClick={() => {
                      setIsPriceManuallyEdited(false);
                      setCustomFareInput('');
                    }}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold text-orange-600 hover:text-orange-700 cursor-pointer"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Usar precio justo</span>
                  </button>
                )}
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleAdjustPrice(-10)}
                  className="px-3 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-xs font-mono font-bold text-slate-800 cursor-pointer whitespace-nowrap"
                >
                  -C$10
                </button>
                <input
                  id="passenger-editable-fare"
                  type="number"
                  min={MIN_FAIR_FARE_NIO}
                  max={50000}
                  step="5"
                  value={
                    isPriceManuallyEdited
                      ? customFareInput
                      : String(defaultFare.totalFare)
                  }
                  onChange={(e) => {
                    setIsPriceManuallyEdited(true);
                    setCustomFareInput(e.target.value);
                  }}
                  onBlur={() => {
                    if (isPriceManuallyEdited) {
                      const num = Number(customFareInput);
                      if (!Number.isFinite(num) || num < MIN_FAIR_FARE_NIO) {
                        setCustomFareInput(String(MIN_FAIR_FARE_NIO));
                      }
                    }
                  }}
                  className="min-w-0 flex-1 min-h-[42px] px-3 py-2 rounded-lg border border-slate-300 bg-white text-center font-mono tabular-nums text-base font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
                <button
                  type="button"
                  onClick={() => handleAdjustPrice(10)}
                  className="px-3 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-xs font-mono font-bold text-slate-800 cursor-pointer whitespace-nowrap"
                >
                  +C$10
                </button>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-slate-500">
                <span>
                  {isPriceManuallyEdited
                    ? Number(customFareInput) < MIN_FAIR_FARE_NIO
                      ? 'Mínimo permitido: C$ 50.00'
                      : 'Precio editado por el pasajero'
                    : 'Precio justo calculado por distancia'}
                </span>
                <span className="font-mono tabular-nums text-emerald-700 font-semibold">
                  Conductor recibe {formatCurrency(fareBreakdown.riderEarnings, tariffs.currency)}
                </span>
              </div>
            </div>
          </div>

          {preferredDriver && (
            <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <UserCheck className="w-4 h-4 text-emerald-700 shrink-0" />
                <div className="min-w-0">
                  <div className="font-semibold text-emerald-950 truncate">
                    Moto elegida del radar: {preferredDriver.displayName} (
                    {preferredDriver.motoName})
                  </div>
                  <div className="font-mono tabular-nums text-[11px] text-emerald-800">
                    Distancia desde tu recogida:{' '}
                    {formatRadarKm(
                      exactRadarDistanceKm(
                        pickupCoords.lat,
                        pickupCoords.lng,
                        preferredDriver.lat,
                        preferredDriver.lng
                      )
                    )}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPreferredDriver(null)}
                className="p-1.5 rounded-lg text-emerald-900 hover:bg-emerald-100 cursor-pointer shrink-0"
                aria-label="Quitar moto seleccionada"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {orderCoverage.hasMerchants && (
            <div
              className={`rounded-xl border px-3 py-2.5 flex items-start gap-2.5 text-xs ${
                orderCoverage.isOutOfCoverage
                  ? 'border-amber-300 bg-amber-50 text-amber-950'
                  : 'border-emerald-200 bg-emerald-50 text-emerald-900'
              }`}
            >
              {orderCoverage.isOutOfCoverage ? (
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              ) : (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              )}
              <div className="space-y-0.5">
                <div className="font-semibold">
                  {orderCoverage.isOutOfCoverage
                    ? `Fuera de radio ${MERCHANT_COVERAGE_RADIUS_KM} km (${describeOutOfCoveragePoint(
                        orderCoverage.outOfCoveragePoint
                      )})`
                    : `Dentro del radio de ${MERCHANT_COVERAGE_RADIUS_KM} km`}
                </div>
                <div className="text-[11px] opacity-90">
                  {orderCoverage.isOutOfCoverage
                    ? `Comercio cercano: ${
                        orderCoverage.nearestMerchantName || 'Afiliado'
                      } (${orderCoverage.nearestDistanceKm?.toFixed(1)} km). Se notificará al administrador.`
                    : `Cobertura activa cerca de ${
                        orderCoverage.nearestMerchantName || 'comercio afiliado'
                      } (${orderCoverage.nearestDistanceKm?.toFixed(1)} km).`}
                </div>
              </div>
            </div>
          )}

          {formError && (
            <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg p-2.5">
              {formError}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full py-2.5 min-h-[44px] px-4 rounded-lg bg-orange-600 hover:bg-orange-700 disabled:opacity-60 text-white text-sm font-semibold transition-colors cursor-pointer"
          >
            {submitting
              ? 'Enviando solicitud...'
              : preferredDriver
              ? `Solicitar a ${preferredDriver.motoName} por ${formatCurrency(
                  fareBreakdown.totalFare,
                  tariffs.currency
                )}`
              : `Solicitar Moto por ${formatCurrency(
                  fareBreakdown.totalFare,
                  tariffs.currency
                )}`}
          </button>
        </form>

        {/* Map + Nearby Drivers */}
        <div className="lg:col-span-7 space-y-5">
          <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="font-display text-base font-bold text-slate-900">
                  Motos Disponibles y Ruta en Vivo
                </h3>
                <p className="text-xs text-slate-500">
                  Visualiza unidades cercanas y comunícate directo con un conductor
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {trackedDriver && (
                  <button
                    type="button"
                    onClick={() => setRiderFollowTrigger((v) => v + 1)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold cursor-pointer whitespace-nowrap"
                  >
                    <Navigation className="w-3.5 h-3.5 text-sky-400" />
                    <span>Centrar en moto</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() =>
                    onOpenChat(
                      trackedDriver
                        ? {
                            kind: 'delivery',
                            deliveryId: activeTrackedTrip?.id || '',
                          }
                        : availableDrivers[0]
                        ? {
                            kind: 'direct',
                            peerUid: availableDrivers[0].uid,
                            peerName: availableDrivers[0].displayName,
                            peerMotoName: availableDrivers[0].motoName,
                          }
                        : { kind: 'delivery', deliveryId: myPassengerRequests[0]?.id || '' }
                    )
                  }
                  disabled={availableDrivers.length === 0 && myPassengerRequests.length === 0}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-50 text-xs font-semibold text-slate-800 cursor-pointer whitespace-nowrap"
                >
                  <MessageSquare className="w-3.5 h-3.5 text-orange-600" />
                  <span>Chatear con Conductor</span>
                </button>
              </div>
            </div>

            {activeTrackedTrip && trackedDriver && trackedTargetInfo && (
              <div
                className="rounded-xl p-3.5 text-white space-y-2.5 shadow-sm"
                style={{
                  backgroundColor: TRICOLOR_MOTO_PALETTE.black,
                  borderTop: `3px solid ${TRICOLOR_MOTO_PALETTE.blue}`,
                  borderBottom: `3px solid ${TRICOLOR_MOTO_PALETTE.red}`,
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <MotoTricolorBadge
                      size={36}
                      headingDeg={trackedDriver.heading || 0}
                      className="shrink-0"
                    />
                    <UserAvatar
                      photoUrl={trackedDriver.photoUrl}
                      name={trackedDriver.displayName}
                      color={TRICOLOR_MOTO_PALETTE.blue}
                      size={34}
                    />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-display font-bold text-sm text-white truncate">
                          {trackedDriver.motoName}
                        </span>
                        <span className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wide text-sky-300">
                          <span className="w-1.5 h-1.5 rounded-full bg-red-500 animate-ping" />
                          <span>Rastreo Tricolor en vivo</span>
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-300 truncate">
                        {trackedDriver.displayName} · {trackedDriver.motoModel} · Placa{' '}
                        <span className="font-mono text-white">
                          {trackedDriver.motoPlate}
                        </span>
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => setFollowTrackedRider((v) => !v)}
                    aria-pressed={followTrackedRider}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold cursor-pointer transition-colors ${
                      followTrackedRider
                        ? 'bg-sky-600 text-white hover:bg-sky-500'
                        : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                    }`}
                  >
                    <Compass className="w-3.5 h-3.5" />
                    <span>
                      {followTrackedRider ? 'Auto-seguir: ON' : 'Auto-seguir: OFF'}
                    </span>
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-2 border-t border-slate-800 text-xs">
                  <div>
                    <div className="text-[10px] text-slate-400">Estado actual</div>
                    <div className="font-semibold text-sky-300">
                      {trackedTargetInfo.phaseLabel}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-400">Distancia y ETA</div>
                    <div className="font-mono tabular-nums font-bold text-white">
                      {formatRadarKm(trackedTargetInfo.distKm)} · ~{trackedTargetInfo.etaMins} min
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-400">Velocidad en ruta</div>
                    <div className="font-mono tabular-nums font-bold text-red-400">
                      {Math.round(trackedDriver.speedKmh)} km/h · Rumbo {Math.round(trackedDriver.heading || 0)}°
                    </div>
                  </div>
                </div>
              </div>
            )}

            <LiveFleetMap
              riders={allRiders}
              deliveries={myPassengerRequests.filter(
                (d) => d.status !== 'delivered' && d.status !== 'cancelled'
              )}
              merchants={scopedMerchants}
              currentRiderUid={currentUser.uid}
              trackedRiderUid={trackedDriver?.uid}
              followTrackedRider={Boolean(trackedDriver && followTrackedRider)}
              riderFollowTrigger={riderFollowTrigger}
              defaultTricolorTracking
              showTricolorControl
              defaultShowMerchantCoverage
              showMerchantCoverageControl
              coverageRadiusKm={MERCHANT_COVERAGE_RADIUS_KM}
              highlightOutOfCoverage={orderCoverage.isOutOfCoverage}
              draftPickupCoords={pickupCoords}
              draftDropoffCoords={dropoffCoords}
              center={{
                lat: trackedDriver
                  ? trackedDriver.lat
                  : (pickupCoords.lat + dropoffCoords.lat) / 2,
                lng: trackedDriver
                  ? trackedDriver.lng
                  : (pickupCoords.lng + dropoffCoords.lng) / 2,
              }}
              zoom={activeDept.zoom}
              currency={tariffs.currency}
              className="h-[340px] sm:h-[440px] lg:h-[500px]"
            />
          </div>

          {/* Active & Historical Passenger Requests */}
          <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="font-display text-base font-bold text-slate-900">
                  Mis Solicitudes y Comunicación ({myPassengerRequests.length})
                </h3>
                <p className="text-xs text-slate-500">
                  Edita el precio ofertado o abre el chat en tiempo real con tu conductor
                </p>
              </div>
            </div>

            {myPassengerRequests.length === 0 ? (
              <p className="text-xs text-slate-500 py-4 text-center border border-dashed border-slate-200 rounded-xl">
                Aún no has creado viajes o envíos en Modo Pasajero. Usa el formulario izquierdo para pedir una moto con precio sugerido o personalizado.
              </p>
            ) : (
              <div className="divide-y divide-slate-200">
                {myPassengerRequests.map((req) => {
                  const msgCount = messages.filter(
                    (m) => m.deliveryId === req.id
                  ).length;
                  const canEdit =
                    req.status !== 'delivered' && req.status !== 'cancelled';
                  const isEditingThis = editingDeliveryId === req.id;

                  const assignedDriver = allRiders.find(
                    (r) => r.uid === req.assignedRiderUid
                  );
                  const driverDistanceKm = assignedDriver
                    ? exactRadarDistanceKm(
                        req.pickupLat,
                        req.pickupLng,
                        assignedDriver.lat,
                        assignedDriver.lng
                      )
                    : null;
                  const driverBand =
                    driverDistanceKm !== null
                      ? RADAR_BANDS[getRadarBand(driverDistanceKm)]
                      : null;

                  return (
                    <div
                      key={req.id}
                      className="py-4 first:pt-0 last:pb-0 space-y-2.5"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
                            <span className="font-semibold text-slate-900">
                              {SERVICE_CATEGORY_LABELS[req.serviceCategory || 'delivery']}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span>{STATUS_LABELS[req.status]}</span>
                            <span aria-hidden="true">·</span>
                            <span>{req.departmentName}</span>
                          </div>
                          <div className="text-sm font-bold text-slate-900 truncate">
                            {req.title}
                          </div>
                          <div className="text-xs text-slate-600 truncate">
                            De: {req.pickupAddress} → A: {req.dropoffAddress}
                          </div>
                          <div className="text-xs text-slate-500 flex flex-wrap items-center gap-2 pt-0.5">
                            {req.assignedRiderUid ? (
                              <>
                                <UserAvatar
                                  photoUrl={assignedDriver?.photoUrl}
                                  name={req.assignedRiderName || 'Conductor'}
                                  color={assignedDriver?.motoColor}
                                  size={22}
                                />
                                <span>
                                  Conductor: {req.assignedRiderName} ({req.assignedMotoName})
                                  {driverDistanceKm !== null && driverBand ? (
                                    <>
                                      {' '}
                                      ·{' '}
                                      <strong className="font-mono tabular-nums text-slate-900">
                                        a {formatRadarKm(driverDistanceKm)}
                                      </strong>{' '}
                                      <span className={driverBand.textClass}>
                                        ({driverBand.label})
                                      </span>
                                    </>
                                  ) : null}
                                </span>
                              </>
                            ) : req.preferredRiderName ? (
                              <span>
                                Esperando respuesta de {req.preferredRiderName} (o cualquier moto del radar)...
                              </span>
                            ) : (
                              <span>Buscando conductor disponible en el radar...</span>
                            )}
                          </div>
                        </div>

                        <div className="text-right shrink-0">
                          <div className="font-mono tabular-nums text-base font-bold text-slate-900">
                            {formatCurrency(req.totalFare, tariffs.currency)}
                          </div>
                          <div className="text-[11px] text-slate-500">
                            {req.customFareEdited
                              ? `Editado (sugerido ${formatCurrency(
                                  req.suggestedFare ?? req.totalFare,
                                  tariffs.currency
                                )})`
                              : 'Tarifa por defecto'}
                          </div>
                        </div>
                      </div>

                      {req.status !== 'delivered' && req.status !== 'cancelled' && (() => {
                        const activeStage = getTripProgressStage(req.status);
                        return (
                          <div
                            className="grid grid-cols-4 gap-2 pt-1"
                            aria-label="Progreso del viaje"
                          >
                            {TRIP_PROGRESS_STEPS.map((step, stepIdx) => {
                              const completed = stepIdx < activeStage;
                              const current = stepIdx === activeStage;
                              return (
                                <div key={step.key} className="space-y-1 min-w-0">
                                  <div
                                    className={`h-1.5 rounded-full transition-colors ${
                                      completed
                                        ? 'bg-emerald-600'
                                        : current
                                        ? 'bg-orange-500'
                                        : 'bg-slate-200'
                                    }`}
                                  />
                                  <div
                                    className={`text-[10px] truncate ${
                                      completed
                                        ? 'font-semibold text-emerald-700'
                                        : current
                                        ? 'font-semibold text-slate-900'
                                        : 'text-slate-400'
                                    }`}
                                  >
                                    {step.label}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        );
                      })()}

                      {req.status === 'delivered' && (
                        <div className="px-3 py-2.5 rounded-lg bg-slate-50 border border-slate-200 space-y-2 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-semibold text-emerald-700">
                              Viaje completado
                            </span>
                            <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums text-slate-700">
                              <span>
                                Total:{' '}
                                <strong className="text-slate-900">
                                  {formatCurrency(req.totalFare, tariffs.currency)}
                                </strong>
                              </span>
                              <span aria-hidden="true">·</span>
                              <span>
                                Comisión Moto Mandados:{' '}
                                <strong className="text-orange-700">
                                  {formatCurrency(req.platformFee, tariffs.currency)}
                                </strong>
                              </span>
                              <span aria-hidden="true">·</span>
                              <span>
                                Conductor:{' '}
                                <strong className="text-emerald-700">
                                  {formatCurrency(req.riderEarnings, tariffs.currency)}
                                </strong>
                              </span>
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center justify-end gap-2 pt-1 border-t border-slate-200/80">
                            <button
                              type="button"
                              disabled={sharingReceiptId === req.id}
                              onClick={() => void handleShareReceipt(req)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-300 bg-white hover:bg-slate-100 disabled:opacity-50 text-[11px] font-semibold text-slate-700 cursor-pointer whitespace-nowrap"
                            >
                              {copiedReceiptId === req.id ? (
                                <>
                                  <Check className="w-3 h-3 text-emerald-600" />
                                  <span>Copiado</span>
                                </>
                              ) : (
                                <>
                                  <Copy className="w-3 h-3 text-slate-600" />
                                  <span>Compartir / Copiar</span>
                                </>
                              )}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDownloadReceipt(req)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-300 bg-white hover:bg-slate-100 text-[11px] font-semibold text-slate-700 cursor-pointer whitespace-nowrap"
                            >
                              <Download className="w-3 h-3 text-slate-600" />
                              <span>Descargar .txt</span>
                            </button>
                          </div>
                        </div>
                      )}

                      {req.status === 'assigned' && req.passengerAccepted !== true && onConfirmAssignedDriver && onRejectAssignedDriver && (
                        <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs">
                          <div className="min-w-0 text-amber-950">
                            <div className="font-semibold">
                              El conductor aceptó tu solicitud
                              {driverDistanceKm !== null
                                ? ` (está a ${formatRadarKm(driverDistanceKm)})`
                                : ''}
                            </div>
                            <div className="text-[11px] text-amber-800">
                              Si te parece la distancia y el conductor, confirma el viaje; de lo contrario busca otro.
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-2 shrink-0">
                            <button
                              type="button"
                              disabled={respondingDeliveryId === req.id}
                              onClick={async () => {
                                setRespondingDeliveryId(req.id);
                                try {
                                  await onRejectAssignedDriver(req);
                                } finally {
                                  setRespondingDeliveryId(null);
                                }
                              }}
                              className="inline-flex items-center gap-1 px-3 py-1.5 min-h-[36px] rounded-lg border border-amber-300 bg-white hover:bg-amber-100 disabled:opacity-50 text-xs font-semibold text-amber-950 cursor-pointer whitespace-nowrap"
                            >
                              <X className="w-3.5 h-3.5 text-red-600" />
                              <span>Rechazar y Buscar Otro</span>
                            </button>
                            <button
                              type="button"
                              disabled={respondingDeliveryId === req.id}
                              onClick={async () => {
                                setRespondingDeliveryId(req.id);
                                try {
                                  await onConfirmAssignedDriver(req);
                                } finally {
                                  setRespondingDeliveryId(null);
                                }
                              }}
                              className="inline-flex items-center gap-1 px-3 py-1.5 min-h-[36px] rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-semibold cursor-pointer whitespace-nowrap"
                            >
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              <span>Aceptar Conductor</span>
                            </button>
                          </div>
                        </div>
                      )}

                      {req.status === 'assigned' && req.passengerAccepted === true && (
                        <div className="text-xs font-semibold text-emerald-700">
                          Confirmado por pasajero y conductor · Listo para iniciar trayecto
                        </div>
                      )}

                      {isEditingThis && (
                        <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span className="font-semibold text-slate-800">
                              Nuevo precio (C$ · mín. C$ 50):
                            </span>
                            <span className="text-[11px] text-slate-500 font-mono tabular-nums">
                              Sugerido justo:{' '}
                              {formatCurrency(
                                req.suggestedFare ?? req.totalFare,
                                tariffs.currency
                              )}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            <input
                              type="number"
                              min={MIN_FAIR_FARE_NIO}
                              max={50000}
                              step="5"
                              value={inlineFareValue}
                              onChange={(e) => setInlineFareValue(e.target.value)}
                              className="w-28 px-2.5 py-1.5 rounded-md border border-slate-300 bg-white text-xs font-mono tabular-nums"
                            />
                            <button
                              type="button"
                              disabled={savingInlineFare}
                              onClick={() => void handleSaveInlineFare(req)}
                              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold cursor-pointer"
                            >
                              <Check className="w-3.5 h-3.5" />
                              <span>Guardar</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingDeliveryId(null)}
                              className="px-2.5 py-1.5 rounded-md border border-slate-300 bg-white text-xs text-slate-600 cursor-pointer"
                            >
                              Cancelar
                            </button>
                          </div>
                        </div>
                      )}

                      {confirmCancelId === req.id && req.status === 'pending' && onCancelDelivery && (
                        <div className="p-3 rounded-lg bg-red-50 border border-red-200 flex flex-wrap items-center justify-between gap-2 text-xs">
                          <span className="font-semibold text-red-900">
                            ¿Seguro que deseas cancelar esta solicitud pendiente?
                          </span>
                          <div className="flex items-center gap-2 shrink-0">
                            <button
                              type="button"
                              disabled={cancellingId === req.id}
                              onClick={() => setConfirmCancelId(null)}
                              className="px-2.5 py-1.5 rounded-md border border-slate-300 bg-white text-xs font-semibold text-slate-700 cursor-pointer whitespace-nowrap"
                            >
                              Volver
                            </button>
                            <button
                              type="button"
                              disabled={cancellingId === req.id}
                              onClick={async () => {
                                setCancellingId(req.id);
                                try {
                                  await onCancelDelivery(req);
                                  setConfirmCancelId(null);
                                } finally {
                                  setCancellingId(null);
                                }
                              }}
                              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md bg-red-600 hover:bg-red-700 disabled:opacity-60 text-white text-xs font-semibold cursor-pointer whitespace-nowrap"
                            >
                              <X className="w-3.5 h-3.5" />
                              <span>
                                {cancellingId === req.id
                                  ? 'Cancelando...'
                                  : 'Confirmar cancelación'}
                              </span>
                            </button>
                          </div>
                        </div>
                      )}

                      <div className="flex flex-wrap items-center justify-end gap-2">
                        {req.status === 'pending' &&
                          onCancelDelivery &&
                          confirmCancelId !== req.id && (
                            <button
                              type="button"
                              onClick={() => setConfirmCancelId(req.id)}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-red-200 bg-red-50 hover:bg-red-100 text-xs font-semibold text-red-700 cursor-pointer whitespace-nowrap"
                            >
                              <X className="w-3.5 h-3.5" />
                              <span>Cancelar</span>
                            </button>
                          )}

                        {canEdit && !isEditingThis && (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingDeliveryId(req.id);
                              setInlineFareValue(String(req.totalFare));
                            }}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer whitespace-nowrap"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                            <span>Editar Precio</span>
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() =>
                            onOpenChat({ kind: 'delivery', deliveryId: req.id })
                          }
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold cursor-pointer whitespace-nowrap"
                        >
                          <MessageSquare className="w-3.5 h-3.5 text-orange-400" />
                          <span>
                            {req.assignedRiderUid
                              ? 'Chatear con Conductor'
                              : 'Abrir Chat'}
                            {msgCount > 0 ? ` (${msgCount})` : ''}
                          </span>
                        </button>

                        {req.status === 'delivered' && !req.rated && (
                          <button
                            type="button"
                            onClick={() => onRateDelivery(req)}
                            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-amber-300 bg-amber-50 hover:bg-amber-100 text-xs font-semibold text-amber-900 cursor-pointer whitespace-nowrap"
                          >
                            <Star className="w-3.5 h-3.5 text-amber-600" />
                            <span>Calificar</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
