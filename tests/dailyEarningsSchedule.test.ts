import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_DAILY_EARNINGS_TIME,
  getMinutesFromDailyTime,
  isValidDailyEarningsTime,
  normalizeDailyEarningsTime,
} from '../src/utils/dailyEarningsSchedule';

test('isValidDailyEarningsTime validates strict 24h HH:MM matching Firestore rules', () => {
  assert.equal(isValidDailyEarningsTime('00:00'), true);
  assert.equal(isValidDailyEarningsTime('08:30'), true);
  assert.equal(isValidDailyEarningsTime('20:00'), true);
  assert.equal(isValidDailyEarningsTime('23:59'), true);

  assert.equal(isValidDailyEarningsTime('24:00'), false);
  assert.equal(isValidDailyEarningsTime('20:60'), false);
  assert.equal(isValidDailyEarningsTime('8:30'), false);
  assert.equal(isValidDailyEarningsTime('20:00:00'), false);
  assert.equal(isValidDailyEarningsTime(''), false);
  assert.equal(isValidDailyEarningsTime(null), false);
  assert.equal(isValidDailyEarningsTime(undefined), false);
});

test('normalizeDailyEarningsTime and getMinutesFromDailyTime handle edge cases safely', () => {
  assert.equal(normalizeDailyEarningsTime('19:45'), '19:45');
  assert.equal(normalizeDailyEarningsTime('invalid'), DEFAULT_DAILY_EARNINGS_TIME);
  assert.equal(normalizeDailyEarningsTime(undefined, '21:15'), '21:15');

  assert.equal(getMinutesFromDailyTime('00:00'), 0);
  assert.equal(getMinutesFromDailyTime('20:30'), 20 * 60 + 30);
  assert.equal(getMinutesFromDailyTime('23:59'), 23 * 60 + 59);
  assert.equal(getMinutesFromDailyTime('99:99'), null);
});
