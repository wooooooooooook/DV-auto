import type { TaskContext, TaskResult } from '../types';
import * as intermdQuizTaskModule from './intermd_quiz';
import * as keymediAttendanceTaskModule from './keymedi_attendance';
import * as hmpAttendanceTaskModule from './hmp_attendance';
import * as medigateApplyTaskModule from './medigate_apply_symposium';
import * as docpleDailyTaskModule from './docple_daily';
import * as logger from '../services/logger';
import * as utils from '../modules/utils';
import { isKeymediServiceStopped } from '../core/keymedi_sunset';

export interface EtcDailyQuestsResults {
  intermd: { ok: boolean; error: string | null; point?: number };
  keymedi: { ok: boolean; error: string | null; point?: number; skipped?: boolean };
  hmp: { ok: boolean; error: string | null; capsules?: number };
  medigate: { ok: boolean; error: string | null; point?: number };
  docple: { ok: boolean; error: string | null; cash?: number; cashDiff?: number };
}

/**
 * 기타일일퀘스트 통합 태스크:
 * 인터엠디 오늘의 퀴즈 -> 키메디 출석체크 -> HMP 출석체크 -> 메디게이트 심포지움 자동 신청 -> 닥플 일일 자동화를 순차적으로 실행합니다.
 */
export async function run(ctx?: TaskContext): Promise<TaskResult> {
  logger.info('[기타일일퀘스트] 인터엠디, 키메디, HMP, 메디게이트, 닥플 순차 실행 시작');

  const results: EtcDailyQuestsResults = {
    intermd: { ok: false, error: null },
    keymedi: { ok: false, error: null },
    hmp: { ok: false, error: null },
    medigate: { ok: false, error: null },
    docple: { ok: false, error: null },
  };

  // 키메디 자동화는 2027-01-05(KST)부터 중단된다. 중단 이후에는 이 단계만 건너뛰고
  // 나머지 플랫폼(인터엠디/HMP/메디게이트/닥플)은 그대로 실행한다.
  const keymediStopped = isKeymediServiceStopped();

  // 1. 인터엠디 오늘의 퀴즈 & 포인트 현황
  try {
    logger.info('[기타일일퀘스트] 1/5 인터엠디 오늘의 퀴즈 시작');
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
    logger.info('[기타일일퀘스트] 2/5 키메디 자동화가 중단되어(2027-01-05~) 이 단계를 건너뜁니다.');
    results.keymedi.skipped = true;
  } else {
    try {
      logger.info('[기타일일퀘스트] 2/5 키메디 출석체크 시작');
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

  // 3. HMP 출석체크 & 캡슐 현황
  try {
    logger.info('[기타일일퀘스트] 3/5 HMP 출석체크 시작');
    const hmpRes = await hmpAttendanceTaskModule.run(ctx);
    results.hmp.ok = hmpRes.success !== false;
    if (typeof hmpRes.options?.capsules === 'number') {
      results.hmp.capsules = hmpRes.options.capsules as number;
    }
    if (hmpRes?.message) {
      await utils
        .sendTelegram(hmpRes.message)
        .catch((e) => logger.error('[기타일일퀘스트] HMP 텔레그램 발송 실패:', e));
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    results.hmp.error = errMsg;
    logger.error('[기타일일퀘스트] HMP 실행 중 예외 발생:', err);
    await utils
      .sendTelegram(`❌ [기타일일퀘스트 - HMP 출석체크 오류]\n사유: ${errMsg}`)
      .catch((e) => logger.error('[기타일일퀘스트] HMP 오류 텔레그램 발송 실패:', e));
  }

  // 4. 메디게이트 심포지움 자동 신청 & 포인트 현황
  try {
    logger.info('[기타일일퀘스트] 4/5 메디게이트 심포지움 자동 신청 시작');
    const medigateRes = await medigateApplyTaskModule.run(ctx);
    results.medigate.ok = medigateRes.success !== false;
    if (typeof medigateRes.options?.usablePoint === 'number') {
      results.medigate.point = medigateRes.options.usablePoint as number;
    }
    if (medigateRes?.message && !medigateRes.silent) {
      await utils
        .sendTelegram(medigateRes.message)
        .catch((e) => logger.error('[기타일일퀘스트] 메디게이트 텔레그램 발송 실패:', e));
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    results.medigate.error = errMsg;
    logger.error('[기타일일퀘스트] 메디게이트 실행 중 예외 발생:', err);
    await utils
      .sendTelegram(`❌ [기타일일퀘스트 - 메디게이트 자동 신청 오류]\n사유: ${errMsg}`)
      .catch((e) => logger.error('[기타일일퀘스트] 메디게이트 오류 텔레그램 발송 실패:', e));
  }

  // 5. 닥플 일일 자동화 (출석체크, 퀴즈, 커뮤니티 추천) & 캐시 현황
  try {
    logger.info('[기타일일퀘스트] 5/5 닥플 일일 자동화 시작');
    const docpleRes = await docpleDailyTaskModule.run(ctx);
    results.docple.ok = docpleRes.success !== false;
    if (typeof docpleRes.options?.endCash === 'number') {
      results.docple.cash = docpleRes.options.endCash as number;
    }
    if (typeof docpleRes.options?.cashDiff === 'number') {
      results.docple.cashDiff = docpleRes.options.cashDiff as number;
    }
    if (docpleRes?.message && !docpleRes.silent) {
      await utils
        .sendTelegram(docpleRes.message)
        .catch((e) => logger.error('[기타일일퀘스트] 닥플 텔레그램 발송 실패:', e));
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    results.docple.error = errMsg;
    logger.error('[기타일일퀘스트] 닥플 실행 중 예외 발생:', err);
    await utils
      .sendTelegram(`❌ [기타일일퀘스트 - 닥플 일일 자동화 오류]\n사유: ${errMsg}`)
      .catch((e) => logger.error('[기타일일퀘스트] 닥플 오류 텔레그램 발송 실패:', e));
  }

  const allSuccess =
    results.intermd.ok &&
    (results.keymedi.skipped === true || results.keymedi.ok) &&
    results.hmp.ok &&
    results.medigate.ok &&
    results.docple.ok;

  const intermdStatus = results.intermd.ok
    ? `인터엠디: ✅ 성공${results.intermd.point !== undefined ? ` (${results.intermd.point.toLocaleString()}P)` : ''}`
    : '인터엠디: ❌ 실패';
  const keymediStatus = results.keymedi.skipped
    ? '키메디: 🛑 중단(2027-01-05~)'
    : results.keymedi.ok
      ? `키메디: ✅ 성공${results.keymedi.point !== undefined ? ` (${results.keymedi.point.toLocaleString()}P)` : ''}`
      : '키메디: ❌ 실패';
  const hmpStatus = results.hmp.ok
    ? `HMP: ✅ 성공${results.hmp.capsules !== undefined ? ` (${results.hmp.capsules.toLocaleString()} 캡슐)` : ''}`
    : 'HMP: ❌ 실패';
  const medigateStatus = results.medigate.ok
    ? `메디게이트: ✅ 성공${results.medigate.point !== undefined ? ` (${results.medigate.point.toLocaleString()}P)` : ''}`
    : '메디게이트: ❌ 실패';
  const docpleStatus = results.docple.ok
    ? `닥플: ✅ 성공${results.docple.cash !== undefined ? ` (${results.docple.cash.toLocaleString()}원)` : ''}`
    : '닥플: ❌ 실패';

  const statusSummary = [intermdStatus, keymediStatus, hmpStatus, medigateStatus, docpleStatus].join(' | ');

  const taskListText = results.keymedi.skipped
    ? '인터엠디, HMP, 메디게이트, 닥플'
    : '인터엠디, 키메디, HMP, 메디게이트, 닥플';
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
