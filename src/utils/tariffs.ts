import {
  DeliveryStatus,
  Department,
  Merchant,
  ServiceCategory,
  ServiceType,
  TariffSettings,
} from '../types';

export const DEFAULT_CURRENCY = 'NIO';
export const MIN_FAIR_FARE_NIO = 50;

export const DEFAULT_TARIFFS: TariffSettings = {
  baseFare: 35,
  perKmRate: 15,
  urgentMultiplier: 1.35,
  expressFixedSurcharge: 25,
  platformFeePct: 3,
  currency: DEFAULT_CURRENCY,
  updatedBy: 'system',
};

export const DEFAULT_DEPARTMENTS: Department[] = [
  {
    id: 'dept_centro',
    name: 'Managua Centro',
    code: 'MGA',
    centerLat: 12.1364,
    centerLng: -86.2514,
    zoom: 12.5,
    baseFareMultiplier: 1.0,
    active: true,
  },
  {
    id: 'dept_occidente',
    name: 'Occidente · León',
    code: 'LEO',
    centerLat: 12.4379,
    centerLng: -86.878,
    zoom: 12.5,
    baseFareMultiplier: 1.05,
    active: true,
  },
  {
    id: 'dept_norte',
    name: 'Norte · Matagalpa',
    code: 'MAT',
    centerLat: 12.9256,
    centerLng: -85.9175,
    zoom: 12.5,
    baseFareMultiplier: 1.1,
    active: true,
  },
  {
    id: 'dept_sur',
    name: 'Masaya',
    code: 'MAS',
    centerLat: 11.9744,
    centerLng: -86.0942,
    zoom: 13,
    baseFareMultiplier: 1.0,
    active: true,
  },
  {
    id: 'dept_granada',
    name: 'Granada',
    code: 'GRA',
    centerLat: 11.9344,
    centerLng: -85.956,
    zoom: 13,
    baseFareMultiplier: 1.0,
    active: true,
  },
  {
    id: 'dept_chinandega',
    name: 'Chinandega',
    code: 'CHI',
    centerLat: 12.6294,
    centerLng: -87.131,
    zoom: 12.5,
    baseFareMultiplier: 1.05,
    active: true,
  },
  {
    id: 'dept_carazo',
    name: 'Carazo',
    code: 'CAR',
    centerLat: 11.8497,
    centerLng: -86.2003,
    zoom: 12.5,
    baseFareMultiplier: 1.0,
    active: true,
  },
  {
    id: 'dept_rivas',
    name: 'Rivas',
    code: 'RIV',
    centerLat: 11.4372,
    centerLng: -85.8263,
    zoom: 12.5,
    baseFareMultiplier: 1.05,
    active: true,
  },
  {
    id: 'dept_esteli',
    name: 'Estelí',
    code: 'EST',
    centerLat: 13.091,
    centerLng: -86.3538,
    zoom: 12.5,
    baseFareMultiplier: 1.05,
    active: true,
  },
  {
    id: 'dept_jinotega',
    name: 'Jinotega',
    code: 'JIN',
    centerLat: 13.091,
    centerLng: -86.0023,
    zoom: 12.5,
    baseFareMultiplier: 1.1,
    active: true,
  },
  {
    id: 'dept_madriz',
    name: 'Madriz',
    code: 'MAD',
    centerLat: 13.4815,
    centerLng: -86.5821,
    zoom: 12.5,
    baseFareMultiplier: 1.1,
    active: true,
  },
  {
    id: 'dept_nueva_segovia',
    name: 'Nueva Segovia',
    code: 'NSG',
    centerLat: 13.6337,
    centerLng: -86.475,
    zoom: 12.5,
    baseFareMultiplier: 1.1,
    active: true,
  },
  {
    id: 'dept_boaco',
    name: 'Boaco',
    code: 'BOA',
    centerLat: 12.4722,
    centerLng: -85.6586,
    zoom: 12.5,
    baseFareMultiplier: 1.05,
    active: true,
  },
  {
    id: 'dept_chontales',
    name: 'Chontales',
    code: 'CHO',
    centerLat: 12.1063,
    centerLng: -85.3645,
    zoom: 12.5,
    baseFareMultiplier: 1.1,
    active: true,
  },
  {
    id: 'dept_rio_san_juan',
    name: 'Río San Juan',
    code: 'RSJ',
    centerLat: 11.1275,
    centerLng: -84.7775,
    zoom: 12,
    baseFareMultiplier: 1.15,
    active: true,
  },
  {
    id: 'dept_raccn',
    name: 'Costa Caribe Norte (RACCN)',
    code: 'RACCN',
    centerLat: 14.0351,
    centerLng: -83.3888,
    zoom: 12,
    baseFareMultiplier: 1.2,
    active: true,
  },
  {
    id: 'dept_raccs',
    name: 'Costa Caribe Sur (RACCS)',
    code: 'RACCS',
    centerLat: 12.0137,
    centerLng: -83.7635,
    zoom: 12,
    baseFareMultiplier: 1.2,
    active: true,
  },
];

