import assert from 'node:assert';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import type { Telegraf } from 'telegraf';
import {
  KEYMEDI_LAST_ACTIVE_DATE,
  KEYMEDI_SHUTDOWN_DATE,
  KEYMEDI_TERMS_NOTICE_URL,
  buildKeymediSunsetBlockedMessage,
  getKeymediServiceState,
  isKeymediAdminCommand,
  isKeymediServiceStopped,
  isKeymediTask,
} from '../src/core/keymedi_sunset';
import { isDoctorvilleTask } from '../src/core/sunset';
import { buildServiceStatusMessage } from '../src/core/service_status';
import * as runner from '../src/core/runner';
import * as storage from '../src/services/storage';
import { KeymediClient } from '../src/modules/keymedi_api';
import * as keymediAttendanceTask from '../src/tasks/keymedi_attendance';
import * as etcDailyQuestsTask from '../src/tasks/etc_daily_quests';
import * as intermdQuizTaskModule from '../src/tasks/intermd_quiz';
import * as hmpAttendanceTaskModule from '../src/tasks/hmp_attendance';
import * as medigateApplyTaskModule from '../src/tasks/medigate_apply_symposium';
import * as docpleDailyTaskModule from '../src/tasks/docple_daily';
import * as utils from '../src/modules/utils';
import { setupAdminBotMiddleware } from '../src/services/telegram/admin_handlers/index';
import type { Task } from '../src/types';

/** Date만 고정한다. (락/스토리지가 쓰는 타이머는 실제 타이머 유지) */
function freezeAtKst(iso: string): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
}

type Middleware = (ctx: unknown, next: () => Promise<void>) => Promise<unknown>;

function installAdminMiddleware(): Middleware[] {
  const registered: Middleware[] = [];
  const fakeBot = {
    catch: () => {},
    use: (fn: Middleware) => {
      registered.push(fn);
    },
    start: () => {},
    command: () => {},
  } as unknown as Telegraf;
  setupAdminBotMiddleware(fakeBot);
  return registered;
}

function createAdminCtx(text: string): {
  ctx: unknown;
  replies: string[];
  next: () => Promise<void>;
  nextCalled: () => boolean;
} {
  const replies: string[] = [];
  let called = false;
  const ctx = {
    from: { id: 12345, username: 'admin' },
    chat: { id: 12345, type: 'private' },
    message: { message_id: 1, text, chat: { id: 12345, type: 'private' }, date: 0 },
    reply: async (body: string) => {
      replies.push(body);
      return { message_id: 100 };
    },
  };
  const next = async () => {
    called = true;
  };
  return { ctx, replies, next, nextCalled: () => called };
}

