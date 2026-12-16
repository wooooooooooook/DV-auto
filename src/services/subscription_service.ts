import { getDatabase } from './storage';
import { getBot } from './bot_instance';
import { appendSunsetNoticeToIndividualMessage, type SunsetNoticeParseMode } from '../core/sunset';
import { splitTelegramMessage, TELEGRAM_SAFE_MESSAGE_LENGTH } from '../modules/telegram_splitter';
import { sleep, formatSeminarDisplayName, escapeHtml } from '../modules/utils';
import * as logger from './logger';
import type { SeminarListItem } from './seminar_repository';
import { isLowCapacitySeminar } from '../modules/seminar_api';
import type { MedigateSymposiumItem } from '../modules/medigate_api';
import {
  type SeminarChangeCategoryKey,
  ALL_SEMINAR_CHANGE_CATEGORIES,
  SEMINAR_CHANGE_CATEGORY_LABELS,
  mapToSeminarChangeCategoryKey,
  categorizeSeminarFieldChange,
  formatSeminarChangeNotification,
  type SeminarInfoChange,
  type SeminarPointChange,
} from '../tasks/apply_seminar_notice';

export { type SeminarChangeCategoryKey, ALL_SEMINAR_CHANGE_CATEGORIES, SEMINAR_CHANGE_CATEGORY_LABELS };

/**
 * 텔레그램 발송 옵션에서 parse_mode를 읽어옵니다.
 * (종료 예고 공지가 붙어 메시지가 길어질 때 HTML 태그가 깨지지 않도록 분할에도 같이 전달)
 */
function getParseMode(options?: Record<string, unknown> | null): SunsetNoticeParseMode {
  const mode = (options as { parse_mode?: unknown } | null | undefined)?.parse_mode;
  return mode === 'HTML' || mode === 'MarkdownV2' || mode === 'Markdown' ? mode : undefined;
}

export type SubscriptionTopic =
  | 'today_links'
  | 'intermd_quiz'
  | 'new_seminar'
  | 'new_seminar_point_excluded'
  | 'new_seminar_include_point_excluded'
  | 'seminar_changes'
  | 'seminar_live'
  | 'survey_closing_20'
  | 'survey_closing_10'
  | 'doctorville_survey'
  | 'medigate_symposium';

export type NewSeminarFilter = 'all' | 'limit_5000' | 'limit_3000' | 'urgent_1000' | 'off';

export const TODAY_LINKS_AVAILABLE_TIMES = [
  '00:02',
  '01:00',
  '02:00',
  '03:00',
  '04:00',
  '05:00',
  '06:00',
  '07:00',
  '08:00',
  '09:00',
  '10:00',
  '11:00',
  '12:00',
] as const;

export type TodayLinksTime = (typeof TODAY_LINKS_AVAILABLE_TIMES)[number];

export interface SubscriptionRecord {
  chatId: number;
  todayLinks: boolean;
  todayLinksTime: string;
  todayLinksSentDate: string | null;
  newSeminar: NewSeminarFilter;
  newSeminarIncludePointExcluded: boolean;
  intermdQuiz: boolean;
  seminarChanges: boolean;
  seminarChangeCategories: Record<SeminarChangeCategoryKey, boolean>;
  seminarLive: boolean;
  surveyClosing20: boolean;
  surveyClosing10: boolean;
  doctorvilleSurvey: boolean;
  medigateSymposium: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface InlineKeyboardMarkup {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
}

interface SubscriptionRow {
  chat_id: number;
  today_links?: number;
  today_links_time?: string;
  today_links_sent_date?: string | null;
  new_seminar?: string;
  new_seminar_include_point_excluded?: number;
  intermd_quiz?: number;
  seminar_changes?: number;
  seminar_change_categories?: string | null;
  seminar_live?: number;
  survey_closing_20?: number;
  survey_closing_10?: number;
  doctorville_survey?: number;
  medigate_symposium?: number;
  created_at?: number;
  updated_at?: number;
}

export function getDefaultSeminarChangeCategories(): Record<SeminarChangeCategoryKey, boolean> {
  const result = {} as Record<SeminarChangeCategoryKey, boolean>;
  for (const cat of ALL_SEMINAR_CHANGE_CATEGORIES) {
    result[cat] = true;
  }
  return result;
}

export function parseSeminarChangeCategories(raw?: string | null): Record<SeminarChangeCategoryKey, boolean> {
  const defaults = getDefaultSeminarChangeCategories();
  if (!raw) {
    return defaults;
  }
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null) {
      for (const cat of ALL_SEMINAR_CHANGE_CATEGORIES) {
        if (typeof parsed[cat] === 'boolean') {
          defaults[cat] = parsed[cat];
        }
      }
      // 레거시 키 호환: private_to_public / public_to_private -> visibility
      if (typeof parsed.visibility !== 'boolean') {
        if (typeof parsed.private_to_public === 'boolean') {
          defaults.visibility = parsed.private_to_public;
        } else if (typeof parsed.public_to_private === 'boolean') {
          defaults.visibility = parsed.public_to_private;
        }
      }
      // 레거시 키 호환: advanced_survey_added / advanced_survey_removed -> advanced_survey
      if (typeof parsed.advanced_survey !== 'boolean') {
        if (typeof parsed.advanced_survey_added === 'boolean') {
          defaults.advanced_survey = parsed.advanced_survey_added;
        } else if (typeof parsed.advanced_survey_removed === 'boolean') {
          defaults.advanced_survey = parsed.advanced_survey_removed;
        }
      }
      // 레거시 키 호환: point_excluded_to_paid / point_paid_to_excluded -> point_eligibility
      if (typeof parsed.point_eligibility !== 'boolean') {
        if (typeof parsed.point_excluded_to_paid === 'boolean') {
          defaults.point_eligibility = parsed.point_excluded_to_paid;
        } else if (typeof parsed.point_paid_to_excluded === 'boolean') {
          defaults.point_eligibility = parsed.point_paid_to_excluded;
        }
      }
    }
  } catch (_e) {
    // JSON 파싱 실패 시 기본값 유지
  }
  return defaults;
}

const seoulDateString = (): string => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' });

export function parseCapacityNumbers(item: { currentCount?: string; totalCount?: string }): {
  current: number;
  total: number;
  remaining: number;
} {
  const total = parseInt(String(item.totalCount || '').replace(/[^0-9]/g, ''), 10);
  const current = parseInt(String(item.currentCount || '').replace(/[^0-9]/g, ''), 10);
  const safeTotal = Number.isNaN(total) ? 0 : total;
  const safeCurrent = Number.isNaN(current) ? 0 : current;
  const remaining = Math.max(0, safeTotal - safeCurrent);
  return { current: safeCurrent, total: safeTotal, remaining };
}

export function matchesNewSeminarFilter(
  filter: NewSeminarFilter,
  seminar: { currentCount?: string; totalCount?: string; isPointExcluded?: boolean; maxPeopleCnt?: number | string },
  includePointExcluded: boolean = false,
): boolean {
  if (filter === 'off') return false;
  if (isLowCapacitySeminar(seminar)) return false;
  if (seminar.isPointExcluded === true && !includePointExcluded) {
    return false;
  }
  if (filter === 'all') return true;

  const { total, remaining } = parseCapacityNumbers(seminar);
  if (total <= 0) return true; // 정원 정보 미표기 시 기본 전달

  if (filter === 'limit_5000') {
    return total <= 5000;
  }
  if (filter === 'limit_3000') {
    return total <= 3000;
  }
  if (filter === 'urgent_1000') {
    return remaining <= 1000;
  }
  return true;
}

export function getSubscription(chatId: number): SubscriptionRecord {
  const db = getDatabase();
  const row = db.prepare('SELECT * FROM subscriptions WHERE chat_id = ?').get(chatId) as SubscriptionRow | undefined;
  if (!row) {
    return {
      chatId,
      todayLinks: false,
      todayLinksTime: '09:00',
      todayLinksSentDate: null,
      newSeminar: 'off',
      newSeminarIncludePointExcluded: false,
      intermdQuiz: false,
      seminarChanges: false,
      seminarChangeCategories: getDefaultSeminarChangeCategories(),
      seminarLive: false,
      surveyClosing20: false,
      surveyClosing10: false,
      doctorvilleSurvey: false,
      medigateSymposium: false,
      createdAt: 0,
      updatedAt: 0,
    };
  }

  return {
    chatId: row.chat_id,
    todayLinks: row.today_links === 1,
    todayLinksTime: row.today_links_time || '09:00',
    todayLinksSentDate: row.today_links_sent_date || null,
    newSeminar: (row.new_seminar as NewSeminarFilter) || 'off',
    newSeminarIncludePointExcluded: row.new_seminar_include_point_excluded === 1,
    intermdQuiz: row.intermd_quiz === 1,
    seminarChanges: row.seminar_changes === 1,
    seminarChangeCategories: parseSeminarChangeCategories(row.seminar_change_categories),
    seminarLive: row.seminar_live === 1,
    surveyClosing20: row.survey_closing_20 === 1,
    surveyClosing10: row.survey_closing_10 === 1,
    doctorvilleSurvey: row.doctorville_survey === 1,
    medigateSymposium: row.medigate_symposium === 1,
    createdAt: row.created_at || 0,
    updatedAt: row.updated_at || 0,
  };
}

