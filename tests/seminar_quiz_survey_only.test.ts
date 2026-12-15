import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Page } from 'playwright';
import { processSeminarQuiz } from '../src/tasks/seminar_quiz';
import { handleSeminarEndAndQuiz } from '../src/tasks/monitor_seminars_quiz';
import * as seminarSurveyApi from '../src/modules/seminar_survey_api';
import * as utilsModule from '../src/modules/utils';
import * as storage from '../src/services/storage';
import { drainLlmQueue } from '../src/services/llm_queue';
import {
  buildSurveyAnswerGuide,
  getStoredSurveyQuestions,
  parseSurveyAnswerArgs,
  resolveSurveyAnswerEntries,
  saveSurveyQuestions,
} from '../src/services/survey_answer_registry';

/**
 * 6025번(비공개·신청실패 세미나) 오분류 재발 방지와
 * 퀴즈 없이 설문만인 세미나의 설문 정답 등록 기능 검증.
 */
describe('seminar_quiz 설문 미제공 세미나·설문 정답 등록', () => {
  let sendTelegramSpy: ReturnType<typeof vi.spyOn>;
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;

  /** 세미나 상세 페이지 소개문에 들어 있는 심화설문 안내 상용구 (실제 6025 intro 와 동일 패턴 3개) */
  const DETAIL_PAGE_INTRO_TEXT =
    '용에 대한 이해와 의견이 충분히 반영된 답변을 제출해 주신 분께는 특별 포인트가 지급될 수 있습니다. ' +
    '문항별 최소 글자 수 기준을 충족하지 않거나, 동일 문구 반복, 의미 없는 문자 ' +
    '형태의 답변 등 본인이 직접 작성하지 않은 것으로 판단되는 답변은 포인트 지급 대상에서 제외될 수 있습니다.';

  function buildPollQuestions() {
    return [
      {
        questionNumber: 1,
        questionLine: '세미나 만족도는?',
        marker: null,
        isRequired: true,
        inputType: 'radio',
        options: [
          { index: 1, text: '매우 만족', value: '1' },
          { index: 2, text: '만족', value: '2' },
          { index: 3, text: '보통', value: '3' },
        ],
      },
    ];
  }

  function createMockPage(options: {
    surveyButtonVisible: boolean;
    questions: Array<Record<string, unknown>>;
    bodyText?: string;
    submitVisible?: boolean;
  }): { page: Page; clicked: string[] } {
    const clicked: string[] = [];

    const makeLocator = (opts: { visible?: boolean; isSubmit?: boolean } = {}) => {
      const first = {
        isVisible: vi.fn(async () => Boolean(opts.visible || opts.isSubmit)),
        isEnabled: vi.fn(async () => true),
        isChecked: vi.fn(async () => false),
        inputValue: vi.fn(async () => ''),
        click: vi.fn(async () => {
          if (opts.isSubmit) clicked.push('submit');
        }),
        check: vi.fn(async () => undefined),
        waitFor: vi.fn(async () => undefined),
        scrollIntoViewIfNeeded: vi.fn(async () => undefined),
        count: vi.fn(async () => 0),
        locator: vi.fn(() => makeLocator()),
        nth: vi.fn(() => makeLocator()),
      };
      return {
        first: vi.fn(() => first),
        count: vi.fn(async () => 0),
        all: vi.fn(async () => []),
        nth: vi.fn(() => makeLocator()),
        locator: vi.fn(() => makeLocator()),
        filter: vi.fn(() => ({ first: vi.fn(() => first) })),
      };
    };

    const page = {
      url: vi.fn(() => 'https://m.doctorville.co.kr/cme/seminar/6025'),
      waitForLoadState: vi.fn(async () => undefined),
      waitForTimeout: vi.fn(async () => undefined),
      waitForSelector: vi.fn(async () => null),
      waitForFunction: vi.fn(async () => undefined),
      waitForURL: vi.fn(async () => true),
      screenshot: vi.fn(async () => Buffer.from('fake-screenshot')),
      on: vi.fn(),
      close: vi.fn(async () => undefined),
      getByRole: vi.fn(() => ({
        first: vi.fn(() => ({
          isVisible: vi.fn(async () => false),
          click: vi.fn(async () => undefined),
        })),
      })),
      locator: vi.fn((selector: string) => {
        if (selector.includes('설문참여') || selector.includes('참여하기')) {
          return makeLocator({ visible: options.surveyButtonVisible });
        }
        if (selector.includes('btn-primary') || selector.includes('제출하기') || selector.includes('설문완료')) {
          return makeLocator({ isSubmit: options.submitVisible ?? true });
        }
        return makeLocator();
      }),
      evaluate: vi.fn(async (fn: unknown) => {
        const src = String(fn);
        if (src.includes('document.body')) return options.bodyText ?? '';
        return options.questions;
      }),
    };

    return { page: page as unknown as Page, clicked };
  }

  function mockHttpSurvey(overrides: Record<string, unknown> = {}) {
    return vi.spyOn(seminarSurveyApi, 'fetchSeminarSurveyQuizHttp').mockResolvedValue({
      success: true,
      seminarId: '6025',
      totalPageCnt: 1,
      totalQuestionCnt: 1,
      quizQuestionCnt: 0,
      depthSurveyQuestionCnt: 0,
      isAdvancedSurvey: false,
      quizzes: [],
      allQuestions: [],
      quizSummaryMessage: '',
      ...overrides,
    } as never);
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    storage.setDatabasePath(':memory:');
    sendTelegramSpy = vi.spyOn(utilsModule, 'sendTelegram').mockResolvedValue(true);
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    await drainLlmQueue();
    vi.restoreAllMocks();
  });

  it('설문참여 버튼이 없는 세미나 상세 페이지는 심화설문 의심으로 판정하지 않는다 (6025 오분류 회귀)', async () => {
    mockHttpSurvey();
    const { page, clicked } = createMockPage({
      surveyButtonVisible: false,
      questions: buildPollQuestions(),
      bodyText: DETAIL_PAGE_INTRO_TEXT,
    });

    const result = await processSeminarQuiz(page, '6025', false, false, {}, { isSurveyFormPage: false });

    expect(result.success).toBe(true);
    expect(result.surveyUnavailable).toBe(true);
    expect(result.isSuspectedAdvancedSurvey).toBe(false);
    // 제출 시도 자체를 하지 않는다
    expect(clicked).not.toContain('submit');

    // 심화설문 안내/프롬프트가 발송되지 않는다
    const advancedNotice = sendTelegramSpy.mock.calls.find((c) => String(c[0]).includes('심화설문'));
    expect(advancedNotice).toBeUndefined();
  });

  it('설문 페이지가 아니면 기존 심화설문 의심 플래그도 해제한다', async () => {
    mockHttpSurvey();
    const { page } = createMockPage({
      surveyButtonVisible: false,
      questions: buildPollQuestions(),
      bodyText: DETAIL_PAGE_INTRO_TEXT,
    });

    const result = await processSeminarQuiz(page, '6025', false, true, {}, { isSurveyFormPage: false });

    expect(result.isSuspectedAdvancedSurvey).toBe(false);
    expect(result.surveyUnavailable).toBe(true);
    const released = consoleLogSpy.mock.calls.find((c) => String(c[0]).includes('suspectedAdvancedSurvey 해제'));
    expect(released).toBeDefined();
  });

  it('설문참여 버튼이 없으면 handleSeminarEndAndQuiz 가 설문 미제공으로 보고하고 no_quiz 로 등록하지 않는다', async () => {
    mockHttpSurvey();
    vi.spyOn(utilsModule, 'ensureLoggedIn').mockResolvedValue(undefined as never);
    vi.spyOn(utilsModule, 'safeGoto').mockResolvedValue(undefined as never);

    const { page } = createMockPage({
      surveyButtonVisible: false,
      questions: buildPollQuestions(),
      bodyText: DETAIL_PAGE_INTRO_TEXT,
    });
    const mockContext = {
      newPage: async () => page,
      waitForEvent: async () => null,
      close: async () => undefined,
    } as unknown as import('playwright').BrowserContext;

    const res = await handleSeminarEndAndQuiz(
      mockContext,
      { name: '고혈압 치료에서 3제 병용요법의 역할', seminarId: '6025' },
      'https://m.doctorville.co.kr/cme/seminar/6025',
    );

    expect(res.foundSurveyButton).toBe(false);
    expect(res.surveyUnavailable).toBe(true);
    expect(res.quizAbsent).toBe(false);
    expect(res.isSuspectedAdvancedSurvey).toBe(false);
  });

  it('퀴즈 없이 설문만인 세미나의 일반 설문 문항도 등록된 설문 정답(보기)을 선택한다', async () => {
    mockHttpSurvey();
    const { page } = createMockPage({
      surveyButtonVisible: true,
      questions: buildPollQuestions(),
      submitVisible: true,
    });

    const result = await processSeminarQuiz(page, '6045', false, false, {
      '세미나 만족도': '보통',
    });

    expect(result.success).toBe(true);
    const matched = consoleLogSpy.mock.calls.find((c) => String(c[0]).includes('일반 설문 문항 설문정답 매칭'));
    expect(matched).toBeDefined();
    expect(String(matched?.[0])).toContain('-> 3.');
  });

  it('설문 문항 저장·인자 해석·정답 항목 변환이 동작한다', () => {
    saveSurveyQuestions('6045', buildPollQuestions().map((q) => ({ ...q, questionText: q.questionLine })) as never);
    const snapshot = getStoredSurveyQuestions('6045');
    expect(snapshot?.questions.length).toBe(1);
    expect(snapshot?.questions[0].options.map((o) => o.index)).toEqual([1, 2, 3]);

    const single = parseSurveyAnswerArgs('3');
    const singleResolved = resolveSurveyAnswerEntries(snapshot!.questions, single);
    expect(singleResolved.success).toBe(true);
    if (singleResolved.success) {
      expect(singleResolved.entries[0].optionIndex).toBe(3);
      expect(singleResolved.entries[0].answerText).toBe('보통');
    }

    const pair = parseSurveyAnswerArgs('1:2');
    const pairResolved = resolveSurveyAnswerEntries(snapshot!.questions, pair);
    expect(pairResolved.success).toBe(true);
    if (pairResolved.success) expect(pairResolved.entries[0].optionIndex).toBe(2);

    const invalid = resolveSurveyAnswerEntries(snapshot!.questions, parseSurveyAnswerArgs('9'));
    expect(invalid.success).toBe(false);

    const guide = buildSurveyAnswerGuide('6045', snapshot!.questions);
    expect(guide).toContain('/set_survey_answer 6045');
    expect(guide).toContain('Q1.');
  });
});
