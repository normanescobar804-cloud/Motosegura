import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LOW_POWER_GPS_INTERVAL_MS,
  LOW_POWER_SIM_INTERVAL_MS,
  NORMAL_GPS_INTERVAL_MS,
  NORMAL_SIM_INTERVAL_MS,
  evaluateIsLowBattery,
  getGpsTrackingProfile,
  resolveLowPowerActive,
  shouldDispatchGpsUpdate,
} from '../src/utils/batteryPower';

test('evaluateIsLowBattery detects <=20% when unplugged and stays false while charging', () => {
  assert.equal(evaluateIsLowBattery(0.2, false), true);
  assert.equal(evaluateIsLowBattery(0.14, false), true);
  assert.equal(evaluateIsLowBattery(0.21, false), false);
  assert.equal(evaluateIsLowBattery(0.1, true), false);
  assert.equal(evaluateIsLowBattery(null, false), false);
});

test('resolveLowPowerActive respects auto, low_power, and performance overrides', () => {
  assert.equal(resolveLowPowerActive('auto', true), true);
  assert.equal(resolveLowPowerActive('auto', false), false);
  assert.equal(resolveLowPowerActive('low_power', false), true);
  assert.equal(resolveLowPowerActive('performance', true), false);
});

test('getGpsTrackingProfile reduces GPS frequency and high-accuracy draw in low power mode', () => {
  const normal = getGpsTrackingProfile(false);
  assert.equal(normal.lowPowerActive, false);
  assert.equal(normal.updateIntervalMs, NORMAL_GPS_INTERVAL_MS);
  assert.equal(normal.simIntervalMs, NORMAL_SIM_INTERVAL_MS);
  assert.equal(normal.positionOptions.enableHighAccuracy, true);

  const eco = getGpsTrackingProfile(true);
  assert.equal(eco.lowPowerActive, true);
  assert.equal(eco.updateIntervalMs, LOW_POWER_GPS_INTERVAL_MS);
  assert.equal(eco.simIntervalMs, LOW_POWER_SIM_INTERVAL_MS);
  assert.equal(eco.positionOptions.enableHighAccuracy, false);
  assert.ok(eco.updateIntervalMs > normal.updateIntervalMs);
  assert.ok(eco.simIntervalMs > normal.simIntervalMs);
});

test('shouldDispatchGpsUpdate allows first fix immediately and throttles subsequent callbacks', () => {
  assert.equal(shouldDispatchGpsUpdate(0, 1000, LOW_POWER_GPS_INTERVAL_MS), true);
  assert.equal(shouldDispatchGpsUpdate(1000, 10000, LOW_POWER_GPS_INTERVAL_MS), false);
  assert.equal(
    shouldDispatchGpsUpdate(1000, 1000 + LOW_POWER_GPS_INTERVAL_MS, LOW_POWER_GPS_INTERVAL_MS),
    true
  );
});