export function updateSubscription(
  chatId: number,
  updates: Partial<Omit<SubscriptionRecord, 'chatId' | 'createdAt' | 'updatedAt'>>,
): SubscriptionRecord {
  const db = getDatabase();
  const existing = getSubscription(chatId);
  const now = Date.now();

  const next: SubscriptionRecord = {
    ...existing,
    ...updates,
    updatedAt: now,
  };
  if (existing.createdAt === 0) {
    next.createdAt = now;
  }

  db.prepare(
    `
    INSERT INTO subscriptions (
      chat_id, today_links, today_links_time, today_links_sent_date,
      new_seminar, new_seminar_include_point_excluded, intermd_quiz, seminar_changes,
      seminar_change_categories, seminar_live,
      survey_closing_20, survey_closing_10, doctorville_survey, medigate_symposium,
      created_at, updated_at
    ) VALUES (
      @chatId, @todayLinks, @todayLinksTime, @todayLinksSentDate,
      @newSeminar, @newSeminarIncludePointExcluded, @intermdQuiz, @seminarChanges,
      @seminarChangeCategories, @seminarLive,
      @surveyClosing20, @surveyClosing10, @doctorvilleSurvey, @medigateSymposium,
      @createdAt, @updatedAt
    )
    ON CONFLICT(chat_id) DO UPDATE SET
      today_links = excluded.today_links,
      today_links_time = excluded.today_links_time,
      today_links_sent_date = excluded.today_links_sent_date,
      new_seminar = excluded.new_seminar,
      new_seminar_include_point_excluded = excluded.new_seminar_include_point_excluded,
      intermd_quiz = excluded.intermd_quiz,
      seminar_changes = excluded.seminar_changes,
      seminar_change_categories = excluded.seminar_change_categories,
      seminar_live = excluded.seminar_live,
      survey_closing_20 = excluded.survey_closing_20,
      survey_closing_10 = excluded.survey_closing_10,
      doctorville_survey = excluded.doctorville_survey,
      medigate_symposium = excluded.medigate_symposium,
      updated_at = excluded.updated_at
  `,
  ).run({
    chatId,
    todayLinks: next.todayLinks ? 1 : 0,
    todayLinksTime: next.todayLinksTime,
    todayLinksSentDate: next.todayLinksSentDate,
    newSeminar: next.newSeminar,
    newSeminarIncludePointExcluded: next.newSeminarIncludePointExcluded ? 1 : 0,
    intermdQuiz: next.intermdQuiz ? 1 : 0,
    seminarChanges: next.seminarChanges ? 1 : 0,
    seminarChangeCategories: JSON.stringify(next.seminarChangeCategories),
    seminarLive: next.seminarLive ? 1 : 0,
    surveyClosing20: next.surveyClosing20 ? 1 : 0,
    surveyClosing10: next.surveyClosing10 ? 1 : 0,
    doctorvilleSurvey: next.doctorvilleSurvey ? 1 : 0,
    medigateSymposium: next.medigateSymposium ? 1 : 0,
    createdAt: next.createdAt,
    updatedAt: next.updatedAt,
  });

  return next;
}

export function toggleTopic(
  chatId: number,
  topic:
    | 'today_links'
    | 'intermd_quiz'
    | 'new_seminar_point_excluded'
    | 'new_seminar_include_point_excluded'
    | 'seminar_changes'
    | 'seminar_live'
    | 'survey_closing_20'
    | 'survey_closing_10'
    | 'doctorville_survey'
    | 'medigate_symposium',
): SubscriptionRecord {
  const current = getSubscription(chatId);
  switch (topic) {
    case 'today_links':
      return updateSubscription(chatId, { todayLinks: !current.todayLinks });
    case 'intermd_quiz':
      return updateSubscription(chatId, { intermdQuiz: !current.intermdQuiz });
    case 'new_seminar_point_excluded':
    case 'new_seminar_include_point_excluded':
      return updateSubscription(chatId, { newSeminarIncludePointExcluded: !current.newSeminarIncludePointExcluded });
    case 'seminar_changes': {
      const willEnable = !current.seminarChanges;
      const cats = { ...current.seminarChangeCategories };
      const hasAny = ALL_SEMINAR_CHANGE_CATEGORIES.some((k) => cats[k]);
      if (willEnable && !hasAny) {
        for (const k of ALL_SEMINAR_CHANGE_CATEGORIES) {
          cats[k] = true;
        }
      }
      return updateSubscription(chatId, {
        seminarChanges: willEnable,
        seminarChangeCategories: cats,
      });
    }
    case 'seminar_live':
      return updateSubscription(chatId, { seminarLive: !current.seminarLive });
    case 'survey_closing_20':
      return updateSubscription(chatId, { surveyClosing20: !current.surveyClosing20 });
    case 'survey_closing_10':
      return updateSubscription(chatId, { surveyClosing10: !current.surveyClosing10 });
    case 'doctorville_survey':
      return updateSubscription(chatId, { doctorvilleSurvey: !current.doctorvilleSurvey });
    case 'medigate_symposium':
      return updateSubscription(chatId, { medigateSymposium: !current.medigateSymposium });
  }
}

export function toggleSeminarChangeCategory(chatId: number, category: SeminarChangeCategoryKey): SubscriptionRecord {
  const current = getSubscription(chatId);
  const currentCats = current.seminarChangeCategories || getDefaultSeminarChangeCategories();
  const nextVal = !currentCats[category];
  const nextCats = {
    ...currentCats,
    [category]: nextVal,
  };

  const hasAnyEnabled = ALL_SEMINAR_CHANGE_CATEGORIES.some((k) => nextCats[k]);

  return updateSubscription(chatId, {
    seminarChangeCategories: nextCats,
    seminarChanges: nextVal ? true : hasAnyEnabled ? current.seminarChanges : false,
  });
}

export function setSeminarChangeCategoriesAll(chatId: number, enable: boolean): SubscriptionRecord {
  const current = getSubscription(chatId);
  const nextCats = {} as Record<SeminarChangeCategoryKey, boolean>;
  for (const cat of ALL_SEMINAR_CHANGE_CATEGORIES) {
    nextCats[cat] = enable;
  }
  return updateSubscription(chatId, {
    seminarChangeCategories: nextCats,
    seminarChanges: enable ? true : current.seminarChanges,
  });
}

export function toggleNewSeminarIncludePointExcluded(chatId: number): SubscriptionRecord {
  const current = getSubscription(chatId);
  return updateSubscription(chatId, { newSeminarIncludePointExcluded: !current.newSeminarIncludePointExcluded });
}

export function setNewSeminarFilter(chatId: number, filter: NewSeminarFilter): SubscriptionRecord {
  return updateSubscription(chatId, { newSeminar: filter });
}

export function setTodayLinksTime(chatId: number, time: string): SubscriptionRecord {
  return updateSubscription(chatId, { todayLinksTime: time, todayLinks: true });
}

export function setAllTopics(chatId: number, enable: boolean): SubscriptionRecord {
  const cats = {} as Record<SeminarChangeCategoryKey, boolean>;
  for (const cat of ALL_SEMINAR_CHANGE_CATEGORIES) {
    cats[cat] = enable;
  }
  return updateSubscription(chatId, {
    todayLinks: enable,
    newSeminar: enable ? 'all' : 'off',
    intermdQuiz: enable,
    seminarChanges: enable,
    seminarChangeCategories: cats,
    seminarLive: enable,
    surveyClosing20: enable,
    surveyClosing10: enable,
    doctorvilleSurvey: enable,
    medigateSymposium: enable,
  });
}

export function removeSubscriberCompletely(chatId: number): void {
  const db = getDatabase();
  db.prepare('DELETE FROM subscriptions WHERE chat_id = ?').run(chatId);
}

