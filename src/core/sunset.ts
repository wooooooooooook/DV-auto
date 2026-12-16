/**
 * 닥터빌 서비스 종료(선셋) 정책
 *
 * - 2026-12-15: 닥터빌 이용약관 변경안(AI·자동화 수단 이용 제한) 공고
 * - ~2026-12-22 (KST): 기존과 동일하게 운영하되, '오늘의 링크 모음'에 종료 예고 공지를 포함
 * - 2026-12-23 00:00 (KST)~: 공지봇(채널 공지·개별 알림)과 닥터빌 관련 기능 자동 중단
 *   (관리자봇과 메디게이트/HMP/인터엠디/키메디/닥플 등 비-닥터빌 기능은 유지)
 *
 * 모든 판정은 Asia/Seoul 날짜(YYYY-MM-DD) 기준이며, 하루 경계는 12-23 00:00 KST 이다.
 * 실행 중인 프로세스가 중단일을 넘겨도 동작하도록, 판정은 호출 시점마다 새로 계산한다.
 */

export const DOCTORVILLE_TERMS_NOTICE_URL = 'https://www.doctorville.co.kr/cscenter/noticeview/356';

/** 종료 예고 공지를 '오늘의 링크'에 포함하기 시작하는 날 (약관 변경 공고일) */
export const DOCTORVILLE_NOTICE_START_DATE = '2026-12-15';
/** 정상 운영 마지막 날 (이 날까지 오늘의 링크 발송) */
export const DOCTORVILLE_LAST_ACTIVE_DATE = '2026-12-22';
/** 자동 중단 시작일 (00:00 KST) */
export const DOCTORVILLE_SHUTDOWN_DATE = '2026-12-23';

const SEOUL_TIME_ZONE = 'Asia/Seoul';

/** Asia/Seoul 기준 YYYY-MM-DD 문자열을 반환합니다. */
export function getSeoulDateString(now: Date = new Date()): string {
  return now.toLocaleDateString('en-CA', { timeZone: SEOUL_TIME_ZONE });
}

