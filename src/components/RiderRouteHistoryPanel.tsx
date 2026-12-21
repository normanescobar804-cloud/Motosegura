import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  AdvancedMarker,
  InfoWindow,
  Map as GoogleMapView,
  Pin,
  useMap,
  useMapsLibrary,
} from '@vis.gl/react-google-maps';
import {
  Activity,
  Calendar,
  Clock,
  Crosshair,
  Download,
  Gauge,
  History,
  MapPin,
  Navigation,
  PackageCheck,
  Pause,
  Play,
  Radio,
  RefreshCw,
  RotateCcw,
  Route as RouteIcon,
} from 'lucide-react';
import {
  Delivery,
  Department,
  RiderLocationPoint,
  RiderLocationSource,
  RiderProfile,
} from '../types';
import { MapsConfiguredContext } from './LiveFleetMap';
import {
  MotoTricolorBadge,
  TRICOLOR_MOTO_PALETTE,
  UserAvatar,
} from './MotoBrandMark';
import {
  RouteHistoryMetrics,
  buildRouteHistoryCsv,
  computeRouteHistoryMetrics,
  getLocalDateKey,
  getYesterdayDateKey,
  summarizeRouteHistoryBreakdown,
} from '../utils/routeHistory';
import { DEFAULT_DEPARTMENTS, STATUS_LABELS, toMillis } from '../utils/tariffs';
import { useTheme } from '../utils/theme';

interface RiderRouteHistoryPanelProps {
  riders: RiderProfile[];
  deliveries: Delivery[];
  departments?: Department[];
  initialRiderUid?: string;
  riderJumpNonce?: number;
  onLoadHistory: (riderUid: string, dateKey: string) => Promise<RiderLocationPoint[]>;
  onSubscribeHistory?: (
    riderUid: string,
    dateKey: string,
    onData: (points: RiderLocationPoint[]) => void,
    onError?: (err: Error) => void
  ) => () => void;
}

interface RouteHistoryPolylineProps {
  points: RiderLocationPoint[];
  selectedIndex: number;
  fitTrigger: number;
}

const DEFAULT_MANAGUA_CENTER = { lat: 12.1328, lng: -86.2504 };

const STATUS_BADGE_MAP: Record<RiderProfile['status'], { label: string; cls: string }> = {
  available: {
    label: 'Disponible',
    cls: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  },
  on_route: {
    label: 'En Ruta',
    cls: 'bg-orange-50 text-orange-700 border-orange-200',
  },
  offline: {
    label: 'Inactivo',
    cls: 'bg-slate-100 text-slate-600 border-slate-200',
  },
};

const SOURCE_LABELS: Record<RiderLocationPoint['source'], string> = {
  gps: 'GPS en vivo',
  offline_sync: 'Sync offline',
  demo: 'Ruta de prueba',
};