export function getSubscribersForTopic(topic: SubscriptionTopic): number[] {
  const db = getDatabase();
  let query = '';
  switch (topic) {
    case 'today_links':
      query = 'SELECT chat_id FROM subscriptions WHERE today_links = 1';
      break;
    case 'new_seminar':
      query = "SELECT chat_id FROM subscriptions WHERE new_seminar != 'off'";
      break;
    case 'intermd_quiz':
      query = 'SELECT chat_id FROM subscriptions WHERE intermd_quiz = 1';
      break;
    case 'seminar_changes':
      query = 'SELECT chat_id FROM subscriptions WHERE seminar_changes = 1';
      break;
    case 'seminar_live':
      query = 'SELECT chat_id FROM subscriptions WHERE seminar_live = 1';
      break;
    case 'survey_closing_20':
      query = 'SELECT chat_id FROM subscriptions WHERE survey_closing_20 = 1';
      break;
    case 'survey_closing_10':
      query = 'SELECT chat_id FROM subscriptions WHERE survey_closing_10 = 1';
      break;
    case 'doctorville_survey':
      query = 'SELECT chat_id FROM subscriptions WHERE doctorville_survey = 1';
      break;
    case 'medigate_symposium':
      query = 'SELECT chat_id FROM subscriptions WHERE medigate_symposium = 1';
      break;
  }
  const rows = db.prepare(query).all() as Array<{ chat_id: number }>;
  return rows.map((r) => r.chat_id);
}

export function getTodayLinksSubscribersForTime(timeStr: string, dateStr: string = seoulDateString()): number[] {
  const db = getDatabase();
  const rows = db
    .prepare(
      `
    SELECT chat_id FROM subscriptions
    WHERE today_links = 1
      AND today_links_time = ?
      AND (today_links_sent_date IS NULL OR today_links_sent_date != ?)
  `,
    )
    .all(timeStr, dateStr) as Array<{ chat_id: number }>;
  return rows.map((r) => r.chat_id);
}

export function markTodayLinksSent(chatIds: number[], dateStr: string = seoulDateString()): void {
  if (chatIds.length === 0) return;
  const db = getDatabase();
  const now = Date.now();
  const stmt = db.prepare(`
    UPDATE subscriptions
    SET today_links_sent_date = ?, updated_at = ?
    WHERE chat_id = ?
  `);
  const tx = db.transaction(() => {
    for (const id of chatIds) {
      stmt.run(dateStr, now, id);
    }
  });
  tx();
}

/**
 * 특정 토픽을 구독 중인 사용자들에게 공지봇을 통해 메시지를 전송합니다.
 */
export async function sendToTopicSubscribers(
  topic: SubscriptionTopic,
  message: string,
  options?: Record<string, unknown>,
): Promise<{ successCount: number; failCount: number }> {
  const subscribers = getSubscribersForTopic(topic);
  if (subscribers.length === 0) {
    return { successCount: 0, failCount: 0 };
  }

  const bot = getBot('notice');
  if (!bot) {
    logger.warn(`[subscription_service] 공지봇(noticeBot)이 초기화되지 않아 [${topic}] 알림을 발송할 수 없습니다.`);
    return { successCount: 0, failCount: subscribers.length };
  }

  // 12/22 발송분까지는 종료 예고 공지를 개별 알림에도 함께 붙인다. (이미 들어 있으면 중복 부착 안 함)
  const parseMode = getParseMode(options);
  const messageWithNotice = appendSunsetNoticeToIndividualMessage(message, { parseMode });

  let successCount = 0;
  let failCount = 0;
  const invalidChatIds: number[] = [];

  for (let idx = 0; idx < subscribers.length; idx++) {
    const chatId = subscribers[idx];
    try {
      const chunks = splitTelegramMessage(messageWithNotice, { maxLength: TELEGRAM_SAFE_MESSAGE_LENGTH, parseMode });
      for (let i = 0; i < chunks.length; i++) {
        await bot.telegram.sendMessage(chatId, chunks[i], options);
        if (i < chunks.length - 1) {
          await sleep(100);
        }
      }
      successCount++;
    } catch (error) {
      failCount++;
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`[subscription_service] [${topic}] chatId(${chatId}) 발송 실패:`, errorMessage);

      const lower = errorMessage.toLowerCase();
      if (
        lower.includes('forbidden') ||
        lower.includes('blocked') ||
        lower.includes('chat not found') ||
        lower.includes('deactivated')
      ) {
        invalidChatIds.push(chatId);
      }
    }
    // 구독자 간 레이트리밋 방지 딜레이 (마지막 구독자 제외)
    if (idx < subscribers.length - 1) {
      await sleep(50);
    }
  }

  if (invalidChatIds.length > 0) {
    for (const invalidId of invalidChatIds) {
      removeSubscriberCompletely(invalidId);
    }
    logger.info(
      `[subscription_service] 유효하지 않은 구독자 ${invalidChatIds.length}명 자동 구독 해제 완료:`,
      invalidChatIds,
    );
  }

  return { successCount, failCount };
}

/**
 * 세미나 정보 변경 알림을 구독자들에게 발송합니다.
 * 구독자별로 활성화된 카테고리에 맞는 변경 사항만 필터링하여 맞춤 메시지를 전송합니다.
 */
export async function sendSeminarChangesToSubscribers(
  message: string,
  options?: {
    infoChanges?: SeminarInfoChange[];
    pointChanges?: SeminarPointChange[];
    parse_mode?: string;
    link_preview_options?: Record<string, unknown>;
  },
): Promise<{ successCount: number; failCount: number }> {
  const db = getDatabase();
  const rows = db.prepare('SELECT * FROM subscriptions WHERE seminar_changes = 1').all() as SubscriptionRow[];

  if (rows.length === 0) {
    return { successCount: 0, failCount: 0 };
  }

  const bot = getBot('notice');
  if (!bot) {
    logger.warn('[subscription_service] 공지봇(noticeBot)이 초기화되지 않아 세미나 변경 알림을 발송할 수 없습니다.');
    return { successCount: 0, failCount: rows.length };
  }

  const defaultSendOptions: Record<string, unknown> = {
    parse_mode: options?.parse_mode || 'HTML',
    link_preview_options: options?.link_preview_options || { is_disabled: true },
  };

  const hasStructuredChanges = options && (Array.isArray(options.infoChanges) || Array.isArray(options.pointChanges));
  const defaultParseMode = getParseMode(defaultSendOptions);

  let successCount = 0;
  let failCount = 0;
  const invalidChatIds: number[] = [];

  for (let idx = 0; idx < rows.length; idx++) {
    const row = rows[idx];
    const chatId = row.chat_id;

    let targetMessage = message;

    if (hasStructuredChanges) {
      const userCategories = parseSeminarChangeCategories(row.seminar_change_categories);

      const rawInfoChanges = options?.infoChanges || [];
      const rawPointChanges = options?.pointChanges || [];

      // 1. infoChanges 필터링 (구독자가 활성화한 카테고리에 속한 변경사항만 포함)
      const filteredInfoChanges: SeminarInfoChange[] = [];
      for (const info of rawInfoChanges) {
        const matchedFieldChanges = info.changes.filter((ch) => {
          const cat = categorizeSeminarFieldChange(ch);
          const catKey = mapToSeminarChangeCategoryKey(cat);
          return userCategories[catKey] === true;
        });

        if (matchedFieldChanges.length > 0) {
          filteredInfoChanges.push({
            ...info,
            changes: matchedFieldChanges,
          });
        }
      }

      // 2. pointChanges 필터링 (point_paid 카테고리가 켜져 있을 때만 포함)
      const filteredPointChanges: SeminarPointChange[] = userCategories['point_paid'] === true ? rawPointChanges : [];

      if (filteredInfoChanges.length === 0 && filteredPointChanges.length === 0) {
        // 이 구독자가 수신하도록 설정한 카테고리의 변경 사항이 없으므로 스킵
        continue;
      }

      const formatted = formatSeminarChangeNotification(filteredInfoChanges, filteredPointChanges);
      if (!formatted) {
        continue;
      }
      targetMessage = formatted;
    }

    try {
      // 12/22 발송분까지 종료 예고 공지를 개별 알림 맨 아래에 함께 붙인다.
      const finalMessage = appendSunsetNoticeToIndividualMessage(targetMessage, { parseMode: defaultParseMode });
      const chunks = splitTelegramMessage(finalMessage, {
        maxLength: TELEGRAM_SAFE_MESSAGE_LENGTH,
        parseMode: defaultParseMode,
      });
      for (let i = 0; i < chunks.length; i++) {
        await bot.telegram.sendMessage(chatId, chunks[i], defaultSendOptions);
        if (i < chunks.length - 1) {
          await sleep(100);
        }
      }
      successCount++;
    } catch (error) {
      failCount++;
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`[subscription_service] [seminar_changes] chatId(${chatId}) 발송 실패:`, errorMessage);

      const lower = errorMessage.toLowerCase();
      if (
        lower.includes('forbidden') ||
        lower.includes('blocked') ||
        lower.includes('chat not found') ||
        lower.includes('deactivated')
      ) {
        invalidChatIds.push(chatId);
      }
    }

    if (idx < rows.length - 1) {
      await sleep(50);
    }
  }

  if (invalidChatIds.length > 0) {
    for (const invalidId of invalidChatIds) {
      removeSubscriberCompletely(invalidId);
    }
    logger.info(
      `[subscription_service] 유효하지 않은 구독자 ${invalidChatIds.length}명 자동 구독 해제 완료:`,
      invalidChatIds,
    );
  }

  return { successCount, failCount };
}

