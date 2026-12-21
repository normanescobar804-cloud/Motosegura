import { Delivery, DeliveryStatus, ServiceCategory } from '../types';
import { exactRadarDistanceKm } from './radar';
import {
  SERVICE_CATEGORY_LABELS,
  STATUS_LABELS,
  formatCurrency,
  formatShortDate,
} from './tariffs';

export type QueueCategoryFilter = 'all' | ServiceCategory;
export type QueueSortMode = 'nearest' | 'highest_pay' | 'newest';

export interface TripProgressStep {
  key: 'requested' | 'assigned' | 'in_progress' | 'completed';
  label: string;
}

export const TRIP_PROGRESS_STEPS: TripProgressStep[] = [
  { key: 'requested', label: 'Solicitado' },
  { key: 'assigned', label: 'Asignado' },
  { key: 'in_progress', label: 'En ruta' },
  { key: 'completed', label: 'Entregado' },
];

export function getTripProgressStage(status: DeliveryStatus): number {
  switch (status) {
    case 'pending':
      return 0;
    case 'assigned':
      return 1;
    case 'en_route':
    case 'picked_up':
      return 2;
    case 'delivered':
      return 3;
    case 'cancelled':
      return -1;
  }
}

export function buildGoogleMapsDirectionsUrl(
  destLat: number,
  destLng: number,
  originLat?: number,
  originLng?: number
): string {
  const safeDestLat = Number.isFinite(destLat) ? destLat.toFixed(6) : '12.136400';
  const safeDestLng = Number.isFinite(destLng) ? destLng.toFixed(6) : '-86.251400';
  const params = new URLSearchParams({
    api: '1',
    destination: `${safeDestLat},${safeDestLng}`,
    travelmode: 'two-wheeler',
  });
  if (
    typeof originLat === 'number' &&
    typeof originLng === 'number' &&
    Number.isFinite(originLat) &&
    Number.isFinite(originLng)
  ) {
    params.set('origin', `${originLat.toFixed(6)},${originLng.toFixed(6)}`);
  }
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}

export function formatTripReceiptText(
  delivery: Pick<
    Delivery,
    | 'id'
    | 'title'
    | 'serviceCategory'
    | 'departmentName'
    | 'pickupAddress'
    | 'dropoffAddress'
    | 'distanceKm'
    | 'totalFare'
    | 'platformFee'
    | 'riderEarnings'
    | 'assignedRiderName'
    | 'assignedMotoName'
    | 'customerName'
    | 'status'
    | 'usedFreeTrip'
    | 'settlementStatus'
    | 'deliveredAt'
    | 'createdAt'
  >,
  currency = 'NIO',
  platformFeePct = 5
): string {
  const categoryLabel =
    SERVICE_CATEGORY_LABELS[delivery.serviceCategory || 'delivery'];
  const statusLabel = STATUS_LABELS[delivery.status] || delivery.status;
  const dateLabel = formatShortDate(delivery.deliveredAt || delivery.createdAt);
  const feeLabel = delivery.usedFreeTrip
    ? '0% Bono Viaje Gratis'
    : `${platformFeePct}%`;
  const settlementLabel =
    delivery.settlementStatus === 'pending_offline'
      ? 'Pendiente de validación en línea'
      : delivery.status === 'delivered'
      ? 'Liquidación confirmada'
      : statusLabel;

  const lines = [
    'MOTO MANDADOS NICARAGUA · COMPROBANTE DE SERVICIO',
    `ID: ${delivery.id}`,
    `Fecha: ${dateLabel}`,
    `Servicio: ${delivery.title} (${categoryLabel})`,
    `Departamento: ${delivery.departmentName}`,
    `Estado: ${settlementLabel}`,
    `Recogida: ${delivery.pickupAddress}`,
    `Entrega: ${delivery.dropoffAddress}`,
    `Distancia estimada: ${delivery.distanceKm.toFixed(1)} km`,
    `Cliente: ${delivery.customerName}`,
  ];

  if (delivery.assignedRiderName) {
    lines.push(
      `Conductor: ${delivery.assignedRiderName}${
        delivery.assignedMotoName ? ` (${delivery.assignedMotoName})` : ''
      }`
    );
  }

  lines.push(
    `Tarifa total: ${formatCurrency(delivery.totalFare, currency)}`,
    `Comisión plataforma (${feeLabel}): ${formatCurrency(
      delivery.platformFee,
      currency
    )}`,
    `Neto conductor: ${formatCurrency(delivery.riderEarnings, currency)}`
  );

  return lines.join('\n');
}

export async function shareOrCopyTripReceipt(params: {
  title: string;
  text: string;
}): Promise<'shared' | 'copied' | 'unavailable'> {
  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      await navigator.share({
        title: params.title,
        text: params.text,
      });
      return 'shared';
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return 'unavailable';
      }
      // Fall back to clipboard if Web Share rejects in embedded contexts
    }
  }

  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(params.text);
      return 'copied';
    } catch {
      return 'unavailable';
    }
  }

  return 'unavailable';
}

export function downloadTextReceipt(filename: string, content: string): boolean {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    return false;
  }
  try {
    const safeName = filename.replace(/[^a-zA-Z0-9_.-]/g, '_');
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = safeName;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  } catch {
    return false;
  }
}

export function filterAndSortPendingQueue(
  queue: Delivery[],
  categoryFilter: QueueCategoryFilter,
  sortMode: QueueSortMode,
  riderLat: number,
  riderLng: number
): Delivery[] {
  const filtered =
    categoryFilter === 'all'
      ? [...queue]
      : queue.filter((d) => (d.serviceCategory || 'delivery') === categoryFilter);

  if (sortMode === 'highest_pay') {
    return filtered.sort(
      (a, b) =>
        b.riderEarnings - a.riderEarnings ||
        b.totalFare - a.totalFare ||
        (b.isUrgent ? 1 : 0) - (a.isUrgent ? 1 : 0)
    );
  }

  if (sortMode === 'nearest') {
    return filtered.sort((a, b) => {
      const distA = exactRadarDistanceKm(riderLat, riderLng, a.pickupLat, a.pickupLng);
      const distB = exactRadarDistanceKm(riderLat, riderLng, b.pickupLat, b.pickupLng);
      return distA - distB;
    });
  }

  return filtered;
}
