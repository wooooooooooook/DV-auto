import fs from 'fs/promises';
import path from 'path';
import type { Page } from 'playwright';
import { sendTelegram } from '../modules/utils';
import { enqueueLlmJob } from '../services/llm_queue';
import type { SuspectedAdvancedType } from '../services/seminar_repository';
import type { StoredSurveyQuestion } from '../services/survey_answer_registry';

const CHEATSHEET_PATH = path.join(process.cwd(), 'data/seminar_quiz_cheatsheet.json');

export type Cheatsheet = Record<string, string>;

export interface QuizQuestion {
  questionText: string;
  options: Array<{ index: number; text: string; value: string }>;
  /** 페이지에서 발견된 마커 (예: "[퀴즈]", "[OX]", "[주관식]"). 없으면 분류 불가 → 채널 누출 방지용. */
  marker: string | null;
  /** 마커로 추론한 문항 타입 */
  kind: 'quiz' | 'poll';
}

export interface SurveyQuestion extends QuizQuestion {
  /** 필수 문항 여부 (문제 끝 * 여부) */
  isRequired: boolean;
  /** 입력 타입: radio | checkbox | text */
  inputType: 'radio' | 'checkbox' | 'text';
  /** 문항 번호 (data-question-number) */
  questionNumber: number;
}

export interface SeminarQuizOptions {
  /**
   * 설문참여 버튼을 찾아 실제 설문 페이지에서 처리 중인지 여부.
   * false면 세미나 상세 페이지에서 처리 중이라는 뜻이므로(미신청·정원초과·설문 미오픈 등)
   * 상세 페이지 소개문으로 심화설문을 의심하거나 설문을 제출하지 않습니다.
   */
  isSurveyFormPage?: boolean;
}

export interface QuizResult {
  questionIndex: number;
  questionText: string;
  selectedIndex: number | null;
  selectedText: string | null;
  matchedKeyword: string | null;
  multipleMatches: string[] | null; // 여러 개 매칭된 경우
  marker: string | null;
  kind: QuizQuestion['kind'];
}

async function loadCheatsheet(): Promise<Cheatsheet> {
  try {
    const raw = await fs.readFile(CHEATSHEET_PATH, 'utf8');
    return JSON.parse(raw) as Cheatsheet;
  } catch (error) {
    console.warn('[seminar_quiz] 족보 파일 로드 실패, 빈 객체 사용', error);
    return {};
  }
}

/**
 * 문제 텍스트에서 족보 키워드 검색
 * 여러 개가 매칭되면 모두 반환
 * 양쪽을 normalizeForMatch로 정규화 후 비교 (공백, 특수문자, * 등 무시)
 */
export function findMatchingKeywords(questionText: string, cheatsheet: Cheatsheet): string[] {
  const normalizedQuestion = normalizeForMatch(questionText);
  const matches: string[] = [];
  for (const keyword of Object.keys(cheatsheet)) {
    if (normalizedQuestion.includes(normalizeForMatch(keyword))) {
      matches.push(keyword);
    }
  }
  return matches;
}

/**
 * 보기에서 정답 키워드가 포함된 항목 찾기
 * 1-indexed 반환 (1번, 2번, ...)
 */
export function findOptionByAnswer(
  options: QuizQuestion['options'],
  answerKeyword: string,
): { index: number; text: string } | null {
  const normalizedAnswer = normalizeForMatch(answerKeyword);

  // 1) 엄격 매칭: 보기 텍스트가 정답 키워드를 포함하는지 확인
  for (const opt of options) {
    if (normalizeForMatch(opt.text).includes(normalizedAnswer)) {
      return { index: opt.index, text: opt.text };
    }
  }

  // 2) 역방향 매칭: 정답 키워드가 보기 텍스트를 포함하는 경우
  for (const opt of options) {
    const normalizedOption = normalizeForMatch(opt.text);
    if (normalizedAnswer.includes(normalizedOption)) {
      return { index: opt.index, text: opt.text };
    }
  }

  return null;
}

function normalizeForMatch(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/\s+/g, '')
    .replace(/[.,!?"'`~·•…*]/g, '')
    .trim()
    .toLowerCase();
}

/**
 * 인덱스를 기반으로 보기를 클릭하는 유연한 헬퍼 (1-indexed)
 */
async function clickOptionByIndex(
  page: Page,
  area: ReturnType<Page['locator']>,
  index: number,
  qNum: number,
): Promise<boolean> {
  try {
    // 인덱스 기반으로 1) ol li의 N번째 라디오나 라벨 클릭 시도
    const inputs = area.locator('input[type="radio"]');
    const inputCount = await inputs.count().catch(() => 0);

    if (inputCount >= index) {
      const radio = inputs.nth(index - 1);
      // Playwright check()는 force: true 옵션으로 숨겨진 엘리먼트도 핸들링 가능
      await radio.check({ force: true, timeout: 2000 });
      console.log(`[seminar_quiz] Q${qNum} 라디오 체크 성공 (index=${index})`);
      return true;
    }

    // 2) 폴백: 영역 내 모든 label 중 N번째 label 클릭 시도
    const labels = area.locator('label');
    const labelCount = await labels.count().catch(() => 0);
    if (labelCount >= index) {
      await labels.nth(index - 1).click({ force: true, timeout: 2000 });
      console.log(`[seminar_quiz] Q${qNum} 라벨 클릭 성공 (index=${index})`);
      return true;
    }

    // 3) 폴백: 영역 내 모든 li 중 N번째 li 클릭 시도
    const lis = area.locator('ol li, ul li');
    const liCount = await lis.count().catch(() => 0);
    if (liCount >= index) {
      await lis.nth(index - 1).click({ force: true, timeout: 2000 });
      console.log(`[seminar_quiz] Q${qNum} LI 클릭 성공 (index=${index})`);
      return true;
    }

    return false;
  } catch (e) {
    console.error(`[seminar_quiz] Q${qNum} 클릭 중 오류 (index=${index})`, e);
    return false;
  }
}

/**
 * 여러 키워드가 매칭되는 경우 가장 구체적인(긴) 키워드부터 시도해
 * 실제 보기 텍스트에서 답을 찾을 수 있는 후보를 우선 선택
 */
export function resolveBestKeywordMatch(
  questionText: string,
  options: QuizQuestion['options'],
  cheatsheet: Cheatsheet,
): { keyword: string; option: { index: number; text: string } } | null {
  const matchingKeywords = findMatchingKeywords(questionText, cheatsheet).sort((a, b) => b.length - a.length);
  for (const keyword of matchingKeywords) {
    const answerKeyword = cheatsheet[keyword];
    const option = findOptionByAnswer(options, answerKeyword);
    if (option) {
      return { keyword, option };
    }
  }
  return null;
}

/**
 * 일반(비퀴즈) 설문 문항에서 하위 분기를 최소화하는 최적의 보기 인덱스(1-indexed)를 찾습니다.
 * "아니오", "해당없음", "없음", "비대상" 등의 보기가 있으면 우선 선택하여 복잡한 하위 문항 생성을 방지합니다.
 */
export function findMinimalBranchOptionIndex(options: QuizQuestion['options']): number {
  if (options.length === 0) return 1;

  const negativePatterns = [/^아니오$/, /^아닙니다$/, /해당\s*없음/, /^없음$/, /비대상/, /전공의\s*아님/];

  for (const pattern of negativePatterns) {
    const matched = options.find((opt) => pattern.test(opt.text.trim()));
    if (matched) {
      return matched.index;
    }
  }

  // "기타"를 선택하면 추가 주관식 텍스트 입력창이 활성화되는 경우가 많으므로
  // 기타가 아닌 첫 번째 유효 보기를 기본값으로 선택
  const nonOtherOption = options.find((opt) => !/기타/.test(opt.text.trim()));
  if (nonOtherOption) {
    return nonOtherOption.index;
  }

  return 1;
}

export function isQuizQuestionPattern(questionText: string, _cheatsheet?: Cheatsheet): boolean {
  // [퀴즈] 등 명시적 마커가 포함된 경우
  if (/\[\s*(퀴즈|OX|O\s*X|주관식|QUIZ)\s*\]/i.test(questionText)) {
    return true;
  }
  return false;
}

export function markerKind(
  marker: string | null,
  httpQuizQuestionNums?: Set<number>,
  questionNumber?: number,
): QuizQuestion['kind'] {
  if (marker && /퀴즈|ox|주관식|quiz/i.test(marker)) return 'quiz';
  if (questionNumber && httpQuizQuestionNums?.has(questionNumber)) return 'quiz';
  return 'poll';
}

/**
 * 설문 본문과 관련 없는 UI 요소, 플레이스홀더, 글자 수 카운터, 메타 안내 텍스트인지 판별합니다.
 */
export function isMetaOrUiText(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (trimmed === '*' || trimmed === '※' || trimmed === '•' || trimmed === '-') return true;

  // textarea placeholder 및 입력 가이드
  if (/^내용을\s*입력해\s*주세요/i.test(trimmed)) return true;
  if (/마우스\s*우클릭\s*금지/i.test(trimmed)) return true;
  if (/복사\s*&\s*붙여넣기/i.test(trimmed)) return true;
  if (/복사&붙여넣기/i.test(trimmed)) return true;

  // 글자 수 카운터 (예: "0 / 최소 100 자", "최소 100자", "15 / 100자", "0 / 100자")
  if (/^\d+\s*\/\s*(?:최소\s*)?\d+\s*자/i.test(trimmed)) return true;
  if (/^최소\s*\d+\s*자\s*(?:이상)?$/i.test(trimmed)) return true;

  // 타이머 및 페이지 하단/상단 메타 정보
  if (/^설문\s*마감\s*\d+\s*(?:분|초|시간)\s*전/i.test(trimmed)) return true;
  if (/^설문\s*마감/i.test(trimmed)) return true;
  if (/^설문\s*요약/i.test(trimmed)) return true;
  if (/^\d+\s*페이지(?:\(총\s*\d+\s*문항\))?/i.test(trimmed)) return true;

  // 설문 공통 안내 문구 (문항 지문에 잘못 섞여 들어간 경우 제외)
  if (/^※?\s*아래\s*문항은\s*선택\s*응답\s*영역/i.test(trimmed)) return true;
  if (/^제출해주시는\s*답변은\s*제품\s*발전/i.test(trimmed)) return true;
  if (/^담당자\s*확인\s*후\s*소정의\s*포인트/i.test(trimmed)) return true;
  if (/^단,\s*아래와\s*같은\s*사유는/i.test(trimmed)) return true;
  if (/^\d+\.\s*문항별\s*최소\s*글자\s*수\s*기준/i.test(trimmed)) return true;
  if (/^\d+\.\s*의미\s*없는\s*문장/i.test(trimmed)) return true;
  if (/^\d+\.\s*질문과\s*무관한/i.test(trimmed)) return true;
  if (/^\d+\.\s*기타\s*직접\s*작성한\s*응답/i.test(trimmed)) return true;

  return false;
}

export interface ExtractedQuestionText {
  questionNumber: number;
  questionText: string;
  marker: string | null;
}

/**
 * 설문 문항 원시 텍스트에서 문제 번호(예: "8." 또는 "Q8."), 마커([퀴즈], [주관식] 등),
 * 그리고 여러 문단으로 이루어진 본문 전체를 끝까지 추출합니다.
 */
export function cleanAndExtractQuestionText(rawText: string, defaultQuestionNumber: number = 0): ExtractedQuestionText {
  if (!rawText || !rawText.trim()) {
    return { questionNumber: defaultQuestionNumber, questionText: '', marker: null };
  }

  const rawLines = rawText.split('\n').map((l) => l.trim());
  let marker: string | null = null;
  let parsedQuestionNumber = defaultQuestionNumber;
  let foundNumber = false;
  const cleanLines: string[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    let line = rawLines[i];
    if (!line) {
      if (cleanLines.length > 0 && cleanLines[cleanLines.length - 1] !== '') {
        cleanLines.push('');
      }
      continue;
    }

    // 마커 감지 ([퀴즈], [OX], [주관식] 등)
    const markerMatch = line.match(/^\[\s*(퀴즈|OX|O\s*X|주관식|설문|일반|poll)\s*\]/i);
    if (markerMatch) {
      if (!marker) marker = markerMatch[0].replace(/\s+/g, '');
      line = line.replace(/^\[\s*(퀴즈|OX|O\s*X|주관식|설문|일반|poll)\s*\]\s*/i, '').trim();
    }

    // 문제 번호 감지 (아직 번호를 못 찾은 경우)
    if (!foundNumber) {
      const numMatch = line.match(/^(?:Q\s*)?(\d+)\s*(?:[.):-]\s*|\s+|$)/i);
      if (numMatch) {
        parsedQuestionNumber = parseInt(numMatch[1], 10);
        foundNumber = true;
        line = line.substring(numMatch[0].length).trim();
        // 번호 단독 줄인 경우 다음 줄부터 본문 시작
        if (!line) {
          continue;
        }
      }
    }

    // 불필요한 메타/UI 텍스트 필터링
    if (isMetaOrUiText(line)) {
      continue;
    }

    // 줄 끝의 필수 표시 '*' 제거
    line = line.replace(/\s*\*\s*$/, '').trim();
    if (!line) continue;

    cleanLines.push(line);
  }

  // 끝부분의 빈 줄 제거
  while (cleanLines.length > 0 && cleanLines[cleanLines.length - 1] === '') {
    cleanLines.pop();
  }

  const questionText = cleanLines.join('\n').trim();

  return {
    questionNumber: parsedQuestionNumber,
    questionText,
    marker,
  };
}