export function mergeNicaraguaDepartments(
  existing: Department[],
  includeCanonicalDefaults = true
): Department[] {
  const byId = new Map<string, Department>();
  existing.forEach((dept) => {
    if (dept && dept.id) {
      byId.set(dept.id, dept);
    }
  });
  if (includeCanonicalDefaults) {
    DEFAULT_DEPARTMENTS.forEach((canon) => {
      if (!byId.has(canon.id)) {
        byId.set(canon.id, canon);
      }
    });
  }
  const canonicalOrder = new Map(
    DEFAULT_DEPARTMENTS.map((d, idx) => [d.id, idx])
  );
  return Array.from(byId.values()).sort((a, b) => {
    const idxA = canonicalOrder.get(a.id);
    const idxB = canonicalOrder.get(b.id);
    if (idxA !== undefined && idxB !== undefined) return idxA - idxB;
    if (idxA !== undefined) return -1;
    if (idxB !== undefined) return 1;
    return a.name.localeCompare(b.name, 'es');
  });
}

export const DEFAULT_MERCHANTS: Merchant[] = [
  {
    id: 'merch_cafe_reforma',
    name: 'Café Las Flores Metrocentro',
    category: 'Alimentos y Café',
    departmentId: 'dept_centro',
    departmentName: 'Managua Centro',
    address: 'Rotonda Rubén Darío, Metrocentro, Managua',
    lat: 12.1269,
    lng: -86.2654,
    active: true,
  },
  {
    id: 'merch_farma_roma',
    name: 'Farmacia Central Los Robles',
    category: 'Farmacia',
    departmentId: 'dept_centro',
    departmentName: 'Managua Centro',
    address: 'De Plaza El Sol 2c al Sur, Los Robles, Managua',
    lat: 12.1211,
    lng: -86.2625,
    active: true,
  },
  {
    id: 'merch_tech_occ',
    name: 'TecnoStore Plaza León',
    category: 'Electrónica',
    departmentId: 'dept_occidente',
    departmentName: 'Occidente · León',
    address: 'Parque Central 1c al Este, León',
    lat: 12.4348,
    lng: -86.8784,
    active: true,
  },
];

export const SERVICE_CATEGORY_LABELS: Record<ServiceCategory, string> = {
  delivery: 'Delivery',
  comercio: 'Comercio',
  super_expres: 'Súper Exprés',
  pasajero: 'Pasajero Moto',
};

export interface ServicePreset {
  id: ServiceType;
  category: ServiceCategory;
  label: string;
  shortLabel: string;
  description: string;
  isUrgent: boolean;
  targetMinutes: number;
}

export const SERVICE_PRESETS: ServicePreset[] = [
  {
    id: 'pasajero_moto',
    category: 'pasajero',
    label: 'Viaje Pasajero en Moto',
    shortLabel: 'Pasajero Moto',
    description: 'Traslado rápido de 1 pasajero con casco incluido y tarifa justa desde C$ 50.',
    isUrgent: false,
    targetMinutes: 14,
  },
  {
    id: 'super_expres',
    category: 'super_expres',
    label: 'Súper Exprés (< 15 min)',
    shortLabel: 'Súper Exprés',
    description: 'Despacho inmediato de máxima prioridad con unidad dedicada.',
    isUrgent: true,
    targetMinutes: 12,
  },
  {
    id: 'comercio_local',
    category: 'comercio',
    label: 'Pedido Comercio Local',
    shortLabel: 'Comercio',
    description: 'Recolección en tienda o restaurante afiliado con opción de cobro contra entrega.',
    isUrgent: false,
    targetMinutes: 25,
  },
  {
    id: 'standard',
    category: 'delivery',
    label: 'Delivery Estándar',
    shortLabel: 'Delivery',
    description: 'Mensajería o paquetería urbana optimizada en ruta.',
    isUrgent: false,
    targetMinutes: 40,
  },
  {
    id: 'express_15',
    category: 'super_expres',
    label: 'Express 15 min',
    shortLabel: 'Express 15m',
    description: 'Recolección inmediata y prioridad en ruta.',
    isUrgent: true,
    targetMinutes: 15,
  },
  {
    id: 'urgent_docs',
    category: 'delivery',
    label: 'Documentos Urgentes',
    shortLabel: 'Documentos',
    description: 'Contratos, llaves o mensajería corporativa con acuse rápido.',
    isUrgent: true,
    targetMinutes: 20,
  },
  {
    id: 'medical',
    category: 'comercio',
    label: 'Farmacia y Salud',
    shortLabel: 'Farmacia',
    description: 'Insumos de farmacia o laboratorio con manejo cuidadoso.',
    isUrgent: true,
    targetMinutes: 20,
  },
];