export function buildSingleNewSeminarMessage(item: SeminarListItem): {
  text: string;
  options: Record<string, unknown>;
} {
  const seminarTitle = formatSeminarDisplayName(item, {
    includeDate: true,
    includeTime: true,
    includeCapacity: true,
    maxLen: false,
  });
  const targetUrl = item.url || (item.seminarId ? `https://m.doctorville.co.kr/cme/seminar/${item.seminarId}` : '');

  const text = `🆕 <b>[신규 세미나 등록]</b>\n\n${seminarTitle}\n${targetUrl}`;

  return {
    text,
    options: {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    },
  };
}

/**
 * 신규 세미나 등록 시 각 구독자의 조건(all, limit_5000, limit_3000, urgent_1000)에 맞춰 개인별 맞춤 알림을 개별 세미나 단위로 발송합니다.
 */
export async function sendNewSeminarToSubscribers(
  seminars: SeminarListItem[],
  newlyAddedIds?: string[] | Set<string>,
  buildSingleMessageFn?: (seminar: SeminarListItem) => { text: string; options?: Record<string, unknown> },
): Promise<{ successCount: number; failCount: number }> {
  const db = getDatabase();
  const rows = db.prepare("SELECT * FROM subscriptions WHERE new_seminar != 'off'").all() as SubscriptionRow[];

  if (rows.length === 0) {
    return { successCount: 0, failCount: 0 };
  }

  const bot = getBot('notice');
  if (!bot) {
    logger.warn('[subscription_service] 공지봇(noticeBot)이 초기화되지 않아 신규 세미나 알림을 발송할 수 없습니다.');
    return { successCount: 0, failCount: rows.length };
  }

  const newIdSet =
    newlyAddedIds instanceof Set
      ? newlyAddedIds
      : new Set(newlyAddedIds ? newlyAddedIds.map((id) => String(id).trim()) : []);

  const targetSeminars =
    newIdSet.size > 0 ? seminars.filter((s) => newIdSet.has(s.seminarId || '') || newIdSet.has(s.url || '')) : seminars;

  let successCount = 0;
  let failCount = 0;
  const invalidChatIds: number[] = [];

  for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
    const row = rows[rowIdx];
    const chatId = row.chat_id;
    const filter = (row.new_seminar as NewSeminarFilter) || 'all';
    const includePointExcluded = row.new_seminar_include_point_excluded === 1;

    const matchedSeminars = targetSeminars.filter((s) => matchesNewSeminarFilter(filter, s, includePointExcluded));
    if (matchedSeminars.length === 0) {
      continue;
    }

    // 한 구독자에게 여러 세미나가 알려지면 종료 예고 공지는 첫 메시지에만 붙인다.
    let sunsetNoticeAttached = false;

    try {
      for (const seminar of matchedSeminars) {
        const messageContent = buildSingleMessageFn
          ? buildSingleMessageFn(seminar)
          : buildSingleNewSeminarMessage(seminar);

        const messageText = sunsetNoticeAttached
          ? messageContent.text
          : appendSunsetNoticeToIndividualMessage(messageContent.text, {
              parseMode: getParseMode(messageContent.options),
            });
        if (messageText !== messageContent.text) {
          sunsetNoticeAttached = true;
        }

        const chunks = splitTelegramMessage(messageText, {
          maxLength: TELEGRAM_SAFE_MESSAGE_LENGTH,
          parseMode: getParseMode(messageContent.options),
        });
        for (let i = 0; i < chunks.length; i++) {
          await bot.telegram.sendMessage(chatId, chunks[i], messageContent.options);
          if (i < chunks.length - 1) {
            await sleep(100);
          }
        }
        await sleep(100);
      }
      successCount++;
    } catch (error) {
      failCount++;
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`[subscription_service] [new_seminar] chatId(${chatId}) 발송 실패:`, errorMessage);

      const lower = errorMessage.toLowerCase();
      if (
        lower.includes('forbidden') ||
        lower.includes('blocked') ||
        lower.includes('chat not found') ||
        lower.includes('deactivated')
      ) {
        invalidChatIds.push(chatId);
      }
    }
    // 구독자 간 레이트리밋 방지 딜레이 (마지막 구독자 제외)
    if (rowIdx < rows.length - 1) {
      await sleep(50);
    }
  }

  if (invalidChatIds.length > 0) {
    for (const invalidId of invalidChatIds) {
      removeSubscriberCompletely(invalidId);
    }
    logger.info(
      `[subscription_service] 유효하지 않은 구독자 ${invalidChatIds.length}명 자동 구독 해제 완료:`,
      invalidChatIds,
    );
  }

  return { successCount, failCount };
}

/**
 * 마감 임박(신청 가능 1,000명 이하)으로 새롭게 진입한 세미나 목록을 urgent_1000 (및 all) 구독자들에게 발송합니다.
 */
export async function sendUrgentSeminarsToSubscribers(
  urgentSeminars: SeminarListItem[],
): Promise<{ successCount: number; failCount: number }> {
  const visibleUrgent = urgentSeminars.filter((s) => !isLowCapacitySeminar(s));
  if (visibleUrgent.length === 0) return { successCount: 0, failCount: 0 };

  const db = getDatabase();
  const rows = db.prepare("SELECT chat_id FROM subscriptions WHERE new_seminar = 'urgent_1000'").all() as Array<{
    chat_id: number;
  }>;

  if (rows.length === 0) {
    return { successCount: 0, failCount: 0 };
  }

  const bot = getBot('notice');
  if (!bot) {
    logger.warn('[subscription_service] 공지봇(noticeBot)이 초기화되지 않아 마감 임박 알림을 발송할 수 없습니다.');
    return { successCount: 0, failCount: rows.length };
  }

  const formattedItems: string[] = [];
  for (let i = 0; i < visibleUrgent.length; i++) {
    const s = visibleUrgent[i];
    const { current, total, remaining } = parseCapacityNumbers(s);
    const dateStr = s.date || s.time ? `[${s.date || ''}${s.date && s.time ? ' ' : ''}${s.time || ''}] ` : '';
    const capInfo = total > 0 ? ` (${current}/${total}) ⚡ 잔여 ${remaining}명` : '';
    formattedItems.push(`${i + 1}. ${escapeHtml(dateStr)}<b>${escapeHtml(s.name)}</b>${escapeHtml(capInfo)}\n${s.url}`);
  }

  const messageText = [
    '⚡ <b>[세미나 마감 임박 알림 (잔여 1,000명 이하)]</b>',
    '',
    '신청 가능 잔여 인원이 1,000명 이하로 남은 세미나입니다. 서둘러 신청하세요!',
    '',
    formattedItems.join('\n\n'),
  ].join('\n');

  let successCount = 0;
  let failCount = 0;
  const invalidChatIds: number[] = [];

  // 12/22 발송분까지 종료 예고 공지를 마감 임박 알림 맨 아래에 붙인다.
  const messageTextWithNotice = appendSunsetNoticeToIndividualMessage(messageText, { parseMode: 'HTML' });

  for (let idx = 0; idx < rows.length; idx++) {
    const chatId = rows[idx].chat_id;
    try {
      const chunks = splitTelegramMessage(messageTextWithNotice, {
        maxLength: TELEGRAM_SAFE_MESSAGE_LENGTH,
        parseMode: 'HTML',
      });
      for (let i = 0; i < chunks.length; i++) {
        await bot.telegram.sendMessage(chatId, chunks[i], {
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
        });
        if (i < chunks.length - 1) {
          await sleep(100);
        }
      }
      successCount++;
    } catch (error) {
      failCount++;
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`[subscription_service] [urgent_seminar] chatId(${chatId}) 발송 실패:`, errorMessage);

      const lower = errorMessage.toLowerCase();
      if (
        lower.includes('forbidden') ||
        lower.includes('blocked') ||
        lower.includes('chat not found') ||
        lower.includes('deactivated')
      ) {
        invalidChatIds.push(chatId);
      }
    }
    // 구독자 간 레이트리밋 방지 딜레이 (마지막 구독자 제외)
    if (idx < rows.length - 1) {
      await sleep(50);
    }
  }

  if (invalidChatIds.length > 0) {
    for (const invalidId of invalidChatIds) {
      removeSubscriberCompletely(invalidId);
    }
  }

  return { successCount, failCount };
}

/**
 * 특정 시간(HH:mm)에 오늘의 링크 알림을 수신하기로 한 구독자들에게 맞춤 발송합니다.
 */