/**
 * 텍스트 내에 포인트 지급 및 심화설문 안내 문구 키워드가 2개 이상 포함되어 있는지 판별합니다.
 * (예: "소정의 포인트", "최소 글자 수", "AI 활용", "담당자 확인", "반복 응답", "리뷰형" 등)
 */
export function containsAdvancedSurveyNotice(text?: unknown): boolean {
  if (!text || typeof text !== 'string') return false;
  const t = text.replace(/\s+/g, ' ');

  // 심화설문 안내 키워드 독립 패턴 목록 (서로 다른 카테고리)
  const patterns: RegExp[] = [
    // 1. 포인트 지급 관련
    /(?:소정의\s*포인트|포인트(?:가)?\s*지급|포인트\s*지급\s*대상)/i,
    // 2. 글자 수 기준 관련
    /(?:최소\s*글자\s*수|최소\s*\d+\s*자|\d+\s*자\s*이상)/i,
    // 3. AI / 인공지능 / 직접 작성 관련
    /(?:직접\s*작성한\s*응답|AI\s*활용|인공지능)/i,
    // 4. 반복 응답 / 무의미 응답 관련
    /(?:의미\s*없는\s*문장|반복\s*응답|질문과\s*무관한)/i,
    // 5. 담당자 확인 / 검토 관련
    /담당자\s*(?:확인|검토)/i,
    // 6. 제품 발전 및 개선 목적
    /제품\s*발전\s*및\s*개선/i,
    // 7. 리뷰형 설문 키워드
    /리뷰형/i,
    // 8. 지급 대상 제외 페널티
    /(?:지급\s*대상(?:에서)?\s*제외|지급\s*제외)/i,
  ];

  let matchCount = 0;
  for (const p of patterns) {
    if (p.test(t)) {
      matchCount++;
      if (matchCount >= 2) return true;
    }
  }

  return false;
}

/**
 * 페이지의 모든 설문 문항 파싱 (퀴즈/일반 포함)
 * - li[data-question-number] 단위로 파싱하여 중복 방지 (여러 문단 지문 끝까지 보존)
 * - 마커([퀴즈] 등) 있으면 kind 분류, 없으면 'poll'
 * - 필수 여부(*), inputType(radio/checkbox/text) 추출
 */
