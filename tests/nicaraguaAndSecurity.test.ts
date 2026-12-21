import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_DEPARTMENTS,
  mergeNicaraguaDepartments,
} from '../src/utils/tariffs';
import {
  AUTH_MAX_FAILED_ATTEMPTS,
  evaluatePasswordStrength,
  formatCountdownSeconds,
  getLockoutDurationMs,
  isValidAuthEmail,
} from '../src/utils/authSecurity';

test('covers all 17 territorial divisions of Nicaragua with valid coordinates and rule constraints', () => {
  assert.equal(DEFAULT_DEPARTMENTS.length, 17);

  const ids = new Set(DEFAULT_DEPARTMENTS.map((d) => d.id));
  const codes = new Set(DEFAULT_DEPARTMENTS.map((d) => d.code));
  assert.equal(ids.size, 17);
  assert.equal(codes.size, 17);

  DEFAULT_DEPARTMENTS.forEach((dept) => {
    assert.ok(dept.name.length >= 2 && dept.name.length <= 80, dept.id);
    assert.ok(dept.code.length >= 2 && dept.code.length <= 16, dept.id);
    assert.ok(
      dept.centerLat >= 10.5 && dept.centerLat <= 15.1,
      `Latitude out of Nicaragua range for ${dept.name}: ${dept.centerLat}`
    );
    assert.ok(
      dept.centerLng >= -87.8 && dept.centerLng <= -82.8,
      `Longitude out of Nicaragua range for ${dept.name}: ${dept.centerLng}`
    );
    assert.ok(dept.zoom >= 5 && dept.zoom <= 20, dept.id);
    assert.ok(
      dept.baseFareMultiplier >= 0.5 && dept.baseFareMultiplier <= 3,
      dept.id
    );
    assert.equal(dept.active, true);
  });

  const expectedIds = [
    'dept_centro',
    'dept_occidente',
    'dept_norte',
    'dept_sur',
    'dept_granada',
    'dept_chinandega',
    'dept_carazo',
    'dept_rivas',
    'dept_esteli',
    'dept_jinotega',
    'dept_madriz',
    'dept_nueva_segovia',
    'dept_boaco',
    'dept_chontales',
    'dept_rio_san_juan',
    'dept_raccn',
    'dept_raccs',
  ];
  expectedIds.forEach((id) => {
    assert.ok(ids.has(id), `Missing department id: ${id}`);
  });
});

test('mergeNicaraguaDepartments preserves existing Firestore overrides and appends missing canonical departments', () => {
  const merged = mergeNicaraguaDepartments(
    [
      {
        id: 'dept_centro',
        name: 'Managua Metropolitano',
        code: 'MGA',
        centerLat: 12.1364,
        centerLng: -86.2514,
        zoom: 13,
        baseFareMultiplier: 1.15,
        active: true,
      },
      {
        id: 'dept_custom_tip',
        name: 'Tipitapa',
        code: 'TIP',
        centerLat: 12.1973,
        centerLng: -86.0971,
        zoom: 13,
        baseFareMultiplier: 1.1,
        active: true,
      },
    ],
    true
  );

  assert.equal(merged.length, 18);
  const managua = merged.find((d) => d.id === 'dept_centro');
  assert.equal(managua?.name, 'Managua Metropolitano');
  assert.equal(managua?.baseFareMultiplier, 1.15);
  assert.ok(merged.some((d) => d.id === 'dept_raccs'));
  assert.ok(merged.some((d) => d.id === 'dept_custom_tip'));
});

test('validates emails, password strength, common password rejection, and brute-force cooldown', () => {
  assert.equal(isValidAuthEmail('conductor@motomandados.ni'), true);
  assert.equal(isValidAuthEmail('invalido'), false);
  assert.equal(isValidAuthEmail('sin@dominio'), false);

  const weak = evaluatePasswordStrength('12345678', 'carlos@correo.com');
  assert.equal(weak.notCommon, false);
  assert.equal(weak.isAcceptable, false);

  const containsEmail = evaluatePasswordStrength(
    'Carlos2026!',
    'carlos@correo.com'
  );
  assert.equal(containsEmail.notContainsEmail, false);
  assert.equal(containsEmail.isAcceptable, false);

  const strong = evaluatePasswordStrength('M0t0#Nica2026', 'juan@correo.com');
  assert.equal(strong.isAcceptable, true);
  assert.equal(strong.score, 4);
  assert.equal(strong.label, 'Muy fuerte');

  assert.equal(getLockoutDurationMs(AUTH_MAX_FAILED_ATTEMPTS - 1), 0);
  assert.equal(getLockoutDurationMs(AUTH_MAX_FAILED_ATTEMPTS), 60_000);
  assert.equal(getLockoutDurationMs(8), 180_000);
  assert.equal(formatCountdownSeconds(65_000), '1m 05s');
  assert.equal(formatCountdownSeconds(12_100), '13s');
});
