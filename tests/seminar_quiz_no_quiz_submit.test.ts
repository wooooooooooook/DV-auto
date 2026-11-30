import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Page } from 'playwright';
import { processSeminarQuiz } from '../src/tasks/seminar_quiz';
import { handleSeminarEndAndQuiz } from '../src/tasks/monitor_seminars_quiz';
import * as seminarSurveyApi from '../src/modules/seminar_survey_api';
import * as utilsModule from '../src/modules/utils';
import { drainLlmQueue } from '../src/services/llm_queue';

/**
 * 퀴즈 없이 설문만 있는 일반 세미나(예: 5995)에서
 * - 설문 문항을 실제로 읽었으면 제출까지 진행하고
 * - 문항을 하나도 읽지 못했으면(미신청·이미 제출·로딩 실패) 제출하지 않고 알림만 보내는지 검증한다.
 */
describe('seminar_quiz 퀴즈 없는 일반 설문 자동 제출', () => {
  let sendTelegramSpy: ReturnType<typeof vi.spyOn>;

  /** 일반 설문(퀴즈 마커 없음) 객관식 문항 n개를 만드는 헬퍼 */
  function buildSurveyQuestions(count: number) {
    return Array.from({ length: count }, (_, idx) => ({
      questionNumber: idx + 1,
      questionLine: `설문 문항 ${idx + 1}: 세미나 만족도는?`,
      marker: null,
      isRequired: true,
      inputType: 'radio',
      options: [
        { index: 1, text: '매우 만족', value: '1' },
        { index: 2, text: '만족', value: '2' },
        { index: 3, text: '보통', value: '3' },
      ],
    }));
  }

  /**
   * 단일 페이지 설문 + [제출하기] 버튼만 존재하는 mock Page
   */
  function createMockPage(rawQuestions: Array<Record<string, unknown>>): {
    page: Page;
    clickedButtons: string[];
  } {
    const clickedButtons: string[] = [];

    const makeLocator = (opts: { isSurveyOpen?: boolean; isSubmit?: boolean } = {}) => {
      const first = {
        isVisible: vi.fn(async () => Boolean(opts.isSurveyOpen || opts.isSubmit)),
        isEnabled: vi.fn(async () => true),
        isChecked: vi.fn(async () => false),
        inputValue: vi.fn(async () => ''),
        click: vi.fn(async () => {
          if (opts.isSubmit) clickedButtons.push('submit');
        }),
        check: vi.fn(async () => undefined),
        waitFor: vi.fn(async () => undefined),
        scrollIntoViewIfNeeded: vi.fn(async () => undefined),
        count: vi.fn(async () => 0),
        locator: vi.fn(() => makeLocator()),
      };
      return {
        first: vi.fn(() => first),
        count: vi.fn(async () => 0),
        all: vi.fn(async () => []),
        locator: vi.fn(() => makeLocator()),
        filter: vi.fn(() => ({ first: vi.fn(() => first) })),
      };
    };

    const page = {
      url: vi.fn(() => 'https://m.doctorville.co.kr/cme/seminar/5995'),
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
        // "설문참여" / "참여하기" 버튼은 노출된 상태로 가정
        if (selector.includes('설문참여') || selector.includes('참여하기')) {
          return makeLocator({ isSurveyOpen: true });
        }
        // [제출하기] 버튼 locator
        if (
          selector.includes('btn-primary') ||
          selector.includes('제출하기') ||
          selector.includes('설문완료') ||
          selector.includes('응답완료')
        ) {
          return makeLocator({ isSubmit: true });
        }
        // [다음] 버튼 locator (단일 페이지이므로 노출되지 않음)
        if (selector.includes('btn-next') || selector.includes('다음') || selector.includes('Next')) {
          return makeLocator();
        }
        return makeLocator();
      }),
      evaluate: vi.fn(async () => rawQuestions),
    };

    return { page: page as unknown as Page, clickedButtons };
  }

  function mockHttpSurvey(quizQuestionCnt = 0) {
    return vi.spyOn(seminarSurveyApi, 'fetchSeminarSurveyQuizHttp').mockResolvedValue({
      success: true,
      seminarId: '5995',
      totalPageCnt: 1,
      totalQuestionCnt: 3,
      quizQuestionCnt,
      depthSurveyQuestionCnt: 0,
      isAdvancedSurvey: false,
      quizzes: [],
      allQuestions: [],
      quizSummaryMessage: '',
    });
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    sendTelegramSpy = vi.spyOn(utilsModule, 'sendTelegram').mockResolvedValue(true);
  });

  afterEach(async () => {
    await drainLlmQueue();
    vi.restoreAllMocks();
  });

  it('퀴즈 없이 설문 문항만 읽힌 일반 세미나는 제출하기까지 진행한다', async () => {
    mockHttpSurvey();
    const { page, clickedButtons } = createMockPage(buildSurveyQuestions(3));

    const result = await processSeminarQuiz(page, '5995', false, false, {});

    expect(result.success).toBe(true);
    // 퀴즈 정답은 없지만 설문은 실제로 읽었고 제출까지 완료했다
    expect(result.hasQuizResult).toBe(false);
    expect(result.message).toContain('퀴즈 없음');
    expect(result.surveyQuestionCnt).toBe(3);
    expect(clickedButtons).toContain('submit');

    // "퀴즈를 찾지 못했습니다" 조기 종료 알림은 발송되지 않아야 함
    const notFoundCall = sendTelegramSpy.mock.calls.find((c) =>
      String(c[0]).includes('설문 페이지에서 퀴즈를 찾지 못했습니다'),
    );
    expect(notFoundCall).toBeUndefined();

    // 제출 알림에는 제출 상태와 세미나 URL이 포함된다
    const submitCall = sendTelegramSpy.mock.calls.find((c) => String(c[0]).includes('설문 제출'));
    expect(submitCall).toBeDefined();
    expect(String(submitCall?.[0])).toContain('퀴즈 없음');
    expect(String(submitCall?.[0])).toContain('🔗 세미나 URL: https://m.doctorville.co.kr/cme/seminar/5995');
  });

  it('설문 문항을 하나도 읽지 못한 경우(미신청·이미 제출·로딩 실패)는 제출하지 않고 알림 후 종료한다', async () => {
    mockHttpSurvey();
    const { page, clickedButtons } = createMockPage([]);

    const result = await processSeminarQuiz(page, '5995', false, false, {});

    expect(result.success).toBe(true);
    expect(result.hasQuizResult).toBe(false);
    expect(result.surveyQuestionCnt).toBe(0);

    // 문항 0개이므로 제출하기를 클릭하지 않는다
    expect(clickedButtons).not.toContain('submit');

    const notFoundCall = sendTelegramSpy.mock.calls.find((c) =>
      String(c[0]).includes('설문 페이지에서 퀴즈를 찾지 못했습니다'),
    );
    expect(notFoundCall).toBeDefined();
    const submitCall = sendTelegramSpy.mock.calls.find((c) => String(c[0]).includes('설문 제출'));
    expect(submitCall).toBeUndefined();
  });

  it('퀴즈 없는 일반 설문을 제출해도 호출 측 quizAbsent(퀴즈없이 설문만) 판정이 유지된다', async () => {
    mockHttpSurvey();
    vi.spyOn(utilsModule, 'ensureLoggedIn').mockResolvedValue(undefined as never);
    vi.spyOn(utilsModule, 'safeGoto').mockResolvedValue(undefined as never);

    const { page, clickedButtons } = createMockPage(buildSurveyQuestions(3));
    const mockContext = {
      newPage: async () => page,
      waitForEvent: async () => null,
      close: async () => undefined,
    } as unknown as import('playwright').BrowserContext;

    const res = await handleSeminarEndAndQuiz(
      mockContext,
      { name: '5995 설문만 세미나', seminarId: '5995' },
      'https://m.doctorville.co.kr/cme/seminar/5995',
    );

    expect(clickedButtons).toContain('submit');
    expect(res.quizAbsent).toBe(true);
    expect(res.surveyQuestionCnt).toBe(3);
    // 퀴즈 정답이 없으므로 공지에 넣을 퀴즈 결과 메시지는 비어 있어야 한다
    expect(res.message).toBeNull();
  });
});