export async function sendHourlyTodayLinksToSubscribers(
  targetTime?: string,
  targetDate: string = seoulDateString(),
): Promise<{ successCount: number; failCount: number }> {
  let timeStr = targetTime;
  if (!timeStr) {
    const nowKST = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Seoul' }));
    const h = String(nowKST.getHours()).padStart(2, '0');
    const m = String(nowKST.getMinutes()).padStart(2, '0');
    timeStr = `${h}:${m}`;
  }

  const subscribers = getTodayLinksSubscribersForTime(timeStr, targetDate);
  if (subscribers.length === 0) {
    return { successCount: 0, failCount: 0 };
  }

  const bot = getBot('notice');
  if (!bot) {
    logger.warn(
      '[subscription_service] 공지봇(noticeBot)이 초기화되지 않아 오늘의 링크 맞춤 알림을 발송할 수 없습니다.',
    );
    return { successCount: 0, failCount: subscribers.length };
  }

  let messageText = '';
  let messageOptions: Record<string, unknown> = {};

  try {
    const { getTodayLinksCache } = await import('../tasks/today_links');
    const cache = getTodayLinksCache();
    if (cache && cache.message) {
      messageText = cache.message;
      messageOptions = cache.options ?? {};
    } else {
      const todayLinksModule = await import('../tasks/today_links');
      const res = await todayLinksModule.run({});
      if (res && res.message) {
        messageText = res.message;
        messageOptions = res.options ?? {};
      }
    }
  } catch (err) {
    logger.error('[subscription_service] 오늘의 링크 데이터 생성 실패:', err);
    return { successCount: 0, failCount: subscribers.length };
  }

  if (!messageText) {
    logger.warn('[subscription_service] 발송할 오늘의 링크 메시지가 없습니다.');
    return { successCount: 0, failCount: subscribers.length };
  }

  // 캐시/생성된 오늘의 링크 메시지에 이미 공지가 들어 있으면 중복 부착하지 않는다.
  messageText = appendSunsetNoticeToIndividualMessage(messageText, { parseMode: getParseMode(messageOptions) });

  let successCount = 0;
  let failCount = 0;
  const sentChatIds: number[] = [];
  const invalidChatIds: number[] = [];

  for (let idx = 0; idx < subscribers.length; idx++) {
    const chatId = subscribers[idx];
    try {
      const chunks = splitTelegramMessage(messageText, {
        maxLength: TELEGRAM_SAFE_MESSAGE_LENGTH,
        parseMode: getParseMode(messageOptions),
      });
      for (let i = 0; i < chunks.length; i++) {
        await bot.telegram.sendMessage(chatId, chunks[i], messageOptions);
        if (i < chunks.length - 1) {
          await sleep(100);
        }
      }
      sentChatIds.push(chatId);
      successCount++;
    } catch (error) {
      failCount++;
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`[subscription_service] [today_links] chatId(${chatId}) 발송 실패:`, errorMessage);

      const lower = errorMessage.toLowerCase();
      if (
        lower.includes('forbidden') ||
        lower.includes('blocked') ||
        lower.includes('chat not found') ||
        lower.includes('deactivated')
      ) {
        invalidChatIds.push(chatId);
      }
    }
    // 구독자 간 레이트리밋 방지 딜레이 (마지막 구독자 제외)
    if (idx < subscribers.length - 1) {
      await sleep(50);
    }
  }

  if (sentChatIds.length > 0) {
    markTodayLinksSent(sentChatIds, targetDate);
  }

  if (invalidChatIds.length > 0) {
    for (const invalidId of invalidChatIds) {
      removeSubscriberCompletely(invalidId);
    }
    logger.info(
      `[subscription_service] 유효하지 않은 구독자 ${invalidChatIds.length}명 자동 구독 해제 완료:`,
      invalidChatIds,
    );
  }

  return { successCount, failCount };
}

// --- UI Rendering Helpers ---

export interface SubscriptionStats {
  totalUsers: number;
  todayLinks: number;
  todayLinksByTime: Record<string, number>;
  newSeminar: number;
  newSeminarByFilter: Record<NewSeminarFilter, number>;
  newSeminarIncludePointExcluded: number;
  intermdQuiz: number;
  seminarChanges: number;
  seminarLive: number;
  surveyClosing20: number;
  surveyClosing10: number;
  doctorvilleSurvey: number;
  medigateSymposium: number;
}

export function getSubscriptionStats(): SubscriptionStats {
  const db = getDatabase();
  const baseRow = db
    .prepare(
      `
    SELECT
      COUNT(*) as totalUsers,
      SUM(CASE WHEN today_links = 1 THEN 1 ELSE 0 END) as todayLinks,
      SUM(CASE WHEN new_seminar != 'off' THEN 1 ELSE 0 END) as newSeminar,
      SUM(CASE WHEN new_seminar = 'all' THEN 1 ELSE 0 END) as newSeminarAll,
      SUM(CASE WHEN new_seminar = 'limit_5000' THEN 1 ELSE 0 END) as newSeminarLimit5000,
      SUM(CASE WHEN new_seminar = 'limit_3000' THEN 1 ELSE 0 END) as newSeminarLimit3000,
      SUM(CASE WHEN new_seminar = 'urgent_1000' THEN 1 ELSE 0 END) as newSeminarUrgent1000,
      SUM(CASE WHEN new_seminar = 'off' THEN 1 ELSE 0 END) as newSeminarOff,
      SUM(CASE WHEN new_seminar_include_point_excluded = 1 THEN 1 ELSE 0 END) as newSeminarIncludePointExcluded,
      SUM(CASE WHEN intermd_quiz = 1 THEN 1 ELSE 0 END) as intermdQuiz,
      SUM(CASE WHEN seminar_changes = 1 THEN 1 ELSE 0 END) as seminarChanges,
      SUM(CASE WHEN seminar_live = 1 THEN 1 ELSE 0 END) as seminarLive,
      SUM(CASE WHEN survey_closing_20 = 1 THEN 1 ELSE 0 END) as surveyClosing20,
      SUM(CASE WHEN survey_closing_10 = 1 THEN 1 ELSE 0 END) as surveyClosing10,
      SUM(CASE WHEN doctorville_survey = 1 THEN 1 ELSE 0 END) as doctorvilleSurvey,
      SUM(CASE WHEN medigate_symposium = 1 THEN 1 ELSE 0 END) as medigateSymposium
    FROM subscriptions
  `,
    )
    .get() as Record<string, number> | undefined;

  const timeRows = db
    .prepare(
      `
    SELECT today_links_time, COUNT(*) as count
    FROM subscriptions
    WHERE today_links = 1
    GROUP BY today_links_time
  `,
    )
    .all() as Array<{ today_links_time: string; count: number }>;

  const todayLinksByTime: Record<string, number> = {};
  for (const row of timeRows) {
    if (row.today_links_time) {
      todayLinksByTime[row.today_links_time] = row.count;
    }
  }

  const safeNum = (n?: number | null) => (typeof n === 'number' && !Number.isNaN(n) ? n : 0);

  return {
    totalUsers: safeNum(baseRow?.totalUsers),
    todayLinks: safeNum(baseRow?.todayLinks),
    todayLinksByTime,
    newSeminar: safeNum(baseRow?.newSeminar),
    newSeminarByFilter: {
      all: safeNum(baseRow?.newSeminarAll),
      limit_5000: safeNum(baseRow?.newSeminarLimit5000),
      limit_3000: safeNum(baseRow?.newSeminarLimit3000),
      urgent_1000: safeNum(baseRow?.newSeminarUrgent1000),
      off: safeNum(baseRow?.newSeminarOff),
    },
    newSeminarIncludePointExcluded: safeNum(baseRow?.newSeminarIncludePointExcluded),
    intermdQuiz: safeNum(baseRow?.intermdQuiz),
    seminarChanges: safeNum(baseRow?.seminarChanges),
    seminarLive: safeNum(baseRow?.seminarLive),
    surveyClosing20: safeNum(baseRow?.surveyClosing20),
    surveyClosing10: safeNum(baseRow?.surveyClosing10),
    doctorvilleSurvey: safeNum(baseRow?.doctorvilleSurvey),
    medigateSymposium: safeNum(baseRow?.medigateSymposium),
  };
}

export function getNewSeminarFilterLabel(filter: NewSeminarFilter): string {
  switch (filter) {
    case 'all':
      return '📢 전체 알림';
    case 'limit_5000':
      return '👥 정원 5,000명 이하';
    case 'limit_3000':
      return '👥 정원 3,000명 이하';
    case 'urgent_1000':
      return '⚡ 마감 임박 (잔여 1,000명 이하)';
    case 'off':
      return '🔴 알림 끔 (OFF)';
  }
}

