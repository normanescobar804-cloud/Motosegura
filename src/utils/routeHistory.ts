import { RiderLocationPoint } from '../types';
import { exactRadarDistanceKm } from './radar';

export const ROUTE_HISTORY_MIN_DISTANCE_METERS = 25;
export const ROUTE_HISTORY_MAX_INTERVAL_MS = 45_000;

export function getLocalDateKey(input: number | Date = Date.now()): string {
  const date = input instanceof Date ? input : new Date(input);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function getYesterdayDateKey(baseDate: Date = new Date()): string {
  const copy = new Date(baseDate.getTime());
  copy.setDate(copy.getDate() - 1);
  return getLocalDateKey(copy);
}

export function buildRiderDayKey(riderUid: string, dateKey: string): string {
  return `${riderUid}_${dateKey}`;
}

export function buildHistoryPointId(riderUid: string, recordedAtMs: number): string {
  const cleanUid = riderUid.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'rider';
  const safeMs = Math.max(1700000000000, Math.floor(recordedAtMs));
  return `loc_${cleanUid}_${safeMs}`;
}

export interface HistorySampleRef {
  lat: number;
  lng: number;
  recordedAtMs: number;
  dateKey: string;
}

export function shouldRecordHistoryPoint(
  prev: HistorySampleRef | null,
  next: HistorySampleRef,
  minDistanceMeters: number = ROUTE_HISTORY_MIN_DISTANCE_METERS,
  maxIntervalMs: number = ROUTE_HISTORY_MAX_INTERVAL_MS
): boolean {
  if (!prev) return true;
  if (prev.dateKey !== next.dateKey) return true;
  const elapsedMs = next.recordedAtMs - prev.recordedAtMs;
  if (elapsedMs >= maxIntervalMs) return true;
  const distanceMeters =
    exactRadarDistanceKm(prev.lat, prev.lng, next.lat, next.lng) * 1000;
  return distanceMeters >= minDistanceMeters;
}

export interface RouteHistoryMetrics {
  sortedPoints: RiderLocationPoint[];
  cumulativeKmByIndex: number[];
  totalDistanceKm: number;
  pointCount: number;
  startTimeMs: number | null;
  endTimeMs: number | null;
  durationMinutes: number;
  avgSpeedKmh: number;
  maxSpeedKmh: number;
}

export function computeRouteHistoryMetrics(
  points: RiderLocationPoint[]
): RouteHistoryMetrics {
  if (points.length === 0) {
    return {
      sortedPoints: [],
      cumulativeKmByIndex: [],
      totalDistanceKm: 0,
      pointCount: 0,
      startTimeMs: null,
      endTimeMs: null,
      durationMinutes: 0,
      avgSpeedKmh: 0,
      maxSpeedKmh: 0,
    };
  }

  const sortedPoints = [...points].sort(
    (a, b) => a.recordedAtMs - b.recordedAtMs
  );
  const cumulativeKmByIndex: number[] = [0];
  let totalDistanceKm = 0;
  let speedSum = 0;
  let maxSpeedKmh = 0;

  for (let i = 0; i < sortedPoints.length; i++) {
    const pt = sortedPoints[i];
    const safeSpeed = Math.max(0, Number(pt.speedKmh) || 0);
    speedSum += safeSpeed;
    if (safeSpeed > maxSpeedKmh) {
      maxSpeedKmh = safeSpeed;
    }

    if (i > 0) {
      const prev = sortedPoints[i - 1];
      const legKm = exactRadarDistanceKm(prev.lat, prev.lng, pt.lat, pt.lng);
      totalDistanceKm += Number.isFinite(legKm) ? legKm : 0;
      cumulativeKmByIndex.push(Number(totalDistanceKm.toFixed(3)));
    }
  }

  const startTimeMs = sortedPoints[0].recordedAtMs;
  const endTimeMs = sortedPoints[sortedPoints.length - 1].recordedAtMs;
  const durationMinutes =
    endTimeMs > startTimeMs
      ? Math.round(((endTimeMs - startTimeMs) / 60_000) * 10) / 10
      : 0;

  return {
    sortedPoints,
    cumulativeKmByIndex,
    totalDistanceKm: Number(totalDistanceKm.toFixed(2)),
    pointCount: sortedPoints.length,
    startTimeMs,
    endTimeMs,
    durationMinutes,
    avgSpeedKmh: Math.round((speedSum / sortedPoints.length) * 10) / 10,
    maxSpeedKmh: Math.round(maxSpeedKmh * 10) / 10,
  };
}

function escapeCsvCell(value: string | number): string {
  const str = String(value);
  if (/[",\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildRouteHistoryCsv(
  riderLabel: string,
  dateKey: string,
  metrics: RouteHistoryMetrics
): string {
  const header = [
    'Fecha',
    'Hora',
    'Conductor/Moto',
    'Latitud',
    'Longitud',
    'Velocidad (km/h)',
    'Rumbo (deg)',
    'Distancia Acumulada (km)',
    'Estado',
    'Departamento',
    'Origen',
  ];

  const rows = metrics.sortedPoints.map((pt, idx) => {
    const timeStr = new Date(pt.recordedAtMs).toLocaleTimeString('es-NI', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    return [
      dateKey,
      timeStr,
      riderLabel,
      pt.lat.toFixed(6),
      pt.lng.toFixed(6),
      Math.round(pt.speedKmh),
      Math.round(pt.heading),
      (metrics.cumulativeKmByIndex[idx] ?? 0).toFixed(2),
      pt.status,
      pt.departmentName,
      pt.source,
    ]
      .map(escapeCsvCell)
      .join(',');
  });

  return [header.map(escapeCsvCell).join(','), ...rows].join('\n');
}

export interface RouteHistoryBreakdown {
  gpsCount: number;
  offlineSyncCount: number;
  demoCount: number;
  movingCount: number;
  stationaryCount: number;
}

export function summarizeRouteHistoryBreakdown(
  points: RiderLocationPoint[]
): RouteHistoryBreakdown {
  let gpsCount = 0;
  let offlineSyncCount = 0;
  let demoCount = 0;
  let movingCount = 0;
  let stationaryCount = 0;

  for (const pt of points) {
    if (pt.source === 'offline_sync') {
      offlineSyncCount += 1;
    } else if (pt.source === 'demo') {
      demoCount += 1;
    } else {
      gpsCount += 1;
    }

    if ((Number(pt.speedKmh) || 0) >= 3) {
      movingCount += 1;
    } else {
      stationaryCount += 1;
    }
  }

  return {
    gpsCount,
    offlineSyncCount,
    demoCount,
    movingCount,
    stationaryCount,
  };
}

