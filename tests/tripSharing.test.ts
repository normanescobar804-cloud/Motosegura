import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGoogleMapsDirectionsUrl,
  filterAndSortPendingQueue,
  formatTripReceiptText,
  getTripProgressStage,
} from '../src/utils/tripSharing';
import { Delivery } from '../src/types';

function makeDelivery(overrides: Partial<Delivery> = {}): Delivery {
  return {
    id: 'del_test_1',
    createdByUid: 'user_1',
    assignedRiderUid: 'rider_1',
    assignedRiderName: 'Carlos López',
    assignedMotoName: 'Rayo Azul',
    title: 'Viaje Pasajero en Moto',
    serviceCategory: 'pasajero',
    serviceType: 'pasajero_moto',
    isUrgent: false,
    departmentId: 'dept_centro',
    departmentName: 'Managua Centro',
    merchantName: '',
    cashOnDelivery: 0,
    pickupAddress: 'Rotonda El Güegüense',
    pickupLat: 12.1364,
    pickupLng: -86.2514,
    dropoffAddress: 'Metrocentro Managua',
    dropoffLat: 12.1269,
    dropoffLng: -86.2654,
    customerName: 'Ana Pérez',
    notes: '',
    distanceKm: 3.2,
    estimatedMinutes: 12,
    stopOrder: 1,
    baseFare: 35,
    distanceFare: 48,
    urgentSurcharge: 0,
    totalFare: 100,
    riderEarnings: 97,
    platformFee: 3,
    rated: false,
    status: 'delivered',
    ...overrides,
  };
}

test('getTripProgressStage maps delivery lifecycle and cancelled state accurately', () => {
  assert.equal(getTripProgressStage('pending'), 0);
  assert.equal(getTripProgressStage('assigned'), 1);
  assert.equal(getTripProgressStage('en_route'), 2);
  assert.equal(getTripProgressStage('picked_up'), 2);
  assert.equal(getTripProgressStage('delivered'), 3);
  assert.equal(getTripProgressStage('cancelled'), -1);
});

test('buildGoogleMapsDirectionsUrl generates valid two-wheeler Google Maps URL', () => {
  const url = buildGoogleMapsDirectionsUrl(12.1269, -86.2654, 12.1364, -86.2514);
  assert.ok(url.startsWith('https://www.google.com/maps/dir/?'));
  assert.ok(url.includes('destination=12.126900%2C-86.265400'));
  assert.ok(url.includes('origin=12.136400%2C-86.251400'));
  assert.ok(url.includes('travelmode=two-wheeler'));
});

test('formatTripReceiptText includes financial breakdown and rider details in Spanish', () => {
  const text = formatTripReceiptText(makeDelivery(), 'NIO', 3);
  assert.ok(text.includes('MOTO MANDADOS NICARAGUA'));
  assert.ok(text.includes('del_test_1'));
  assert.ok(text.includes('Carlos López (Rayo Azul)'));
  assert.ok(text.includes('Managua Centro'));
  assert.ok(text.includes('Rotonda El Güegüense'));
  assert.ok(text.includes('Metrocentro Managua'));
  assert.ok(text.includes('97.00'));
  assert.ok(text.includes('3%'));
});

test('filterAndSortPendingQueue filters by category and sorts by distance or earnings', () => {
  const nearLow = makeDelivery({
    id: 'near_low',
    serviceCategory: 'delivery',
    pickupLat: 12.1365,
    pickupLng: -86.2515,
    riderEarnings: 60,
    totalFare: 65,
    status: 'pending',
  });
  const farHigh = makeDelivery({
    id: 'far_high',
    serviceCategory: 'super_expres',
    pickupLat: 12.18,
    pickupLng: -86.29,
    riderEarnings: 180,
    totalFare: 190,
    isUrgent: true,
    status: 'pending',
  });
  const midPasajero = makeDelivery({
    id: 'mid_pas',
    serviceCategory: 'pasajero',
    pickupLat: 12.145,
    pickupLng: -86.255,
    riderEarnings: 110,
    totalFare: 115,
    status: 'pending',
  });

  const allNearest = filterAndSortPendingQueue(
    [farHigh, midPasajero, nearLow],
    'all',
    'nearest',
    12.1364,
    -86.2514
  );
  assert.deepEqual(
    allNearest.map((d) => d.id),
    ['near_low', 'mid_pas', 'far_high']
  );

  const allHighest = filterAndSortPendingQueue(
    [nearLow, midPasajero, farHigh],
    'all',
    'highest_pay',
    12.1364,
    -86.2514
  );
  assert.deepEqual(
    allHighest.map((d) => d.id),
    ['far_high', 'mid_pas', 'near_low']
  );

  const onlyExpress = filterAndSortPendingQueue(
    [nearLow, midPasajero, farHigh],
    'super_expres',
    'nearest',
    12.1364,
    -86.2514
  );
  assert.deepEqual(
    onlyExpress.map((d) => d.id),
    ['far_high']
  );
});
