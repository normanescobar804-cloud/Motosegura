import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MERCHANT_COVERAGE_RADIUS_KM,
  describeOutOfCoveragePoint,
  evaluateOrderCoverage,
  evaluatePointCoverage,
  formatOutOfCoverageAlertBody,
} from '../src/utils/merchantCoverage';
import type { Merchant } from '../src/types';

const SAMPLE_MERCHANTS: Merchant[] = [
  {
    id: 'merch_metrocentro',
    name: 'Café Las Flores Metrocentro',
    category: 'Restaurante',
    departmentId: 'dept_centro',
    departmentName: 'Managua Centro',
    address: 'Centro Comercial Metrocentro',
    lat: 12.1269,
    lng: -86.2654,
    active: true,
  },
  {
    id: 'merch_inactive',
    name: 'Tienda Inactiva Este',
    category: 'Tienda',
    departmentId: 'dept_este',
    departmentName: 'Managua Este',
    address: 'Multicentro Las Américas',
    lat: 12.1388,
    lng: -86.2121,
    active: false,
  },
];

test('evaluatePointCoverage marks point inside 5km radius as covered', () => {
  const result = evaluatePointCoverage(
    { lat: 12.1364, lng: -86.2514 },
    SAMPLE_MERCHANTS,
    MERCHANT_COVERAGE_RADIUS_KM
  );
  assert.equal(result.hasMerchants, true);
  assert.equal(result.isWithinCoverage, true);
  assert.equal(result.outOfCoverage, false);
  assert.equal(result.nearestMerchant?.id, 'merch_metrocentro');
  assert.ok((result.nearestDistanceKm ?? 99) <= 5);
  assert.equal(result.excessKm, 0);
});

test('evaluatePointCoverage ignores inactive merchants and detects outside 5km', () => {
  const result = evaluatePointCoverage(
    { lat: 12.1388, lng: -86.2121 },
    SAMPLE_MERCHANTS,
    MERCHANT_COVERAGE_RADIUS_KM
  );
  assert.equal(result.hasMerchants, true);
  assert.equal(result.isWithinCoverage, false);
  assert.equal(result.outOfCoverage, true);
  assert.equal(result.nearestMerchant?.id, 'merch_metrocentro');
  assert.ok((result.nearestDistanceKm ?? 0) > 5);
  assert.ok(result.excessKm > 0);
});

test('evaluateOrderCoverage distinguishes pickup, dropoff, both, and none', () => {
  const inside = { lat: 12.1269, lng: -86.2654 };
  const outside = { lat: 12.1388, lng: -86.2121 };

  const bothCovered = evaluateOrderCoverage(inside, inside, SAMPLE_MERCHANTS);
  assert.equal(bothCovered.isOutOfCoverage, false);
  assert.equal(bothCovered.outOfCoveragePoint, 'none');

  const dropoffOut = evaluateOrderCoverage(inside, outside, SAMPLE_MERCHANTS);
  assert.equal(dropoffOut.isOutOfCoverage, true);
  assert.equal(dropoffOut.outOfCoveragePoint, 'dropoff');
  assert.equal(dropoffOut.nearestMerchantName, 'Café Las Flores Metrocentro');

  const pickupOut = evaluateOrderCoverage(outside, inside, SAMPLE_MERCHANTS);
  assert.equal(pickupOut.isOutOfCoverage, true);
  assert.equal(pickupOut.outOfCoveragePoint, 'pickup');

  const bothOut = evaluateOrderCoverage(outside, outside, SAMPLE_MERCHANTS);
  assert.equal(bothOut.isOutOfCoverage, true);
  assert.equal(bothOut.outOfCoveragePoint, 'both');
});

test('evaluateOrderCoverage returns neutral result when no active merchants exist', () => {
  const res = evaluateOrderCoverage(
    { lat: 12.1388, lng: -86.2121 },
    { lat: 12.1388, lng: -86.2121 },
    SAMPLE_MERCHANTS.filter((m) => m.active === false)
  );
  assert.equal(res.hasMerchants, false);
  assert.equal(res.isOutOfCoverage, false);
  assert.equal(res.outOfCoveragePoint, 'none');
});

test('formatOutOfCoverageAlertBody stays within Firestore 240-char limit', () => {
  assert.equal(describeOutOfCoveragePoint('both'), 'Recogida y entrega');
  const msg = formatOutOfCoverageAlertBody({
    title: 'Envío muy largo de prueba para verificar truncamiento de texto en Firestore',
    departmentName: 'Managua Centro y Alrededores Metropolitanos',
    outOfCoveragePoint: 'both',
    nearestMerchantName: 'Comercio Afiliado de Prueba con Nombre Bastante Largo Para Validar Límite',
    nearestDistanceKm: 7.45,
    radiusKm: 5,
  });
  assert.ok(msg.length >= 2 && msg.length <= 240);
  assert.ok(msg.includes('5 km'));
});
