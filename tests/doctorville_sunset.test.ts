import assert from 'node:assert';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import type { Telegraf } from 'telegraf';
import {
  DOCTORVILLE_LAST_ACTIVE_DATE,
  DOCTORVILLE_SHUTDOWN_DATE,
  DOCTORVILLE_TERMS_NOTICE_URL,
  buildSunsetBlockedMessage,
  buildSunsetNoticeBlock,
  getDoctorvilleServiceState,
  getSeoulDateString,
  isDoctorvilleAdminCommand,
  isDoctorvilleServiceStopped,
  isDoctorvilleTask,
  parseBotCommand,
  shouldIncludeSunsetNotice,
} from '../src/core/sunset';
import { buildServiceStatusMessage } from '../src/core/service_status';
import * as runner from '../src/core/runner';
import * as storage from '../src/services/storage';
import { formatTodayLinksBroadcast, run as runTodayLinks } from '../src/tasks/today_links';
import { getBot, setBot } from '../src/services/bot_instance';
import {
  applyDoctorvilleSunset,
  isSunsetShutdownApplied,
  resetSunsetShutdownForTest,
} from '../src/services/sunset_watchdog';
import { setupAdminBotMiddleware } from '../src/services/telegram/admin_handlers/index';
import type { Task } from '../src/types';

// 오늘의 링크가 설문 목록을 외부 API로 조회하지 않도록 고정한다. (다른 export는 원본 유지)
vi.mock('../src/modules/seminar_survey_api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/modules/seminar_survey_api')>();
  return {
    ...actual,
    fetchSurveyMainList: vi.fn(async () => ({ success: true, ongoingItems: [] })),
  };
});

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