const RouteHistoryPolylineOverlay: React.FC<RouteHistoryPolylineProps> = ({
  points,
  selectedIndex,
  fitTrigger,
}) => {
  const map = useMap();
  const mapsLib = useMapsLibrary('maps');
  const linesRef = useRef<google.maps.Polyline[]>([]);
  const lastFittedKeyRef = useRef<string>('');

  useEffect(() => {
    linesRef.current.forEach((line) => line.setMap(null));
    linesRef.current = [];

    if (!map || !mapsLib || points.length === 0) {
      return;
    }

    const fullPath = points.map((pt) => ({ lat: pt.lat, lng: pt.lng }));
    const clampedIdx = Math.max(0, Math.min(points.length - 1, selectedIndex));
    const activePath = fullPath.slice(0, clampedIdx + 1);
    const created: google.maps.Polyline[] = [];

    if (fullPath.length >= 2) {
      // Base dark casing for contrast over street labels and satellite/light maps
      created.push(
        new google.maps.Polyline({
          path: fullPath,
          geodesic: true,
          strokeColor: '#0F172A',
          strokeOpacity: 0.25,
          strokeWeight: 8,
          zIndex: 8,
          map,
        })
      );

      // Full-day subtle background track with directional arrows
      created.push(
        new google.maps.Polyline({
          path: fullPath,
          geodesic: true,
          strokeColor: '#64748B',
          strokeOpacity: 0.55,
          strokeWeight: 4,
          zIndex: 10,
          icons: [
            {
              icon: {
                path: google.maps.SymbolPath.FORWARD_CLOSED_ARROW,
                scale: 2.6,
                strokeColor: '#0F172A',
                fillColor: '#FFFFFF',
                fillOpacity: 1,
              },
              offset: '32px',
              repeat: '95px',
            },
          ],
          map,
        })
      );
    }

    if (activePath.length >= 2 && typeof google !== 'undefined' && google.maps?.SymbolPath) {
      // Traversed path up to selected timeline point in Tricolor Moto (Negro · Azul · Rojo)
      created.push(
        new google.maps.Polyline({
          path: activePath,
          geodesic: true,
          strokeColor: TRICOLOR_MOTO_PALETTE.black,
          strokeOpacity: 0.94,
          strokeWeight: 7.5,
          clickable: false,
          zIndex: 13,
          map,
        })
      );

      created.push(
        new google.maps.Polyline({
          path: activePath,
          geodesic: true,
          strokeOpacity: 0,
          clickable: false,
          zIndex: 15,
          icons: [
            {
              icon: {
                path: 'M 0,-1 0,1',
                strokeOpacity: 1,
                strokeColor: TRICOLOR_MOTO_PALETTE.blue,
                strokeWeight: 4,
                scale: 2.6,
              },
              offset: '0px',
              repeat: '24px',
            },
            {
              icon: {
                path: 'M 0,-1 0,1',
                strokeOpacity: 1,
                strokeColor: TRICOLOR_MOTO_PALETTE.red,
                strokeWeight: 4,
                scale: 2.6,
              },
              offset: '12px',
              repeat: '24px',
            },
            {
              icon: {
                path: google.maps.SymbolPath.FORWARD_CLOSED_ARROW,
                scale: 3.4,
                strokeColor: TRICOLOR_MOTO_PALETTE.black,
                strokeWeight: 1.4,
                fillColor: TRICOLOR_MOTO_PALETTE.red,
                fillOpacity: 1,
              },
              offset: '100%',
            },
          ],
          map,
        })
      );
    }

    linesRef.current = created;

    const fitKey = `${fitTrigger}_${points[0]?.riderDayKey || ''}_${points.length}`;
    if (lastFittedKeyRef.current !== fitKey) {
      if (fullPath.length === 1) {
        map.panTo(fullPath[0]);
        map.setZoom(15);
      } else {
        const bounds = new google.maps.LatLngBounds();
        fullPath.forEach((pt) => bounds.extend(pt));
        map.fitBounds(bounds, { top: 56, right: 56, bottom: 56, left: 56 });
      }
      lastFittedKeyRef.current = fitKey;
    }

    return () => {
      linesRef.current.forEach((line) => line.setMap(null));
      linesRef.current = [];
    };
  }, [map, mapsLib, points, selectedIndex, fitTrigger]);

  return null;
};

interface HistoryFallbackCameraProps {
  center: { lat: number; lng: number };
  hasPoints: boolean;
  riderUid: string;
}

const HistoryFallbackCameraController: React.FC<HistoryFallbackCameraProps> = ({
  center,
  hasPoints,
  riderUid,
}) => {
  const map = useMap();
  const prevKeyRef = useRef<string>('');

  useEffect(() => {
    if (!map || hasPoints) return;
    const key = `${riderUid}_${center.lat.toFixed(4)}_${center.lng.toFixed(4)}`;
    if (prevKeyRef.current && prevKeyRef.current !== key) {
      map.panTo(center);
      map.setZoom(13);
    }
    prevKeyRef.current = key;
  }, [map, center, hasPoints, riderUid]);

  return null;
};

