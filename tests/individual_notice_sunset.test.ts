import assert from 'node:assert';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import {
  DOCTORVILLE_TERMS_NOTICE_URL,
  SUNSET_NOTICE_MARKER,
  appendSunsetNoticeToIndividualMessage,
  buildSunsetNoticeBlock,
} from '../src/core/sunset';
import { setBot } from '../src/services/bot_instance';
import * as storage from '../src/services/storage';
import {
  sendNewSeminarToSubscribers,
  sendToTopicSubscribers,
  updateSubscription,
} from '../src/services/subscription_service';
import type { SeminarListItem } from '../src/services/seminar_repository';

/** Date만 고정한다. (알림 발송 딜레이가 쓰는 타이머는 실제 타이머 유지) */
function freezeAtKst(iso: string): void {
  const target = new Date(iso);
  vi.useFakeTimers({ toFake: ['Date'], now: target });
}

interface SentMessage {
  chatId: number;
  text: string;
  options?: unknown;
}

/** 공지봇(notice) 대역을 등록하고, 실제로 전송된 메시지를 모아 돌려준다. */
function installNoticeBot(): SentMessage[] {
  const sent: SentMessage[] = [];
  const fakeBot = {
    command: () => {},
    stop: () => {},
    telegram: {
      sendMessage: async (chatId: number, text: string, options?: unknown) => {
        sent.push({ chatId, text, options });
        return { message_id: sent.length };
      },
    },
  };
  setBot('notice', fakeBot as unknown as Parameters<typeof setBot>[1]);
  return sent;
}

function makeSeminar(id: string, overrides: Partial<SeminarListItem> = {}): SeminarListItem {
  return {
    seminarId: id,
    name: `테스트 세미나 ${id}`,
    url: `https://m.doctorville.co.kr/cme/seminar/${id}`,
    date: '2026-12-20',
    time: '19:00',
    currentCount: '100',
    totalCount: '1000',
    nightTime: false,
    isAdvancedSurvey: false,
    ...overrides,
  } as SeminarListItem;
}

