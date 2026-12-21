import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildHistoryPointId,
  buildRiderDayKey,
  buildRouteHistoryCsv,
  computeRouteHistoryMetrics,
  getLocalDateKey,
  getYesterdayDateKey,
  shouldRecordHistoryPoint,
  summarizeRouteHistoryBreakdown,
} from '../src/utils/routeHistory';
import { RiderLocationPoint } from '../src/types';

test('getLocalDateKey and buildRiderDayKey format deterministic YYYY-MM-DD composite keys', () => {
  const sample = new Date(2026, 10, 22, 14, 30, 0);
  const dateKey = getLocalDateKey(sample);
  assert.equal(dateKey, '2026-11-22');
  assert.equal(getYesterdayDateKey(sample), '2026-11-21');
  assert.equal(buildRiderDayKey('rider_abc', dateKey), 'rider_abc_2026-11-22');
  assert.equal(
    buildHistoryPointId('rider_abc', 1795386600123),
    'loc_rider_abc_1795386600123'
  );
});

test('shouldRecordHistoryPoint enforces 25m distance, 45s interval, and day rollover', () => {
  const base = {
    lat: 12.1364,
    lng: -86.2514,
    recordedAtMs: 1795386600000,
    dateKey: '2026-11-22',
  };

  assert.equal(shouldRecordHistoryPoint(null, base), true);

  // Moved ~2 meters in 10 seconds -> skipped
  assert.equal(
    shouldRecordHistoryPoint(base, {
      lat: 12.136415,
      lng: -86.25141,
      recordedAtMs: base.recordedAtMs + 10_000,
      dateKey: '2026-11-22',
    }),
    false
  );

  // Moved >= 45s even at same spot -> recorded
  assert.equal(
    shouldRecordHistoryPoint(base, {
      lat: base.lat,
      lng: base.lng,
      recordedAtMs: base.recordedAtMs + 45_000,
      dateKey: '2026-11-22',
    }),
    true
  );

  // Moved ~110m in 5 seconds -> recorded
  assert.equal(
    shouldRecordHistoryPoint(base, {
      lat: 12.1374,
      lng: -86.2514,
      recordedAtMs: base.recordedAtMs + 5_000,
      dateKey: '2026-11-22',
    }),
    true
  );

  // Date rolled over -> recorded
  assert.equal(
    shouldRecordHistoryPoint(base, {
      lat: base.lat,
      lng: base.lng,
      recordedAtMs: base.recordedAtMs + 5_000,
      dateKey: '2026-11-23',
    }),
    true
  );
});

test('computeRouteHistoryMetrics sorts chronologically and computes distance, speeds, and duration', () => {
  const t0 = 1795386600000;
  const unsortedPoints: RiderLocationPoint[] = [
    {
      id: 'p3',
      riderUid: 'u1',
      dateKey: '2026-11-22',
      riderDayKey: 'u1_2026-11-22',
      lat: 12.1269,
      lng: -86.2654,
      speedKmh: 45,
      heading: 210,
      departmentId: 'dept_centro',
      departmentName: 'Managua Centro',
      status: 'on_route',
      source: 'gps',
      recordedAtMs: t0 + 10 * 60_000,
    },
    {
      id: 'p1',
      riderUid: 'u1',
      dateKey: '2026-11-22',
      riderDayKey: 'u1_2026-11-22',
      lat: 12.1364,
      lng: -86.2514,
      speedKmh: 25,
      heading: 180,
      departmentId: 'dept_centro',
      departmentName: 'Managua Centro',
      status: 'available',
      source: 'gps',
      recordedAtMs: t0,
    },
    {
      id: 'p2',
      riderUid: 'u1',
      dateKey: '2026-11-22',
      riderDayKey: 'u1_2026-11-22',
      lat: 12.1315,
      lng: -86.2584,
      speedKmh: 35,
      heading: 195,
      departmentId: 'dept_centro',
      departmentName: 'Managua Centro',
      status: 'on_route',
      source: 'offline_sync',
      recordedAtMs: t0 + 5 * 60_000,
    },
  ];

  const metrics = computeRouteHistoryMetrics(unsortedPoints);
  assert.equal(metrics.pointCount, 3);
  assert.deepEqual(
    metrics.sortedPoints.map((p) => p.id),
    ['p1', 'p2', 'p3']
  );
  assert.equal(metrics.startTimeMs, t0);
  assert.equal(metrics.endTimeMs, t0 + 10 * 60_000);
  assert.equal(metrics.durationMinutes, 10);
  assert.equal(metrics.avgSpeedKmh, 35);
  assert.equal(metrics.maxSpeedKmh, 45);
  assert.ok(metrics.totalDistanceKm > 1.5 && metrics.totalDistanceKm < 2.2);
  assert.equal(metrics.cumulativeKmByIndex[0], 0);
  assert.ok(metrics.cumulativeKmByIndex[2] > metrics.cumulativeKmByIndex[1]);

  const csv = buildRouteHistoryCsv('Moto-01 "Norte"', '2026-11-22', metrics);
  const lines = csv.split('\n');
  assert.equal(lines.length, 4);
  assert.ok(lines[1].includes('"Moto-01 ""Norte"""'));
});

test('summarizeRouteHistoryBreakdown counts sources and moving vs stationary samples', () => {
  const t0 = 1795386600000;
  const pts: RiderLocationPoint[] = [
    {
      id: 'a',
      riderUid: 'u1',
      dateKey: '2026-11-22',
      riderDayKey: 'u1_2026-11-22',
      lat: 12.1364,
      lng: -86.2514,
      speedKmh: 0,
      heading: 0,
      departmentId: 'dept_centro',
      departmentName: 'Managua Centro',
      status: 'available',
      source: 'gps',
      recordedAtMs: t0,
    },
    {
      id: 'b',
      riderUid: 'u1',
      dateKey: '2026-11-22',
      riderDayKey: 'u1_2026-11-22',
      lat: 12.1374,
      lng: -86.2524,
      speedKmh: 34,
      heading: 90,
      departmentId: 'dept_centro',
      departmentName: 'Managua Centro',
      status: 'on_route',
      source: 'offline_sync',
      recordedAtMs: t0 + 60_000,
    },
    {
      id: 'c',
      riderUid: 'u1',
      dateKey: '2026-11-22',
      riderDayKey: 'u1_2026-11-22',
      lat: 12.1384,
      lng: -86.2534,
      speedKmh: 28,
      heading: 110,
      departmentId: 'dept_centro',
      departmentName: 'Managua Centro',
      status: 'on_route',
      source: 'demo',
      recordedAtMs: t0 + 120_000,
    },
  ];

  const summary = summarizeRouteHistoryBreakdown(pts);
  assert.equal(summary.gpsCount, 1);
  assert.equal(summary.offlineSyncCount, 1);
  assert.equal(summary.demoCount, 1);
  assert.equal(summary.movingCount, 2);
  assert.equal(summary.stationaryCount, 1);
});
