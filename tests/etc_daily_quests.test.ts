import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as etcDailyQuestsTask from '../src/tasks/etc_daily_quests';
import * as intermdQuizTaskModule from '../src/tasks/intermd_quiz';
import * as keymediAttendanceTaskModule from '../src/tasks/keymedi_attendance';
import * as hmpAttendanceTaskModule from '../src/tasks/hmp_attendance';
import * as medigateApplyTaskModule from '../src/tasks/medigate_apply_symposium';
import * as docpleDailyTaskModule from '../src/tasks/docple_daily';
import * as utils from '../src/modules/utils';

describe('기타일일퀘스트 (etc_daily_quests) 통합 태스크 테스트', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('인터엠디 -> 키메디 태스크가 순차적으로 실행되고, HMP·메디게이트·닥플 단계는 호출하지 않는다', async () => {
    const executionOrder: string[] = [];

    const intermdSpy = vi.spyOn(intermdQuizTaskModule, 'run').mockImplementation(async () => {
      executionOrder.push('intermd');
      return { success: true, message: '📋 [인터엠디 오늘의 퀴즈 완료]' };
    });

    const keymediSpy = vi.spyOn(keymediAttendanceTaskModule, 'run').mockImplementation(async () => {
      executionOrder.push('keymedi');
      return { success: true, message: '🔑 [키메디 출석체크 성공]' };
    });

    // 2026-12-17부터 즉시 중단된 플랫폼: 기타일일퀘스트에서 절대 호출되면 안 된다.
    const hmpSpy = vi.spyOn(hmpAttendanceTaskModule, 'run');
    const medigateSpy = vi.spyOn(medigateApplyTaskModule, 'run');
    const docpleSpy = vi.spyOn(docpleDailyTaskModule, 'run');

    const telegramSpy = vi.spyOn(utils, 'sendTelegram').mockResolvedValue(true);

    const result = await etcDailyQuestsTask.run();

    // 순차 실행 순서 검증
    expect(executionOrder).toEqual(['intermd', 'keymedi']);
    expect(intermdSpy).toHaveBeenCalledTimes(1);
    expect(keymediSpy).toHaveBeenCalledTimes(1);
    expect(hmpSpy).not.toHaveBeenCalled();
    expect(medigateSpy).not.toHaveBeenCalled();
    expect(docpleSpy).not.toHaveBeenCalled();

    // 각 태스크의 텔레그램 메시지 발송 검증
    expect(telegramSpy).toHaveBeenCalledTimes(2);
    expect(telegramSpy).toHaveBeenNthCalledWith(1, '📋 [인터엠디 오늘의 퀴즈 완료]');
    expect(telegramSpy).toHaveBeenNthCalledWith(2, '🔑 [키메디 출석체크 성공]');

    // 전체 성공 판정 및 결과 메시지 검증
    expect(result.success).toBe(true);
    expect(result.message).toContain('기타 일일 퀘스트(인터엠디, 키메디)가 모두 성공적으로 완료되었습니다.');
    expect(result.message).toContain('인터엠디: ✅ 성공');
    expect(result.message).toContain('키메디: ✅ 성공');
    expect(result.message).toContain('HMP: 🛑 중단(2026-12-17~)');
    expect(result.message).toContain('메디게이트: 🛑 중단(2026-12-17~)');
    expect(result.message).toContain('닥플: 🛑 중단(2026-12-17~)');

    const opts = result.options as { results: etcDailyQuestsTask.EtcDailyQuestsResults };
    expect(opts.results.hmp.skipped).toBe(true);
    expect(opts.results.medigate.skipped).toBe(true);
    expect(opts.results.docple.skipped).toBe(true);
    expect(opts.results.intermd.ok).toBe(true);
    expect(opts.results.keymedi.ok).toBe(true);
  });

  it('인터엠디 태스크에서 예외가 발생하더라도 나머지 태스크는 계속 정상 실행되어야 한다', async () => {
    const intermdSpy = vi.spyOn(intermdQuizTaskModule, 'run').mockRejectedValue(new Error('인터엠디 로그인 실패'));

    const keymediSpy = vi.spyOn(keymediAttendanceTaskModule, 'run').mockResolvedValue({
      success: true,
      message: '🔑 [키메디 출석체크 성공]',
    });

    const hmpSpy = vi.spyOn(hmpAttendanceTaskModule, 'run');
    const medigateSpy = vi.spyOn(medigateApplyTaskModule, 'run');
    const docpleSpy = vi.spyOn(docpleDailyTaskModule, 'run');

    const telegramSpy = vi.spyOn(utils, 'sendTelegram').mockResolvedValue(true);

    const result = await etcDailyQuestsTask.run();

    expect(intermdSpy).toHaveBeenCalledTimes(1);
    expect(keymediSpy).toHaveBeenCalledTimes(1);
    expect(hmpSpy).not.toHaveBeenCalled();
    expect(medigateSpy).not.toHaveBeenCalled();
    expect(docpleSpy).not.toHaveBeenCalled();

    // 인터엠디 오류 알림 + 키메디 알림 발송 검증
    expect(telegramSpy).toHaveBeenCalledTimes(2);
    expect(telegramSpy).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('❌ [기타일일퀘스트 - 인터엠디 오늘의 퀴즈 오류]\n사유: 인터엠디 로그인 실패'),
    );
    expect(telegramSpy).toHaveBeenNthCalledWith(2, '🔑 [키메디 출석체크 성공]');

    expect(result.success).toBe(false);
    expect(result.message).toContain('기타 일일 퀘스트 중 일부 작업이 실패했습니다.');
    expect(result.message).toContain('인터엠디: ❌ 실패');
    expect(result.message).toContain('키메디: ✅ 성공');
    // 중단된 플랫폼은 실패로 집계하지 않고 중단으로만 표기한다.
    expect(result.message).toContain('HMP: 🛑 중단(2026-12-17~)');
    expect(result.message).not.toContain('HMP: ❌ 실패');
    expect(result.message).not.toContain('메디게이트: ❌ 실패');
    expect(result.message).not.toContain('닥플: ❌ 실패');
  });

  it('인터엠디가 silent: true일 경우 해당 텔레그램 발송을 생략해야 한다', async () => {
    vi.spyOn(intermdQuizTaskModule, 'run').mockResolvedValue({
      success: true,
      message: 'ℹ️ [인터엠디 오늘의 퀴즈] 오늘 출제된 퀴즈가 없습니다.',
      silent: true,
    });

    vi.spyOn(keymediAttendanceTaskModule, 'run').mockResolvedValue({
      success: true,
      message: '🔑 [키메디 출석체크]',
    });

    const telegramSpy = vi.spyOn(utils, 'sendTelegram').mockResolvedValue(true);

    const result = await etcDailyQuestsTask.run();

    expect(result.success).toBe(true);
    // 인터엠디는 silent로 생략되고 키메디만 발송된다. (HMP·메디게이트·닥플은 중단)
    expect(telegramSpy).toHaveBeenCalledTimes(1);
    expect(telegramSpy).toHaveBeenNthCalledWith(1, '🔑 [키메디 출석체크]');
  });

  it('각 태스크의 포인트 정보가 정상 집계되어 최종 요약 메시지에 포함되어야 한다', async () => {
    vi.spyOn(intermdQuizTaskModule, 'run').mockResolvedValue({
      success: true,
      message: '📋 [인터엠디 퀴즈]',
      options: { memberPoint: 14370 },
    });

    vi.spyOn(keymediAttendanceTaskModule, 'run').mockResolvedValue({
      success: true,
      message: '🔑 [키메디 출석체크]',
      options: { totalPoint: 5200 },
    });

    vi.spyOn(utils, 'sendTelegram').mockResolvedValue(true);

    const result = await etcDailyQuestsTask.run();

    expect(result.success).toBe(true);
    expect(result.message).toContain('인터엠디: ✅ 성공 (14,370P)');
    expect(result.message).toContain('키메디: ✅ 성공 (5,200P)');
    expect(result.message).toContain('HMP: 🛑 중단(2026-12-17~)');
    expect(result.message).toContain('메디게이트: 🛑 중단(2026-12-17~)');
    expect(result.message).toContain('닥플: 🛑 중단(2026-12-17~)');

    const opts = result.options as { results: etcDailyQuestsTask.EtcDailyQuestsResults };
    expect(opts.results.intermd.ok).toBe(true);
    expect(opts.results.intermd.point).toBe(14370);
    expect(opts.results.keymedi.point).toBe(5200);
    expect(opts.results.hmp.skipped).toBe(true);
    expect(opts.results.hmp.capsules).toBeUndefined();
    expect(opts.results.medigate.point).toBeUndefined();
    expect(opts.results.docple.cash).toBeUndefined();
  });
});