export async function parseAllSurveyQuestions(
  page: Page,
  cheatsheet?: Cheatsheet,
  httpQuizQuestionNums?: Set<number>,
): Promise<SurveyQuestion[]> {
  // DOM 렌더링 완료 대기 (React 컴포넌트 마운트 및 텍스트 렌더링 대기)
  await page.waitForSelector('li[data-question-number]', { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(400);

  const rawParsed = await page.evaluate(() => {
    type Option = { index: number; text: string; value: string };
    type RawParsedQ = {
      datasetQuestionNumber: number;
      questionNumber?: number;
      rawQuestionText: string;
      questionLine?: string;
      explicitMarker: string | null;
      marker?: string | null;
      isRequired: boolean;
      inputType: 'radio' | 'checkbox' | 'text';
      options: Option[];
    };

    const items = Array.from(document.querySelectorAll('li[data-question-number]'));
    const visibleItems = items.filter((el) => {
      const htmlEl = el as HTMLElement;
      return htmlEl.offsetParent !== null || (htmlEl.offsetWidth > 0 && htmlEl.offsetHeight > 0);
    });
    const targetItems = visibleItems.length > 0 ? visibleItems : items;
    const seenQuestionNums = new Set<number>();
    const result: RawParsedQ[] = [];

    // fallback: li[data-question-number]가 없을 경우 번호 패턴을 가진 요소 검색
    if (targetItems.length === 0) {
      const candidateEls = Array.from(
        document.querySelectorAll('form li, main li, div[class*="question"], div[data-question]'),
      );
      candidateEls.forEach((el) => {
        const text = (el as HTMLElement).innerText?.trim() ?? '';
        if (/^(?:Q\s*)?\d+\s*[.)]/i.test(text)) {
          targetItems.push(el);
        }
      });
    }

    targetItems.forEach((li) => {
      const datasetQuestionNumber = parseInt((li as HTMLElement).dataset?.['questionNumber'] ?? '0', 10);
      if (datasetQuestionNumber > 0 && seenQuestionNums.has(datasetQuestionNumber)) {
        return;
      }
      if (datasetQuestionNumber > 0) {
        seenQuestionNums.add(datasetQuestionNumber);
      }

      // 마커 탐색: li 내부 태그에서 [퀴즈], [OX], [주관식] 등 패턴 탐색
      const allTextNodes = Array.from(li.querySelectorAll('span, div, p, label, b, strong, em'));
      let explicitMarker: string | null = null;
      for (const el of allTextNodes) {
        const t = (el as HTMLElement).innerText?.trim() ?? '';
        const m = t.match(/\[\s*(퀴즈|OX|O\s*X|주관식|설문|일반|poll)\s*\]/i);
        if (m) {
          explicitMarker = m[0].replace(/\s+/g, '');
          break;
        }
      }

      // 문제 지문 추출:
      // 복수의 .whitespace-pre-wrap이 있으면 모든 문단을 줄바꿈으로 보존
      let rawQuestionText = '';
      const preWrapElements = Array.from(li.querySelectorAll('.whitespace-pre-wrap'));
      if (preWrapElements.length > 0) {
        rawQuestionText = preWrapElements
          .map((el) => (el as HTMLElement).innerText?.trim() ?? '')
          .filter(Boolean)
          .join('\n\n');
      } else {
        const labelEl = li.querySelector('label.block, label') as HTMLElement | null;
        rawQuestionText = (labelEl || (li as HTMLElement)).innerText?.trim() ?? '';
      }

      // 필수 여부: label 내 span.text-red-600 중 '*' 가 있으면 필수
      const redSpans = li.querySelectorAll('label .text-red-600, .text-red-600');
      let isRequired = false;
      for (const s of Array.from(redSpans)) {
        if ((s as HTMLElement).innerText?.trim() === '*') {
          isRequired = true;
          break;
        }
      }

      // 입력 타입 판별
      const hasCheckbox = li.querySelector('input[type="checkbox"]') !== null;
      const hasText = li.querySelector('input[type="text"], textarea') !== null;
      const inputType: 'radio' | 'checkbox' | 'text' = hasCheckbox ? 'checkbox' : hasText ? 'text' : 'radio';

      // 보기 추출 (sr-only hidden input 제외)
      const options: Option[] = [];
      if (hasCheckbox) {
        const checkboxes = Array.from(li.querySelectorAll('input[type="checkbox"]')).filter(
          (inp) => !(inp as HTMLElement).classList.contains('sr-only'),
        );
        checkboxes.forEach((inp, oIdx) => {
          const input = inp as HTMLInputElement;
          const labelParent = input.closest('label') as HTMLElement | null;
          const span = labelParent?.querySelector('span.col-start-2, span') as HTMLElement | null;
          options.push({
            index: oIdx + 1,
            text: (span?.innerText ?? labelParent?.innerText ?? '').trim(),
            value: input.value ?? '',
          });
        });
      } else if (hasText) {
        options.push({ index: 1, text: '[주관식]', value: '' });
      } else {
        const radios = Array.from(li.querySelectorAll('input[type="radio"]'));
        radios.forEach((inp, oIdx) => {
          const input = inp as HTMLInputElement;
          const labelParent = input.closest('label') as HTMLElement | null;
          const span = labelParent?.querySelector('span.col-start-2, span') as HTMLElement | null;
          options.push({
            index: oIdx + 1,
            text: (span?.innerText ?? labelParent?.innerText ?? '').trim(),
            value: input.value ?? '',
          });
        });
      }

      result.push({
        datasetQuestionNumber,
        questionNumber: datasetQuestionNumber,
        rawQuestionText,
        questionLine: rawQuestionText,
        explicitMarker,
        marker: explicitMarker,
        isRequired,
        inputType,
        options,
      });
    });

    return result;
  });

  return rawParsed.map((q: Record<string, unknown>, idx) => {
    const rawText = String(q['rawQuestionText'] ?? q['questionLine'] ?? q['questionText'] ?? '');
    const datasetNum = Number(q['datasetQuestionNumber'] ?? q['questionNumber'] ?? 0);
    const fallbackNum = datasetNum > 0 ? datasetNum : idx + 1;
    const extracted = cleanAndExtractQuestionText(rawText, fallbackNum);
    const finalQNum = extracted.questionNumber > 0 ? extracted.questionNumber : fallbackNum;
    const finalMarker = (q['explicitMarker'] ?? q['marker'] ?? extracted.marker) as string | null;

    return {
      questionText: extracted.questionText || rawText,
      options: (q['options'] || []) as QuizQuestion['options'],
      marker: finalMarker,
      kind: markerKind(finalMarker, httpQuizQuestionNums, finalQNum),
      isRequired: Boolean(q['isRequired']),
      inputType: (q['inputType'] || 'radio') as SurveyQuestion['inputType'],
      questionNumber: finalQNum,
    };
  });
}

/**
 * 퀴즈 결과를 텔레그램 메시지 형식으로 포맷
 */
export function formatQuizResults(
  results: QuizResult[],
  _hasUnknown: boolean,
  _hasMultipleMatches: boolean,
  depthSurveyCount?: number,
  isSuspectedAdvancedSurvey?: boolean,
): string {
  if (results.length === 0) {
    if (depthSurveyCount && depthSurveyCount > 0) return `심화${depthSurveyCount}`;
    if (isSuspectedAdvancedSurvey) return '심화설문?';
    return '퀴즈 없음';
  }

  let message = '';

  // 정답 요약 (예: "퀴즈 정답 412 + 심화1" 또는 "퀴즈 정답 412 + 심화설문?")
  const answerSummary = results.map((r) => (r.selectedIndex !== null ? String(r.selectedIndex) : '-')).join('');
  const hasAnyUnknown = results.some((r) => r.selectedIndex === null);
  const prefix = results.length > 0 && results[0].marker ? `${results[0].marker} ` : '퀴즈 ';
  let depthSuffix = '';
  if (depthSurveyCount && depthSurveyCount > 0) {
    depthSuffix = ` + 심화${depthSurveyCount}`;
  } else if (isSuspectedAdvancedSurvey) {
    depthSuffix = ' + 심화설문?';
  }
  message += `${prefix.trim()}정답 ${answerSummary}${depthSuffix}${hasAnyUnknown ? ' (일부 미해결)' : ''}\n\n`;

  // 상세 내역
  let lastMarker: string | null = null;
  for (const result of results) {
    if (result.marker !== lastMarker) {
      if (lastMarker !== null) message += '\n';
      if (result.marker) message += `[${result.marker.replace(/^\[|\]$/g, '')}]\n`;
      lastMarker = result.marker;
    }

    const shortQuestion =
      result.questionText.length > 25 ? result.questionText.substring(0, 25) + '...' : result.questionText;

    if (result.selectedIndex === null) {
      message += `❓ Q${result.questionIndex}: ${shortQuestion}\n   → 족보 미등록 (답변 번호 미확인)\n`;
    } else if (result.multipleMatches && result.multipleMatches.length > 1) {
      message += `⚠️ Q${result.questionIndex}: ${shortQuestion}\n`;
      message += `   → 여러 키워드 매칭: ${result.multipleMatches.join(', ')}\n`;
      message += `   → 선택: ${result.selectedText || '없음'} (${result.selectedIndex || '?'}번)\n`;
    } else {
      message += `✅ Q${result.questionIndex}: ${shortQuestion}\n`;
      message += `   → ${result.selectedText} (${result.selectedIndex}번)\n`;
    }
  }

  return message;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export interface SurveyQuestionForPrompt {
  questionNumber: number;
  questionText: string;
  typeName?: string;
  typeKey?: string;
  inputType?: SurveyQuestion['inputType'];
  options?: Array<{ index: number; text: string }>;
}

/**
 * 프롬프트 구성용 문항이 주관식(서술형/단답형)인지 판별합니다.
 * 수집 경로(UI 파싱 / HTTP API)에 따라 주관식 판별 정보가 다르므로 양쪽을 모두 지원합니다.
 */
export function isSubjectivePromptQuestion(q: SurveyQuestionForPrompt): boolean {
  const typeKey = (q.typeKey || '').toUpperCase();
  const typeName = q.typeName || '';

  if (/TEXT|ESSAY|SUBJECTIVE|SHORT|INPUT|TEXTAREA/.test(typeKey)) return true;
  if (/주관식|서술형|단답형|텍스트/.test(typeName)) return true;
  if (q.inputType === 'text') return true;

  const options = q.options || [];
  if (options.length === 0) return true;
  return options.length === 1 && /^\s*\[?\s*주관식\s*\]?\s*$/i.test(options[0].text || '');
}

/**
 * 심화설문 문항을 바탕으로 AI 프롬프트 순수 텍스트를 생성합니다.
 */
export function generateAdvancedSurveyPromptText(questions: SurveyQuestionForPrompt[]): string {
  if (!questions || questions.length === 0) return '';

  const questionLines = questions.map((q, idx) => {
    const qNum = q.questionNumber || idx + 1;
    // 번호 중복 방지 (Q숫자: 만 사용)
    let text = `Q${qNum}: ${q.questionText.trim()}`;

    // 주관식 더미 옵션("[주관식]", "주관식" 등) 및 빈 옵션 필터링
    const validOptions = (q.options || []).filter((o) => {
      const t = o.text.trim();
      return t.length > 0 && !/^\[?\s*주관식\s*\]?$/i.test(t);
    });

    if (validOptions.length > 0) {
      const optStr = validOptions.map((o) => `   ${o.index}) ${o.text}`).join('\n');
      text += `\n${optStr}`;
    }
    return text;
  });

  return `다음은 세미나 심화설문 문항입니다. 10년 차 로컬의원(개원의) 의사의 입장에서 현실적이고 자연스러운 피드백을 작성해 주세요.

[작성 가이드라인]
1. 로컬 진료 현장의 실제 임상 경험과 환자 처방 관점을 반영하여 답변합니다.
2. 문항당 공백 포함 100~150자 내외로 작성합니다.
3. 기계적인 느낌을 피하기 위해 괄호()는 사용하지 않습니다.
4. 실제 키보드로 빠르게 타이핑한 것처럼 자연스러운 문체로 작성하며, 자주 발생하는 가벼운 오타(예: '-스빈다', '-할 떄', '하ㅗㄴ자' 등)를 전체 답변 중 1~2개 자연스럽게 포함합니다.
5. 마크다운 기호 없이 질문 번호와 순수 텍스트 답변만 깔끔하게 출력합니다.

[설문 문항]
${questionLines.join('\n\n')}`;
}

/**
 * 심화설문 문항을 바탕으로 AI(ChatGPT, Claude 등)에 전달하여
 * 로컬의원 의사 입장의 자연스러운 답변을 생성할 수 있는 프롬프트 코드블럭을 포맷합니다.
 */
export function formatAdvancedSurveyPrompt(questions: SurveyQuestionForPrompt[]): string {
  const promptText = generateAdvancedSurveyPromptText(questions);
  if (!promptText) return '';
  return `<pre><code class="language-text">${escapeHtml(promptText)}</code></pre>`;
}

export const HERMES_API_BASE_URL = 'http://hermes:20128/v1';
export const HERMES_DEFAULT_MODEL = 'my-combo';
/** Hermes AI 응답 대기 타임아웃 (ms) */
export const HERMES_TIMEOUT_MS = 200_000;

/**
 * Hermes AI 실패(타임아웃/HTTP 오류/응답 형식 이상 등)를 조용히 넘기지 않고
 * 관리자 텔레그램으로 실패 메시지를 전송합니다.
 */
async function notifyHermesFailure(
  contextLabel: string,
  reason: string,
  startedAt: number,
  url: string,
  model: string,
): Promise<void> {
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  const message = `⚠️ [${contextLabel} 요청 실패] (${elapsedSec}s)\n- 사유: ${reason}\n- Endpoint: ${url}\n- Model: ${model}\n\nHermes 서버 상태 및 HERMES_URL / HERMES_API_KEY 설정을 확인해주세요.`;
  await sendTelegram(message).catch((notifyErr) => {
    console.warn('[seminar_quiz] Hermes AI 실패 알림 전송 실패:', notifyErr);
  });
}

/**
 * Hermes AI 서버에 프롬프트를 전송하여 답변을 받아옵니다.
 * 타임아웃은 200초이며, 실패 시 null 반환과 함께 텔레그램 실패 메시지를 전송합니다.
 */
export async function requestHermesAiSurveyAnswer(
  promptText: string,
  contextLabel = 'Hermes AI',
  notifyFailure = true,
): Promise<string | null> {
  if (!promptText || !promptText.trim()) return null;

  const rawUrl = process.env.HERMES_URL || `${HERMES_API_BASE_URL}/chat/completions`;
  const url = rawUrl.endsWith('/chat/completions') ? rawUrl : `${rawUrl.replace(/\/+$/, '')}/chat/completions`;
  const model = process.env.HERMES_MODEL || HERMES_DEFAULT_MODEL;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const apiKey = process.env.HERMES_API_KEY?.trim();
  if (apiKey) {
    headers['Authorization'] = `Bearer ${apiKey}`;
  }

  const startedAt = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), HERMES_TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        stream: false,
        messages: [
          {
            role: 'user',
            content: promptText,
          },
        ],
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.warn(`[seminar_quiz] Hermes AI 요청 실패 (status: ${res.status}): ${errText}`);
      if (notifyFailure) {
        await notifyHermesFailure(contextLabel, `HTTP ${res.status} 오류 응답`, startedAt, url, model);
      }
      return null;
    }

    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };

    const content = data?.choices?.[0]?.message?.content;
    if (typeof content === 'string' && content.trim()) {
      console.log(`[seminar_quiz] Hermes AI 답변 수신 성공 (길이: ${content.trim().length}자)`);
      return content.trim();
    }

    console.warn('[seminar_quiz] Hermes AI 응답 형식이 예상과 다릅니다:', data);
    if (notifyFailure) {
      await notifyHermesFailure(
        contextLabel,
        '응답 형식이 예상과 다름 (choices[0].message.content 누락)',
        startedAt,
        url,
        model,
      );
    }
    return null;
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'AbortError') {
      console.warn(`[seminar_quiz] Hermes AI 요청 타임아웃 (${HERMES_TIMEOUT_MS / 1000}초 초과)`);
      if (notifyFailure) {
        await notifyHermesFailure(
          contextLabel,
          `응답 대기 중 타임아웃 (${HERMES_TIMEOUT_MS / 1000}초 초과)`,
          startedAt,
          url,
          model,
        );
      }
    } else {
      console.warn('[seminar_quiz] Hermes AI 요청 중 오류 발생:', err);
      if (notifyFailure) {
        const reason = err instanceof Error ? err.message : String(err);
        await notifyHermesFailure(contextLabel, `요청 중 오류 발생: ${reason}`, startedAt, url, model);
      }
    }
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * 미등록 문제를 텔레그램 메시지 형식으로 포맷
 */