describe('닥터빌 서비스 종료(선셋) 정책 테스트', () => {
  beforeEach(() => {
    storage.setDatabasePath(':memory:');
    storage.clear();
    process.env.TELEGRAM_CHAT_ID = '12345';
    resetSunsetShutdownForTest();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetSunsetShutdownForTest();
    setBot('notice', null);
    setBot('admin', null);
    delete process.env.TELEGRAM_CHAT_ID;
    storage.closeDatabase();
  });

  describe('날짜 경계 (2026-12-22 23:59:59 KST vs 2026-12-23 00:00 KST)', () => {
    it('2026-12-22 23:59:59 KST까지는 운영 중, 2026-12-23 00:00 KST부터 중단', () => {
      assert.strictEqual(isDoctorvilleServiceStopped(new Date('2026-12-22T23:59:59+09:00')), false);
      assert.strictEqual(getSeoulDateString(new Date('2026-12-22T23:59:59+09:00')), '2026-12-22');

      assert.strictEqual(isDoctorvilleServiceStopped(new Date('2026-12-23T00:00:00+09:00')), true);
      assert.strictEqual(getSeoulDateString(new Date('2026-12-23T00:00:00+09:00')), '2026-12-23');
    });

    it('UTC 표기로도 KST 자정 경계가 동일하게 적용된다', () => {
      // 2026-12-22T14:59:59Z = 2026-12-22 23:59:59 KST
      assert.strictEqual(isDoctorvilleServiceStopped(new Date('2026-12-22T14:59:59Z')), false);
      // 2026-12-22T15:00:00Z = 2026-12-23 00:00:00 KST
      assert.strictEqual(isDoctorvilleServiceStopped(new Date('2026-12-22T15:00:00Z')), true);
    });

    it('중단 예고 공지는 2026-12-15 ~ 2026-12-22 에만 포함된다', () => {
      assert.strictEqual(shouldIncludeSunsetNotice('2026-12-14'), false);
      assert.strictEqual(shouldIncludeSunsetNotice('2026-12-15'), true);
      assert.strictEqual(shouldIncludeSunsetNotice('2026-12-20'), true);
      assert.strictEqual(shouldIncludeSunsetNotice('2026-12-22'), true);
      assert.strictEqual(shouldIncludeSunsetNotice('2026-12-23'), false);
      assert.strictEqual(shouldIncludeSunsetNotice('2026-12-24'), false);
    });

    it('현재 날짜 기준으로도 공지 포함 여부가 계산된다', () => {
      assert.strictEqual(shouldIncludeSunsetNotice(undefined, new Date('2026-12-15T09:00:00+09:00')), true);
      assert.strictEqual(shouldIncludeSunsetNotice(undefined, new Date('2026-12-22T23:59:00+09:00')), true);
      assert.strictEqual(shouldIncludeSunsetNotice(undefined, new Date('2026-12-23T00:00:00+09:00')), false);
      assert.strictEqual(shouldIncludeSunsetNotice(undefined, new Date('2026-12-01T09:00:00+09:00')), false);
    });

    it('서비스 상태 요약이 중단일/남은 일수를 올바르게 알려준다', () => {
      const before = getDoctorvilleServiceState(new Date('2026-12-22T09:00:00+09:00'));
      assert.strictEqual(before.stopped, false);
      assert.strictEqual(before.todayKst, DOCTORVILLE_LAST_ACTIVE_DATE);
      assert.strictEqual(before.shutdownDate, DOCTORVILLE_SHUTDOWN_DATE);
      assert.strictEqual(before.daysUntilShutdown, 1);
      assert.strictEqual(before.noticeActiveToday, true);

      const after = getDoctorvilleServiceState(new Date('2026-12-23T00:00:00+09:00'));
      assert.strictEqual(after.stopped, true);
      assert.strictEqual(after.daysUntilShutdown, 0);
      assert.strictEqual(after.noticeActiveToday, false);
    });
  });

  describe('오늘의 링크: 종료 예고 공지 포함', () => {
    it('공지 블록에 약관 링크와 12/23 중단 항목이 들어 있다', () => {
      const block = buildSunsetNoticeBlock();
      assert.ok(block.includes(DOCTORVILLE_TERMS_NOTICE_URL), '약관 변경 안내 링크 누락');
      assert.ok(block.includes('2026-12-23'), '중단일 안내 누락');
      assert.ok(block.includes('12월 23일부로 운영을 중단'), '운영 중단 문구 누락');
      assert.ok(block.includes('공지 채널 운영 중단'), '채널 운영 중단 안내 누락');
      assert.ok(block.includes('@DV_notice_bot'), '개별 알림봇 안내 누락');
    });

    it('includeSunsetNotice=true 일 때만 본문에 공지가 들어간다', () => {
      const base = {
        quizInfo: null,
        seminarMessage: null,
        storedNewSeminars: [],
      };

      const withNotice = formatTodayLinksBroadcast({ ...base, includeSunsetNotice: true });
      assert.ok(withNotice.message.includes('봇 운영 종료 안내'), '공지 블록이 포함되어야 함');
      assert.ok(withNotice.message.includes(DOCTORVILLE_TERMS_NOTICE_URL));
      // 공지는 메시지 맨 위 최상단(날짜 헤더보다 앞)에 위치한다.
      assert.ok(withNotice.message.startsWith('<blockquote>🛑'), '공지가 메시지 맨 위에 있어야 함');
      assert.ok(
        withNotice.message.indexOf('봇 운영 종료 안내') < withNotice.message.indexOf('📅'),
        '공지가 날짜 헤더보다 앞에 있어야 함',
      );
      assert.ok(
        withNotice.message.indexOf('봇 운영 종료 안내') < withNotice.message.indexOf('출석체크'),
        '공지가 출석체크보다 앞에 있어야 함',
      );

      const withoutNotice = formatTodayLinksBroadcast(base);
      assert.ok(!withoutNotice.message.includes('봇 운영 종료 안내'), '공지가 없어야 함');
      assert.ok(withoutNotice.message.startsWith('📅'), '공지가 없으면 날짜 헤더가 맨 위여야 함');
    });

    it('2026-12-22 실행분에는 공지가 포함되고 2026-12-23 실행분에는 포함되지 않는다', async () => {
      try {
        freezeAtKst('2026-12-22T09:00:00+09:00');
        const beforeShutdown = await runTodayLinks({});
        assert.strictEqual(beforeShutdown.success, true);
        assert.ok(beforeShutdown.message.includes('봇 운영 종료 안내'), '12/22 발송분에는 공지 포함');
        assert.ok(beforeShutdown.message.includes(DOCTORVILLE_TERMS_NOTICE_URL));

        freezeAtKst('2026-12-23T09:00:00+09:00');
        const afterShutdown = await runTodayLinks({});
        assert.strictEqual(afterShutdown.success, true);
        assert.ok(!afterShutdown.message.includes('봇 운영 종료 안내'), '12/23 이후 발송분에는 공지 미포함');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('태스크/명령 분류', () => {
    it('닥터빌 태스크와 비-닥터빌 태스크를 구분한다', () => {
      for (const name of [
        'daily_routine',
        'sync_seminars',
        'apply_seminars',
        'monitor_lunch_seminars',
        'today_quiz',
        'today_links',
        'point_exchange',
        'check_point',
        'check_seminar_point',
        'check_advanced_seminars',
        'broadcast_today_links_daily',
        'hourly_today_links',
      ]) {
        assert.strictEqual(isDoctorvilleTask(name), true, `${name}은 닥터빌 태스크로 분류되어야 함`);
      }

      for (const name of [
        'medigate_apply_symposium',
        'medigate_watch_symposium',
        'medigate_symposium_monitor',
        'hmp_attendance',
        'intermd_quiz',
        'keymedi_attendance',
        'docple_daily',
        '기타일일퀘스트',
        'etc_daily_quests',
      ]) {
        assert.strictEqual(isDoctorvilleTask(name), false, `${name}은 유지되어야 함`);
      }
    });

    it('관리자 명령어 분류와 파싱이 정확하다', () => {
      assert.strictEqual(isDoctorvilleAdminCommand('check_point'), true);
      assert.strictEqual(isDoctorvilleAdminCommand('/today_links'), true);
      assert.strictEqual(isDoctorvilleAdminCommand('kakaopay_point_exchange'), true);
      assert.strictEqual(isDoctorvilleAdminCommand('run_hmp_attendance_now'), false);
      assert.strictEqual(isDoctorvilleAdminCommand('run_etc_daily_quests_now'), false);
      assert.strictEqual(isDoctorvilleAdminCommand('status'), false);

      assert.strictEqual(parseBotCommand('/today_links@DV_auto_bot 12/22'), 'today_links');
      assert.strictEqual(parseBotCommand('  /check_point  '), 'check_point');
      assert.strictEqual(parseBotCommand('안녕하세요'), null);
      assert.strictEqual(parseBotCommand(undefined), null);
    });
  });

  describe('실행 차단 (스케줄러·수동 실행 공통 경로)', () => {
    it('중단일에는 닥터빌 태스크가 실행되지 않고 안내 결과를 돌려준다', async () => {
      freezeAtKst('2026-12-23T00:00:00+09:00');
      const runSpy = vi.fn(async () => ({ success: true, message: '실행되면 안 됨' }));
      const task = { name: 'today_links', run: runSpy } as unknown as Task;

      const result = await runner.runTask(task);

      assert.strictEqual(runSpy.mock.calls.length, 0, '닥터빌 태스크는 실행되지 않아야 함');
      assert.strictEqual((result as { success?: boolean }).success, false);
      assert.strictEqual((result as { sunsetBlocked?: boolean }).sunsetBlocked, true);
      assert.ok(
        (result as { message?: string }).message?.includes('12월 23일부로 닥터빌 기능이 중단되었습니다'),
        '중단 안내 문구가 포함되어야 함',
      );
    });

    it('중단일에도 비-닥터빌 태스크는 정상 실행된다', async () => {
      freezeAtKst('2026-12-23T00:00:00+09:00');
      const runSpy = vi.fn(async () => ({ success: true, message: 'HMP 출석체크 완료' }));
      const task = { name: 'hmp_attendance', run: runSpy } as unknown as Task;

      const result = await runner.runTask(task);

      assert.strictEqual(runSpy.mock.calls.length, 1, '비-닥터빌 태스크는 실행되어야 함');
      assert.strictEqual((result as { success?: boolean }).success, true);
    });

    it('중단일 이전에는 닥터빌 태스크가 정상 실행된다', async () => {
      freezeAtKst('2026-12-22T23:59:59+09:00');
      const runSpy = vi.fn(async () => ({ success: true, message: '정상 실행' }));
      const task = { name: 'today_links', run: runSpy } as unknown as Task;

      const result = await runner.runTask(task);

      assert.strictEqual(runSpy.mock.calls.length, 1, '중단일 이전에는 실행되어야 함');
      assert.strictEqual((result as { success?: boolean }).success, true);
    });

    it('중단 안내 문구에는 중단 사유와 약관 링크가 포함된다', () => {
      const message = buildSunsetBlockedMessage('check_point');
      assert.ok(message.includes('12월 23일부로 닥터빌 기능이 중단되었습니다'));
      assert.ok(message.includes('check_point'));
      assert.ok(message.includes(DOCTORVILLE_TERMS_NOTICE_URL));
    });
  });

  describe('관리자봇 미들웨어', () => {
    it('중단일에는 닥터빌 명령을 안내로 대체하고 처리로 넘기지 않는다', async () => {
      freezeAtKst('2026-12-23T00:00:00+09:00');
      const [middleware] = installAdminMiddleware();
      assert.ok(middleware, '미들웨어가 등록되어야 함');

      for (const command of ['/check_point', '/today_links 12/22', '/naverpay_point_exchange']) {
        const { ctx, replies, next, nextCalled } = createAdminCtx(command);
        await middleware(ctx, next);
        assert.strictEqual(nextCalled(), false, `${command} 는 처리 단계로 넘어가면 안 됨`);
        assert.strictEqual(replies.length, 1);
        assert.ok(replies[0].includes('12월 23일부로 닥터빌 기능이 중단되었습니다'), replies[0]);
      }
    });

    it('중단일에도 비-닥터빌 명령과 상태 조회는 정상 처리된다', async () => {
      freezeAtKst('2026-12-23T00:00:00+09:00');
      const [middleware] = installAdminMiddleware();

      for (const command of ['/run_hmp_attendance_now', '/run_etc_daily_quests_now', '/status', '/log 10']) {
        const { ctx, replies, next, nextCalled } = createAdminCtx(command);
        await middleware(ctx, next);
        assert.strictEqual(nextCalled(), true, `${command} 는 처리되어야 함`);
        assert.strictEqual(replies.length, 0);
      }
    });

    it('중단일 이전에는 닥터빌 명령도 그대로 처리된다', async () => {
      freezeAtKst('2026-12-22T09:00:00+09:00');
      const [middleware] = installAdminMiddleware();
      const { ctx, replies, next, nextCalled } = createAdminCtx('/check_point');

      await middleware(ctx, next);

      assert.strictEqual(nextCalled(), true);
      assert.strictEqual(replies.length, 0);
    });
  });

  describe('공지봇 중단', () => {
    it('중단일 이전에는 공지봇을 그대로 둔다', () => {
      const stop = vi.fn();
      setBot('notice', { stop } as unknown as Telegraf);

      assert.strictEqual(applyDoctorvilleSunset(new Date('2026-12-22T23:59:59+09:00')), false);
      assert.strictEqual(stop.mock.calls.length, 0);
      assert.ok(getBot('notice') !== null);
      assert.strictEqual(isSunsetShutdownApplied(), false);
    });

    it('중단일이 되면 공지봇 폴링을 멈추고 인스턴스를 비운다', () => {
      const stop = vi.fn();
      setBot('notice', { stop } as unknown as Telegraf);

      assert.strictEqual(applyDoctorvilleSunset(new Date('2026-12-23T00:00:00+09:00')), true);
      assert.strictEqual(stop.mock.calls.length, 1);
      assert.strictEqual(getBot('notice'), null, '공지봇 인스턴스가 비워져 채널/개별 발송이 무력화되어야 함');
      assert.strictEqual(isSunsetShutdownApplied(), true);

      // 두 번째 호출은 아무 것도 하지 않는다.
      assert.strictEqual(applyDoctorvilleSunset(new Date('2026-12-24T00:00:00+09:00')), true);
      assert.strictEqual(stop.mock.calls.length, 1);
    });

    it('setBot으로 등록되는 심화 세미나 명령도 중단일에는 안내만 반환한다', async () => {
      freezeAtKst('2026-12-23T00:00:00+09:00');
      const handlers: Record<string, (ctx: unknown) => Promise<unknown>> = {};
      const fakeAdminBot = {
        command: (name: string | string[], handler: (ctx: unknown) => Promise<unknown>) => {
          for (const n of Array.isArray(name) ? name : [name]) handlers[n] = handler;
        },
      } as unknown as Telegraf;
      setBot('admin', fakeAdminBot);

      const replies: string[] = [];
      const ctx = { reply: async (body: string) => replies.push(body) };
      await handlers['check_advanced_seminars'](ctx);

      assert.strictEqual(replies.length, 1);
      assert.ok(replies[0].includes('12월 23일부로 닥터빌 기능이 중단되었습니다'), replies[0]);
    });
  });

  describe('상태 조회(/status)', () => {
    it('중단 전에는 운영 중과 남은 일수를 안내한다', () => {
      const message = buildServiceStatusMessage({
        now: new Date('2026-12-22T09:00:00+09:00'),
        uptimeSeconds: 3_725,
      });
      assert.ok(message.includes('온라인'), message);
      assert.ok(message.includes('업타임 1시간 2분'), message);
      assert.ok(message.includes('닥터빌 기능: 운영 중'), message);
      assert.ok(message.includes('D-1'), message);
      assert.ok(message.includes('2026-12-22 09:00'), message);
    });

    it('중단 후에는 중단 상태를 안내한다', () => {
      const message = buildServiceStatusMessage({
        now: new Date('2026-12-23T00:05:00+09:00'),
        uptimeSeconds: 30,
      });
      assert.ok(message.includes('닥터빌 기능: 🛑 중단됨'), message);
      assert.ok(message.includes('공지봇: 🛑 중단됨'), message);
      assert.ok(message.includes('등록 태스크'), message);
    });
  });
});
