import assert from 'node:assert';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import type { Telegraf } from 'telegraf';
import {
  IMMEDIATE_STOP_DATE,
  IMMEDIATELY_STOPPED_ADMIN_COMMANDS,
  IMMEDIATELY_STOPPED_TASK_NAMES,
  buildImmediatelyStoppedMessage,
  getImmediateStopState,
  isImmediatelyStoppedAdminCommand,
  isImmediatelyStoppedTask,
  isPlatformStopped,
} from '../src/core/immediate_stop';
import { buildServiceStatusMessage } from '../src/core/service_status';
import * as runner from '../src/core/runner';
import * as storage from '../src/services/storage';
import { HmpClient } from '../src/modules/hmp_api';
import { MedigateClient, type MedigateSymposiumItem } from '../src/modules/medigate_api';
import * as hmpAttendanceTask from '../src/tasks/hmp_attendance';
import * as medigateApplyTask from '../src/tasks/medigate_apply_symposium';
import * as medigateWatchTask from '../src/tasks/medigate_watch_symposium';
import * as docpleDailyTask from '../src/tasks/docple_daily';
import * as intermdQuizTaskModule from '../src/tasks/intermd_quiz';
import * as keymediAttendanceTaskModule from '../src/tasks/keymedi_attendance';
import * as etcDailyQuestsTask from '../src/tasks/etc_daily_quests';
import * as utils from '../src/modules/utils';
import { checkAndWatchMedigateSymposiums } from '../src/services/medigate_monitor_service';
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