describe('개별 알림(구독자 DM) 종료 예고 공지', () => {
  beforeEach(() => {
    storage.setDatabasePath(':memory:');
    storage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    setBot('notice', null);
    storage.closeDatabase();
  });

  describe('appendSunsetNoticeToIndividualMessage', () => {
    const base = '📋 <b>[테스트 알림]</b>\n본문입니다.';

    it('2026-12-15 ~ 2026-12-22 (KST) 발송분에만 공지를 붙인다', () => {
      assert.strictEqual(
        appendSunsetNoticeToIndividualMessage(base, { now: new Date('2026-12-14T23:59:59+09:00') }),
        base,
        '공지 시작 전(12/14)에는 붙지 않아야 한다',
      );

      for (const iso of ['2026-12-15T00:00:00+09:00', '2026-12-22T23:59:59+09:00']) {
        const decorated = appendSunsetNoticeToIndividualMessage(base, { now: new Date(iso), parseMode: 'HTML' });
        assert.ok(decorated.startsWith(base), `${iso}: 알림 본문이 맨 앞에 유지되어야 한다`);
        assert.ok(decorated.endsWith(buildSunsetNoticeBlock()), `${iso}: 공지는 메시지 맨 아래에 붙어야 한다`);
        assert.ok(decorated.includes(DOCTORVILLE_TERMS_NOTICE_URL), `${iso}: 약관 링크가 포함되어야 한다`);
      }

      assert.strictEqual(
        appendSunsetNoticeToIndividualMessage(base, { now: new Date('2026-12-23T00:00:00+09:00') }),
        base,
        '중단일(12/23)부터는 붙지 않아야 한다',
      );
    });

    it('이미 공지가 들어 있는 메시지는 중복 부착하지 않는다', () => {
      // '오늘의 링크' 개별 발송분처럼 메시지 자체에 공지가 이미 포함된 경우
      const already = `${buildSunsetNoticeBlock()}\n\n📅 <b>[12월 16일 오늘의 링크]</b>\n본문`;
      const result = appendSunsetNoticeToIndividualMessage(already, { now: new Date('2026-12-16T09:00:00+09:00') });
      assert.strictEqual(result, already);
      assert.strictEqual(result.split(SUNSET_NOTICE_MARKER).length - 1, 1, '공지는 한 번만 들어가야 한다');
    });

    it('빈 메시지는 그대로 돌려준다', () => {
      assert.strictEqual(appendSunsetNoticeToIndividualMessage('', { now: new Date('2026-12-16T09:00:00+09:00') }), '');
    });

    it('HTML로 발송하지 않는 알림에는 태그 없는 공지를 붙인다', () => {
      // 인터엠디 퀴즈처럼 parse_mode 없이(평문) 나가는 개별 알림
      const plain = appendSunsetNoticeToIndividualMessage('📝 [인터엠디 오늘의 퀴즈]\n문제...', {
        now: new Date('2026-12-16T09:00:00+09:00'),
      });
      assert.ok(plain.includes(SUNSET_NOTICE_MARKER));
      assert.ok(plain.includes(DOCTORVILLE_TERMS_NOTICE_URL));
      assert.ok(!plain.includes('<blockquote>'), '평문 발송에는 HTML 태그가 들어가면 안 된다');
      assert.ok(!plain.includes('<b>'), '평문 발송에는 HTML 태그가 들어가면 안 된다');
    });
  });

  describe('공지봇 개별 알림 발송', () => {
    it('토픽 구독 알림(survey_closing_20) 맨 아래에 공지가 붙는다', async () => {
      freezeAtKst('2026-12-16T09:00:00+09:00');
      updateSubscription(111, { surveyClosing20: true });
      const sent = installNoticeBot();

      const result = await sendToTopicSubscribers('survey_closing_20', '⏰ <b>[설문 마감 임박]</b>\n설문 A', {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      });

      assert.deepStrictEqual(result, { successCount: 1, failCount: 0 });
      assert.strictEqual(sent.length, 1);
      assert.strictEqual(sent[0].chatId, 111);
      assert.ok(sent[0].text.startsWith('⏰ <b>[설문 마감 임박]</b>\n설문 A'));
      assert.ok(sent[0].text.endsWith(buildSunsetNoticeBlock()));
    });

    it('중단일(12/23)에는 토픽 구독 알림에 공지가 붙지 않는다', async () => {
      freezeAtKst('2026-12-23T09:00:00+09:00');
      updateSubscription(112, { surveyClosing20: true });
      const sent = installNoticeBot();

      await sendToTopicSubscribers('survey_closing_20', '⏰ <b>[설문 마감 임박]</b>\n설문 B', {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      });

      assert.strictEqual(sent.length, 1);
      assert.ok(!sent[0].text.includes(SUNSET_NOTICE_MARKER));
    });

    it('parse_mode 없이(평문) 나가는 토픽 알림(intermd_quiz)에는 태그 없는 공지가 붙는다', async () => {
      freezeAtKst('2026-12-16T09:00:00+09:00');
      updateSubscription(113, { intermdQuiz: true });
      const sent = installNoticeBot();

      await sendToTopicSubscribers('intermd_quiz', '📝 [인터엠디 오늘의 퀴즈]\n문제: ...');

      assert.strictEqual(sent.length, 1);
      assert.strictEqual(sent[0].options, undefined, '평문 알림은 옵션 없이 발송되어야 한다');
      assert.ok(sent[0].text.includes(SUNSET_NOTICE_MARKER));
      assert.ok(!sent[0].text.includes('<blockquote>'));
      assert.ok(!sent[0].text.includes('<b>'), '태그가 그대로 노출되면 안 된다');
    });

    it('신규 세미나 알림은 여러 건이어도 공지를 첫 메시지에만 붙인다', async () => {
      freezeAtKst('2026-12-16T09:00:00+09:00');
      updateSubscription(222, { newSeminar: 'all' });
      const sent = installNoticeBot();

      await sendNewSeminarToSubscribers([makeSeminar('9001'), makeSeminar('9002')]);

      assert.strictEqual(sent.length, 2, '세미나 2건이면 메시지도 2건이어야 한다');
      const withNotice = sent.filter((m) => m.text.includes(SUNSET_NOTICE_MARKER));
      assert.strictEqual(withNotice.length, 1, '공지는 한 번만 붙어야 한다');
      assert.strictEqual(withNotice[0], sent[0], '공지는 첫 알림에 붙어야 한다');
      assert.ok(sent[0].text.endsWith(buildSunsetNoticeBlock()));
      assert.ok(!sent[1].text.includes(SUNSET_NOTICE_MARKER));
    });
  });
});