export function buildMainMenu(chatId: number): { text: string; replyMarkup: InlineKeyboardMarkup } {
  const sub = getSubscription(chatId);
  const stats = getSubscriptionStats();

  const newSeminarStatusText =
    sub.newSeminar === 'off'
      ? '🔴 OFF'
      : `🟢 ${getNewSeminarFilterLabel(sub.newSeminar)}${sub.newSeminarIncludePointExcluded ? ' (포인트 미지급 포함)' : ' (포인트 미지급 제외)'}`;

  const surveySummary =
    sub.surveyClosing20 || sub.surveyClosing10
      ? `${sub.surveyClosing20 ? '20분전🟢' : ''}${sub.surveyClosing20 && sub.surveyClosing10 ? ' ' : ''}${sub.surveyClosing10 ? '10분전🟢' : ''}`
      : 'OFF 🔴';

  const cats = sub.seminarChangeCategories || getDefaultSeminarChangeCategories();
  const enabledCatCount = ALL_SEMINAR_CHANGE_CATEGORIES.filter((k) => cats[k]).length;
  const seminarChangesSummary = !sub.seminarChanges
    ? '🔴 OFF'
    : enabledCatCount === ALL_SEMINAR_CHANGE_CATEGORIES.length
      ? '🟢 ON (전체 카테고리)'
      : enabledCatCount === 0
        ? '🔴 OFF (모든 카테고리 꺼짐)'
        : `🟢 ON (${enabledCatCount}/${ALL_SEMINAR_CHANGE_CATEGORIES.length}개 선택)`;

  const text = [
    '🔔 <b>공지봇 맞춤 알림 구독 설정</b>',
    '',
    '현재 설정된 맞춤 알림 구독 현황입니다.',
    '버튼을 눌러 각 항목의 <b>ON/OFF</b> 및 <b>세부 조건</b>을 설정하세요.',
    '',
    '💡 <i>일부 알림(세미나 라이브/퀴즈/링크 등)은 전체 공지채널과 중복될 수 있습니다. 중복 알림이 불편하신 경우 <b>공지채널을 음소거</b>하거나 <b>채널 나가기</b> 후 공지봇 알림만 받아보시는 것을 권장합니다.</i>',
    '',
    '📋 <b>[닥터빌 알림 구독 현황]</b> <i>(👥 항목별 현재 구독자 수)</i>',
    `• 🔗 <b>오늘의 링크</b>: ${sub.todayLinks ? `🟢 ON (수신 시간: ${sub.todayLinksTime})` : '🔴 OFF'} <i>(👥 ${stats.todayLinks}명)</i>`,
    `• 🆕 <b>신규 세미나</b>: ${newSeminarStatusText} <i>(👥 ${stats.newSeminar}명)</i>`,
    `• 🔄 <b>세미나 정보 변경</b>: ${seminarChangesSummary} <i>(👥 ${stats.seminarChanges}명)</i>`,
    `• 🔴 <b>세미나 라이브/퀴즈</b>: ${sub.seminarLive ? '🟢 ON' : '🔴 OFF'} (마감알림: ${surveySummary}) <i>(👥 라이브 ${stats.seminarLive}명 / 20분 ${stats.surveyClosing20}명 / 10분 ${stats.surveyClosing10}명)</i>`,
    `• 📋 <b>닥터빌 설문 (시장조사 등)</b>: ${sub.doctorvilleSurvey ? '🟢 ON' : '🔴 OFF'} <i>(👥 ${stats.doctorvilleSurvey}명)</i>`,
    '',
    '🌐 <b>[닥터빌 외 서비스 알림 구독 현황]</b>',
    `• ❓ <b>인터엠디 퀴즈</b>: ${sub.intermdQuiz ? '🟢 ON' : '🔴 OFF'} <i>(👥 ${stats.intermdQuiz}명)</i>`,
    `• 🩺 <b>메디게이트 심포지움</b>: ${sub.medigateSymposium ? '🟢 ON' : '🔴 OFF'} <i>(👥 ${stats.medigateSymposium}명)</i>`,
  ].join('\n');

  const inlineKeyboard = [
    [
      {
        text: `🔗 오늘의 링크 (👥 ${stats.todayLinks}명): ${sub.todayLinks ? `ON 🟢 (${sub.todayLinksTime})` : 'OFF 🔴'} ⚙️`,
        callback_data: 'sub:menu:today_links',
      },
    ],
    [
      {
        text: `🆕 신규 세미나 (👥 ${stats.newSeminar}명): ${sub.newSeminar === 'off' ? 'OFF 🔴' : getNewSeminarFilterLabel(sub.newSeminar)} ⚙️`,
        callback_data: 'sub:menu:new_seminar',
      },
    ],
    [
      {
        text: `🔄 세미나 정보 변경 (👥 ${stats.seminarChanges}명): ${sub.seminarChanges ? 'ON 🟢' : 'OFF 🔴'} ⚙️`,
        callback_data: 'sub:menu:seminar_changes',
      },
    ],
    [
      {
        text: `🔴 세미나 라이브/퀴즈 및 설문 마감: ${sub.seminarLive ? 'ON 🟢' : 'OFF 🔴'} (${surveySummary}) ⚙️`,
        callback_data: 'sub:menu:seminar_live',
      },
    ],
    [
      {
        text: `📋 닥터빌 설문 (👥 ${stats.doctorvilleSurvey}명): ${sub.doctorvilleSurvey ? 'ON 🟢' : 'OFF 🔴'}`,
        callback_data: 'sub:toggle:doctorville_survey',
      },
    ],
    [
      {
        text: `🌐 닥터빌 외 서비스 알림 설정 ⚙️`,
        callback_data: 'sub:menu:external_services',
      },
    ],
    [
      { text: '🔄 전체 켜기', callback_data: 'sub:all_on' },
      { text: '⏹ 전체 끄기', callback_data: 'sub:all_off' },
    ],
    [{ text: '❌ 닫기', callback_data: 'sub:close' }],
  ];

  return {
    text,
    replyMarkup: {
      inline_keyboard: inlineKeyboard,
    },
  };
}

export function buildSeminarChangesMenu(chatId: number): { text: string; replyMarkup: InlineKeyboardMarkup } {
  const sub = getSubscription(chatId);
  const categories = sub.seminarChangeCategories || getDefaultSeminarChangeCategories();
  const enabledCount = ALL_SEMINAR_CHANGE_CATEGORIES.filter((k) => categories[k]).length;

  const text = [
    '🔄 <b>세미나 정보 변경 알림 카테고리 설정</b>',
    '',
    '세미나의 시간, 정원, 비공개 여부, 포인트 지급 등의 변경 사항이 감지되었을 때 수신할 카테고리를 선택하세요.',
    '',
    `• 전체 수신 상태: <b>${sub.seminarChanges ? '🟢 ON' : '🔴 OFF'}</b>`,
    `• 선택된 카테고리: <b>${enabledCount}/${ALL_SEMINAR_CHANGE_CATEGORIES.length}개 활성화</b>`,
    '',
    '💡 <i>버튼을 눌러 각 카테고리별로 알림을 켜거나(ON) 끌(OFF) 수 있습니다.</i>',
    '💡 <i>증원/감원, 공개/비공개 전환, 심화설문 추가/해제, 포인트 주는/안주는 세미나로 변경은 각각 하나의 카테고리로 함께 관리됩니다.</i>',
  ].join('\n');

  const keyboardRows: Array<Array<{ text: string; callback_data: string }>> = [];

  // 마스터 스위치 토글
  keyboardRows.push([
    {
      text: `🔄 세미나 변경 알림: ${sub.seminarChanges ? 'ON 🟢 (알림 끄기)' : 'OFF 🔴 (알림 켜기)'}`,
      callback_data: 'sub:toggle:seminar_changes',
    },
  ]);

  // 전체 켜기 / 전체 끄기
  keyboardRows.push([
    { text: '✅ 전체 카테고리 켜기', callback_data: 'sub:set_cat_all:1' },
    { text: '⬜ 전체 카테고리 끄기', callback_data: 'sub:set_cat_all:0' },
  ]);

  // 각 카테고리별 토글 버튼
  for (const cat of ALL_SEMINAR_CHANGE_CATEGORIES) {
    const isEnabled = Boolean(categories[cat]);
    const label = SEMINAR_CHANGE_CATEGORY_LABELS[cat];
    keyboardRows.push([
      {
        text: `${label}: ${isEnabled ? 'ON 🟢' : 'OFF 🔴'}`,
        callback_data: `sub:toggle_cat:${cat}`,
      },
    ]);
  }

  keyboardRows.push([{ text: '◀ 메인 설정으로 돌아가기', callback_data: 'sub:menu:main' }]);

  return {
    text,
    replyMarkup: {
      inline_keyboard: keyboardRows,
    },
  };
}

export interface DoctorVilleSurveyNoticeItem {
  surveyId?: string;
  surveyType?: number;
  itemId?: string;
  category?: string;
  title: string;
  date?: string;
  pointText?: string;
  point?: number;
  surveyUrl?: string;
  url?: string;
}

