import * as storage from './storage';
import {
  SEMINAR_QUIZ_CHEATSHEET_FILE,
  commitAndPushIfChanged,
  loadSeminarQuizCheatsheet,
  saveSeminarQuizCheatsheet,
} from './telegram/quiz_cheatsheet';
import * as logger from './logger';

/**
 * 퀴즈 없이 설문만 있는 세미나의 "설문 정답 등록" 지원.
 *
 * - 설문 문항/보기를 파싱한 시점에 kv_store 에 저장해 두고,
 * - 텔레그램 `/set_survey_answer <seminarId> <문항:보기 ...>` 로 보기 번호를 등록하면
 *   기존 족보(seminar_quiz_cheatsheet.json)에 "문항 지문 → 보기 텍스트" 로 기록해
 *   다음 자동 제출부터 그 보기를 선택하도록 한다.
 *   (족보는 문항 지문 포함 여부로 매칭하므로 퀴즈·일반 설문 문항에 모두 사용할 수 있다)
 */

export const SURVEY_QUESTIONS_KEY_PREFIX = 'survey_questions:';

export interface StoredSurveyOption {
  index: number;
  text: string;
}

export interface StoredSurveyQuestion {
  questionNumber: number;
  questionText: string;
  inputType: string;
  options: StoredSurveyOption[];
}

export interface StoredSurveySnapshot {
  seminarId: string;
  savedAt: string;
  questions: StoredSurveyQuestion[];
}

interface ParsedQuestionLike {
  questionNumber: number;
  questionText: string;
  inputType: string;
  options?: Array<{ index: number; text: string }>;
}

function toStoredQuestion(q: ParsedQuestionLike): StoredSurveyQuestion {
  return {
    questionNumber: q.questionNumber,
    questionText: q.questionText,
    inputType: q.inputType,
    options: (q.options ?? []).map((o) => ({ index: o.index, text: o.text })),
  };
}

export function surveyQuestionsKey(seminarId: string): string {
  return `${SURVEY_QUESTIONS_KEY_PREFIX}${String(seminarId).trim()}`;
}

/**
 * 파싱한 설문 문항(보기 포함)을 세미나별로 저장합니다. (객관식 보기가 있는 문항만 저장)
 */
export function saveSurveyQuestions(seminarId: string, questions: ParsedQuestionLike[]): void {
  const sid = String(seminarId).trim();
  if (!sid) return;
  const stored = questions.map(toStoredQuestion).filter((q) => q.questionText.trim() && q.options.length > 0);
  if (stored.length === 0) return;

  const snapshot: StoredSurveySnapshot = {
    seminarId: sid,
    savedAt: new Date().toISOString(),
    questions: stored,
  };
  storage.set(surveyQuestionsKey(sid), snapshot);
}

export function getStoredSurveyQuestions(seminarId: string): StoredSurveySnapshot | null {
  const sid = String(seminarId).trim();
  if (!sid) return null;
  try {
    const snapshot = storage.get<StoredSurveySnapshot | null>(surveyQuestionsKey(sid), null);
    if (!snapshot || !Array.isArray(snapshot.questions)) return null;
    return snapshot;
  } catch (err) {
    logger.warn(`설문 문항 캐시 조회 실패 (seminarId=${sid})`, err);
    return null;
  }
}

export interface ParsedSurveyAnswerInput {
  /** "1:2 2:1" 또는 문항이 1개일 때 "2" */
  picks: Array<{ questionNumber?: number; optionIndex: number }>;
}

/**
 * `/set_survey_answer` 인자를 해석합니다.
 * - "2" → 보기 번호만 준 경우(문항이 1개면 그 문항, 여러 개면 순서대로)
 * - "1:2, 2:1" → 문항번호:보기번호
 */
