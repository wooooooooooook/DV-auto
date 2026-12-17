/**
 * 키메디 자동화 종료(선셋) 정책
 *
 * - 2026-12-17: 키메디 이용약관 개정(매크로·자동화 프로그램·봇 이용 금지, 이를 통한 포인트/보상 적립 금지)
 *   공고, 2027-01-05 시행
 * - ~2027-01-04 (KST): 기존과 동일하게 키메디 출석체크·설문/투표 조회 자동화 운영
 * - 2027-01-05 00:00 (KST)~: 키메디 자동화(태스크 실행·관리자봇 명령·기타일일퀘스트의 키메디 단계) 자동 중단
 *   (관리자봇 자체와 메디게이트/HMP/인터엠디/닥플 등 다른 기능은 유지)
 *
 * 모든 판정은 Asia/Seoul 날짜(YYYY-MM-DD) 기준이며, 하루 경계는 2027-01-05 00:00 KST 이다.
 * 실행 중인 프로세스가 중단일을 넘겨도 동작하도록, 판정은 호출 시점마다 새로 계산한다.
 */

import { getSeoulDateString } from './sunset';

export const KEYMEDI_TERMS_NOTICE_URL = 'https://www.keymedi.com/terms';

/** 정상 운영 마지막 날 (이 날까지 키메디 자동화 동작) */
export const KEYMEDI_LAST_ACTIVE_DATE = '2027-01-04';
/** 자동 중단 시작일 (00:00 KST) */
export const KEYMEDI_SHUTDOWN_DATE = '2027-01-05';

/** 키메디 자동화 중단일(2027-01-05 00:00 KST)에 도달했는지 여부 */
export function isKeymediServiceStopped(now: Date = new Date()): boolean {
  return getSeoulDateString(now) >= KEYMEDI_SHUTDOWN_DATE;
}

/** 키메디 자동화가 중단되었을 때 돌려주는 안내 문구 */
export function buildKeymediSunsetBlockedMessage(taskName?: string | null): string {
  const label = taskName ? ` (${taskName})` : '';
  return (
    `🛑 2027년 1월 5일부로 키메디 자동화가 중단되었습니다${label}.\n` +
    '키메디 이용약관 개정(매크로·자동화 프로그램·봇 이용 금지, 2027-01-05 시행)에 따른 조치입니다.\n' +
    '메디게이트·HMP·인터엠디·닥플 등 다른 기능은 계속 사용할 수 있습니다.\n' +
    `약관 안내: ${KEYMEDI_TERMS_NOTICE_URL}`
  );
}

export interface KeymediServiceState {
  /** 중단일(2027-01-05 KST) 이후 여부 */
  stopped: boolean;
  /** 현재 Asia/Seoul 날짜 (YYYY-MM-DD) */
  todayKst: string;
  lastActiveDate: string;
  shutdownDate: string;
  /** 중단일까지 남은 일수 (중단일 당일 이후에는 0) */
  daysUntilShutdown: number;
}

/** 키메디 자동화 종료 상태 요약 (상태 조회·헬스체크용) */
export function getKeymediServiceState(now: Date = new Date()): KeymediServiceState {
  const todayKst = getSeoulDateString(now);
  const remainingMs = Date.parse(`${KEYMEDI_SHUTDOWN_DATE}T00:00:00+09:00`) - Date.parse(`${todayKst}T00:00:00+09:00`);
  const daysUntilShutdown = Math.max(0, Math.round(remainingMs / 86_400_000));

  return {
    stopped: todayKst >= KEYMEDI_SHUTDOWN_DATE,
    todayKst,
    lastActiveDate: KEYMEDI_LAST_ACTIVE_DATE,
    shutdownDate: KEYMEDI_SHUTDOWN_DATE,
    daysUntilShutdown,
  };
}

/**
 * 2027-01-05부터 실행을 차단하는 키메디 태스크 이름.
 * (taskRegistry/scheduler/runner가 사용하는 태스크 name 기준)
 */
export const KEYMEDI_TASK_NAMES: readonly string[] = ['keymedi_attendance'];

const keymediTaskNameSet = new Set(KEYMEDI_TASK_NAMES.map((name) => name.toLowerCase()));

/** 태스크 이름이 키메디 관련인지 여부 (대소문자/공백 무시) */
export function isKeymediTask(taskName?: string | null): boolean {
  if (!taskName) return false;
  return keymediTaskNameSet.has(taskName.trim().toLowerCase());
}

/**
 * 2027-01-05부터 안내 문구로 응답을 대체하는 관리자봇 명령어.
 * (키메디 출석체크 실행 명령 전부)
 */
export const KEYMEDI_ADMIN_COMMANDS: readonly string[] = [
  'run_keymedi_attendance_now',
  'keymedi_attendance_now',
  'keymedi_attendance',
];

const keymediAdminCommandSet = new Set(KEYMEDI_ADMIN_COMMANDS.map((name) => name.toLowerCase()));

/** 관리자봇 명령어가 키메디 관련인지 여부 */
export function isKeymediAdminCommand(command?: string | null): boolean {
  if (!command) return false;
  return keymediAdminCommandSet.has(command.trim().replace(/^\//, '').toLowerCase());
}