export function buildSingleDoctorVilleSurveyMessage(item: DoctorVilleSurveyNoticeItem): {
  text: string;
  options: Record<string, unknown>;
} {
  const categoryTag = item.category ? `[${escapeHtml(item.category)}] ` : '';
  const pointInfo = item.pointText || (item.point ? `${item.point.toLocaleString()}P` : '');
  const pointLine = pointInfo ? `💰 <b>포인트</b>: ${escapeHtml(pointInfo)}\n` : '';
  const dateLine = item.date ? `📅 <b>기간</b>: ${escapeHtml(item.date)}\n` : '';
  const linkUrl =
    item.url ||
    (item.itemId
      ? `https://m.doctorville.co.kr/cme/seminar/${item.itemId}`
      : 'https://www.doctorville.co.kr/survey/main');

  const text = [
    `📋 <b>[닥터빌 참여 가능 설문 발견]</b>`,
    '',
    `<b>${categoryTag}${escapeHtml(item.title)}</b>`,
    dateLine + pointLine,
    `🔗 <b>참여 링크</b>: ${linkUrl}`,
  ]
    .filter(Boolean)
    .join('\n');

  return {
    text,
    options: {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    },
  };
}

/**
 * 닥터빌 신규 참여 가능 설문이 발견되었을 때 doctorville_survey 구독자들에게 알림을 발송합니다.
 */
export async function sendDoctorVilleSurveysToSubscribers(
  surveys: DoctorVilleSurveyNoticeItem[],
): Promise<{ successCount: number; failCount: number }> {
  if (surveys.length === 0) {
    return { successCount: 0, failCount: 0 };
  }

  const subscribers = getSubscribersForTopic('doctorville_survey');
  if (subscribers.length === 0) {
    return { successCount: 0, failCount: 0 };
  }

  const bot = getBot('notice');
  if (!bot) {
    logger.warn('[subscription_service] 공지봇(noticeBot)이 초기화되지 않아 닥터빌 설문 알림을 발송할 수 없습니다.');
    return { successCount: 0, failCount: subscribers.length };
  }

  let successCount = 0;
  let failCount = 0;
  const invalidChatIds: number[] = [];

  for (let idx = 0; idx < subscribers.length; idx++) {
    const chatId = subscribers[idx];
    // 한 구독자에게 여러 설문이 알려지면 종료 예고 공지는 첫 메시지에만 붙인다.
    let sunsetNoticeAttached = false;

    try {
      for (const survey of surveys) {
        const messageContent = buildSingleDoctorVilleSurveyMessage(survey);
        const surveyText = sunsetNoticeAttached
          ? messageContent.text
          : appendSunsetNoticeToIndividualMessage(messageContent.text, {
              parseMode: getParseMode(messageContent.options),
            });
        if (surveyText !== messageContent.text) {
          sunsetNoticeAttached = true;
        }
        const chunks = splitTelegramMessage(surveyText, {
          maxLength: TELEGRAM_SAFE_MESSAGE_LENGTH,
          parseMode: getParseMode(messageContent.options),
        });
        for (let i = 0; i < chunks.length; i++) {
          await bot.telegram.sendMessage(chatId, chunks[i], messageContent.options);
          if (i < chunks.length - 1) {
            await sleep(100);
          }
        }
        await sleep(100);
      }
      successCount++;
    } catch (error) {
      failCount++;
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`[subscription_service] [doctorville_survey] chatId(${chatId}) 발송 실패:`, errorMessage);

      const lower = errorMessage.toLowerCase();
      if (
        lower.includes('forbidden') ||
        lower.includes('blocked') ||
        lower.includes('chat not found') ||
        lower.includes('deactivated')
      ) {
        invalidChatIds.push(chatId);
      }
    }
    if (idx < subscribers.length - 1) {
      await sleep(50);
    }
  }

  if (invalidChatIds.length > 0) {
    for (const invalidId of invalidChatIds) {
      removeSubscriberCompletely(invalidId);
    }
    logger.info(
      `[subscription_service] 유효하지 않은 구독자 ${invalidChatIds.length}명 자동 구독 해제 완료:`,
      invalidChatIds,
    );
  }

  return { successCount, failCount };
}

export function buildTodayLinksMenu(chatId: number): { text: string; replyMarkup: InlineKeyboardMarkup } {
  const sub = getSubscription(chatId);
  const stats = getSubscriptionStats();

  const text = [
    '🔗 <b>오늘의 링크 맞춤 알림 설정</b>',
    '',
    '매일 희망하시는 시간에 오늘의 세미나/퀴즈 링크 모음을 전송해 드립니다.',
    `• 현재 알림 상태: <b>${sub.todayLinks ? '🟢 알림 켜짐 (ON)' : '🔴 알림 꺼짐 (OFF)'}</b> <i>(👥 ${stats.todayLinks}명 구독)</i>`,
    `• 현재 수신 시간: <b>${sub.todayLinksTime}</b>`,
    '',
    '💡 <i>원하시는 수신 시간을 선택하시면 자동으로 알림이 켜집니다.</i>',
    '희망하시는 수신 시간을 아래에서 선택해주세요:',
  ].join('\n');

  const keyboardRows: Array<Array<{ text: string; callback_data: string }>> = [];

  // 알림 ON/OFF 토글
  keyboardRows.push([
    {
      text: `🔗 알림 상태: ${sub.todayLinks ? 'ON 🟢 (알림 끄기)' : 'OFF 🔴 (알림 켜기)'}`,
      callback_data: 'sub:toggle:today_links',
    },
  ]);

  const buttons: Array<{ text: string; callback_data: string }> = [];
  for (const time of TODAY_LINKS_AVAILABLE_TIMES) {
    const isSelected = sub.todayLinks && sub.todayLinksTime === time;
    const count = stats.todayLinksByTime[time] || 0;
    buttons.push({
      text: `${time} (👥 ${count}명)${isSelected ? ' ✅' : ''}`.trim(),
      callback_data: `sub:set_time:${time}`,
    });
  }

  // 3개씩 행 분할
  for (let i = 0; i < buttons.length; i += 3) {
    keyboardRows.push(buttons.slice(i, i + 3));
  }

  keyboardRows.push([{ text: '◀ 메인 설정으로 돌아가기', callback_data: 'sub:menu:main' }]);

  return {
    text,
    replyMarkup: {
      inline_keyboard: keyboardRows,
    },
  };
}

export const buildTodayLinksTimeMenu = buildTodayLinksMenu;

export function buildNewSeminarMenu(chatId: number): { text: string; replyMarkup: InlineKeyboardMarkup } {
  const sub = getSubscription(chatId);
  const stats = getSubscriptionStats();

  const text = [
    '🆕 <b>신규 세미나 등록 알림 설정</b>',
    '',
    '새로운 세미나가 등록/오픈되었을 때의 알림 수신 조건을 선택하세요.',
    `• 현재 수신 조건: <b>${getNewSeminarFilterLabel(sub.newSeminar)}</b>`,
    `• 포인트 미지급 세미나 수신: <b>${sub.newSeminarIncludePointExcluded ? '🟢 포함 (알림 받음)' : '🔴 제외 (알림 안 받음)'}</b> <i>(👥 ${stats.newSeminarIncludePointExcluded}명 수신)</i>`,
    '💡 <i>각 조건 버튼의 (👥 N명)은 해당 조건을 선택한 구독자 수입니다.</i>',
    '',
    '원하시는 알림 옵션을 선택해주세요:',
  ].join('\n');

  const options: Array<{ filter: NewSeminarFilter; label: string }> = [
    { filter: 'all', label: '📢 전체 알림 (모든 신규 세미나)' },
    { filter: 'limit_5000', label: '👥 정원 5,000명 이하 세미나만' },
    { filter: 'limit_3000', label: '👥 정원 3,000명 이하 세미나만' },
    { filter: 'urgent_1000', label: '⚡ 마감 임박 (잔여 1,000명 이하만)' },
    { filter: 'off', label: '🔴 알림 끔 (OFF)' },
  ];

  const keyboardRows = options.map((opt) => {
    const isSelected = sub.newSeminar === opt.filter;
    const count = stats.newSeminarByFilter[opt.filter] || 0;
    return [
      {
        text: `${opt.label} (👥 ${count}명)${isSelected ? ' ✅' : ''}`.trim(),
        callback_data: `sub:set_new_seminar:${opt.filter}`,
      },
    ];
  });

  // 포인트 미지급 세미나 수신 여부 토글 버튼
  keyboardRows.push([
    {
      text: `🎁 포인트 미지급 세미나도 수신 (👥 ${stats.newSeminarIncludePointExcluded}명): ${sub.newSeminarIncludePointExcluded ? 'ON 🟢' : 'OFF 🔴'}`,
      callback_data: 'sub:toggle:new_seminar_point_excluded',
    },
  ]);

  keyboardRows.push([{ text: '◀ 메인 설정으로 돌아가기', callback_data: 'sub:menu:main' }]);

  return {
    text,
    replyMarkup: {
      inline_keyboard: keyboardRows,
    },
  };
}