describe('키메디 자동화 종료(선셋) 정책 테스트', () => {
  beforeEach(() => {
    storage.setDatabasePath(':memory:');
    storage.clear();
    process.env.TELEGRAM_CHAT_ID = '12345';
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete process.env.TELEGRAM_CHAT_ID;
    storage.closeDatabase();
  });

  describe('날짜 경계 (2027-01-04 23:59:59 KST vs 2027-01-05 00:00 KST)', () => {
    it('2027-01-04 23:59:59 KST까지는 운영 중, 2027-01-05 00:00 KST부터 중단', () => {
      assert.strictEqual(isKeymediServiceStopped(new Date('2027-01-04T23:59:59+09:00')), false);
      assert.strictEqual(isKeymediServiceStopped(new Date('2027-01-05T00:00:00+09:00')), true);
      assert.strictEqual(isKeymediServiceStopped(new Date('2027-01-04T00:00:00+09:00')), false);
      assert.strictEqual(isKeymediServiceStopped(new Date('2026-12-17T18:00:00+09:00')), false);
      assert.strictEqual(isKeymediServiceStopped(new Date('2027-06-01T00:00:00+09:00')), true);
    });

    it('UTC 표기로도 KST 자정 경계가 동일하게 적용된다', () => {
      // 2027-01-04T14:59:59Z = 2027-01-04 23:59:59 KST
      assert.strictEqual(isKeymediServiceStopped(new Date('2027-01-04T14:59:59Z')), false);
      // 2027-01-04T15:00:00Z = 2027-01-05 00:00:00 KST
      assert.strictEqual(isKeymediServiceStopped(new Date('2027-01-04T15:00:00Z')), true);
    });

    it('서비스 상태 요약이 중단일/남은 일수를 올바르게 알려준다', () => {
      const before = getKeymediServiceState(new Date('2027-01-04T09:00:00+09:00'));
      assert.strictEqual(before.stopped, false);
      assert.strictEqual(before.todayKst, KEYMEDI_LAST_ACTIVE_DATE);
      assert.strictEqual(before.shutdownDate, KEYMEDI_SHUTDOWN_DATE);
      assert.strictEqual(before.daysUntilShutdown, 1);

      const onShutdown = getKeymediServiceState(new Date('2027-01-05T00:00:00+09:00'));
      assert.strictEqual(onShutdown.stopped, true);
      assert.strictEqual(onShutdown.daysUntilShutdown, 0);
    });
  });

  describe('태스크/명령 분류', () => {
    it('키메디 태스크와 관리자 명령만 키메디로 분류한다', () => {
      assert.strictEqual(isKeymediTask('keymedi_attendance'), true);
      assert.strictEqual(isKeymediTask(' KEYMEDI_ATTENDANCE '), true);
      for (const name of ['기타일일퀘스트', 'etc_daily_quests', 'hmp_attendance', 'intermd_quiz', 'docple_daily']) {
        assert.strictEqual(isKeymediTask(name), false, `${name}은 키메디 태스크가 아니어야 함`);
      }

      for (const command of ['run_keymedi_attendance_now', '/keymedi_attendance_now', 'keymedi_attendance']) {
        assert.strictEqual(isKeymediAdminCommand(command), true, `${command}는 키메디 명령이어야 함`);
      }
      for (const command of ['run_hmp_attendance_now', 'run_etc_daily_quests_now', 'status', 'check_point']) {
        assert.strictEqual(isKeymediAdminCommand(command), false, `${command}는 키메디 명령이 아니어야 함`);
      }
    });

    it('키메디는 닥터빌 태스크 분류에 섞이지 않는다 (닥터빌 게이트와 독립)', () => {
      assert.strictEqual(isDoctorvilleTask('keymedi_attendance'), false);
      assert.strictEqual(isKeymediTask('today_links'), false);
    });
  });

  describe('실행 차단 (스케줄러·수동 실행 공통 경로)', () => {
    it('중단일에는 keymedi_attendance 태스크가 실행되지 않고 안내 결과를 돌려준다', async () => {
      freezeAtKst('2027-01-05T00:00:00+09:00');
      const runSpy = vi.fn(async () => ({ success: true, message: '실행되면 안 됨' }));
      const task = { name: 'keymedi_attendance', run: runSpy } as unknown as Task;

      const result = await runner.runTask(task);

      assert.strictEqual(runSpy.mock.calls.length, 0, '키메디 태스크는 실행되지 않아야 함');
      assert.strictEqual((result as { sunsetBlocked?: boolean }).sunsetBlocked, true);
      assert.ok(
        (result as { message?: string }).message?.includes('2027년 1월 5일부로 키메디 자동화가 중단되었습니다'),
      );
    });

    it('중단일 이전(2027-01-04 23:59:59)에는 keymedi_attendance 태스크가 정상 실행된다', async () => {
      freezeAtKst('2027-01-04T23:59:59+09:00');
      const runSpy = vi.fn(async () => ({ success: true, message: '정상 실행' }));
      const task = { name: 'keymedi_attendance', run: runSpy } as unknown as Task;

      const result = await runner.runTask(task);

      assert.strictEqual(runSpy.mock.calls.length, 1);
      assert.strictEqual((result as { success?: boolean }).success, true);
    });

    it('중단일에도 비-키메디 태스크는 정상 실행된다', async () => {
      freezeAtKst('2027-01-05T00:00:00+09:00');
      const runSpy = vi.fn(async () => ({ success: true, message: '인터엠디 퀴즈 완료' }));
      const task = { name: 'intermd_quiz', run: runSpy } as unknown as Task;

      const result = await runner.runTask(task);

      assert.strictEqual(runSpy.mock.calls.length, 1);
      assert.strictEqual((result as { success?: boolean }).success, true);
    });

    it('태스크 모듈을 직접 호출해도 중단일에는 키메디 API를 호출하지 않는다', async () => {
      freezeAtKst('2027-01-05T00:00:00+09:00');
      const workflowSpy = vi.spyOn(KeymediClient.prototype, 'executeAttendanceAndPoints');

      const result = await keymediAttendanceTask.run();

      assert.strictEqual(workflowSpy.mock.calls.length, 0, '로그인/출석체크/설문 조회를 호출하면 안 됨');
      assert.strictEqual(result.success, false);
      assert.strictEqual(result.sunsetBlocked, true);
      assert.ok(result.message?.includes('약관'));
      assert.ok(result.message?.includes(KEYMEDI_TERMS_NOTICE_URL));
    });

    it('중단 안내 문구에는 중단일·사유·약관 링크가 포함된다', () => {
      const message = buildKeymediSunsetBlockedMessage('keymedi_attendance');
      assert.ok(message.includes('2027년 1월 5일부로 키메디 자동화가 중단되었습니다'));
      assert.ok(message.includes('keymedi_attendance'));
      assert.ok(message.includes('이용약관 개정'));
      assert.ok(message.includes(KEYMEDI_TERMS_NOTICE_URL));
    });
  });

  describe('관리자봇 미들웨어', () => {
    it('중단일에는 키메디 명령을 안내로 대체하고 처리로 넘기지 않는다', async () => {
      freezeAtKst('2027-01-05T00:00:00+09:00');
      const [middleware] = installAdminMiddleware();
      assert.ok(middleware, '미들웨어가 등록되어야 함');

      for (const command of ['/run_keymedi_attendance_now', '/keymedi_attendance_now', '/keymedi_attendance']) {
        const { ctx, replies, next, nextCalled } = createAdminCtx(command);
        await middleware(ctx, next);
        assert.strictEqual(nextCalled(), false, `${command} 는 처리 단계로 넘어가면 안 됨`);
        assert.strictEqual(replies.length, 1);
        assert.ok(replies[0].includes('2027년 1월 5일부로 키메디 자동화가 중단되었습니다'), replies[0]);
      }
    });

    it('중단일에도 비-키메디 명령은 정상 처리된다', async () => {
      freezeAtKst('2027-01-05T00:00:00+09:00');
      const [middleware] = installAdminMiddleware();

      for (const command of ['/run_intermd_quiz_now', '/run_etc_daily_quests_now', '/status']) {
        const { ctx, replies, next, nextCalled } = createAdminCtx(command);
        await middleware(ctx, next);
        assert.strictEqual(nextCalled(), true, `${command} 는 처리되어야 함`);
        assert.strictEqual(replies.length, 0);
      }
    });

    it('중단일 이전에는 키메디 명령도 그대로 처리된다', async () => {
      freezeAtKst('2027-01-04T23:59:59+09:00');
      const [middleware] = installAdminMiddleware();
      const { ctx, replies, next, nextCalled } = createAdminCtx('/run_keymedi_attendance_now');

      await middleware(ctx, next);

      assert.strictEqual(nextCalled(), true);
      assert.strictEqual(replies.length, 0);
    });
  });

  describe('상태 조회(/status)', () => {
    it('중단 전에는 키메디 운영 중과 남은 일수를 안내한다', () => {
      const message = buildServiceStatusMessage({
        now: new Date('2027-01-04T09:00:00+09:00'),
        uptimeSeconds: 60,
      });
      assert.ok(message.includes('키메디 기능: 운영 중'), message);
      assert.ok(message.includes('D-1'), message);
      assert.ok(message.includes('유지 기능: 인터엠디·키메디'), message);
      assert.ok(message.includes('HMP·메디게이트·닥플 기능: 🛑 중단됨 (2026-12-17 즉시 중단)'), message);
    });

    it('중단 후에는 키메디 중단 상태를 안내하고 유지 기능 목록에서 키메디를 뺀다', () => {
      const message = buildServiceStatusMessage({
        now: new Date('2027-01-05T00:05:00+09:00'),
        uptimeSeconds: 30,
      });
      assert.ok(message.includes('키메디 기능: 🛑 중단됨'), message);
      assert.ok(message.includes('유지 기능: 인터엠디'), message);
      assert.ok(!message.includes('인터엠디·키메디'), message);
    });
  });

  describe('기타일일퀘스트: 키메디 단계만 중단', () => {
    it('중단일에는 키메디 단계를 건너뛰고 나머지 4개 플랫폼은 정상 실행한다', async () => {
      freezeAtKst('2027-01-05T00:00:00+09:00');

      const intermdSpy = vi
        .spyOn(intermdQuizTaskModule, 'run')
        .mockResolvedValue({ success: true, message: '📋 [인터엠디]' });
      const keymediSpy = vi.spyOn(keymediAttendanceTask, 'run');
      const hmpSpy = vi.spyOn(hmpAttendanceTaskModule, 'run');
      const medigateSpy = vi.spyOn(medigateApplyTaskModule, 'run');
      const docpleSpy = vi.spyOn(docpleDailyTaskModule, 'run');
      const telegramSpy = vi.spyOn(utils, 'sendTelegram').mockResolvedValue(true);

      const result = await etcDailyQuestsTask.run();

      assert.strictEqual(keymediSpy.mock.calls.length, 0, '키메디 단계는 실행되지 않아야 함');
      assert.strictEqual(intermdSpy.mock.calls.length, 1);
      // HMP·메디게이트·닥플은 2026-12-17부터 즉시 중단되어 호출하지 않는다.
      assert.strictEqual(hmpSpy.mock.calls.length, 0, 'HMP 단계는 호출되지 않아야 함');
      assert.strictEqual(medigateSpy.mock.calls.length, 0, '메디게이트 단계는 호출되지 않아야 함');
      assert.strictEqual(docpleSpy.mock.calls.length, 0, '닥플 단계는 호출되지 않아야 함');
      assert.strictEqual(telegramSpy.mock.calls.length, 1, '인터엠디 메시지만 발송되어야 함');

      assert.strictEqual(result.success, true);
      assert.ok(result.message?.includes('키메디: 🛑 중단(2027-01-05~)'), result.message);
      assert.ok(result.message?.includes('HMP: 🛑 중단(2026-12-17~)'), result.message);
      assert.ok(result.message?.includes('메디게이트: 🛑 중단(2026-12-17~)'), result.message);
      assert.ok(result.message?.includes('닥플: 🛑 중단(2026-12-17~)'), result.message);
      assert.ok(result.message?.includes('기타 일일 퀘스트(인터엠디)'), result.message);

      const opts = result.options as { results: etcDailyQuestsTask.EtcDailyQuestsResults };
      assert.strictEqual(opts.results.keymedi.skipped, true);
      assert.strictEqual(opts.results.keymedi.ok, false);
      assert.strictEqual(opts.results.intermd.ok, true);
      assert.strictEqual(opts.results.hmp.skipped, true);
      assert.strictEqual(opts.results.medigate.skipped, true);
      assert.strictEqual(opts.results.docple.skipped, true);
    });

    it('중단일 이전(2027-01-04 23:59:59)에는 키메디 단계가 그대로 실행된다', async () => {
      freezeAtKst('2027-01-04T23:59:59+09:00');

      vi.spyOn(intermdQuizTaskModule, 'run').mockResolvedValue({ success: true, message: '📋 [인터엠디]' });
      const keymediSpy = vi
        .spyOn(keymediAttendanceTask, 'run')
        .mockResolvedValue({ success: true, message: '🔑 [키메디]', options: { totalPoint: 100 } });
      vi.spyOn(hmpAttendanceTaskModule, 'run').mockResolvedValue({ success: true, message: '💊 [HMP]' });
      vi.spyOn(medigateApplyTaskModule, 'run').mockResolvedValue({ success: true, message: '🩺 [메디게이트]' });
      vi.spyOn(docpleDailyTaskModule, 'run').mockResolvedValue({ success: true, message: '📋 [닥플]' });
      vi.spyOn(utils, 'sendTelegram').mockResolvedValue(true);

      const result = await etcDailyQuestsTask.run();

      assert.strictEqual(keymediSpy.mock.calls.length, 1, '중단일 이전에는 키메디 단계가 실행되어야 함');
      assert.ok(result.message?.includes('키메디: ✅ 성공 (100P)'), result.message);
      assert.ok(result.message?.includes('기타 일일 퀘스트(인터엠디, 키메디)'), result.message);
      assert.ok(result.message?.includes('HMP: 🛑 중단(2026-12-17~)'), result.message);
    });
  });
});