describe('HMP·메디게이트·닥플 자동화 즉시 중단 정책 테스트', () => {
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

  describe('분류 (태스크/관리자 명령)', () => {
    it('HMP·메디게이트·닥플 태스크만 중단 대상으로 분류한다', () => {
      for (const name of [
        'hmp_attendance',
        'medigate_apply_symposium',
        'medigate_apply',
        'medigate_watch_symposium',
        'medigate_watch',
        'medigate_symposium_monitor',
        'docple_daily',
      ]) {
        assert.strictEqual(isImmediatelyStoppedTask(name), true, `${name}은 중단 대상이어야 함`);
      }
      assert.strictEqual(isImmediatelyStoppedTask(' HMP_ATTENDANCE '), true);

      // 유지 대상은 중단 분류에 섞이지 않는다.
      for (const name of [
        'intermd_quiz',
        '기타일일퀘스트',
        'etc_daily_quests',
        'keymedi_attendance',
        'today_links',
        'daily_routine',
        'check_point',
        'seminar_detail',
        'run_seminar_quiz',
        '',
        null,
      ]) {
        assert.strictEqual(isImmediatelyStoppedTask(name as string), false, `${name}은 중단 대상이 아니어야 함`);
      }
    });

    it('전용 관리자 명령만 중단 대상으로 분류한다', () => {
      for (const command of IMMEDIATELY_STOPPED_ADMIN_COMMANDS) {
        assert.strictEqual(isImmediatelyStoppedAdminCommand(command), true, `/${command} 는 중단 대상이어야 함`);
        assert.strictEqual(isImmediatelyStoppedAdminCommand(`/${command}`), true);
      }
      for (const command of [
        'run_etc_daily_quests_now',
        'etc_daily_quests_now',
        '기타일일퀘스트',
        'run_intermd_quiz_now',
        'run_keymedi_attendance_now',
        'status',
        'log',
        'check_point',
        'schedules',
        '',
        null,
      ]) {
        assert.strictEqual(
          isImmediatelyStoppedAdminCommand(command as string),
          false,
          `/${command} 는 중단 대상이 아니어야 함`,
        );
      }
      assert.strictEqual(IMMEDIATELY_STOPPED_TASK_NAMES.length, 7);
    });

    it('중단 상태 요약과 안내 문구에 중단일·플랫폼·유지 기능이 드러난다', () => {
      const state = getImmediateStopState();
      assert.strictEqual(state.stopped, true);
      assert.strictEqual(state.stoppedDate, IMMEDIATE_STOP_DATE);
      assert.deepStrictEqual(state.platforms, ['HMP', '메디게이트', '닥플']);
      assert.strictEqual(isPlatformStopped('hmp'), true);
      assert.strictEqual(isPlatformStopped('medigate'), true);
      assert.strictEqual(isPlatformStopped('docple'), true);

      const message = buildImmediatelyStoppedMessage('hmp_attendance');
      assert.ok(message.includes('HMP·메디게이트·닥플 자동화가 중단되었습니다'), message);
      assert.ok(message.includes('(hmp_attendance)'), message);
      assert.ok(message.includes(IMMEDIATE_STOP_DATE), message);
      assert.ok(message.includes('인터엠디'), message);
    });
  });

  describe('실행 차단 (스케줄러·수동 실행·autoResume 공통 경로)', () => {
    it('중단된 7개 태스크는 runner에서 실행되지 않고 안내 결과를 돌려준다', async () => {
      freezeAtKst('2026-12-17T09:00:00+09:00');

      for (const name of IMMEDIATELY_STOPPED_TASK_NAMES) {
        const runSpy = vi.fn(async () => ({ success: true, message: '실행되면 안 됨' }));
        const task = { name, run: runSpy } as unknown as Task;

        const result = await runner.runTask(task);

        assert.strictEqual(runSpy.mock.calls.length, 0, `${name} 태스크는 실행되지 않아야 함`);
        assert.strictEqual((result as { sunsetBlocked?: boolean }).sunsetBlocked, true, name);
        assert.ok(
          (result as { message?: string }).message?.includes('HMP·메디게이트·닥플 자동화가 중단되었습니다'),
          `${name} 중단 안내 문구가 포함되어야 함`,
        );
      }
    });

    it('인터엠디·기타일일퀘스트를 포함한 나머지 태스크는 정상 실행된다', async () => {
      freezeAtKst('2026-12-17T09:00:00+09:00');

      for (const name of ['intermd_quiz', '기타일일퀘스트', 'etc_daily_quests', 'today_links', 'keymedi_attendance']) {
        const runSpy = vi.fn(async () => ({ success: true, message: '정상 실행' }));
        const task = { name, run: runSpy } as unknown as Task;

        const result = await runner.runTask(task);

        assert.strictEqual(runSpy.mock.calls.length, 1, `${name} 태스크는 실행되어야 함`);
        assert.strictEqual((result as { success?: boolean }).success, true);
      }
    });
  });

  describe('태스크 모듈 직접 호출 차단 (API/브라우저 로그인 0회)', () => {
    it('hmp_attendance: HMP API 워크플로를 호출하지 않는다', async () => {
      const workflowSpy = vi.spyOn(HmpClient.prototype, 'runAttendanceWorkflow');

      const result = await hmpAttendanceTask.run();

      assert.strictEqual(workflowSpy.mock.calls.length, 0, 'HMP 로그인/출석체크를 호출하면 안 됨');
      assert.strictEqual(result.success, false);
      assert.strictEqual(result.sunsetBlocked, true);
    });

    it('medigate_apply_symposium: 메디게이트 로그인·자동 신청을 호출하지 않는다', async () => {
      const applySpy = vi.spyOn(MedigateClient.prototype, 'applyAllAvailableSymposiums');
      const loginSpy = vi.spyOn(MedigateClient.prototype, 'login');

      const result = await medigateApplyTask.run();

      assert.strictEqual(applySpy.mock.calls.length, 0, '메디게이트 자동 신청을 호출하면 안 됨');
      assert.strictEqual(loginSpy.mock.calls.length, 0, '메디게이트 로그인을 호출하면 안 됨');
      assert.strictEqual(result.success, false);
      assert.strictEqual(result.sunsetBlocked, true);
    });

    it('medigate_watch_symposium: 메디게이트 시청·Heartbeat를 호출하지 않는다', async () => {
      const watchSpy = vi.spyOn(MedigateClient.prototype, 'watchSymposiumLive');
      const allWatchSpy = vi.spyOn(MedigateClient.prototype, 'watchAllOnAirSymposiums');

      const result = await medigateWatchTask.run({ args: { webinarIdx: '5011', duration: '30' } });

      assert.strictEqual(watchSpy.mock.calls.length, 0, '메디게이트 시청을 호출하면 안 됨');
      assert.strictEqual(allWatchSpy.mock.calls.length, 0);
      assert.strictEqual(result.success, false);
      assert.strictEqual(result.sunsetBlocked, true);
    });

    it('docple_daily: 닥플 로그인·자동화를 호출하지 않는다', async () => {
      const result = await docpleDailyTask.run();

      assert.strictEqual(result.success, false);
      assert.strictEqual(result.sunsetBlocked, true);
      assert.ok(result.message?.includes('닥플'));
    });

    it('메디게이트 온에어 감시는 클라이언트를 만들기 전에 중단된다', async () => {
      const client = new MedigateClient();
      const loginSpy = vi.spyOn(client, 'login');
      const listSpy = vi.spyOn(client, 'getSymposiumList');

      const res = await checkAndWatchMedigateSymposiums({ client });

      assert.strictEqual(loginSpy.mock.calls.length, 0, '메디게이트 로그인을 호출하면 안 됨');
      assert.strictEqual(listSpy.mock.calls.length, 0);
      assert.strictEqual(res.checked, false);
      assert.strictEqual(res.message, '메디게이트 자동화가 중단되었습니다.');
    });
  });

  describe('관리자봇 미들웨어', () => {
    it('HMP·메디게이트·닥플 전용 명령은 안내로 대체하고 처리로 넘기지 않는다', async () => {
      const [middleware] = installAdminMiddleware();
      assert.ok(middleware, '미들웨어가 등록되어야 함');

      for (const command of [
        '/run_hmp_attendance_now',
        '/hmp_attendance',
        '/run_docple_daily_now',
        '/docple_daily',
        '/run_medigate_apply_now',
        '/medigate_apply',
        '/run_medigate_watch_now',
        '/medigate_watch',
      ]) {
        const { ctx, replies, next, nextCalled } = createAdminCtx(command);
        await middleware(ctx, next);
        assert.strictEqual(nextCalled(), false, `${command} 는 처리 단계로 넘어가면 안 됨`);
        assert.strictEqual(replies.length, 1);
        assert.ok(replies[0].includes('HMP·메디게이트·닥플 자동화가 중단되었습니다'), replies[0]);
      }
    });

    it('기타일일퀘스트·인터엠디·상태·로그 명령은 그대로 처리된다', async () => {
      const [middleware] = installAdminMiddleware();

      for (const command of [
        '/run_etc_daily_quests_now',
        '/etc_daily_quests',
        '/run_intermd_quiz_now',
        '/run_keymedi_attendance_now',
        '/status',
        '/schedules',
        '/log 10',
        '/list_seminar_quiz',
      ]) {
        const { ctx, replies, next, nextCalled } = createAdminCtx(command);
        await middleware(ctx, next);
        assert.strictEqual(nextCalled(), true, `${command} 는 처리되어야 함`);
        assert.strictEqual(replies.length, 0);
      }
    });
  });

  describe('상태 조회(/status)', () => {
    it('HMP·메디게이트·닥플 중단 상태와 유지 기능을 안내한다', () => {
      const message = buildServiceStatusMessage({
        now: new Date('2026-12-17T09:00:00+09:00'),
        uptimeSeconds: 60,
      });

      assert.ok(message.includes('HMP·메디게이트·닥플 기능: 🛑 중단됨 (2026-12-17 즉시 중단)'), message);
      assert.ok(message.includes('유지 기능: 인터엠디·키메디'), message);
      assert.ok(!message.includes('유지 기능: 메디게이트'), message);
    });
  });

  describe('기타일일퀘스트: 인터엠디만 정상 실행', () => {
    it('인터엠디는 실행되고 HMP·메디게이트·닥플 단계는 호출·실패 집계되지 않는다', async () => {
      freezeAtKst('2026-12-17T08:01:00+09:00');

      const intermdSpy = vi
        .spyOn(intermdQuizTaskModule, 'run')
        .mockResolvedValue({ success: true, message: '📋 [인터엠디]', options: { memberPoint: 100 } });
      // 키메디는 2027-01-05까지 유지되므로(외부 호출 없이) 성공으로 모킹한다.
      vi.spyOn(keymediAttendanceTaskModule, 'run').mockResolvedValue({
        success: true,
        message: '🔑 [키메디]',
      });
      const hmpWorkflowSpy = vi.spyOn(HmpClient.prototype, 'runAttendanceWorkflow');
      const medigateApplySpy = vi.spyOn(MedigateClient.prototype, 'applyAllAvailableSymposiums');
      const medigateLoginSpy = vi.spyOn(MedigateClient.prototype, 'login');
      const telegramSpy = vi.spyOn(utils, 'sendTelegram').mockResolvedValue(true);

      const result = await etcDailyQuestsTask.run();

      assert.strictEqual(intermdSpy.mock.calls.length, 1);
      assert.strictEqual(hmpWorkflowSpy.mock.calls.length, 0, 'HMP API 호출 0회');
      assert.strictEqual(medigateApplySpy.mock.calls.length, 0, '메디게이트 API 호출 0회');
      assert.strictEqual(medigateLoginSpy.mock.calls.length, 0, '메디게이트 로그인 0회');
      assert.strictEqual(telegramSpy.mock.calls.length, 2, '인터엠디·키메디 메시지만 발송');

      assert.strictEqual(result.success, true);
      assert.ok(result.message?.includes('인터엠디: ✅ 성공 (100P)'), result.message);
      assert.ok(result.message?.includes('HMP: 🛑 중단(2026-12-17~)'), result.message);
      assert.ok(result.message?.includes('메디게이트: 🛑 중단(2026-12-17~)'), result.message);
      assert.ok(result.message?.includes('닥플: 🛑 중단(2026-12-17~)'), result.message);

      const opts = result.options as { results: etcDailyQuestsTask.EtcDailyQuestsResults };
      assert.strictEqual(opts.results.hmp.skipped, true);
      assert.strictEqual(opts.results.medigate.skipped, true);
      assert.strictEqual(opts.results.docple.skipped, true);
    });
  });

  describe('메디게이트 구독 알림 경로', () => {
    it('중단 상태에서는 온에어 심포지움 시작 알림도 발송되지 않는다', async () => {
      const client = new MedigateClient();
      vi.spyOn(client, 'login').mockResolvedValue({ success: true, message: '로그인 성공' });
      const items = [{ webinarIdx: 7001, subject: '테스트', status: 'ING' }] as MedigateSymposiumItem[];
      vi.spyOn(client, 'getSymposiumList').mockResolvedValue(items);

      const res = await checkAndWatchMedigateSymposiums({ client });

      assert.strictEqual(res.targets.length, 0);
      assert.strictEqual(res.checked, false);
    });
  });
});