function formatTimeHm(ms: number | null): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleTimeString('es-NI', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function formatTimeHms(ms: number): string {
  return new Date(ms).toLocaleTimeString('es-NI', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

export const RiderRouteHistoryPanel: React.FC<RiderRouteHistoryPanelProps> = ({
  riders,
  deliveries,
  departments = DEFAULT_DEPARTMENTS,
  initialRiderUid,
  riderJumpNonce = 0,
  onLoadHistory,
  onSubscribeHistory,
}) => {
  const mapsConfigured = useContext(MapsConfiguredContext);
  const { theme } = useTheme();
  const isDark = theme === 'dark';

  const [selectedRiderUid, setSelectedRiderUid] = useState<string>(
    () => initialRiderUid || riders[0]?.uid || ''
  );
  const [dateKey, setDateKey] = useState<string>(() => getLocalDateKey());
  const [rawPoints, setRawPoints] = useState<RiderLocationPoint[]>([]);
  const [sourceFilter, setSourceFilter] = useState<'all' | RiderLocationSource>('all');
  const [liveSync, setLiveSync] = useState<boolean>(true);
  const [loading, setLoading] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedIndex, setSelectedIndex] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [playbackSpeed, setPlaybackSpeed] = useState<1 | 2 | 4>(1);
  const [showDeliveriesOnDay, setShowDeliveriesOnDay] = useState<boolean>(true);
  const [showInfoWindow, setShowInfoWindow] = useState<boolean>(true);
  const [fitTrigger, setFitTrigger] = useState<number>(0);
  const lastJumpNonceRef = useRef<number>(riderJumpNonce);
  const selectedIndexRef = useRef<number>(0);
  const prevRawLenRef = useRef<number>(0);

  useEffect(() => {
    selectedIndexRef.current = selectedIndex;
  }, [selectedIndex]);

  // Sync only when parent explicitly triggers a jump from a rider card
  useEffect(() => {
    if (initialRiderUid && riderJumpNonce !== lastJumpNonceRef.current) {
      lastJumpNonceRef.current = riderJumpNonce;
      setSelectedRiderUid(initialRiderUid);
    }
  }, [initialRiderUid, riderJumpNonce]);

  // Fallback when riders list loads or department filter changes
  useEffect(() => {
    if (riders.length === 0) return;
    if (!selectedRiderUid || !riders.some((r) => r.uid === selectedRiderUid)) {
      setSelectedRiderUid(riders[0].uid);
    }
  }, [riders, selectedRiderUid]);

  // Reset source filter when switching rider or date
  useEffect(() => {
    setSourceFilter('all');
  }, [selectedRiderUid, dateKey]);

  const selectedRider = useMemo(
    () => riders.find((r) => r.uid === selectedRiderUid) || null,
    [riders, selectedRiderUid]
  );

  const todayKey = getLocalDateKey();
  const yesterdayKey = getYesterdayDateKey();
  const isTodaySelected = dateKey === todayKey;
  const isLiveStreamActive = Boolean(onSubscribeHistory && isTodaySelected && liveSync);

  const loadSelectedRoute = useCallback(async () => {
    if (!selectedRiderUid || !dateKey) {
      setRawPoints([]);
      return;
    }
    setLoading(true);
    setLoadError(null);
    setIsPlaying(false);
    try {
      const pts = await onLoadHistory(selectedRiderUid, dateKey);
      setRawPoints(pts);
      prevRawLenRef.current = pts.length;
      setSelectedIndex(pts.length > 0 ? pts.length - 1 : 0);
      setShowInfoWindow(pts.length > 0);
      setFitTrigger((t) => t + 1);
    } catch (err) {
      setLoadError(
        err instanceof Error
          ? err.message
          : 'No se pudo consultar el historial de rutas.'
      );
      setRawPoints([]);
      prevRawLenRef.current = 0;
    } finally {
      setLoading(false);
    }
  }, [selectedRiderUid, dateKey, onLoadHistory]);

  useEffect(() => {
    if (!selectedRiderUid || !dateKey) {
      setRawPoints([]);
      prevRawLenRef.current = 0;
      return;
    }

    if (isLiveStreamActive && onSubscribeHistory) {
      setLoading(true);
      setLoadError(null);
      setIsPlaying(false);
      prevRawLenRef.current = 0;

      const unsub = onSubscribeHistory(
        selectedRiderUid,
        dateKey,
        (pts) => {
          const prevLen = prevRawLenRef.current;
          const wasAtLatest = prevLen === 0 || selectedIndexRef.current >= prevLen - 1;
          setRawPoints(pts);
          prevRawLenRef.current = pts.length;
          setLoading(false);
          setLoadError(null);
          if (pts.length > 0 && wasAtLatest) {
            setSelectedIndex(pts.length - 1);
            setShowInfoWindow(true);
          } else if (pts.length === 0) {
            setSelectedIndex(0);
          }
          if (prevLen === 0 && pts.length > 0) {
            setFitTrigger((t) => t + 1);
          }
        },
        (err) => {
          setLoading(false);
          setLoadError(
            err instanceof Error
              ? err.message
              : 'No se pudo suscribir al historial de rutas.'
          );
        }
      );

      return () => unsub();
    }

    void loadSelectedRoute();
  }, [
    selectedRiderUid,
    dateKey,
    isLiveStreamActive,
    onSubscribeHistory,
    loadSelectedRoute,
  ]);

  const breakdown = useMemo(
    () => summarizeRouteHistoryBreakdown(rawPoints),
    [rawPoints]
  );

  const filteredRawPoints = useMemo(() => {
    if (sourceFilter === 'all') return rawPoints;
    return rawPoints.filter((pt) => pt.source === sourceFilter);
  }, [rawPoints, sourceFilter]);

  const metrics: RouteHistoryMetrics = useMemo(
    () => computeRouteHistoryMetrics(filteredRawPoints),
    [filteredRawPoints]
  );

  const sortedPoints = metrics.sortedPoints;
  const clampedIndex =
    sortedPoints.length > 0
      ? Math.max(0, Math.min(sortedPoints.length - 1, selectedIndex))
      : 0;
  const activePoint = sortedPoints[clampedIndex] || null;
  const startPoint = sortedPoints[0] || null;
  const endPoint =
    sortedPoints.length > 1 ? sortedPoints[sortedPoints.length - 1] : null;

  // Deliveries associated with the selected rider on the selected day
  const dayDeliveries = useMemo(() => {
    if (!selectedRiderUid || !dateKey) return [];
    return deliveries.filter((d) => {
      if (d.assignedRiderUid !== selectedRiderUid) return false;
      const ts = toMillis(d.deliveredAt) || toMillis(d.updatedAt) || toMillis(d.createdAt);
      if (!ts) return false;
      return getLocalDateKey(ts) === dateKey;
    });
  }, [deliveries, selectedRiderUid, dateKey]);

  // Playback interval timer
  useEffect(() => {
    if (!isPlaying || sortedPoints.length <= 1) return;
    const intervalMs = playbackSpeed === 4 ? 220 : playbackSpeed === 2 ? 450 : 850;
    const timer = window.setInterval(() => {
      setSelectedIndex((prev) => {
        if (prev >= sortedPoints.length - 1) {
          setIsPlaying(false);
          return prev;
        }
        return prev + 1;
      });
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [isPlaying, playbackSpeed, sortedPoints.length]);

  const initialMapCenter = useMemo(() => {
    if (startPoint) return { lat: startPoint.lat, lng: startPoint.lng };
    if (selectedRider && Number.isFinite(selectedRider.lat) && selectedRider.lat !== 0) {
      return { lat: selectedRider.lat, lng: selectedRider.lng };
    }
    if (selectedRider?.departmentId) {
      const dept = departments.find((d) => d.id === selectedRider.departmentId);
      if (dept) {
        return { lat: dept.centerLat, lng: dept.centerLng };
      }
    }
    return DEFAULT_MANAGUA_CENTER;
  }, [startPoint, selectedRider, departments]);

  const handleTogglePlay = () => {
    if (sortedPoints.length <= 1) return;
    if (isPlaying) {
      setIsPlaying(false);
      return;
    }
    if (clampedIndex >= sortedPoints.length - 1) {
      setSelectedIndex(0);
    }
    setShowInfoWindow(true);
    setIsPlaying(true);
  };

  const handleDownloadCsv = () => {
    if (sortedPoints.length === 0) return;
    const riderLabel = selectedRider
      ? `${selectedRider.motoName} - ${selectedRider.displayName}`
      : selectedRiderUid;
    const csv = buildRouteHistoryCsv(riderLabel, dateKey, metrics);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `ruta_${selectedRiderUid.slice(0, 12)}_${dateKey}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      {/* Controls & Filter Header */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-orange-50 border border-orange-200 flex items-center justify-center shrink-0">
              <History className="w-5 h-5 text-orange-600" />
            </div>
            <div>
              <h2 className="font-display text-lg font-bold text-slate-900">
                Histórico Diario de Rutas GPS
              </h2>
              <p className="text-xs text-slate-500">
                Reconstruye la trayectoria exacta recorrida por cualquier motociclista en una fecha específica desde Firestore.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isTodaySelected && onSubscribeHistory && (
              <button
                type="button"
                onClick={() => setLiveSync((prev) => !prev)}
                aria-pressed={liveSync}
                className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border text-xs font-semibold cursor-pointer ${
                  liveSync
                    ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                    : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                }`}
              >
                <Radio className={`w-3.5 h-3.5 ${liveSync ? 'animate-pulse text-emerald-600' : 'text-slate-400'}`} />
                <span>{liveSync ? 'En vivo (Firestore)' : 'Activar en vivo'}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => void loadSelectedRoute()}
              disabled={loading || !selectedRiderUid}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-50 text-xs font-semibold text-slate-700 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>Actualizar</span>
            </button>
            <button
              type="button"
              onClick={handleDownloadCsv}
              disabled={sortedPoints.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-40 text-white text-xs font-semibold cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 text-orange-400" />
              <span>Exportar CSV</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-3 pt-2 border-t border-slate-100 items-end">
          <div className="md:col-span-5 space-y-1">
            <label
              htmlFor="history-rider-select"
              className="block text-[11px] font-semibold text-slate-600 uppercase tracking-wide"
            >
              Conductor / Unidad
            </label>
            <select
              id="history-rider-select"
              value={selectedRiderUid}
              onChange={(e) => setSelectedRiderUid(e.target.value)}
              className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-800"
            >
              {riders.length === 0 && (
                <option value="">Sin conductores registrados</option>
              )}
              {riders.map((r) => (
                <option key={r.uid} value={r.uid}>
                  {r.motoName} · {r.displayName} ({r.departmentName})
                </option>
              ))}
            </select>
          </div>

          <div className="md:col-span-4 space-y-1">
            <label
              htmlFor="history-date-input"
              className="block text-[11px] font-semibold text-slate-600 uppercase tracking-wide"
            >
              Fecha del Recorrido
            </label>
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <Calendar className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  id="history-date-input"
                  type="date"
                  value={dateKey}
                  max={todayKey}
                  onChange={(e) => {
                    if (e.target.value) setDateKey(e.target.value);
                  }}
                  className="w-full pl-8 pr-3 py-2 rounded-lg border border-slate-300 bg-white text-xs font-mono font-semibold text-slate-800"
                />
              </div>
              <button
                type="button"
                onClick={() => setDateKey(todayKey)}
                className={`px-2.5 py-2 rounded-lg text-xs font-semibold border cursor-pointer ${
                  dateKey === todayKey
                    ? 'bg-orange-600 border-orange-600 text-white'
                    : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                }`}
              >
                Hoy
              </button>
              <button
                type="button"
                onClick={() => setDateKey(yesterdayKey)}
                className={`px-2.5 py-2 rounded-lg text-xs font-semibold border cursor-pointer ${
                  dateKey === yesterdayKey
                    ? 'bg-orange-600 border-orange-600 text-white'
                    : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                }`}
              >
                Ayer
              </button>
            </div>
          </div>

          <div className="md:col-span-3 flex items-center justify-between md:justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowDeliveriesOnDay((prev) => !prev)}
              aria-pressed={showDeliveriesOnDay}
              className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border text-xs font-semibold cursor-pointer ${
                showDeliveriesOnDay
                  ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                  : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
              }`}
            >
              <PackageCheck className="w-3.5 h-3.5" />
              <span>Entregas del día ({dayDeliveries.length})</span>
            </button>
          </div>
        </div>

        {selectedRider && (
          <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100 text-xs">
            <div className="flex items-center gap-2.5">
              <UserAvatar
                photoUrl={selectedRider.photoUrl}
                name={selectedRider.displayName}
                color={selectedRider.motoColor}
                size={32}
              />
              <div>
                <span className="font-bold text-slate-900">
                  {selectedRider.displayName}
                </span>{' '}
                <span className="text-slate-500">
                  · {selectedRider.motoModel} ({selectedRider.motoPlate}) ·{' '}
                  {selectedRider.departmentName}
                </span>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
              {rawPoints.length > 0 && (
                <div className="flex items-center gap-1 bg-slate-50 border border-slate-200 rounded-lg p-0.5">
                  {(
                    [
                      { id: 'all', label: `Todos (${rawPoints.length})` },
                      { id: 'gps', label: `GPS (${breakdown.gpsCount})` },
                      { id: 'offline_sync', label: `Offline (${breakdown.offlineSyncCount})` },
                      { id: 'demo', label: `Demo (${breakdown.demoCount})` },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        setSourceFilter(opt.id);
                        setIsPlaying(false);
                        setSelectedIndex(0);
                      }}
                      className={`px-2 py-0.5 rounded text-[11px] font-semibold cursor-pointer ${
                        sourceFilter === opt.id
                          ? 'bg-slate-900 text-white'
                          : 'text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
              <span
                className={`px-2 py-0.5 rounded-md border font-semibold ${
                  STATUS_BADGE_MAP[selectedRider.status].cls
                }`}
              >
                Estado actual: {STATUS_BADGE_MAP[selectedRider.status].label}
              </span>
            </div>
          </div>
        )}
      </div>

      {/* KPI Metrics Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Distancia Recorrida</span>
            <RouteIcon className="w-4 h-4 text-orange-600" />
          </div>
          <div className="font-mono tabular-nums text-2xl font-bold text-slate-900">
            {metrics.totalDistanceKm.toFixed(2)} km
          </div>
          <div className="text-[11px] text-slate-500">
            Calculado sobre trazado GPS del día
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Puntos GPS Registrados</span>
            <MapPin className="w-4 h-4 text-emerald-600" />
          </div>
          <div className="font-mono tabular-nums text-2xl font-bold text-slate-900">
            {metrics.pointCount}
          </div>
          <div className="text-[11px] text-slate-500">
            {dayDeliveries.length} entregas asociadas ese día
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Velocidad Prom. / Máx.</span>
            <Gauge className="w-4 h-4 text-blue-600" />
          </div>
          <div className="font-mono tabular-nums text-2xl font-bold text-slate-900">
            {Math.round(metrics.avgSpeedKmh)}{' '}
            <span className="text-sm font-normal text-slate-500">
              / {Math.round(metrics.maxSpeedKmh)} km/h
            </span>
          </div>
          <div className="text-[11px] text-slate-500">
            {rawPoints.length > 0
              ? `${breakdown.movingCount} en movimiento · ${breakdown.stationaryCount} en pausa`
              : 'Telemetría instantánea por punto'}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Ventana de Operación</span>
            <Clock className="w-4 h-4 text-slate-500" />
          </div>
          <div className="font-mono tabular-nums text-2xl font-bold text-slate-900">
            {metrics.durationMinutes > 0 ? `${metrics.durationMinutes} min` : '—'}
          </div>
          <div className="text-[11px] text-slate-500 font-mono">
            {formatTimeHm(metrics.startTimeMs)} → {formatTimeHm(metrics.endTimeMs)}
          </div>
        </div>
      </div>

      {loadError && (
        <div className="bg-red-50 border border-red-200 text-red-700 rounded-xl px-4 py-3 text-xs font-medium">
          {loadError}
        </div>
      )}

      {/* Interactive Map + Playback + Chronological Log */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left: Google Map + Playback Scrubber */}
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="font-display text-base font-bold text-slate-900">
                Trazado Geográfico del Día ({dateKey})
              </h3>
              <p className="text-xs text-slate-500">
                Verde: inicio · Tricolor (Negro/Azul/Rojo): moto y ruta recorrida · Gris: trazo completo · Oscuro: último punto
              </p>
            </div>
            {sortedPoints.length > 0 && (
              <button
                type="button"
                onClick={() => setFitTrigger((t) => t + 1)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer"
              >
                <Crosshair className="w-3.5 h-3.5 text-orange-600" />
                <span>Ajustar Ruta</span>
              </button>
            )}
          </div>

          {/* Map Viewport */}
          <div className="relative w-full h-[380px] sm:h-[430px] rounded-xl overflow-hidden border border-slate-200 bg-slate-100">
            {loading && (
              <div className="absolute inset-0 z-20 bg-white/75 backdrop-blur-[1px] flex items-center justify-center">
                <div className="flex items-center gap-2 px-4 py-2 rounded-lg bg-slate-900 text-white text-xs font-semibold shadow-sm">
                  <RefreshCw className="w-3.5 h-3.5 animate-spin text-orange-400" />
                  <span>Cargando ruta histórica desde Firestore...</span>
                </div>
              </div>
            )}

            {!loading && sortedPoints.length === 0 && (
              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center text-center p-6 bg-slate-50/90">
                <Activity className="w-9 h-9 text-slate-300 mb-2" />
                <div className="text-sm font-bold text-slate-800">
                  Sin puntos GPS registrados en {dateKey}
                </div>
                <p className="text-xs text-slate-500 max-w-md mt-1">
                  Los puntos se guardan automáticamente en Firestore cuando el conductor transmite su GPS (cada 25 m o 45 s). Puedes cambiar la fecha o usar &ldquo;Cargar Rutas de Prueba&rdquo; en Operación para generar un recorrido de ejemplo hoy.
                </p>
              </div>
            )}

            {mapsConfigured ? (
              <GoogleMapView
                defaultCenter={initialMapCenter}
                defaultZoom={13}
                mapId="DEMO_MAP_ID"
                colorScheme={isDark ? 'DARK' : 'LIGHT'}
                internalUsageAttributionIds={['gmp_mcp_codeassist_v1_aistudio']}
                gestureHandling="greedy"
                streetViewControl={false}
                mapTypeControl={false}
                className="w-full h-full"
              >
                <RouteHistoryPolylineOverlay
                  points={sortedPoints}
                  selectedIndex={clampedIndex}
                  fitTrigger={fitTrigger}
                />
                <HistoryFallbackCameraController
                  center={initialMapCenter}
                  hasPoints={sortedPoints.length > 0}
                  riderUid={selectedRiderUid}
                />

                {startPoint && (
                  <AdvancedMarker
                    position={{ lat: startPoint.lat, lng: startPoint.lng }}
                    title={`Inicio · ${formatTimeHms(startPoint.recordedAtMs)}`}
                    onClick={() => {
                      setSelectedIndex(0);
                      setShowInfoWindow(true);
                    }}
                  >
                    <Pin
                      background="#059669"
                      borderColor="#FFFFFF"
                      glyphColor="#FFFFFF"
                      scale={0.95}
                    />
                  </AdvancedMarker>
                )}

                {endPoint && (
                  <AdvancedMarker
                    position={{ lat: endPoint.lat, lng: endPoint.lng }}
                    title={`Último punto · ${formatTimeHms(endPoint.recordedAtMs)}`}
                    onClick={() => {
                      setSelectedIndex(sortedPoints.length - 1);
                      setShowInfoWindow(true);
                    }}
                  >
                    <Pin
                      background="#0F172A"
                      borderColor="#FFFFFF"
                      glyphColor="#38BDF8"
                      scale={0.95}
                    />
                  </AdvancedMarker>
                )}

                {activePoint && (
                  <AdvancedMarker
                    position={{ lat: activePoint.lat, lng: activePoint.lng }}
                    title={`Moto Tricolor · ${formatTimeHms(activePoint.recordedAtMs)}`}
                    zIndex={40}
                    onClick={() => setShowInfoWindow((prev) => !prev)}
                  >
                    <div className="p-0.5 rounded-xl bg-white shadow-md border border-slate-900/20">
                      <MotoTricolorBadge
                        size={34}
                        headingDeg={activePoint.heading}
                      />
                    </div>
                  </AdvancedMarker>
                )}

                {showDeliveriesOnDay &&
                  dayDeliveries.map((del) => (
                    <React.Fragment key={del.id}>
                      <AdvancedMarker
                        position={{ lat: del.pickupLat, lng: del.pickupLng }}
                        title={`Recogida: ${del.title}`}
                      >
                        <Pin
                          background="#2563EB"
                          borderColor="#FFFFFF"
                          glyphColor="#FFFFFF"
                          scale={0.78}
                        />
                      </AdvancedMarker>
                      <AdvancedMarker
                        position={{ lat: del.dropoffLat, lng: del.dropoffLng }}
                        title={`Entrega: ${del.dropoffAddress}`}
                      >
                        <Pin
                          background="#16A34A"
                          borderColor="#FFFFFF"
                          glyphColor="#FFFFFF"
                          scale={0.78}
                        />
                      </AdvancedMarker>
                    </React.Fragment>
                  ))}

                {activePoint && showInfoWindow && (
                  <InfoWindow
                    position={{ lat: activePoint.lat, lng: activePoint.lng }}
                    onCloseClick={() => setShowInfoWindow(false)}
                  >
                    <div className="keep-light p-1 min-w-[205px] space-y-1 text-slate-900">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold">
                          Punto #{clampedIndex + 1} · {formatTimeHms(activePoint.recordedAtMs)}
                        </span>
                        <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-sky-50 text-sky-800 border border-sky-200">
                          {Math.round(activePoint.speedKmh)} km/h
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-600 font-mono">
                        {activePoint.lat.toFixed(5)}, {activePoint.lng.toFixed(5)}
                      </div>
                      <div className="text-[11px] text-slate-600">
                        Acumulado:{' '}
                        <strong className="font-mono">
                          {(metrics.cumulativeKmByIndex[clampedIndex] ?? 0).toFixed(2)} km
                        </strong>{' '}
                        · Rumbo {Math.round(activePoint.heading)}°
                      </div>
                      <div className="text-[10px] text-slate-500">
                        {STATUS_BADGE_MAP[activePoint.status]?.label || activePoint.status} ·{' '}
                        {SOURCE_LABELS[activePoint.source]} · {activePoint.departmentName}
                      </div>
                    </div>
                  </InfoWindow>
                )}
              </GoogleMapView>
            ) : (
              <div className="w-full h-full flex items-center justify-center p-6 text-center text-xs text-slate-500">
                Configura la clave de Google Maps para visualizar el trazado sobre el mapa interactivo. Los puntos siguen disponibles en la línea de tiempo y tabla cronológica.
              </div>
            )}
          </div>

          {/* Playback & Timeline Scrubber */}
          {sortedPoints.length > 0 && activePoint && (
            <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleTogglePlay}
                    disabled={sortedPoints.length <= 1}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-orange-600 hover:bg-orange-700 disabled:opacity-40 text-white text-xs font-semibold cursor-pointer"
                  >
                    {isPlaying ? (
                      <>
                        <Pause className="w-3.5 h-3.5" />
                        <span>Pausar</span>
                      </>
                    ) : (
                      <>
                        <Play className="w-3.5 h-3.5" />
                        <span>Reproducir Ruta</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setIsPlaying(false);
                      setSelectedIndex(0);
                      setShowInfoWindow(true);
                    }}
                    className="p-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 cursor-pointer"
                    title="Volver al inicio del recorrido"
                    aria-label="Volver al inicio del recorrido"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                  </button>
                  <div className="flex items-center gap-1 bg-white border border-slate-200 rounded-lg p-0.5">
                    {([1, 2, 4] as const).map((spd) => (
                      <button
                        key={spd}
                        type="button"
                        onClick={() => setPlaybackSpeed(spd)}
                        className={`px-2 py-1 rounded text-[11px] font-mono font-semibold cursor-pointer ${
                          playbackSpeed === spd
                            ? 'bg-slate-900 text-white'
                            : 'text-slate-600 hover:bg-slate-100'
                        }`}
                      >
                        {spd}x
                      </button>
                    ))}
                  </div>
                </div>

                <div className="text-xs font-mono text-slate-700">
                  Punto <strong>{clampedIndex + 1}</strong> / {sortedPoints.length} ·{' '}
                  <strong>{formatTimeHms(activePoint.recordedAtMs)}</strong> ·{' '}
                  <span>{(metrics.cumulativeKmByIndex[clampedIndex] ?? 0).toFixed(2)} km</span>
                </div>
              </div>

              <input
                type="range"
                min={0}
                max={Math.max(0, sortedPoints.length - 1)}
                value={clampedIndex}
                onChange={(e) => {
                  setIsPlaying(false);
                  setSelectedIndex(Number(e.target.value));
                  setShowInfoWindow(true);
                }}
                aria-label="Línea de tiempo del recorrido"
                className="w-full accent-orange-600 cursor-pointer"
              />
            </div>
          )}
        </div>

        {/* Right: Chronological Points Table + Day Deliveries */}
        <div className="lg:col-span-5 space-y-5">
          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-4 py-3.5 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="font-display text-sm font-bold text-slate-900">
                  Bitácora Cronológica de Puntos
                </h3>
                <p className="text-[11px] text-slate-500">
                  Haz clic en un registro para ubicarlo en el mapa
                </p>
              </div>
              <span className="font-mono text-xs font-semibold text-slate-600">
                {sortedPoints.length} pts
              </span>
            </div>

            {sortedPoints.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500">
                No hay puntos GPS registrados para la fecha seleccionada.
              </div>
            ) : (
              <div className="max-h-[340px] overflow-y-auto divide-y divide-slate-100">
                {sortedPoints.map((pt, idx) => {
                  const isActive = idx === clampedIndex;
                  return (
                    <button
                      key={pt.id}
                      type="button"
                      onClick={() => {
                        setIsPlaying(false);
                        setSelectedIndex(idx);
                        setShowInfoWindow(true);
                      }}
                      className={`w-full text-left px-4 py-2.5 flex items-center justify-between gap-3 transition-colors cursor-pointer ${
                        isActive
                          ? 'bg-orange-50/90 border-l-4 border-l-orange-600'
                          : 'hover:bg-slate-50'
                      }`}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2 text-xs">
                          <span className="font-mono font-bold text-slate-900">
                            #{idx + 1} · {formatTimeHms(pt.recordedAtMs)}
                          </span>
                          <span
                            className={`text-[10px] font-semibold px-1.5 py-0.5 rounded border ${
                              STATUS_BADGE_MAP[pt.status]?.cls ||
                              'bg-slate-100 text-slate-600 border-slate-200'
                            }`}
                          >
                            {STATUS_BADGE_MAP[pt.status]?.label || pt.status}
                          </span>
                        </div>
                        <div className="text-[11px] font-mono text-slate-500 truncate">
                          {pt.lat.toFixed(5)}, {pt.lng.toFixed(5)} · {SOURCE_LABELS[pt.source]}
                        </div>
                      </div>

                      <div className="text-right shrink-0 space-y-0.5">
                        <div className="font-mono text-xs font-bold text-slate-900">
                          {Math.round(pt.speedKmh)} km/h
                        </div>
                        <div className="font-mono text-[11px] text-slate-500 flex items-center justify-end gap-1">
                          <Navigation
                            className="w-3 h-3 text-slate-400"
                            style={{ transform: `rotate(${Math.round(pt.heading)}deg)` }}
                          />
                          <span>{(metrics.cumulativeKmByIndex[idx] ?? 0).toFixed(2)} km</span>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
              <div className="text-sm font-bold text-slate-900">
                Mandados del Conductor ({dateKey})
              </div>
              <span className="font-mono text-xs text-slate-500">
                {dayDeliveries.length}
              </span>
            </div>
            {dayDeliveries.length === 0 ? (
              <div className="p-4 text-xs text-slate-500">
                Sin envíos asignados a esta unidad en la fecha consultada.
              </div>
            ) : (
              <div className="max-h-[200px] overflow-y-auto divide-y divide-slate-100">
                {dayDeliveries.map((del) => (
                  <div key={del.id} className="px-4 py-2.5 space-y-0.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-slate-900 truncate">
                        {del.title}
                      </span>
                      <span className="text-[11px] font-semibold text-emerald-700 shrink-0">
                        {STATUS_LABELS[del.status]}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-500 truncate">
                      {del.pickupAddress} → {del.dropoffAddress}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
