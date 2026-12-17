/**
 * HMP·메디게이트·닥플 자동화 즉시 중단 정책
 *
 * - 2026-12-17: 사용자 지시("인터엠디제외 모두 중단하자")에 따라 HMP·메디게이트·닥플 자동화를 즉시 중단.
 *   (닥터빌은 2026-12-23, 키메디는 2027-01-05 예정된 일정 기반 중단을 그대로 유지한다)
 * - 중단 범위: HMP 출석체크, 메디게이트 심포지움 신청·시청·온에어 감시(기동 시 체크 포함),
 *   닥플 일일 자동화(출석·퀴즈·커뮤니티)와 닥플 퀴즈 정답 자동 제출
 * - 유지 범위: 인터엠디 오늘의 퀴즈(기타일일퀘스트의 인터엠디·키메디 단계), 관리자봇, 로컬 족보 조회,
 *   닥터빌 태스크(자체 중단일까지)
 *
 * 이 정책은 날짜 판정 없이 항상 차단한다(지시 즉시 중단). 다시 켜려면 차단 판정과 호출부 가드를
 * 코드에서 제거해야 하며, 실행 중인 프로세스에는 재배포로만 반영된다.
 */

export type StoppedPlatform = 'hmp' | 'medigate' | 'docple';

/** 즉시 중단을 지시받은 날 (KST, 표기용) */
export const IMMEDIATE_STOP_DATE = '2026-12-17';

/** 중단된 플랫폼의 표기 이름 */
export const STOPPED_PLATFORM_LABELS: Record<StoppedPlatform, string> = {
  hmp: 'HMP',
  medigate: '메디게이트',
  docple: '닥플',
};

/**
 * 실행을 차단하는 HMP·메디게이트·닥플 태스크 이름.
 * (taskRegistry/scheduler/runner가 사용하는 태스크 name 기준)
 */
export const IMMEDIATELY_STOPPED_TASK_NAMES: readonly string[] = [
  'hmp_attendance',
  'medigate_apply_symposium',
  'medigate_apply',
  'medigate_watch_symposium',
  'medigate_watch',
  'medigate_symposium_monitor',
  'docple_daily',
];

const immediatelyStoppedTaskNameSet = new Set(IMMEDIATELY_STOPPED_TASK_NAMES.map((name) => name.toLowerCase()));

/** 태스크 이름이 즉시 중단된 플랫폼(HMP·메디게이트·닥플) 관련인지 여부 (대소문자/공백 무시) */
export function isImmediatelyStoppedTask(taskName?: string | null): boolean {
  if (!taskName) return false;
  return immediatelyStoppedTaskNameSet.has(taskName.trim().toLowerCase());
}

/**
 * 안내 문구로 응답을 대체하는 HMP·메디게이트·닥플 전용 관리자봇 명령어.
 * (기타일일퀘스트·인터엠디·상태/로그 등 나머지 명령은 그대로 처리한다)
 */
export const IMMEDIATELY_STOPPED_ADMIN_COMMANDS: readonly string[] = [
  'run_hmp_attendance_now',
  'hmp_attendance_now',
  'hmp_attendance',
  'run_medigate_apply_now',
  'medigate_apply_now',
  'medigate_apply',
  'run_medigate_watch_now',
  'medigate_watch_now',
  'medigate_watch',
  'run_docple_daily_now',
  'docple_daily_now',
  'docple_daily',
  'docple',
];

const immediatelyStoppedAdminCommandSet = new Set(IMMEDIATELY_STOPPED_ADMIN_COMMANDS.map((name) => name.toLowerCase()));

/** 관리자봇 명령어가 즉시 중단된 플랫폼(HMP·메디게이트·닥플) 전용인지 여부 */
export function isImmediatelyStoppedAdminCommand(command?: string | null): boolean {
  if (!command) return false;
  return immediatelyStoppedAdminCommandSet.has(command.trim().replace(/^\//, '').toLowerCase());
}

/**
 * 해당 플랫폼 자동화가 중단 상태인지 여부.
 * 태스크 모듈 진입부·백그라운드 감시 서비스처럼 태스크 이름이 없는 경로에서 사용한다.
 */
export function isPlatformStopped(_platform: StoppedPlatform): boolean {
  return true;
}

/** 중단 안내 문구 (관리자봇 응답·태스크 결과 메시지 공통) */
export function buildImmediatelyStoppedMessage(taskName?: string | null): string {
  const label = taskName ? ` (${taskName})` : '';
  return (
    `🛑 HMP·메디게이트·닥플 자동화가 중단되었습니다${label}\n` +
    `요청에 따라 ${IMMEDIATE_STOP_DATE}부터 해당 3개 플랫폼의 로그인·자동화 호출은 실행되지 않습니다.\n` +
    '인터엠디 오늘의 퀴즈(기타일일퀘스트), 관리자봇, 족보 조회는 계속 사용할 수 있습니다.'
  );
}

export interface ImmediateStopState {
  /** 항상 중단 상태 */
  stopped: true;
  /** 즉시 중단 지시일 (표기용, KST) */
  stoppedDate: string;
  /** 중단된 플랫폼 표기 이름 목록 */
  platforms: string[];
  /** 중단 사유 요약 */
  reason: string;
}

/** 즉시 중단 상태 요약 (상태 조회·헬스체크용) */
export function getImmediateStopState(): ImmediateStopState {
  return {
    stopped: true,
    stoppedDate: IMMEDIATE_STOP_DATE,
    platforms: (Object.keys(STOPPED_PLATFORM_LABELS) as StoppedPlatform[]).map(
      (platform) => STOPPED_PLATFORM_LABELS[platform],
    ),
    reason: '사용자 요청에 따른 즉시 중단 (인터엠디 제외)',
  };
}

/** 중단 상태를 한 줄로 요약한다. (기동 알림·/status 공통 문구) */
export function buildImmediateStopStatusLine(): string {
  return `HMP·메디게이트·닥플: 🛑 중단됨 (${IMMEDIATE_STOP_DATE} 즉시 중단)`;
}
