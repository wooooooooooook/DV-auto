import * as logger from './logger';
import { getBot, setBot } from './bot_instance';
import { DOCTORVILLE_SHUTDOWN_DATE, isDoctorvilleServiceStopped } from '../core/sunset';

/**
 * 닥터빌 서비스 중단(2026-12-23 00:00 KST) 시점에 공지봇을 실제로 내리는 워치독.
 *
 * 프로세스가 중단일 이전에 시작되어 며칠씩 계속 실행될 수 있으므로,
 * 시작 시점 판정만으로는 부족하다. 주기적으로 날짜를 확인해 중단일이 되면
 * 공지봇 폴링을 멈추고 봇 인스턴스를 비워, 이후 공지봇을 통한 발송(채널 공지·개별 알림)도
 * 모두 무력화한다. 관리자봇은 건드리지 않는다.
 */

/** 날짜 확인 주기 (기본 1분) */
export const SUNSET_WATCHDOG_INTERVAL_MS = Number(process.env.DOCTORVILLE_SUNSET_WATCH_INTERVAL_MS || 60_000);

let watchdogTimer: NodeJS.Timeout | null = null;
let shutdownApplied = false;

/** 이미 중단 조치가 적용되었는지 여부 */
export function isSunsetShutdownApplied(): boolean {
  return shutdownApplied;
}

/**
 * 중단일이면 공지봇을 중지합니다. 중단일이 아니면 아무것도 하지 않습니다.
 * @returns 이번 호출로(또는 이전에) 중단 상태가 되었으면 true
 */
export function applyDoctorvilleSunset(now: Date = new Date()): boolean {
  if (shutdownApplied) return true;
  if (!isDoctorvilleServiceStopped(now)) return false;

  const noticeBot = getBot('notice');
  if (noticeBot && typeof noticeBot.stop === 'function') {
    try {
      noticeBot.stop();
      logger.info('[sunset] 공지봇 폴링을 중지했습니다.');
    } catch (err) {
      logger.error('[sunset] 공지봇 중지 중 오류:', err);
    }
  }
  // 공지봇 인스턴스를 비워 채널 발송/개별 알림이 더 이상 나가지 않도록 한다.
  setBot('notice', null);
  shutdownApplied = true;
  logger.warn(
    `[sunset] ${DOCTORVILLE_SHUTDOWN_DATE} 닥터빌 서비스 중단: 공지봇(채널 공지·개별 알림)을 중단했습니다. 관리자봇은 유지됩니다.`,
  );
  return true;
}

/** 중단일 감시를 시작합니다. 이미 중단일이면 워치독 없이 즉시 중단 조치만 적용합니다. */
export function startSunsetWatchdog(intervalMs: number = SUNSET_WATCHDOG_INTERVAL_MS): void {
  if (applyDoctorvilleSunset()) {
    return;
  }
  if (watchdogTimer) return;
  watchdogTimer = setInterval(() => {
    try {
      if (applyDoctorvilleSunset()) {
        stopSunsetWatchdog();
      }
    } catch (err) {
      logger.error('[sunset] 중단일 확인 중 오류:', err);
    }
  }, intervalMs);
  watchdogTimer.unref?.();
}

/** 중단일 감시를 멈춥니다. (프로세스 종료/테스트용) */
export function stopSunsetWatchdog(): void {
  if (!watchdogTimer) return;
  clearInterval(watchdogTimer);
  watchdogTimer = null;
}

/** 테스트에서 중단 적용 상태를 초기화합니다. */
export function resetSunsetShutdownForTest(): void {
  stopSunsetWatchdog();
  shutdownApplied = false;
}