export function formatUnknownQuestions(
  questions: SurveyQuestion[],
  results: QuizResult[],
  seminarId?: string,
  isAdvancedSurvey?: boolean,
): string {
  let header = '❓ 족보에 없는 퀴즈';
  if (seminarId) {
    header += ` [세미나: ${seminarId}${isAdvancedSurvey ? ' (심화)' : ''}]`;
  }
  let message = `${header}:\n\n`;

  const seenIndices = new Set<number>();
  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (result.selectedIndex === null && result.kind === 'quiz') {
      if (seenIndices.has(result.questionIndex)) continue;
      seenIndices.add(result.questionIndex);
      const q = questions.find((item) => item.questionNumber === result.questionIndex) || questions[i];
      if (!q) continue;
      message += `Q${result.questionIndex}: ${q.questionText}\n`;
      for (const opt of q.options) {
        message += `  ${opt.index}. ${opt.text}\n`;
      }
      message += '\n';
    }
  }

  message += `💡 족보 등록 방법:\n• 이 메시지에 답장(Reply)으로 정답 번호(예: 123)만 전송\n• 또는 /add_seminar_answer_batch 사용`;
  if (seminarId) {
    message += `\n• 등록 완료 시 /run_seminar_quiz ${seminarId}${isAdvancedSurvey ? ' advanced' : ''} 가 자동 실행됩니다.`;
  }
  return message;
}

/**
 * 미등록 퀴즈에 대한 AI 추천 정답 요청 프롬프트를 생성합니다.
 */
export function generateUnknownQuizPromptText(questions: SurveyQuestion[], results: QuizResult[]): string {
  const unknownList: Array<{ qNum: number; text: string; options: Array<{ index: number; text: string }> }> = [];
  const seenIndices = new Set<number>();

  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (result.selectedIndex === null && result.kind === 'quiz') {
      if (seenIndices.has(result.questionIndex)) continue;
      seenIndices.add(result.questionIndex);
      const q = questions.find((item) => item.questionNumber === result.questionIndex) || questions[i];
      if (!q) continue;
      unknownList.push({
        qNum: result.questionIndex,
        text: q.questionText,
        options: q.options,
      });
    }
  }

  if (unknownList.length === 0) return '';

  const qLines = unknownList.map((item) => {
    let t = `Q${item.qNum}: ${item.text.trim()}`;
    if (item.options && item.options.length > 0) {
      t += '\n' + item.options.map((opt) => `  ${opt.index}. ${opt.text}`).join('\n');
    }
    return t;
  });

  return `다음은 의학/제약 관련 세미나 퀴즈 문제입니다. 전문의 입장에서 각 문제의 가장 유력한 정답 번호와 간략한 이유를 작성해 주세요.

[문제 목록]
${qLines.join('\n\n')}

[작성 가이드라인]
1. 각 문항별로 추천 정답 번호(예: 1번, 2번 등)와 1줄 이내의 간결한 의학적 근거를 제시합니다.
2. 마지막 줄에는 답장(Reply)으로 바로 복사/입력할 수 있도록 정답 번호만 나열(예: 123 또는 1)해 주세요.`;
}

/**
 * 족보 미등록 퀴즈 안내 메시지를 보내고, Hermes AI에게 추천 정답을 요청하여 추가로 전송합니다.
 */
export async function handleUnknownQuestions(
  questions: SurveyQuestion[],
  results: QuizResult[],
  seminarId?: string,
  isAdvancedSurvey?: boolean,
): Promise<void> {
  const unknownMessage = formatUnknownQuestions(questions, results, seminarId, isAdvancedSurvey);
  await sendTelegram(unknownMessage).catch((err) => {
    console.error('[seminar_quiz] 미등록 퀴즈 알림 전송 실패:', err);
  });

  const promptText = generateUnknownQuizPromptText(questions, results);
  if (promptText) {
    // AI 추천 정답 요청/발송은 백그라운드 큐에서 실행하여 퀴즈 작업이 응답 대기로 멈추지 않도록 한다
    enqueueLlmJob({
      label: '미등록 퀴즈 AI 추천 정답',
      run: () => requestHermesAiSurveyAnswer(promptText, '미등록 퀴즈 AI 추천 정답'),
      onResult: async (aiAnswer) => {
        if (aiAnswer && aiAnswer.trim()) {
          const title = seminarId
            ? `🤖 <b>[미등록 퀴즈 AI 추천 정답] (세미나: ${seminarId}${isAdvancedSurvey ? ', 심화' : ''})</b>`
            : `🤖 <b>[미등록 퀴즈 AI 추천 정답]</b>`;
          const aiMessage = `${title}\n\n<pre><code class="language-text">${escapeHtml(aiAnswer.trim())}</code></pre>`;
          await sendTelegram(aiMessage, null, { parse_mode: 'HTML' }).catch((err) => {
            console.error('[seminar_quiz] 미등록 퀴즈 AI 답변 텔레그램 발송 실패:', err);
          });
        }
      },
    });
  }
}

type SeminarQuizResult = {
  success: boolean;
  hasQuizResult: boolean;
  message: string;
  /** Playwright가 감지한 심화설문 의심 여부 (호출 측에서 채널 공지 edit 처리에 활용) */
  isSuspectedAdvancedSurvey?: boolean;
  /** 심화설문 의심 세부 구분 ('advanced_without_subjective' | 'not_advanced_suspected') */
  suspectedAdvancedType?: SuspectedAdvancedType;
  /**
   * 브라우저에서 실제로 읽어낸 설문 문항 수.
   * 0이면 설문을 읽지 못한 조회 실패이므로 "퀴즈없이 설문만" 판정에 쓰지 않습니다.
   */
  surveyQuestionCnt: number;
  /**
   * 설문참여 버튼이 없어 설문 자체가 제공되지 않은 세미나(미신청·정원초과·설문 미오픈)로 판정된 경우.
   * 이 경우 "퀴즈없이 설문만" 상태로 등록하지 않습니다.
   */
  surveyUnavailable?: boolean;
};

/**
 * 세미나 퀴즈 처리 메인 함수
 * 설문참여 페이지에서 퀴즈를 감지하고 정답을 찾아 보고
 *
 * 자동 클릭 규칙:
 *   - [퀴즈] 문항: 족보 정답 인덱스로 클릭 (족보 미매칭 시 스킵)
 *   - 비퀴즈 필수(*) 문항: radio는 최소 분기(아니오 등), checkbox는 1번째만 클릭
 *   - 주관식: 족보에 있으면 입력 또는 기본 텍스트 입력
 */
