import type { TaskContext, TaskResult } from '../types';
import * as intermdQuizTaskModule from './intermd_quiz';
import * as keymediAttendanceTaskModule from './keymedi_attendance';
import * as logger from '../services/logger';
import * as utils from '../modules/utils';
import { isKeymediServiceStopped } from '../core/keymedi_sunset';
import { IMMEDIATE_STOP_DATE } from '../core/immediate_stop';

export interface EtcDailyQuestsResults {
  intermd: { ok: boolean; error: string | null; point?: number };
  keymedi: { ok: boolean; error: string | null; point?: number; skipped?: boolean };
  hmp: { ok: boolean; error: string | null; capsules?: number; skipped?: boolean };
  medigate: { ok: boolean; error: string | null; point?: number; skipped?: boolean };
  docple: { ok: boolean; error: string | null; cash?: number; cashDiff?: number; skipped?: boolean };
}

/** 중단된 플랫폼의 요약 표기 (2026-12-17 즉시 중단) */
const STOPPED_STATUS_TEXT = `🛑 중단(${IMMEDIATE_STOP_DATE}~)`;

/**
 * 기타일일퀘스트 통합 태스크:
 * 인터엠디 오늘의 퀴즈 -> 키메디 출석체크를 순차적으로 실행합니다.
 *
 * HMP 출석체크, 메디게이트 심포지움 자동 신청, 닥플 일일 자동화는 2026-12-17부터 즉시 중단되어
 * 이 태스크에서도 호출하지 않고 '🛑 중단됨'으로만 표기합니다. (실패로 집계하지 않음)
 */
export async function run(ctx?: TaskContext): Promise<TaskResult> {
  logger.info(
    `[기타일일퀘스트] 인터엠디, 키메디 순차 실행 시작 (HMP·메디게이트·닥플은 ${IMMEDIATE_STOP_DATE}부터 중단)`,
  );

  const results: EtcDailyQuestsResults = {
    intermd: { ok: false, error: null },
    keymedi: { ok: false, error: null },
    hmp: { ok: false, error: null, skipped: true },
    medigate: { ok: false, error: null, skipped: true },
    docple: { ok: false, error: null, skipped: true },
  };

  // 키메디 자동화는 2027-01-05(KST)부터 중단된다. 중단 이후에는 이 단계만 건너뛰고
  // 인터엠디는 그대로 실행한다.
  const keymediStopped = isKeymediServiceStopped();

  // 1. 인터엠디 오늘의 퀴즈 & 포인트 현황
  try {
    logger.info('[기타일일퀘스트] 1/2 인터엠디 오늘의 퀴즈 시작');
    const intermdRes = await intermdQuizTaskModule.run(ctx);
    results.intermd.ok = intermdRes.success !== false;
    const intermdPoint = intermdRes.options?.memberPoint ?? intermdRes.options?.point;
    if (typeof intermdPoint === 'number') {
      results.intermd.point = intermdPoint;
    }
    if (intermdRes?.message && !intermdRes.silent) {
      await utils
        .sendTelegram(intermdRes.message)
        .catch((e) => logger.error('[기타일일퀘스트] 인터엠디 텔레그램 발송 실패:', e));
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    results.intermd.error = errMsg;
    logger.error('[기타일일퀘스트] 인터엠디 실행 중 예외 발생:', err);
    await utils
      .sendTelegram(`❌ [기타일일퀘스트 - 인터엠디 오늘의 퀴즈 오류]\n사유: ${errMsg}`)
      .catch((e) => logger.error('[기타일일퀘스트] 인터엠디 오류 텔레그램 발송 실패:', e));
  }

  // 2. 키메디 출석체크 & 포인트 현황 (2027-01-05 KST부터 자동 중단)
  if (keymediStopped) {
    logger.info('[기타일일퀘스트] 2/2 키메디 자동화가 중단되어(2027-01-05~) 이 단계를 건너뜁니다.');
    results.keymedi.skipped = true;
  } else {
    try {
      logger.info('[기타일일퀘스트] 2/2 키메디 출석체크 시작');
      const keymediRes = await keymediAttendanceTaskModule.run(ctx);
      results.keymedi.ok = keymediRes.success !== false;
      if (typeof keymediRes.options?.totalPoint === 'number') {
        results.keymedi.point = keymediRes.options.totalPoint as number;
      }
      if (keymediRes?.message) {
        await utils
          .sendTelegram(keymediRes.message)
          .catch((e) => logger.error('[기타일일퀘스트] 키메디 텔레그램 발송 실패:', e));
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      results.keymedi.error = errMsg;
      logger.error('[기타일일퀘스트] 키메디 실행 중 예외 발생:', err);
      await utils
        .sendTelegram(`❌ [기타일일퀘스트 - 키메디 출석체크 오류]\n사유: ${errMsg}`)
        .catch((e) => logger.error('[기타일일퀘스트] 키메디 오류 텔레그램 발송 실패:', e));
    }
  }

  // HMP·메디게이트·닥플 자동화는 2026-12-17부터 즉시 중단되어 호출하지 않는다.
  // (로그인/API 호출 0회를 보장하기 위해 태스크 모듈 import 자체를 제거했다)
  logger.info(`[기타일일퀘스트] HMP·메디게이트·닥플 자동화는 중단되어(${IMMEDIATE_STOP_DATE}~) 3개 단계를 건너뜁니다.`);

  const allSuccess = results.intermd.ok && (results.keymedi.skipped === true || results.keymedi.ok);

  const intermdStatus = results.intermd.ok
    ? `인터엠디: ✅ 성공${results.intermd.point !== undefined ? ` (${results.intermd.point.toLocaleString()}P)` : ''}`
    : '인터엠디: ❌ 실패';
  const keymediStatus = results.keymedi.skipped
    ? '키메디: 🛑 중단(2027-01-05~)'
    : results.keymedi.ok
      ? `키메디: ✅ 성공${results.keymedi.point !== undefined ? ` (${results.keymedi.point.toLocaleString()}P)` : ''}`
      : '키메디: ❌ 실패';
  const stoppedStatuses = [
    `HMP: ${STOPPED_STATUS_TEXT}`,
    `메디게이트: ${STOPPED_STATUS_TEXT}`,
    `닥플: ${STOPPED_STATUS_TEXT}`,
  ];

  const statusSummary = [intermdStatus, keymediStatus, ...stoppedStatuses].join(' | ');

  const taskListText = results.keymedi.skipped ? '인터엠디' : '인터엠디, 키메디';
  const summaryMsg = allSuccess
    ? `🏁 기타 일일 퀘스트(${taskListText})가 모두 성공적으로 완료되었습니다.\n(${statusSummary})`
    : `⚠️ 기타 일일 퀘스트 중 일부 작업이 실패했습니다.\n(${statusSummary})`;

  logger.info(`[기타일일퀘스트] 순차 실행 종료 (allSuccess: ${allSuccess})`);

  return {
    success: allSuccess,
    message: summaryMsg,
    options: {
      results,
    },
  };
}