/** Asia/Seoul 기준 'YYYY-MM-DD HH:mm' 문자열을 반환합니다. */
export function getSeoulDateTimeString(now: Date = new Date()): string {
  // sv-SE 로케일은 'YYYY-MM-DD HH:mm' 형식을 그대로 돌려줍니다.
  return now.toLocaleString('sv-SE', {
    timeZone: SEOUL_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** 닥터빌 서비스 중단일(2026-12-23 00:00 KST)에 도달했는지 여부 */
export function isDoctorvilleServiceStopped(now: Date = new Date()): boolean {
  return getSeoulDateString(now) >= DOCTORVILLE_SHUTDOWN_DATE;
}

/**
 * 해당 날짜의 '오늘의 링크 모음'에 종료 예고 공지를 넣어야 하는지 여부.
 * 2026-12-15 ~ 2026-12-22 사이 날짜에만 포함한다.
 */
export function shouldIncludeSunsetNotice(dateIso?: string | null, now: Date = new Date()): boolean {
  const target = dateIso && /^\d{4}-\d{2}-\d{2}$/.test(dateIso) ? dateIso : getSeoulDateString(now);
  return target >= DOCTORVILLE_NOTICE_START_DATE && target <= DOCTORVILLE_LAST_ACTIVE_DATE;
}

/** '오늘의 링크 모음'에 들어가는 종료 예고 공지 블록(Telegram HTML) */
export function buildSunsetNoticeBlock(): string {
  return (
    '<blockquote>🛑 <b>[중요] 봇 운영 종료 안내 (2026-12-23)</b>\n' +
    '닥터빌이 <b>이용약관 변경안(AI·자동화 수단 이용 제한)</b>을 공고했습니다(2026-12-23 시행).\n' +
    '이에 따라 이 봇은 <b>2026년 12월 23일부로 운영을 중단</b>합니다.\n' +
    '• <b>오늘의 링크 모음은 12월 22일까지</b> 발송됩니다.\n' +
    '• 12월 23일부터 <b>공지 채널 운영 중단</b>, <b>개별 알림봇(@DV_notice_bot) 알림 중단</b>\n' +
    `약관 변경 안내: ${DOCTORVILLE_TERMS_NOTICE_URL}</blockquote>`
  );
}

/** 개별 알림에 붙는 종료 예고 공지를 식별하는 표식 (중복 부착 방지용) */
export const SUNSET_NOTICE_MARKER = '[중요] 봇 운영 종료 안내';

/** 개별 알림 발송에 쓰는 텔레그램 parse_mode */
export type SunsetNoticeParseMode = 'HTML' | 'MarkdownV2' | 'Markdown' | undefined;

/** 종료 예고 공지를 지정한 parse_mode에 맞는 문자열로 만듭니다. (HTML이 아니면 평문) */
export function buildSunsetNoticeBlockForParseMode(parseMode?: SunsetNoticeParseMode): string {
  if (parseMode === 'HTML') return buildSunsetNoticeBlock();
  const plain =
    '🛑 [중요] 봇 운영 종료 안내 (2026-12-23)\n' +
    '닥터빌이 이용약관 변경안(AI·자동화 수단 이용 제한)을 공고했습니다(2026-12-23 시행).\n' +
    '이에 따라 이 봇은 2026년 12월 23일부로 운영을 중단합니다.\n' +
    '• 오늘의 링크 모음은 12월 22일까지 발송됩니다.\n' +
    '• 12월 23일부터 공지 채널 운영 중단, 개별 알림봇(@DV_notice_bot) 알림 중단\n' +
    `약관 변경 안내: ${DOCTORVILLE_TERMS_NOTICE_URL}`;
  if (parseMode === 'MarkdownV2') {
    // MarkdownV2는 예약 문자를 그대로 두면 400 오류가 나므로 이스케이프한다.
    return plain.replace(/([\\_*[\]()~`>#+\-=|{}.!])/g, '\\$1');
  }
  return plain;
}

export interface IndividualSunsetNoticeOptions {
  /** 포함 여부 판정 기준 시각 (기본: 현재) */
  now?: Date;
  /** 알림 발송에 쓰는 parse_mode. HTML이 아니면 태그가 노출되지 않도록 평문 공지를 붙인다. */
  parseMode?: SunsetNoticeParseMode;
}

/**
 * 구독자 개별 알림(공지봇 1:1 메시지)에 종료 예고 공지를 덧붙입니다.
 *
 * - 2026-12-15 ~ 2026-12-22 (KST) 발송분에만 붙습니다. (중단일 이후에는 발송 자체가 없음)
 * - '오늘의 링크' 개별 발송분처럼 이미 공지가 들어 있는 메시지는 중복 부착하지 않습니다.
 * - 알림 본문(마감 임박·세미나 시작 등)이 먼저 보이도록 메시지 맨 아래에 붙입니다.
 */
export function appendSunsetNoticeToIndividualMessage(
  message: string,
  options: IndividualSunsetNoticeOptions = {},
): string {
  if (!message) return message;
  if (!shouldIncludeSunsetNotice(null, options.now ?? new Date())) return message;
  if (message.includes(SUNSET_NOTICE_MARKER)) return message;
  return `${message}\n\n${buildSunsetNoticeBlockForParseMode(options.parseMode)}`;
}

/** 닥터빌 작업/명령이 중단되었을 때 돌려주는 안내 문구 */
export function buildSunsetBlockedMessage(taskName?: string | null): string {
  const label = taskName ? ` (${taskName})` : '';
  return (
    `🛑 2026년 12월 23일부로 닥터빌 기능이 중단되었습니다${label}.\n` +
    '닥터빌 이용약관 변경(AI·자동화 수단 이용 제한)에 따른 조치입니다.\n' +
    '메디게이트·HMP·인터엠디·키메디·닥플 등 다른 기능은 계속 사용할 수 있습니다.\n' +
    `약관 변경 안내: ${DOCTORVILLE_TERMS_NOTICE_URL}`
  );
}

export interface DoctorvilleServiceState {
  /** 중단일(2026-12-23 KST) 이후 여부 */
  stopped: boolean;
  /** 현재 Asia/Seoul 날짜 (YYYY-MM-DD) */
  todayKst: string;
  noticeStartDate: string;
  lastActiveDate: string;
  shutdownDate: string;
  /** 중단일까지 남은 일수 (중단일 당일 이후에는 0) */
  daysUntilShutdown: number;
  /** 오늘 '오늘의 링크'에 종료 예고 공지가 포함되는지 */
  noticeActiveToday: boolean;
}

/** 닥터빌 서비스 종료 상태 요약 (상태 조회·헬스체크용) */
export function getDoctorvilleServiceState(now: Date = new Date()): DoctorvilleServiceState {
  const todayKst = getSeoulDateString(now);
  const remainingMs =
    Date.parse(`${DOCTORVILLE_SHUTDOWN_DATE}T00:00:00+09:00`) - Date.parse(`${todayKst}T00:00:00+09:00`);
  const daysUntilShutdown = Math.max(0, Math.round(remainingMs / 86_400_000));

  return {
    stopped: todayKst >= DOCTORVILLE_SHUTDOWN_DATE,
    todayKst,
    noticeStartDate: DOCTORVILLE_NOTICE_START_DATE,
    lastActiveDate: DOCTORVILLE_LAST_ACTIVE_DATE,
    shutdownDate: DOCTORVILLE_SHUTDOWN_DATE,
    daysUntilShutdown,
    noticeActiveToday: todayKst >= DOCTORVILLE_NOTICE_START_DATE && todayKst <= DOCTORVILLE_LAST_ACTIVE_DATE,
  };
}

/**
 * 2026-12-23부터 실행을 차단하는 닥터빌 태스크 이름.
 * (taskRegistry/scheduler/runner가 사용하는 태스크 name 기준)
 */
export const DOCTORVILLE_TASK_NAMES: readonly string[] = [
  'daily_routine',
  'attendance',
  'apply_seminars',
  'apply_seminar',
  'sync_seminars',
  'today_quiz',
  'today_links',
  'broadcast_today_links',
  'broadcast_today_links_daily',
  'hourly_today_links',
  'hourly_today_links_early',
  'check_point',
  'check_seminar_point',
  'seminar_detail',
  'check_advanced_seminars',
  'check_advanced_seminar',
  'run_seminar_quiz',
  'seminar_quiz',
  'monitor_morning_seminars',
  'monitor_lunch_seminars',
  'monitor_dinner_seminars',
  'monitor_seminars',
  'point_exchange',
  'login',
];

const doctorvilleTaskNameSet = new Set(DOCTORVILLE_TASK_NAMES.map((name) => name.toLowerCase()));

/** 태스크 이름이 닥터빌 관련인지 여부 (대소문자/공백 무시) */
export function isDoctorvilleTask(taskName?: string | null): boolean {
  if (!taskName) return false;
  return doctorvilleTaskNameSet.has(taskName.trim().toLowerCase());
}

/**
 * 2026-12-23부터 안내 문구로 응답을 대체하는 관리자봇 명령어.
 * (닥터빌 세미나·퀴즈·포인트·링크 관련 명령 전부)
 */
export const DOCTORVILLE_ADMIN_COMMANDS: readonly string[] = [
  'run_routine_now',
  'today_links',
  'broadcast_today_links',
  'apply_seminar_now',
  'sync_seminars_now',
  'run_quiz_now',
  'monitor_morning_seminar_now',
  'monitor_lunch_seminar_now',
  'monitor_dinner_seminar_now',
  'run_seminar_quiz',
  'set_seminar_quiz',
  'add_seminar_answer_batch',
  'list_seminar_quiz',
  'delete_seminar_quiz',
  'seminar_detail',
  'delete_seminar',
  'seminar_delete',
  'set_seminar_point',
  'seminar_point_set',
  'check_point',
  'check_seminar_point',
  'check_advanced_seminars',
  'check_advanced_seminar',
  'point_exchange',
  'naverpay_point_exchange',
  'baemin_point_exchange',
  'kakaopay_point_exchange',
  'kakaopay5k_point_exchange',
  'kakaopay3k_point_exchange',
];

const doctorvilleAdminCommandSet = new Set(DOCTORVILLE_ADMIN_COMMANDS.map((name) => name.toLowerCase()));

/** 관리자봇 명령어가 닥터빌 관련인지 여부 */
export function isDoctorvilleAdminCommand(command?: string | null): boolean {
  if (!command) return false;
  return doctorvilleAdminCommandSet.has(command.trim().replace(/^\//, '').toLowerCase());
}

/**
 * 메시지 텍스트에서 명령어 이름만 뽑아냅니다. ('/today_links@DVBot 12/22' -> 'today_links')
 * 명령어가 아니면 null.
 */
export function parseBotCommand(text?: string | null): string | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const head = trimmed.slice(1).split(/\s+/)[0];
  if (!head) return null;
  return head.split('@')[0].toLowerCase();
}
