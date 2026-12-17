import type { TaskContext, TaskResult } from '../types';
import { MedigateClient, type MedigateApplyWorkflowResult } from '../modules/medigate_api';
import * as logger from '../services/logger';
import { buildImmediatelyStoppedMessage, isPlatformStopped } from '../core/immediate_stop';

/**
 * 텔레그램 전송용 메디게이트 심포지움 신청 결과 메시지 포맷팅
 */
export function formatMedigateApplyMessage(result: MedigateApplyWorkflowResult): string {
  const now = new Date();
  const kstDateStr = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(now);

  if (!result.success) {
    return ['❌ [메디게이트 심포지움 자동 신청 실패]', `📅 일시: ${kstDateStr}`, `⚠️ 사유: ${result.message}`].join(
      '\n',
    );
  }

  const userText = result.userName ? `${result.userName}님 (${result.userId || ''})` : '';

  const lines: string[] = [
    '🩺 [메디게이트 웹 심포지움 자동 신청]',
    `📅 일시: ${kstDateStr}`,
    userText ? `👤 계정: ${userText}` : '',
  ].filter(Boolean);

  if (result.pointSummary) {
    const usable = result.pointSummary.usablePoint.toLocaleString();
    const mg = result.pointSummary.usableMgPoint.toLocaleString();
    const resP = result.pointSummary.usableResearchPoint.toLocaleString();
    let pointLine = `💰 보유 포인트: ${usable} P (MG: ${mg}P / 리서치: ${resP}P)`;
    if (result.pointSummary.expiringPoint > 0) {
      pointLine += ` (소멸예정: ${result.pointSummary.expiringPoint.toLocaleString()}P)`;
    }
    lines.push(pointLine);
  }

  lines.push(
    `📊 현황: 전체 ${result.totalFound}개 중 신청가능 ${result.targetCount}개 (신규 신청 ${result.appliedCount}건 / 기신청 ${result.alreadyCount}건 / 실패 ${result.failedCount}건)`,
  );

  // 새로 신청된 심포지움 목록
  const newlyApplied = result.results.filter((r) => r.success && !r.alreadyApplied);
  if (newlyApplied.length > 0) {
    lines.push('');
    lines.push(`✅ [신규 신청 완료: ${newlyApplied.length}건]`);
    for (const item of newlyApplied) {
      const dateText = item.dateDesc ? ` (${item.dateDesc})` : '';
      lines.push(`  • ${item.subject}${dateText}`);
      lines.push(`    https://new.medigate.net/symposium/${item.webinarIdx}`);
    }
  }

  // 실패한 항목
  const failed = result.results.filter((r) => !r.success);
  if (failed.length > 0) {
    lines.push('');
    lines.push(`⚠️ [신청 실패: ${failed.length}건]`);
    for (const item of failed) {
      lines.push(`  • [${item.webinarIdx}] ${item.subject}: ${item.message}`);
    }
  }

  // 오늘 예정된 심포지움 안내
  if (result.todaySymposiums && result.todaySymposiums.length > 0) {
    lines.push('');
    lines.push(`⏰ [오늘 예정된 심포지움: ${result.todaySymposiums.length}건 - On-Air 시 자동 시청]`);
    for (const item of result.todaySymposiums) {
      const dateText = item.dateDesc ? ` (${item.dateDesc})` : '';
      lines.push(`  • [${item.webinarIdx}] ${item.subject}${dateText}`);
    }
  }

  if (newlyApplied.length === 0 && failed.length === 0) {
    lines.push('');
    lines.push('ℹ️ 모든 신청 가능한 심포지움이 이미 신청 완료된 상태입니다.');
  }

  return lines.join('\n');
}

/**
 * 메디게이트 심포지움 자동 신청 태스크 실행기
 */
export async function run(ctx?: TaskContext): Promise<TaskResult> {
  // 메디게이트 자동화는 2026-12-17부터 즉시 중단 상태이다.
  // runner(스케줄/수동 실행)뿐 아니라 기타일일퀘스트처럼 이 모듈을 직접 호출하는 경로도 함께 막는다.
  if (isPlatformStopped('medigate')) {
    logger.warn('[immediate-stop] 메디게이트 자동화가 중단되어 medigate_apply_symposium 실행을 건너뜁니다.');
    return {
      success: false,
      sunsetBlocked: true,
      silent: true,
      message: buildImmediatelyStoppedMessage('medigate_apply_symposium'),
    };
  }

  const client = new MedigateClient();
  const options = ctx?.args || {};

  logger.info('[Medigate Task] 심포지움 자동 신청 태스크 시작');
  const result = await client.applyAllAvailableSymposiums();

  const formattedMsg = formatMedigateApplyMessage(result);

  const silentIfNoNew = options.silentIfNoNew === 'true';
  const hasTodaySymposiums = (result.todaySymposiums?.length ?? 0) > 0;
  const shouldNotify = !silentIfNoNew || result.appliedCount > 0 || hasTodaySymposiums || !result.success;

  return {
    success: result.success,
    message: formattedMsg,
    options: {
      appliedCount: result.appliedCount,
      alreadyCount: result.alreadyCount,
      failedCount: result.failedCount,
      targetCount: result.targetCount,
      todayCount: result.todaySymposiums?.length ?? 0,
      usablePoint: result.pointSummary?.usablePoint,
      shouldNotify,
    },
    silent: !shouldNotify,
  };
}
