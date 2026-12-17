import * as scheduler from './scheduler';
import * as taskRegistry from './taskRegistry';
import { getDoctorvilleServiceState, getSeoulDateTimeString } from './sunset';
import { getKeymediServiceState } from './keymedi_sunset';
import { IMMEDIATE_STOP_DATE } from './immediate_stop';

/** 업타임(초)을 사람이 읽기 쉬운 문구로 변환합니다. */
export function formatUptime(uptimeSeconds: number): string {
  const total = Math.max(0, Math.floor(uptimeSeconds));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;

  const parts: string[] = [];
  if (days > 0) parts.push(`${days}일`);
  if (hours > 0) parts.push(`${hours}시간`);
  if (minutes > 0) parts.push(`${minutes}분`);
  if (parts.length === 0) parts.push(`${seconds}초`);
  return parts.join(' ');
}

export interface ServiceStatusInput {
  now?: Date;
  uptimeSeconds?: number;
}

/**
 * 관리자봇 /status 응답 문구.
 * 닥터빌 중단 여부와 무관하게 항상 동작해야 하는 헬스체크이므로,
 * 여기서는 어떤 발송/폴링도 하지 않고 현재 상태만 요약한다.
 */
export function buildServiceStatusMessage(input: ServiceStatusInput = {}): string {
  const now = input.now ?? new Date();
  const uptimeSeconds = input.uptimeSeconds ?? process.uptime();
  const state = getDoctorvilleServiceState(now);
  const keymediState = getKeymediServiceState(now);
  const scheduledCount = scheduler.getScheduledTasks().length;
  const taskCount = taskRegistry.getAll().length;

  const lines: string[] = ['🩺 <b>봇 상태</b>'];
  lines.push(`• 앱: 온라인 (업타임 ${formatUptime(uptimeSeconds)})`);
  lines.push(`• 현재 시각: ${getSeoulDateTimeString(now)} (KST)`);

  if (state.stopped) {
    lines.push(`• 닥터빌 기능: 🛑 중단됨 (${state.shutdownDate}부로 운영 종료)`);
    lines.push('• 공지봇: 🛑 중단됨 (채널 공지·개별 알림 모두 중단)');
  } else {
    lines.push(`• 닥터빌 기능: 운영 중 (${state.shutdownDate} 00:00 KST 자동 중단 예정, D-${state.daysUntilShutdown})`);
    if (state.noticeActiveToday) {
      lines.push('• 종료 예고 공지: 오늘의 링크에 포함됨');
    }
    lines.push('• 공지봇: 운영 중');
  }

  if (keymediState.stopped) {
    lines.push(`• 키메디 기능: 🛑 중단됨 (${keymediState.shutdownDate}부로 자동 중단)`);
  } else {
    lines.push(
      `• 키메디 기능: 운영 중 (${keymediState.shutdownDate} 00:00 KST 자동 중단 예정, D-${keymediState.daysUntilShutdown})`,
    );
  }

  const remainingFeatures = ['인터엠디', ...(keymediState.stopped ? [] : ['키메디'])].join('·');
  lines.push(`• HMP·메디게이트·닥플 기능: 🛑 중단됨 (${IMMEDIATE_STOP_DATE} 즉시 중단)`);
  lines.push(`• 유지 기능: ${remainingFeatures}, 관리자 명령(/status 등)`);
  lines.push(`• 등록 태스크 ${taskCount}개 / 스케줄 태스크 ${scheduledCount}개`);
  return lines.join('\n');
}
