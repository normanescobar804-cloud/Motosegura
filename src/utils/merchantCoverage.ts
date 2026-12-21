import { Merchant } from '../types';
import { exactRadarDistanceKm } from './radar';

export const MERCHANT_COVERAGE_RADIUS_KM = 5;

export type OutOfCoveragePoint = 'none' | 'pickup' | 'dropoff' | 'both';

export interface PointCoverageResult {
  hasMerchants: boolean;
  isWithinCoverage: boolean;
  outOfCoverage: boolean;
  nearestMerchant: Merchant | null;
  nearestDistanceKm: number | null;
  excessKm: number;
  coveringMerchants: Array<{ merchant: Merchant; distanceKm: number }>;
  radiusKm: number;
}

export interface OrderCoverageEvaluation {
  hasMerchants: boolean;
  isOutOfCoverage: boolean;
  outOfCoveragePoint: OutOfCoveragePoint;
  pickup: PointCoverageResult;
  dropoff: PointCoverageResult;
  nearestMerchantName: string;
  nearestDistanceKm: number | null;
  coverageRadiusKm: number;
}

export function evaluatePointCoverage(
  coords: { lat: number; lng: number },
  merchants: Merchant[],
  radiusKm: number = MERCHANT_COVERAGE_RADIUS_KM
): PointCoverageResult {
  const safeRadius = Number.isFinite(radiusKm) && radiusKm > 0 ? radiusKm : MERCHANT_COVERAGE_RADIUS_KM;
  const activeMerchants = merchants.filter(
    (m) =>
      m.active &&
      Number.isFinite(m.lat) &&
      Number.isFinite(m.lng) &&
      Math.abs(m.lat) <= 90 &&
      Math.abs(m.lng) <= 180
  );

  if (activeMerchants.length === 0) {
    return {
      hasMerchants: false,
      isWithinCoverage: false,
      outOfCoverage: false,
      nearestMerchant: null,
      nearestDistanceKm: null,
      excessKm: 0,
      coveringMerchants: [],
      radiusKm: safeRadius,
    };
  }

  const withDistances = activeMerchants
    .map((merchant) => ({
      merchant,
      distanceKm: exactRadarDistanceKm(
        coords.lat,
        coords.lng,
        merchant.lat,
        merchant.lng
      ),
    }))
    .sort((a, b) => a.distanceKm - b.distanceKm);

  const nearest = withDistances[0];
  const coveringMerchants = withDistances.filter(
    (entry) => entry.distanceKm <= safeRadius
  );
  const isWithinCoverage = coveringMerchants.length > 0;
  const nearestDistanceKm = Number(nearest.distanceKm.toFixed(2));
  const excessKm =
    !isWithinCoverage && nearestDistanceKm > safeRadius
      ? Number((nearestDistanceKm - safeRadius).toFixed(2))
      : 0;

  return {
    hasMerchants: true,
    isWithinCoverage,
    outOfCoverage: !isWithinCoverage,
    nearestMerchant: nearest.merchant,
    nearestDistanceKm,
    excessKm,
    coveringMerchants,
    radiusKm: safeRadius,
  };
}

export function evaluateOrderCoverage(
  pickupCoords: { lat: number; lng: number },
  dropoffCoords: { lat: number; lng: number },
  merchants: Merchant[],
  radiusKm: number = MERCHANT_COVERAGE_RADIUS_KM
): OrderCoverageEvaluation {
  const pickup = evaluatePointCoverage(pickupCoords, merchants, radiusKm);
  const dropoff = evaluatePointCoverage(dropoffCoords, merchants, radiusKm);
  const hasMerchants = pickup.hasMerchants;

  let outOfCoveragePoint: OutOfCoveragePoint = 'none';
  if (pickup.outOfCoverage && dropoff.outOfCoverage) {
    outOfCoveragePoint = 'both';
  } else if (pickup.outOfCoverage) {
    outOfCoveragePoint = 'pickup';
  } else if (dropoff.outOfCoverage) {
    outOfCoveragePoint = 'dropoff';
  }

  const isOutOfCoverage = outOfCoveragePoint !== 'none';

  let referencePoint: PointCoverageResult = pickup;
  if (outOfCoveragePoint === 'dropoff') {
    referencePoint = dropoff;
  } else if (outOfCoveragePoint === 'both') {
    referencePoint =
      (pickup.nearestDistanceKm ?? 0) >= (dropoff.nearestDistanceKm ?? 0)
        ? pickup
        : dropoff;
  } else if (
    !isOutOfCoverage &&
    dropoff.nearestDistanceKm !== null &&
    (pickup.nearestDistanceKm === null ||
      dropoff.nearestDistanceKm < pickup.nearestDistanceKm)
  ) {
    referencePoint = dropoff;
  }

  return {
    hasMerchants,
    isOutOfCoverage,
    outOfCoveragePoint,
    pickup,
    dropoff,
    nearestMerchantName: referencePoint.nearestMerchant?.name || '',
    nearestDistanceKm: referencePoint.nearestDistanceKm,
    coverageRadiusKm: pickup.radiusKm,
  };
}

export function describeOutOfCoveragePoint(point: OutOfCoveragePoint): string {
  switch (point) {
    case 'both':
      return 'Recogida y entrega';
    case 'pickup':
      return 'Punto de recogida';
    case 'dropoff':
      return 'Punto de entrega';
    default:
      return 'Dentro de cobertura';
  }
}

export function formatOutOfCoverageAlertBody(params: {
  title: string;
  departmentName: string;
  outOfCoveragePoint: OutOfCoveragePoint;
  nearestMerchantName: string;
  nearestDistanceKm: number | null;
  radiusKm?: number;
}): string {
  const radius = params.radiusKm ?? MERCHANT_COVERAGE_RADIUS_KM;
  const zoneLabel = describeOutOfCoveragePoint(params.outOfCoveragePoint);
  const distText =
    typeof params.nearestDistanceKm === 'number' &&
    Number.isFinite(params.nearestDistanceKm)
      ? `${params.nearestDistanceKm.toFixed(1)} km`
      : `>${radius} km`;
  const merchantPart = params.nearestMerchantName
    ? ` (comercio más cercano: ${params.nearestMerchantName.slice(0, 48)} a ${distText})`
    : ` (${distText} fuera de radio ${radius} km)`;
  const raw = `Pedido "${params.title.slice(0, 42)}" en ${params.departmentName.slice(0, 32)}: ${zoneLabel} fuera del radio de ${radius} km${merchantPart}.`;
  return raw.slice(0, 240);
}