export function buildSeminarLiveMenu(chatId: number): { text: string; replyMarkup: InlineKeyboardMarkup } {
  const sub = getSubscription(chatId);
  const stats = getSubscriptionStats();

  const text = [
    '🔴 <b>세미나 라이브/퀴즈 및 설문 마감 알림 설정</b>',
    '',
    '닥터빌 실시간 라이브 세미나의 입장/퀴즈 알림 및 설문 마감 전 리마인드 알림을 설정합니다.',
    '',
    '💡 <i>라이브 시작 입장 알림 및 종료 시 퀴즈 알림이 전송됩니다.</i>',
    '⚠️ <i>설문 마감 알림은 개인의 설문 진행 여부와 관계없이 알림이 전송됩니다. 이미 설문을 완료하셨더라도 알림이 발송될 수 있으니 참고해 주세요.</i>',
    '',
    `• 🔴 <b>세미나 라이브/퀴즈 알림</b>: ${sub.seminarLive ? '🟢 ON' : '🔴 OFF'} <i>(👥 ${stats.seminarLive}명 구독)</i>`,
    `• ⏳ <b>설문 마감 20분전 알림</b>: ${sub.surveyClosing20 ? '🟢 ON' : '🔴 OFF'} <i>(👥 ${stats.surveyClosing20}명 구독)</i>`,
    `• ⏳ <b>설문 마감 10분전 알림</b>: ${sub.surveyClosing10 ? '🟢 ON' : '🔴 OFF'} <i>(👥 ${stats.surveyClosing10}명 구독)</i>`,
  ].join('\n');

  const inlineKeyboard = [
    [
      {
        text: `🔴 세미나 라이브/퀴즈 (👥 ${stats.seminarLive}명): ${sub.seminarLive ? 'ON 🟢' : 'OFF 🔴'}`,
        callback_data: 'sub:toggle:seminar_live',
      },
    ],
    [
      {
        text: `⏳ 설문 마감 20분전 (👥 ${stats.surveyClosing20}명): ${sub.surveyClosing20 ? 'ON 🟢' : 'OFF 🔴'}`,
        callback_data: 'sub:toggle:survey_closing_20',
      },
    ],
    [
      {
        text: `⏳ 설문 마감 10분전 (👥 ${stats.surveyClosing10}명): ${sub.surveyClosing10 ? 'ON 🟢' : 'OFF 🔴'}`,
        callback_data: 'sub:toggle:survey_closing_10',
      },
    ],
    [{ text: '◀ 메인 설정으로 돌아가기', callback_data: 'sub:menu:main' }],
  ];

  return {
    text,
    replyMarkup: {
      inline_keyboard: inlineKeyboard,
    },
  };
}

export const buildSurveyClosingMenu = buildSeminarLiveMenu;

export function buildExternalServicesMenu(chatId: number): { text: string; replyMarkup: InlineKeyboardMarkup } {
  const sub = getSubscription(chatId);
  const stats = getSubscriptionStats();

  const text = [
    '🌐 <b>닥터빌 외 서비스 알림 설정</b>',
    '',
    '닥터빌 외 타 의료/의사 플랫폼의 퀴즈 및 심포지움 알림을 설정합니다.',
    '',
    `• ❓ <b>인터엠디 오늘의 퀴즈</b>: ${sub.intermdQuiz ? '🟢 ON (매일 08:01 정답 발송)' : '🔴 OFF'} <i>(👥 ${stats.intermdQuiz}명 구독)</i>`,
    `• 🩺 <b>메디게이트 심포지움 시작</b>: ${sub.medigateSymposium ? '🟢 ON (시작 시 실시간 발송)' : '🔴 OFF'} <i>(👥 ${stats.medigateSymposium}명 구독)</i>`,
  ].join('\n');

  const inlineKeyboard = [
    [
      {
        text: `❓ 인터엠디 퀴즈 (👥 ${stats.intermdQuiz}명): ${sub.intermdQuiz ? 'ON 🟢' : 'OFF 🔴'}`,
        callback_data: 'sub:toggle:intermd_quiz',
      },
    ],
    [
      {
        text: `🩺 메디게이트 심포지움 (👥 ${stats.medigateSymposium}명): ${sub.medigateSymposium ? 'ON 🟢' : 'OFF 🔴'}`,
        callback_data: 'sub:toggle:medigate_symposium',
      },
    ],
    [{ text: '◀ 메인 설정으로 돌아가기', callback_data: 'sub:menu:main' }],
  ];

  return {
    text,
    replyMarkup: {
      inline_keyboard: inlineKeyboard,
    },
  };
}

/**
 * 메디게이트 심포지움 시작 알림 메시지 빌더
 */
export function buildMedigateSymposiumStartMessage(item: MedigateSymposiumItem): {
  text: string;
  options: Record<string, unknown>;
} {
  const dateStr =
    item.dateDesc || (item.startDate ? `${item.startDate}${item.endDate ? ` ~ ${item.endDate}` : ''}` : '');
  const dateLine = dateStr ? `📅 <b>일시</b>: ${escapeHtml(dateStr)}\n` : '';
  const instructorLine = item.instructorSummary ? `👨‍⚕️ <b>연자</b>: ${escapeHtml(item.instructorSummary)}\n` : '';
  const clientLine = item.clientName ? `🏢 <b>주최</b>: ${escapeHtml(item.clientName)}\n` : '';
  const targetUrl = `https://new.medigate.net/symposium/${item.webinarIdx}`;

  const text = [
    `🩺 <b>[메디게이트 심포지움 시작]</b>`,
    '',
    `<b>${escapeHtml(item.subject)}</b>`,
    dateLine + instructorLine + clientLine,
    `🔗 <b>참여 링크</b>: ${targetUrl}`,
  ]
    .filter(Boolean)
    .join('\n');

  return {
    text,
    options: {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    },
  };
}

/**
 * 메디게이트 심포지움 시작 시 medigate_symposium 토픽 구독자에게 알림을 발송합니다.
 */
export async function sendMedigateSymposiumStartNotice(
  symposium: MedigateSymposiumItem | MedigateSymposiumItem[],
): Promise<{ successCount: number; failCount: number }> {
  const items = Array.isArray(symposium) ? symposium : [symposium];
  if (items.length === 0) {
    return { successCount: 0, failCount: 0 };
  }

  const subscribers = getSubscribersForTopic('medigate_symposium');
  if (subscribers.length === 0) {
    return { successCount: 0, failCount: 0 };
  }

  const bot = getBot('notice');
  if (!bot) {
    logger.warn(
      '[subscription_service] 공지봇(noticeBot)이 초기화되지 않아 메디게이트 심포지움 알림을 발송할 수 없습니다.',
    );
    return { successCount: 0, failCount: subscribers.length };
  }

  let successCount = 0;
  let failCount = 0;
  const invalidChatIds: number[] = [];

  for (let idx = 0; idx < subscribers.length; idx++) {
    const chatId = subscribers[idx];
    // 한 구독자에게 여러 심포지움이 알려지면 종료 예고 공지는 첫 메시지에만 붙인다.
    let sunsetNoticeAttached = false;

    try {
      for (const item of items) {
        const messageContent = buildMedigateSymposiumStartMessage(item);
        const symposiumText = sunsetNoticeAttached
          ? messageContent.text
          : appendSunsetNoticeToIndividualMessage(messageContent.text, {
              parseMode: getParseMode(messageContent.options),
            });
        if (symposiumText !== messageContent.text) {
          sunsetNoticeAttached = true;
        }
        const chunks = splitTelegramMessage(symposiumText, {
          maxLength: TELEGRAM_SAFE_MESSAGE_LENGTH,
          parseMode: getParseMode(messageContent.options),
        });
        for (let i = 0; i < chunks.length; i++) {
          await bot.telegram.sendMessage(chatId, chunks[i], messageContent.options);
          if (i < chunks.length - 1) {
            await sleep(100);
          }
        }
        await sleep(100);
      }
      successCount++;
    } catch (error) {
      failCount++;
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`[subscription_service] [medigate_symposium] chatId(${chatId}) 발송 실패:`, errorMessage);

      const lower = errorMessage.toLowerCase();
      if (
        lower.includes('forbidden') ||
        lower.includes('blocked') ||
        lower.includes('chat not found') ||
        lower.includes('deactivated')
      ) {
        invalidChatIds.push(chatId);
      }
    }
    if (idx < subscribers.length - 1) {
      await sleep(50);
    }
  }

  if (invalidChatIds.length > 0) {
    for (const invalidId of invalidChatIds) {
      removeSubscriberCompletely(invalidId);
    }
    logger.info(
      `[subscription_service] 유효하지 않은 구독자 ${invalidChatIds.length}명 자동 구독 해제 완료:`,
      invalidChatIds,
    );
  }

  return { successCount, failCount };
}