export const MOTO_COLOR_OPTIONS = [
  { id: '#EA580C', label: 'Naranja Mando' },
  { id: '#0F172A', label: 'Negro Carbón' },
  { id: '#0284C7', label: 'Azul Urbano' },
  { id: '#059669', label: 'Verde Eco' },
  { id: '#DC2626', label: 'Rojo Express' },
  { id: '#7C3AED', label: 'Violeta Nocturno' },
];

export const STATUS_LABELS: Record<DeliveryStatus, string> = {
  pending: 'Pendiente',
  assigned: 'Asignada',
  en_route: 'En camino',
  picked_up: 'Recogido',
  delivered: 'Entregada',
  cancelled: 'Cancelada',
};

export function haversineKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.max(0.4, Number((R * c).toFixed(2)));
}

export function calculateDeliveryFare(
  distanceKm: number,
  isUrgent: boolean,
  tariffs: TariffSettings,
  departmentMultiplier = 1.0,
  serviceCategory: ServiceCategory = 'delivery'
) {
  const safeDist = Math.max(0.4, Number(distanceKm.toFixed(2)));
  const mult = Math.max(0.5, departmentMultiplier);
  const baseFare = Number((tariffs.baseFare * mult).toFixed(2));
  const distanceFare = Number((safeDist * tariffs.perKmRate * mult).toFixed(2));
  const subtotal = baseFare + distanceFare;
  const superExpressExtra = serviceCategory === 'super_expres' ? 15 : 0;
  const urgentSurcharge = isUrgent
    ? Number(
        (
          subtotal * (tariffs.urgentMultiplier - 1) +
          tariffs.expressFixedSurcharge +
          superExpressExtra
        ).toFixed(2)
      )
    : 0;
  // Tarifa justa en Córdobas Nicaragüenses: mínimo C$ 50 o más según distancia recorrida
  const rawTotal = Math.round(subtotal + urgentSurcharge);
  const totalFare = Number(Math.max(MIN_FAIR_FARE_NIO, rawTotal).toFixed(2));
  const platformFee = Number(
    ((totalFare * tariffs.platformFeePct) / 100).toFixed(2)
  );
  const riderEarnings = Number((totalFare - platformFee).toFixed(2));

  return {
    distanceKm: safeDist,
    baseFare,
    distanceFare,
    urgentSurcharge,
    totalFare,
    platformFee,
    riderEarnings,
  };
}

export function getFairFareRange(
  distanceKm: number,
  isUrgent: boolean,
  tariffs: TariffSettings,
  departmentMultiplier = 1.0,
  serviceCategory: ServiceCategory = 'delivery'
) {
  const fair = calculateDeliveryFare(
    distanceKm,
    isUrgent,
    tariffs,
    departmentMultiplier,
    serviceCategory
  );
  const minFair = MIN_FAIR_FARE_NIO;
  const maxFair = Math.max(minFair + 30, Math.round(fair.totalFare * 1.4));
  return {
    ...fair,
    minFair,
    maxFair,
  };
}

export function recalculateFromCustomFare(
  customTotalFare: number,
  platformFeePct: number,
  minFare = MIN_FAIR_FARE_NIO
) {
  const safeTotal = Math.min(
    50000,
    Math.max(minFare, Number(customTotalFare.toFixed(2)))
  );
  const platformFee = Number(
    ((safeTotal * Math.max(0, Math.min(50, platformFeePct))) / 100).toFixed(2)
  );
  const riderEarnings = Number((safeTotal - platformFee).toFixed(2));
  return {
    totalFare: safeTotal,
    platformFee,
    riderEarnings,
  };
}

export function formatCurrency(amount: number, currency = DEFAULT_CURRENCY): string {
  const safeCurrency = currency && currency !== 'MXN' ? currency : DEFAULT_CURRENCY;
  const locale = safeCurrency === 'NIO' ? 'es-NI' : 'es-MX';
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: safeCurrency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount);
}

export function toMillis(ts: unknown): number {
  if (!ts) return 0;
  if (typeof ts === 'number') return ts;
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  if (ts instanceof Date) return ts.getTime();
  if (
    typeof ts === 'object' &&
    ts !== null &&
    'toMillis' in ts &&
    typeof (ts as { toMillis: () => number }).toMillis === 'function'
  ) {
    return (ts as { toMillis: () => number }).toMillis();
  }
  if (
    typeof ts === 'object' &&
    ts !== null &&
    'seconds' in ts &&
    typeof (ts as { seconds: number }).seconds === 'number'
  ) {
    return (ts as { seconds: number }).seconds * 1000;
  }
  return 0;
}

export function formatShortDate(ts: unknown): string {
  const ms = toMillis(ts);
  if (!ms) return 'Reciente';
  return new Intl.DateTimeFormat('es-NI', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(ms));
}

export function clampStr(value: string, maxLen: number): string {
  return value.trim().slice(0, maxLen);
}