async function processSeminarQuiz(
  page: Page,
  seminarId?: string,
  isAdvancedSurvey?: boolean,
  isSuspectedAdvancedSurvey?: boolean,
  injectedCheatsheet?: Cheatsheet,
  options?: SeminarQuizOptions,
): Promise<SeminarQuizResult> {
  const seminarName = seminarId;
  // 설문참여 버튼을 못 찾아 세미나 상세 페이지에서 처리하는 경우 false가 됩니다.
  const isSurveyFormPage = options?.isSurveyFormPage !== false;
  try {
    await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
    // JS(React) 렌더링 완료 대기
    await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});

    // '작성 중인 정보를 불러왔습니다' 초안 복원 다이얼로그 처리
    try {
      const draftNotice = page.locator(':text("작성 중인 정보를 불러왔습니다")').first();
      const hasDraft = await draftNotice.isVisible({ timeout: 3000 }).catch(() => false);
      if (hasDraft) {
        console.log('[seminar_quiz] "작성 중인 정보를 불러왔습니다" 다이얼로그 감지');
        const closeBtn = page.getByRole('button', { name: '닫기' }).first();
        await closeBtn.waitFor({ state: 'visible', timeout: 2000 });
        await closeBtn.click({ force: true });
        console.log('[seminar_quiz] 초안 복원 다이얼로그 "닫기" 클릭 완료');
        await page.waitForTimeout(500);
      }
    } catch {
      // 다이얼로그 없으면 정상 진행
    }

    // 네이티브 다이얼로그 자동 수락 핸들러 등록
    page.on('dialog', async (dialog) => {
      console.log(`[seminar_quiz] Dialog detected: [${dialog.type()}] "${dialog.message()}". Accepting...`);
      await dialog.accept().catch(() => {});
    });

    // 족보 로드
    const cheatsheet = injectedCheatsheet || (await loadCheatsheet());

    // ── HTTP API 기반 퀴즈 사전 조회 (백업 및 퀴즈 번호/심화설문 확정용) ──
    let httpQuizResult: import('../modules/seminar_survey_api').SurveyQuizHttpResult | null = null;
    const httpQuizMap = new Map<number, import('../modules/seminar_survey_api').HttpQuizQuestion>();
    const httpQuizNums = new Set<number>();

    if (seminarId) {
      try {
        const { fetchSeminarSurveyQuizHttp } = await import('../modules/seminar_survey_api');
        httpQuizResult = await fetchSeminarSurveyQuizHttp(seminarId, cheatsheet, isAdvancedSurvey);
        if (httpQuizResult.success) {
          console.log(
            `[seminar_quiz] HTTP API 설문 조회 성공: 총 ${httpQuizResult.totalQuestionCnt}문항 중 퀴즈 ${httpQuizResult.quizQuestionCnt}문항 (심화설문: ${httpQuizResult.isAdvancedSurvey})`,
          );
          for (const q of httpQuizResult.quizzes) {
            httpQuizMap.set(q.questionNumber, q);
            httpQuizNums.add(q.questionNumber);
          }
        }
      } catch (err) {
        console.warn('[seminar_quiz] HTTP API 퀴즈 조회 실패 fallback 진행:', err);
      }
    }

    const httpHasUnknownQuiz = Boolean(
      httpQuizResult?.success &&
      httpQuizResult.quizzes.length > 0 &&
      httpQuizResult.quizzes.some((q) => q.selectedIndex === null),
    );

    let isDbAdvanced = false;
    if (seminarId && !isAdvancedSurvey) {
      try {
        const { getDb } = await import('../services/storage');
        const row = getDb().prepare('SELECT is_advanced_survey FROM seminars WHERE seminar_id = ?').get(seminarId) as
          | { is_advanced_survey: number }
          | undefined;
        if (row && row.is_advanced_survey === 1) {
          isDbAdvanced = true;
          console.log(`[seminar_quiz] DB에서 심화설문 감지 (seminarId=${seminarId})`);
        }
      } catch {
        // DB 조회 실패 시 무시
      }
    }

    const effectiveIsAdvancedSurvey =
      Boolean(isAdvancedSurvey) || Boolean(httpQuizResult?.isAdvancedSurvey) || isDbAdvanced;

    // 확정된 심화설문은 아니지만 기존 DB/인자에 심화설문 의심으로 판정되어 전달된 경우
    // (심화설문 의심 판정은 브라우저 실행 시에만 수행)
    let suspectedAdvancedSurvey = !effectiveIsAdvancedSurvey && Boolean(isSuspectedAdvancedSurvey);

    // 채널 송신 자격: quiz ONLY ([퀴즈] 마커 및 퀴즈 문항)
    const CHANNEL_ELIGIBLE_KINDS: ReadonlySet<QuizQuestion['kind']> = new Set(['quiz']);

    const accumulatedResults: QuizResult[] = [];
    const accumulatedQuestions: SurveyQuestion[] = [];
    let _hasUnknown = false;
    let _hasMultipleMatches = false;

    const maxLoopPages = 10;
    let currentPageNum = 1;
    let lastPageQuestionCount = 0;
    let lastPageQuestions: SurveyQuestion[] = [];

    // ── 다중 페이지 탐색 및 응답 루프 ───────────────────────────────────────────────
    while (currentPageNum <= maxLoopPages) {
      console.log(
        `[seminar_quiz] 설문 페이지 ${currentPageNum} 탐색 시작 (${seminarName ?? 'unknown'}, 심화설문: ${effectiveIsAdvancedSurvey})`,
      );

      // 심화설문 안내 문구 감지 (페이지 전체 텍스트에서 포인트 지급, 최소 글자수 등 확인)
      // 설문 페이지가 아닌 세미나 상세 페이지에서는 소개문의 상용구가 잡히므로 판정하지 않습니다.
      if (isSurveyFormPage && !suspectedAdvancedSurvey && !effectiveIsAdvancedSurvey) {
        const rawBody = await page
          .evaluate(() => (typeof document !== 'undefined' ? document.body?.innerText : ''))
          .catch(() => '');
        const pageBodyText = typeof rawBody === 'string' ? rawBody : '';
        if (pageBodyText && containsAdvancedSurveyNotice(pageBodyText)) {
          console.log(
            `[seminar_quiz] 페이지 ${currentPageNum}에서 심화설문 안내 문구 감지 -> suspectedAdvancedSurvey 활성화`,
          );
          suspectedAdvancedSurvey = true;
        }
      }

      // 마커 또는 일반 설문 문항 감지 (렌더링 안정화 대기)
      const markerSel = ':text-matches("\\[\\s*(퀴즈|O\\s*X|주관식|설문|일반|poll)\\s*\\]", "i")';
      const quizSelector = `.whitespace-pre-wrap:has(${markerSel}), li[data-question-number]:has(${markerSel})`;
      let isSurveyVisible = false;

      for (let attempt = 1; attempt <= 3; attempt++) {
        const hasMarker = await page
          .locator(quizSelector)
          .first()
          .waitFor({ state: 'visible', timeout: 3000 })
          .then(() => true)
          .catch(() => false);

        const hasSurveyItems = await page
          .locator('li[data-question-number]')
          .first()
          .waitFor({ state: 'visible', timeout: 3000 })
          .then(() => true)
          .catch(() => false);

        isSurveyVisible = hasMarker || hasSurveyItems;
        if (isSurveyVisible) break;

        if (attempt < 3) {
          await page.waitForTimeout(1000);
        }
      }

      // 현재 페이지의 문항 파싱 (DOM 렌더링 완료 대기 포함)
      const pageQuestions = await parseAllSurveyQuestions(page, cheatsheet, httpQuizNums);
      console.log(`[seminar_quiz] 페이지 ${currentPageNum} 문항 파싱 수: ${pageQuestions.length}`);
      lastPageQuestionCount = pageQuestions.length;
      lastPageQuestions = pageQuestions;

      if (isSurveyFormPage && !suspectedAdvancedSurvey && !effectiveIsAdvancedSurvey) {
        const hasNoticeInParsedQ = pageQuestions.some((q) => containsAdvancedSurveyNotice(q.questionText));
        if (hasNoticeInParsedQ) {
          console.log(`[seminar_quiz] 문항 지문에서 심화설문 안내 문구 감지 -> suspectedAdvancedSurvey 활성화`);
          suspectedAdvancedSurvey = true;
        }
      }

      for (let i = 0; i < pageQuestions.length; i++) {
        const q = pageQuestions[i];
        const qNum = q.questionNumber > 0 ? q.questionNumber : i + 1;
        let selectedIndex: number | null = null;
        let selectedText: string | null = null;
        let matchedKeyword: string | null = null;
        let multipleMatches: string[] | null = null;

        const isQuiz = q.kind === 'quiz' || httpQuizNums.has(qNum);

        // [퀴즈] 문항: HTTP API 정답을 1순위로 사용, 없을 때만 족보(UI 파싱) fallback
        if (isQuiz) {
          const httpQ = httpQuizMap.get(qNum);
          if (httpQ && httpQ.selectedIndex !== null) {
            // HTTP API 1순위
            matchedKeyword = httpQ.matchedKeyword;
            selectedIndex = httpQ.selectedIndex;
            selectedText = httpQ.selectedText;
            multipleMatches = httpQ.multipleMatches || null;
          } else {
            // HTTP API 결과 없음 → 족보 매칭 fallback
            const matchingKeywords = findMatchingKeywords(q.questionText, cheatsheet);
            if (matchingKeywords.length > 1) {
              _hasMultipleMatches = true;
              multipleMatches = matchingKeywords;
            }
            const bestMatch = resolveBestKeywordMatch(q.questionText, q.options, cheatsheet);
            if (bestMatch) {
              matchedKeyword = bestMatch.keyword;
              selectedIndex = bestMatch.option.index;
              selectedText = bestMatch.option.text;
            } else {
              _hasUnknown = true;
            }
          }
        } else if (q.options.length > 0 && q.inputType !== 'checkbox') {
          // 일반 설문(비퀴즈) 문항: 등록된 설문 정답이 있으면 그 보기를 우선 선택한다.
          // 퀴즈 없이 설문만 있는 세미나도 /set_survey_answer 로 정답(보기)를 등록해 둘 수 있다.
          const surveyMatch = resolveBestKeywordMatch(q.questionText, q.options, cheatsheet);
          if (surveyMatch) {
            matchedKeyword = surveyMatch.keyword;
            selectedIndex = surveyMatch.option.index;
            selectedText = surveyMatch.option.text;
            console.log(
              `[seminar_quiz] Q${qNum} 일반 설문 문항 설문정답 매칭: "${surveyMatch.keyword}" -> ${surveyMatch.option.index}. ${surveyMatch.option.text}`,
            );
          }
        }

        const result: QuizResult = {
          questionIndex: qNum,
          questionText: q.questionText,
          selectedIndex,
          selectedText,
          matchedKeyword,
          multipleMatches,
          marker: q.marker,
          kind: isQuiz ? 'quiz' : q.kind,
        };

        const existingResultIdx = accumulatedResults.findIndex((r) => r.questionIndex === qNum);
        if (existingResultIdx >= 0) {
          if (selectedIndex !== null || accumulatedResults[existingResultIdx].selectedIndex === null) {
            accumulatedResults[existingResultIdx] = result;
          }
        } else {
          accumulatedResults.push(result);
        }

        const existingQIdx = accumulatedQuestions.findIndex((item) => item.questionNumber === qNum);
        if (existingQIdx >= 0) {
          accumulatedQuestions[existingQIdx] = q;
        } else {
          accumulatedQuestions.push(q);
        }

        // UI 선택 처리
        await page.waitForTimeout(200);
        const areaLocator = page.locator(`li[data-question-number="${qNum}"]`).first();
        const hasArea = await areaLocator.count().catch(() => 0);
        const area = hasArea > 0 ? areaLocator : page.locator('body').first();

        if (isQuiz && q.options.length > 0) {
          if (selectedIndex !== null) {
            const clicked = await clickOptionByIndex(page, area, selectedIndex, qNum);
            if (!clicked) {
              console.warn(`[seminar_quiz] Q${qNum} [퀴즈] 선택 실패 (index=${selectedIndex})`);
            }
          } else {
            console.warn(`[seminar_quiz] Q${qNum} [퀴즈] 족보 미매칭 - 선택 건너뜀`);
          }
        } else if (q.options.length > 0) {
          // 일반 설문 문항: 분기 최소화 인덱스 선택 ("아니오", "해당없음" 우선)
          if (q.inputType === 'checkbox') {
            const checkbox = area.locator('input[type="checkbox"]:not(.sr-only)').first();
            const cbCount = await checkbox.count().catch(() => 0);
            if (cbCount > 0) {
              await checkbox.check({ force: true, timeout: 2000 }).catch(() => {});
              console.log(`[seminar_quiz] Q${qNum} 체크박스 1번째 체크`);
            }
          } else {
            // 등록된 설문 정답이 있으면 그 보기, 없으면 분기 최소화 인덱스 선택 ("아니오", "해당없음" 우선)
            const targetIndex = selectedIndex ?? findMinimalBranchOptionIndex(q.options);
            const clicked = await clickOptionByIndex(page, area, targetIndex, qNum);
            if (!clicked) {
              console.warn(`[seminar_quiz] Q${qNum} 일반 문항 선택 실패 (index=${targetIndex})`);
            }
          }
        }
      }

      await page.waitForTimeout(500);

      // 동적 분기로 새로 나타난 미선택 라디오 또는 빈 주관식 입력 보완
      try {
        // 1) 아직 체크되지 않은 라디오가 있는 문항들 1번째 옵션 체크 (all()로 인덱스 스킵 방지)
        const unselectedItems = await page
          .locator('li[data-question-number]:not(:has(input[type="radio"]:checked))')
          .all();
        for (const item of unselectedItems) {
          const firstRadio = item.locator('input[type="radio"]').first();
          if (await firstRadio.isVisible().catch(() => false)) {
            await firstRadio.check({ force: true }).catch(() => {});
            const label = item.locator('label').first();
            if (await label.isVisible().catch(() => false)) {
              await label.click({ force: true }).catch(() => {});
            }
          }
        }

        // 2) 빈 주관식 단답형/장문형 텍스트 필드 채우기
        const emptyInputs = await page
          .locator('li[data-question-number] input[type="text"], li[data-question-number] textarea')
          .all();
        for (const inp of emptyInputs) {
          const val = await inp.inputValue().catch(() => '');
          if (!val && (await inp.isVisible().catch(() => false))) {
            await inp.fill('좋습니다').catch(() => {});
          }
        }
      } catch {
        /* ignore fallback errors */
      }

      await page.waitForTimeout(500);

      // ── 버튼 탐색: "다음" 버튼 및 "제출하기/설문완료" 버튼 ──
      let nextBtn = page
        .locator(
          'button.btn-next, .btn-next, button:text-matches("^다음$|^다음\\s*단계$|^Next$", "i"):not([disabled]), input[type="button"][value*="다음"]:not([disabled]), input[type="submit"][value*="다음"]:not([disabled])',
        )
        .first();
      let hasNext = await nextBtn.isVisible({ timeout: 2000 }).catch(() => false);

      if (!hasNext) {
        nextBtn = page
          .locator(
            'button:text-matches("다음|Next", "i"):not([disabled]), [role="button"]:text-matches("다음|Next", "i"):not([disabled])',
          )
          .first();
        hasNext = await nextBtn.isVisible({ timeout: 1500 }).catch(() => false);
      }

      const submitBtn = page
        .locator(
          'button.btn-primary:text-matches("제출|완료|Submit", "i"):not([disabled]), button:text-matches("^제출하기$|^설문완료$|^응답완료$|^제출$|^Submit$", "i"):not([disabled]), input[type="submit"][value*="제출"]:not([disabled]), input[type="submit"][value*="완료"]:not([disabled])',
        )
        .first();
      const hasSubmit = await submitBtn.isVisible({ timeout: 2000 }).catch(() => false);

      if (hasNext) {
        if (httpQuizResult?.success && httpHasUnknownQuiz) {
          console.log(
            `[seminar_quiz] HTTP API로 전체 문제를 파악했으며 미해결 퀴즈가 존재하므로 페이지 이동을 중단합니다. (현재 페이지: ${currentPageNum})`,
          );
          break;
        }

        console.log(`[seminar_quiz] 다음 페이지 이동 버튼 감지 (현재 페이지: ${currentPageNum}) -> 클릭`);
        const prevFirstQ = pageQuestions[0]?.questionNumber;
        await nextBtn.scrollIntoViewIfNeeded().catch(() => {});
        await nextBtn.click({ force: true }).catch(() => {});

        // 1) 로딩 스피너 대기 (스피너가 나타나면 사라질 때까지 대기)
        const spinner = page.locator('svg.animate-spin, [class*="loading"], [class*="spinner"], [class*="dim"]');
        await spinner
          .first()
          .waitFor({ state: 'visible', timeout: 1000 })
          .catch(() => {});
        await spinner
          .first()
          .waitFor({ state: 'hidden', timeout: 5000 })
          .catch(() => {});

        // 2) 이전 [다음] 버튼이 화면에서 사라질 때까지 대기
        await nextBtn.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});

        await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});

        // 3) 다음 페이지 렌더링 대기
        if (prevFirstQ !== undefined) {
          await page
            .waitForFunction(
              (prev) => {
                const firstLi = document.querySelector('li[data-question-number]');
                if (!firstLi) return false;
                const qNum = parseInt(firstLi.getAttribute('data-question-number') || '0', 10);
                return qNum !== prev;
              },
              prevFirstQ,
              { timeout: 4000 },
            )
            .catch(() => {});
        }

        // 4) 2페이지 질문 또는 제출하기 버튼이 나타날 때까지 명시적 대기
        await page
          .waitForSelector('li[data-question-number], button.btn-primary, button:text-matches("제출|완료", "i")', {
            state: 'visible',
            timeout: 4000,
          })
          .catch(() => {});

        await page.waitForTimeout(1000);
        currentPageNum++;
      } else if (hasSubmit) {
        console.log(
          `[seminar_quiz] "제출하기" 버튼 감지 -> 마지막 설문 페이지 도달 (현재 페이지: ${currentPageNum}, 심화설문: ${effectiveIsAdvancedSurvey})`,
        );
        break;
      } else {
        console.log(`[seminar_quiz] 마지막 설문 페이지 도달 (총 탐색 페이지: ${currentPageNum})`);
        break;
      }
    }
    // ── 다중 페이지 탐색 및 응답 루프 끝 ─────────────────────────────────────────

    // HTTP API에서 파악한 퀴즈들을 accumulatedQuestions 및 accumulatedResults에 보강 병합
    if (httpQuizResult && httpQuizResult.quizzes.length > 0) {
      for (const hq of httpQuizResult.quizzes) {
        if (!accumulatedQuestions.some((q) => q.questionNumber === hq.questionNumber)) {
          accumulatedQuestions.push({
            questionNumber: hq.questionNumber,
            questionText: hq.questionText,
            options: hq.options,
            inputType: 'radio',
            isRequired: true,
            marker: '[퀴즈]',
            kind: 'quiz',
          });
        }
        if (!accumulatedResults.some((r) => r.questionIndex === hq.questionNumber)) {
          accumulatedResults.push({
            questionIndex: hq.questionNumber,
            questionText: hq.questionText,
            selectedIndex: hq.selectedIndex,
            selectedText: hq.selectedText,
            matchedKeyword: hq.matchedKeyword,
            multipleMatches: hq.multipleMatches || null,
            marker: '[퀴즈]',
            kind: 'quiz',
          });
        }
      }
    }

    // 채널용 결과: HTTP API 퀴즈 결과를 1순위로 사용 (UI 파싱 순서 오류 방지)
    // HTTP API에 퀴즈가 있으면 그대로 사용, 없는 경우에만 UI 파싱 결과로 fallback
    let channelResults: QuizResult[];
    if (httpQuizResult && httpQuizResult.quizzes.length > 0) {
      channelResults = httpQuizResult.quizzes.map((q) => ({
        questionIndex: q.questionNumber,
        questionText: q.questionText,
        selectedIndex: q.selectedIndex,
        selectedText: q.selectedText,
        matchedKeyword: q.matchedKeyword,
        multipleMatches: q.multipleMatches || null,
        marker: '[퀴즈]',
        kind: 'quiz' as QuizResult['kind'],
      }));
    } else {
      // HTTP API 미사용 또는 실패 시 → UI 파싱 결과 fallback
      channelResults = accumulatedResults.filter((r) => CHANNEL_ELIGIBLE_KINDS.has(r.kind));
    }

    // questionIndex 기준 중복 방어 및 정렬 (DOM 순서와 문항 번호가 다를 수 있으므로 정렬 필수)
    const seenQuizIndices = new Set<number>();
    channelResults = channelResults.filter((r) => {
      if (seenQuizIndices.has(r.questionIndex)) return false;
      seenQuizIndices.add(r.questionIndex);
      return true;
    });
    channelResults.sort((a, b) => a.questionIndex - b.questionIndex);

    _hasUnknown = channelResults.some((r) => r.selectedIndex === null);
    _hasMultipleMatches = channelResults.some((r) => r.multipleMatches && r.multipleMatches.length > 1);

    const allParsedQuestions = accumulatedQuestions.concat(lastPageQuestions);
    const hasSubjectiveInSurvey =
      allParsedQuestions.some(
        (q) =>
          q.inputType === 'text' ||
          (q.options?.length === 1 && /^\s*\[?\s*주관식\s*\]?\s*$/i.test(q.options[0]?.text || '')),
      ) ||
      (httpQuizResult?.allQuestions?.some(
        (q) =>
          /TEXT|ESSAY|SUBJECTIVE|SHORT|INPUT|TEXTAREA/.test(q.typeKey || '') ||
          /주관식|서술형|단답형|텍스트/.test(q.typeName || ''),
      ) ??
        false);

    // 1) 심화설문(effectiveIsAdvancedSurvey)인데 주관식이 0개인 경우 감지:
    // 심화정보가 있으나 주관식이 0개인 경우 [심화설문 어디갔지🧐]로 라벨을 부착하고 자동 제출은 생략 유지
    const isAdvancedWithZeroSubjective = effectiveIsAdvancedSurvey && !hasSubjectiveInSurvey;
    if (isAdvancedWithZeroSubjective) {
      console.log(
        `[seminar_quiz] 심화정보가 있으나 주관식이 0개이므로 [심화설문 어디갔지🧐]로 변경 (자동 제출은 생략 유지)`,
      );
      suspectedAdvancedSurvey = true;
    }

    // 2) 일반 설문(!effectiveIsAdvancedSurvey)인데 심화설문 의심 감지:
    // - 마지막 페이지 주관식 문항이 1~3개 있고 객관식이 없는 경우
    // - 또는 기존 의심 플래그/안내 문구가 감지되었고 주관식이 있는 경우
    const lastPageSubjectiveQuestions = lastPageQuestions.filter(
      (q) =>
        q.inputType === 'text' ||
        (q.options?.length === 1 && /^\s*\[?\s*주관식\s*\]?\s*$/i.test(q.options[0]?.text || '')),
    );
    const hasObjectiveOnLastPage = lastPageQuestions.some(
      (q) =>
        q.inputType !== 'text' &&
        !(q.options?.length === 1 && /^\s*\[?\s*주관식\s*\]?\s*$/i.test(q.options[0]?.text || '')),
    );

    const isNotAdvancedButSuspected =
      !effectiveIsAdvancedSurvey &&
      ((lastPageSubjectiveQuestions.length >= 1 &&
        lastPageSubjectiveQuestions.length <= 3 &&
        !hasObjectiveOnLastPage) ||
        (suspectedAdvancedSurvey && hasSubjectiveInSurvey));

    if (isNotAdvancedButSuspected) {
      console.log(`[seminar_quiz] 일반 세미나이지만 주관식 문항 감지 -> 심화설문 의심 [혹시 심화설문?] 활성화`);
      suspectedAdvancedSurvey = true;
    }

    // 3) containsAdvancedSurveyNotice(body.innerText) 오탐 방어:
    // 단일 페이지(페이지 이동 없음)에서 주관식이 없고 퀴즈 문항만 존재하는 경우
    // body.innerText의 안내 문구 키워드 매칭으로 인한 심화설문 의심을 해제한다.
    if (suspectedAdvancedSurvey && !effectiveIsAdvancedSurvey && currentPageNum === 1) {
      const hasQuizOnly = channelResults.length > 0 && !hasSubjectiveInSurvey;
      if (hasQuizOnly) {
        console.log(`[seminar_quiz] 단일 페이지 + 주관식 없음 + 퀴즈 존재 → suspectedAdvancedSurvey 해제`);
        suspectedAdvancedSurvey = false;
      }
    }

    // 4) 설문참여 버튼이 없어 세미나 상세 페이지에서 처리한 경우(미신청·정원초과·설문 미오픈):
    // 설문 자체가 제공되지 않았으므로 상세 페이지 소개문의 안내 상용구로 붙은 심화설문 의심은 해제한다.
    if (suspectedAdvancedSurvey && !effectiveIsAdvancedSurvey && !isSurveyFormPage) {
      console.log(`[seminar_quiz] 설문 페이지가 아닌(설문참여 버튼 없음) 세미나이므로 suspectedAdvancedSurvey 해제`);
      suspectedAdvancedSurvey = false;
    }

    let suspectedAdvancedType: SuspectedAdvancedType | undefined = undefined;
    if (isAdvancedWithZeroSubjective) {
      suspectedAdvancedType = 'advanced_without_subjective';
    } else if (suspectedAdvancedSurvey) {
      suspectedAdvancedType = 'not_advanced_suspected';
    }

    // 퀴즈 없이 설문만 있는 일반 세미나(심화설문/심화설문 의심 아님) 판정
    const isQuizAbsentGeneralSurvey =
      channelResults.length === 0 && !effectiveIsAdvancedSurvey && !suspectedAdvancedSurvey;

    // 퀴즈 없이 설문만인 세미나: 파싱한 설문 문항/보기를 저장해 두고,
    // 관리자가 /set_survey_answer <seminarId> <문항:보기 ...> 로 정답(보기)을 등록할 수 있게 한다.
    let storedSurveyQuestions: StoredSurveyQuestion[] = [];
    if (isQuizAbsentGeneralSurvey && seminarId && allParsedQuestions.length > 0) {
      try {
        const { saveSurveyQuestions, getStoredSurveyQuestions } = await import('../services/survey_answer_registry');
        saveSurveyQuestions(seminarId, allParsedQuestions);
        storedSurveyQuestions = getStoredSurveyQuestions(seminarId)?.questions ?? [];
      } catch (err) {
        console.warn('[seminar_quiz] 설문 문항 저장 실패:', err);
      }
    }

    // 설문참여 버튼이 없어 세미나 상세 페이지에서 처리한 경우: 이 세미나에는 내 계정으로 열 수 있는 설문이
    // 제공되지 않았으므로(미신청·정원초과·설문 미오픈) 제출을 시도하지 않고 "설문 미제공"으로 종료한다.
    // (문항을 하나도 읽지 못한 경우보다 먼저 판정해, 조회 실패 문구 대신 정확한 사유를 남긴다)
    if (!isSurveyFormPage && channelResults.length === 0) {
      console.log(
        `[seminar_quiz] 설문참여 버튼이 없어 설문이 제공되지 않은 세미나로 판정 (${seminarName ?? 'unknown'})`,
      );
      return {
        success: true,
        hasQuizResult: false,
        message: '설문 미제공 (미신청·정원초과·설문 미오픈)',
        isSuspectedAdvancedSurvey: false,
        surveyQuestionCnt: accumulatedQuestions.length,
        surveyUnavailable: true,
      };
    }

    // 설문 문항을 실제로 하나도 읽지 못한 경우(미신청·이미 제출·로딩 실패 등)에만
    // 제출하지 않고 알림 후 종료한다.
    // (accumulatedQuestions는 페이지별 중복을 제거해 누적되며 마지막 페이지 문항도 이미 포함한다.
    //  allParsedQuestions는 lastPageQuestions를 한 번 더 이어 붙인 목록이므로 존재 여부 판정에만 쓴다.)
    if (isQuizAbsentGeneralSurvey && allParsedQuestions.length === 0) {
      const message = seminarName
        ? `ℹ️ ${seminarName} 설문 페이지에서 퀴즈를 찾지 못했습니다.`
        : 'ℹ️ 설문 페이지에서 퀴즈를 찾지 못했습니다.';
      const shotPath = `screenshot/quiz_not_found_${Date.now()}.png`;
      await page.screenshot({ path: shotPath, fullPage: true }).catch(() => {});
      await sendTelegram(message, shotPath);
      return { success: true, hasQuizResult: false, message, surveyQuestionCnt: accumulatedQuestions.length };
    }

    // 퀴즈는 없지만 설문 문항이 실제로 있는 일반 세미나는 아래 일반 세미나
    // `제출하기` 클릭 및 확인 모달 처리 블록까지 진행해 설문을 제출한다.

    // 심화설문 문항 수: HTTP API 또는 마지막 페이지의 문항 수로 산정 (주관식이 0개인 경우 심화N 대신 심화설문?으로 처리하기 위해 0)
    let depthSurveyCount = 0;
    if (effectiveIsAdvancedSurvey && !isAdvancedWithZeroSubjective) {
      if (httpQuizResult && httpQuizResult.depthSurveyQuestionCnt > 0) {
        depthSurveyCount = httpQuizResult.depthSurveyQuestionCnt;
      } else if (lastPageQuestionCount > 0) {
        depthSurveyCount = lastPageQuestionCount;
      }
    }

    const resultMessage = isQuizAbsentGeneralSurvey
      ? '퀴즈 없음 (설문만 제출)'
      : formatQuizResults(channelResults, _hasUnknown, _hasMultipleMatches, depthSurveyCount, suspectedAdvancedSurvey);

    // ── 심화설문(또는 심화설문 의심)인 경우: 제출 금지 ─────────────────────────
    if (effectiveIsAdvancedSurvey || suspectedAdvancedSurvey) {
      const surveyLabel = suspectedAdvancedSurvey ? '심화설문?' : '심화설문';
      console.log(`[seminar_quiz] ⚠️ ${surveyLabel} 세미나(${seminarName})이므로 퀴즈 정답 추출 후 제출을 생략합니다.`);

      // 마지막 페이지(2페이지) UI 렌더링 안정화 대기
      await page.waitForTimeout(1000);

      const initialUrl = page.url();
      const seminarPageUrl = seminarId ? `https://m.doctorville.co.kr/cme/seminar/${seminarId}` : initialUrl;
      const baseDir = path.join(process.cwd(), 'screenshot');
      const advancedShotPath = path.join(baseDir, `quiz_advanced_${seminarName ?? 'unknown'}_${Date.now()}.png`);

      // 심화설문 문항 추출 및 AI 답변 생성용 프롬프트 포맷
      const lastPageQuestionsForPrompt: SurveyQuestionForPrompt[] =
        lastPageQuestions.length > 0
          ? lastPageQuestions.map((q) => ({
              questionNumber: q.questionNumber,
              questionText: q.questionText,
              inputType: q.inputType,
              options: q.options,
            }))
          : (
              httpQuizResult?.depthSurveyQuestions ||
              httpQuizResult?.allQuestions.filter((q) => q.pageNumber === (httpQuizResult?.totalPageCnt ?? 1)) ||
              []
            ).map((q) => ({
              questionNumber: q.questionNumber,
              questionText: q.questionText,
              typeName: q.typeName,
              typeKey: q.typeKey,
              options: q.options,
            }));

      // 심화설문 의심(심화설문?)인 경우에는 마지막 페이지의 주관식 문항만 프롬프트로 구성한다
      const depthQuestionsForPrompt = suspectedAdvancedSurvey
        ? lastPageQuestionsForPrompt.filter(isSubjectivePromptQuestion)
        : lastPageQuestionsForPrompt;

      const rawPromptText = generateAdvancedSurveyPromptText(depthQuestionsForPrompt);
      const promptBlock = rawPromptText
        ? `<pre><code class="language-text">${escapeHtml(rawPromptText)}</code></pre>`
        : '';
      const promptSection = promptBlock ? `\n\n${promptBlock}` : '';
      const telegramNoticeText = `📋 ℹ️ [${escapeHtml(surveyLabel)}] 퀴즈 정답 추출 완료 (자동 제출 제외)\n${escapeHtml(resultMessage)}\n\n🔗 세미나 URL: ${escapeHtml(seminarPageUrl)}${promptSection}`;

      try {
        await fs.mkdir(baseDir, { recursive: true });
        await page.screenshot({ path: advancedShotPath, fullPage: true }).catch(() => {});
        await sendTelegram(telegramNoticeText, advancedShotPath, { parse_mode: 'HTML' }).catch(() => {});
      } catch (_ssErr) {
        await sendTelegram(telegramNoticeText, null, { parse_mode: 'HTML' }).catch(() => {});
      } finally {
        await fs.unlink(advancedShotPath).catch(() => {});
      }

      // 심화설문 프롬프트 발송 후 Hermes AI 서버로 전송하여 응답값을 사용자에게 한번 더 전송
      // (AI 요청/발송은 백그라운드 큐에서 실행하여 심화설문 처리가 응답 대기로 멈추지 않도록 한다)
      if (rawPromptText) {
        enqueueLlmJob({
          label: '심화설문 AI 추천 답변',
          run: () => requestHermesAiSurveyAnswer(rawPromptText, '심화설문 AI 추천 답변'),
          onResult: async (aiAnswer) => {
            if (aiAnswer && aiAnswer.trim()) {
              const aiTelegramText = `🤖 <b>[${escapeHtml(surveyLabel)} AI 추천 답변]</b>\n\n<pre><code class="language-text">${escapeHtml(aiAnswer.trim())}</code></pre>`;
              await sendTelegram(aiTelegramText, null, { parse_mode: 'HTML' }).catch((err) => {
                console.error('[seminar_quiz] Hermes AI 답변 텔레그램 발송 실패:', err);
              });
            }
          },
        });
      }

      if (_hasUnknown) {
        await handleUnknownQuestions(accumulatedQuestions, accumulatedResults, seminarId, isAdvancedSurvey);
      }

      return {
        success: true,
        hasQuizResult: channelResults.length > 0,
        message: resultMessage,
        isSuspectedAdvancedSurvey: suspectedAdvancedSurvey,
        suspectedAdvancedType: suspectedAdvancedSurvey ? suspectedAdvancedType : undefined,
        surveyQuestionCnt: accumulatedQuestions.length,
      };
    }

    // ── 미해결 퀴즈가 있는 경우: 자동 제출 금지 및 보류 알림 ────────────────
    if (_hasUnknown) {
      console.log(`[seminar_quiz] ⚠️ 미해결 퀴즈가 존재하므로 세미나(${seminarName}) 자동 제출을 보류합니다.`);

      await page.waitForTimeout(1000);
      const initialUrl = page.url();
      const seminarPageUrl = seminarId ? `https://m.doctorville.co.kr/cme/seminar/${seminarId}` : initialUrl;
      const baseDir = path.join(process.cwd(), 'screenshot');
      const pendingShotPath = path.join(baseDir, `quiz_pending_${seminarName ?? 'unknown'}_${Date.now()}.png`);

      const telegramNoticeText = `📋 ⏸️ [일부 미해결] 퀴즈 정답 미등록으로 설문 제출 보류\n${resultMessage}\n\n🔗 세미나 URL: ${seminarPageUrl}`;

      try {
        await fs.mkdir(baseDir, { recursive: true });
        await page.screenshot({ path: pendingShotPath, fullPage: true }).catch(() => {});
        await sendTelegram(telegramNoticeText, pendingShotPath).catch(() => {});
      } catch (_ssErr) {
        await sendTelegram(telegramNoticeText).catch(() => {});
      } finally {
        await fs.unlink(pendingShotPath).catch(() => {});
      }

      await handleUnknownQuestions(accumulatedQuestions, accumulatedResults, seminarId, isAdvancedSurvey);

      return {
        success: true,
        hasQuizResult: channelResults.length > 0,
        message: resultMessage,
        isSuspectedAdvancedSurvey: false,
        surveyQuestionCnt: accumulatedQuestions.length,
      };
    }

    // ── 일반 세미나: 제출하기 버튼 클릭 및 확인 모달 처리 ─────────────────
    await page.waitForTimeout(1000);
    const initialUrl = page.url();
    const submitBtn = page
      .locator(
        'button.btn-primary:text-matches("제출|완료|Submit", "i"):not([disabled]), button:text-matches("^제출하기$|^설문완료$|^응답완료$|^제출$|^Submit$", "i"):not([disabled]), input[type="submit"][value*="제출"]:not([disabled]), input[type="submit"][value*="완료"]:not([disabled])',
      )
      .first();
    const submitVisible = await submitBtn.isVisible({ timeout: 3000 }).catch(() => false);
    let submitClicked = false;
    if (submitVisible) {
      await submitBtn.scrollIntoViewIfNeeded().catch(() => {});
      await submitBtn.click({ force: true }).catch(() => {});
      submitClicked = true;
      console.log('[seminar_quiz] "제출하기" 버튼 클릭 완료');
    } else {
      console.warn('[seminar_quiz] "제출하기" 버튼을 찾지 못했습니다.');
    }

    // 제출하기 클릭 후 모달/다이얼로그 및 페이지 이동 대기
    try {
      const modalOrOutro = await Promise.race([
        page.waitForSelector('[data-headlessui-state="open"]', { timeout: 10000 }).then(() => 'modal' as const),
        page
          .waitForSelector('button:text-matches("^확인$", "i")', { timeout: 10000 })
          .then(() => 'confirm_btn' as const),
        page.waitForURL('**/outro', { timeout: 10000 }).then(() => 'outro' as const),
      ]).catch(() => null);

      console.log(`[seminar_quiz] 제출 후 상태 감지: ${modalOrOutro ?? 'timeout/none'}`);

      if (modalOrOutro === 'modal' || modalOrOutro === 'confirm_btn') {
        let confirmBtn = page.getByRole('button', { name: '확인' }).first();
        let isConfirmVisible = await confirmBtn.isVisible().catch(() => false);

        if (!isConfirmVisible) {
          confirmBtn = page
            .locator('button, div, span, a')
            .filter({ hasText: /^확인$/ })
            .first();
          isConfirmVisible = await confirmBtn.isVisible().catch(() => false);
        }

        if (isConfirmVisible) {
          await confirmBtn.click({ force: true });
          console.log('[seminar_quiz] 설문제출 모달 "확인" 클릭 완료');
        } else {
          console.warn('[seminar_quiz] 모달 감지되었으나 "확인" 버튼 탐지 실패');
        }
      }
    } catch (e) {
      console.warn('[seminar_quiz] 제출 후 모달/다이얼로그 처리 중 예외 발생:', e);
    }

    // /outro 페이지로 이동 대기 (최대 10초)
    const baseDir = path.join(process.cwd(), 'screenshot');
    const submitShotPath = path.join(baseDir, `quiz_submit_${seminarName ?? 'unknown'}_${Date.now()}.png`);
    try {
      await fs.mkdir(baseDir, { recursive: true });
      const navigatedToOutro = await page
        .waitForURL('**/outro', { timeout: 10000 })
        .then(() => true)
        .catch(() => false);

      if (navigatedToOutro) {
        console.log('[seminar_quiz] /outro 페이지 이동 확인 완료');
      } else {
        console.warn('[seminar_quiz] /outro 이동 미확인, 현재 페이지 스크린샷 전송');
      }

      await page.waitForTimeout(2000);
      await page.screenshot({ path: submitShotPath, fullPage: true }).catch(() => {});
      const submitStatus = navigatedToOutro ? '✅ 설문 제출 완료' : '⚠️ 설문 제출 결과 불확실';
      const seminarPageUrl = seminarId ? `https://m.doctorville.co.kr/cme/seminar/${seminarId}` : initialUrl;
      // 퀴즈 없이 설문만인 세미나는 설문 정답(보기)을 등록할 수 있도록 문항/보기와 명령 사용법을 함께 안내한다
      let surveyGuide = '';
      if (isQuizAbsentGeneralSurvey) {
        try {
          const { buildSurveyAnswerGuide } = await import('../services/survey_answer_registry');
          surveyGuide = buildSurveyAnswerGuide(seminarId, storedSurveyQuestions);
        } catch (_guideErr) {
          surveyGuide = '';
        }
      }
      await sendTelegram(
        `📋 ${submitStatus}\n${resultMessage}\n\n🔗 세미나 URL: ${seminarPageUrl}${surveyGuide}`,
        submitShotPath,
      ).catch(() => {});
    } catch (_ssErr) {
      /* ignore */
    } finally {
      await fs.unlink(submitShotPath).catch(() => {});
    }
    // ── 자동 클릭·제출 끝 ─────────────────────────────────────────────

    // 미등록 [퀴즈] 문제가 있으면 관리자에게 상세 전송 및 AI 추천 정답 전송
    if (_hasUnknown) {
      await handleUnknownQuestions(accumulatedQuestions, accumulatedResults, seminarId, isAdvancedSurvey);
    }

    return {
      success: true,
      hasQuizResult: channelResults.length > 0,
      // 퀴즈 없이 진행한 경우 실제 제출 클릭 여부까지 반영한다
      message: isQuizAbsentGeneralSurvey && !submitClicked ? '퀴즈 없음' : resultMessage,
      isSuspectedAdvancedSurvey: false,
      surveyQuestionCnt: accumulatedQuestions.length,
    };
  } catch (e) {
    console.error('[seminar_quiz] 오류', e && typeof e === 'object' && 'stack' in e ? (e as Error).stack : e);
    const message = e instanceof Error ? e.message : String(e);
    const errShotPath = `screenshot/quiz_error_${Date.now()}.png`;
    await page.screenshot({ path: errShotPath, fullPage: true }).catch(() => {});
    await sendTelegram(`❗ 세미나 퀴즈 처리 오류: ${message}`, errShotPath).catch(() => {});
    return { success: false, hasQuizResult: false, message: `세미나 퀴즈 처리 오류: ${message}`, surveyQuestionCnt: 0 };
  }
}

export { processSeminarQuiz, loadCheatsheet, CHEATSHEET_PATH };
