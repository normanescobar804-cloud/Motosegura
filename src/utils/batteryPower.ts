import { useEffect, useState } from 'react';

export type PowerModePreference = 'auto' | 'low_power' | 'performance';

export interface BatteryStatusState {
  supported: boolean;
  levelPct: number | null;
  charging: boolean | null;
  isLowBattery: boolean;
}

export interface GpsTrackingProfile {
  lowPowerActive: boolean;
  updateIntervalMs: number;
  simIntervalMs: number;
  positionOptions: PositionOptions;
}

export const LOW_BATTERY_THRESHOLD_PCT = 20;
export const NORMAL_GPS_INTERVAL_MS = 5_000;
export const LOW_POWER_GPS_INTERVAL_MS = 25_000;
export const NORMAL_SIM_INTERVAL_MS = 3_000;
export const LOW_POWER_SIM_INTERVAL_MS = 15_000;

interface BatteryManagerLike extends EventTarget {
  charging: boolean;
  level: number;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
}

type NavigatorWithBattery = Navigator & {
  getBattery?: () => Promise<BatteryManagerLike>;
};

export function evaluateIsLowBattery(
  level: number | null,
  charging: boolean | null
): boolean {
  if (level === null || Number.isNaN(level)) return false;
  if (charging === true) return false;
  const pct = level <= 1 ? Math.round(level * 100) : Math.round(level);
  return pct <= LOW_BATTERY_THRESHOLD_PCT;
}

export function resolveLowPowerActive(
  preference: PowerModePreference,
  isLowBattery: boolean
): boolean {
  if (preference === 'low_power') return true;
  if (preference === 'performance') return false;
  return isLowBattery;
}

export function getGpsTrackingProfile(lowPowerActive: boolean): GpsTrackingProfile {
  if (lowPowerActive) {
    return {
      lowPowerActive: true,
      updateIntervalMs: LOW_POWER_GPS_INTERVAL_MS,
      simIntervalMs: LOW_POWER_SIM_INTERVAL_MS,
      positionOptions: {
        enableHighAccuracy: false,
        maximumAge: 30_000,
        timeout: 20_000,
      },
    };
  }
  return {
    lowPowerActive: false,
    updateIntervalMs: NORMAL_GPS_INTERVAL_MS,
    simIntervalMs: NORMAL_SIM_INTERVAL_MS,
    positionOptions: {
      enableHighAccuracy: true,
      maximumAge: 5_000,
      timeout: 10_000,
    },
  };
}

export function shouldDispatchGpsUpdate(
  lastDispatchAtMs: number,
  nowMs: number,
  minIntervalMs: number
): boolean {
  if (lastDispatchAtMs <= 0) return true;
  return nowMs - lastDispatchAtMs >= minIntervalMs;
}

export function useDeviceBatteryStatus(): BatteryStatusState {
  const [battery, setBattery] = useState<BatteryStatusState>({
    supported: false,
    levelPct: null,
    charging: null,
    isLowBattery: false,
  });

  useEffect(() => {
    if (typeof navigator === 'undefined') return;
    const nav = navigator as NavigatorWithBattery;
    if (typeof nav.getBattery !== 'function') return;

    let mounted = true;
    let manager: BatteryManagerLike | null = null;

    const syncFromManager = () => {
      if (!mounted || !manager) return;
      const levelPct = Math.max(
        0,
        Math.min(100, Math.round((manager.level ?? 1) * 100))
      );
      const charging = Boolean(manager.charging);
      setBattery({
        supported: true,
        levelPct,
        charging,
        isLowBattery: evaluateIsLowBattery(manager.level, charging),
      });
    };

    nav
      .getBattery()
      .then((bat) => {
        if (!mounted || !bat) return;
        manager = bat;
        syncFromManager();
        bat.addEventListener('levelchange', syncFromManager);
        bat.addEventListener('chargingchange', syncFromManager);
      })
      .catch(() => {
        // Battery Status API blocked or unavailable in this browser context
      });

    return () => {
      mounted = false;
      if (manager) {
        manager.removeEventListener('levelchange', syncFromManager);
        manager.removeEventListener('chargingchange', syncFromManager);
      }
    };
  }, []);

  return battery;
}