export function parseSurveyAnswerArgs(raw: string): ParsedSurveyAnswerInput {
  const tokens = raw
    .replace(/,/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const picks: Array<{ questionNumber?: number; optionIndex: number }> = [];
  for (const token of tokens) {
    const pair = token.match(/^(\d+)\s*[:.-]\s*(\d+)$/);
    if (pair) {
      picks.push({ questionNumber: Number(pair[1]), optionIndex: Number(pair[2]) });
      continue;
    }
    if (/^\d+$/.test(token)) {
      // "312" 처럼 붙여 쓴 경우 각 자리를 보기 번호로 해석
      for (const ch of token) picks.push({ optionIndex: Number(ch) });
    }
  }
  return { picks };
}

export interface SurveyAnswerEntry {
  questionNumber: number;
  questionText: string;
  optionIndex: number;
  answerText: string;
}

export interface SurveyAnswerResolveResult {
  success: boolean;
  entries: SurveyAnswerEntry[];
  message?: string;
}

/**
 * 저장된 설문 문항과 보기 번호 선택을 실제 족보 항목(문항 지문 → 보기 텍스트)으로 변환합니다.
 */
export function resolveSurveyAnswerEntries(
  questions: StoredSurveyQuestion[],
  input: ParsedSurveyAnswerInput,
): SurveyAnswerResolveResult {
  if (questions.length === 0) {
    return { success: false, entries: [], message: '저장된 설문 문항이 없습니다.' };
  }
  if (input.picks.length === 0) {
    return { success: false, entries: [], message: '보기 번호가 없습니다.' };
  }

  const entries: SurveyAnswerEntry[] = [];
  for (let i = 0; i < input.picks.length; i++) {
    const pick = input.picks[i];
    const question =
      pick.questionNumber !== undefined
        ? questions.find((q) => q.questionNumber === pick.questionNumber)
        : questions[input.picks.length === 1 ? 0 : i];
    if (!question) {
      return {
        success: false,
        entries: [],
        message: `문항 ${pick.questionNumber ?? i + 1}을(를) 저장된 설문 문항에서 찾지 못했습니다.`,
      };
    }
    const option = question.options.find((o) => o.index === pick.optionIndex);
    if (!option) {
      return {
        success: false,
        entries: [],
        message: `문항 ${question.questionNumber}의 보기 ${pick.optionIndex}이(가) 없습니다. (보기 수: ${question.options.length})`,
      };
    }
    entries.push({
      questionNumber: question.questionNumber,
      questionText: question.questionText,
      optionIndex: option.index,
      answerText: option.text,
    });
  }
  return { success: true, entries };
}

/**
 * 설문 정답 항목을 족보 파일에 기록하고 커밋/푸시합니다.
 */
export async function registerSurveyAnswersToCheatsheet(
  entries: SurveyAnswerEntry[],
): Promise<{ registered: string[]; gitNotice: string }> {
  const data = await loadSeminarQuizCheatsheet();
  const registered: string[] = [];
  for (const entry of entries) {
    const keyword = entry.questionText.replace(/\s+/g, ' ').trim();
    if (!keyword) continue;
    data[keyword] = entry.answerText;
    registered.push(
      `• 문항 ${entry.questionNumber}: ${keyword.slice(0, 40)} → ${entry.optionIndex}. ${entry.answerText}`,
    );
  }
  await saveSeminarQuizCheatsheet(data);

  let gitNotice = '';
  try {
    const result = await commitAndPushIfChanged(
      [SEMINAR_QUIZ_CHEATSHEET_FILE],
      'update seminar survey answers (survey-only seminar)',
    );
    gitNotice = `\n\n${result.notice}`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('설문 정답 족보 Git 커밋/푸시 실패', error);
    gitNotice = `\n\n⚠️ Git 커밋/푸시 실패: ${message}`;
  }

  return { registered, gitNotice };
}

/**
 * 텔레그램 안내용 설문 문항/보기 목록 문자열을 만듭니다.
 */
export function formatSurveyQuestionList(questions: StoredSurveyQuestion[], maxQuestions = 8): string {
  const lines: string[] = [];
  for (const q of questions.slice(0, maxQuestions)) {
    lines.push(`Q${q.questionNumber}. ${q.questionText.replace(/\s+/g, ' ').slice(0, 120)}`);
    const optionText = q.options.map((o) => `${o.index}) ${o.text}`).join('  ');
    if (optionText) lines.push(`   ${optionText.slice(0, 200)}`);
  }
  if (questions.length > maxQuestions) {
    lines.push(`… 외 ${questions.length - maxQuestions}문항`);
  }
  return lines.join('\n');
}

/**
 * 퀴즈 없이 설문만 제출한 뒤, 설문 정답 등록 방법을 안내하는 문구를 만듭니다.
 */
export function buildSurveyAnswerGuide(seminarId: string | undefined, questions: StoredSurveyQuestion[]): string {
  if (!seminarId || questions.length === 0) return '';
  const list = formatSurveyQuestionList(questions);
  if (!list) return '';
  const usage =
    questions.length === 1
      ? `/set_survey_answer ${seminarId} <보기번호>`
      : `/set_survey_answer ${seminarId} <문항:보기 ...>  예) 1:2 2:1`;
  return `\n\n📝 설문 문항(정답 등록 가능)\n${list}\n\n→ 정답 등록: ${usage}`;
}
