import fs from 'fs/promises';
import path from 'path';
import type { TaskContext, TaskResult } from '../types';
import {
  loginDocple,
  getDocpleCash,
  getDocpleAttendanceCalendar,
  checkDocpleAttendance,
  getDocpleEdetailingMedicines,
  extractDocpleQuizUrls,
  getDocpleActiveQuizzes,
  getDocpleQuizDetail,
  getDocpleMedicineDetail,
  formatDocpleQuizTelegramMessage,
  generateDocpleQuizAiPrompt,
  parseDocpleAiAnswerIndices,
  submitDocpleQuiz,
  matchDocpleQuizAnswersWithCheatsheet,
  authDocpleCommunityPassword,
  getDocpleCommunityPosts,
  getDocpleCommunityPostDetail,
  recommendDocpleCommunityPost,
  findAndClickAllDocpleRewardBanners,
  processAllDocpleCastRewards,
  type DocpleAttendanceResult,
  type DocpleBannerClickResult,
  type DocpleCastRewardResult,
} from '../modules/docple_api';
import { sendTelegram, escapeHtml } from '../modules/utils';
import { requestHermesAiSurveyAnswer } from './seminar_quiz';
import * as logger from '../services/logger';
import { buildImmediatelyStoppedMessage, isPlatformStopped } from '../core/immediate_stop';

const SEMINAR_QUIZ_CHEATSHEET_PATH = path.join(process.cwd(), 'data/seminar_quiz_cheatsheet.json');

async function loadCheatsheet(): Promise<Record<string, string>> {
  try {
    const raw = await fs.readFile(SEMINAR_QUIZ_CHEATSHEET_PATH, 'utf8');
    return JSON.parse(raw) as Record<string, string>;
  } catch {
    return {};
  }
}

export interface DocpleDailyWorkflowResult {
  success: boolean;
  message: string;
  startCash: number;
  endCash: number;
  cashDiff: number;
  attendance: DocpleAttendanceResult;
  bannerClicks: DocpleBannerClickResult[];
  bannerClick?: DocpleBannerClickResult;
  quizList: Array<{ id: number | string; name: string; url: string; status?: string }>;
  recommendedPosts: Array<{
    tid: number;
    title: string;
    subCode?: string;
    success: boolean;
    message: string;
  }>;
  castRewards?: DocpleCastRewardResult[];
  errors: string[];
}

export function formatDocpleDailyReport(res: DocpleDailyWorkflowResult): string {
  const now = new Date();
  const kstDateStr = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(now);

  const lines: string[] = [
    '📋 [닥플 플러스 일일 자동화 리포트]',
    `📅 일시: ${kstDateStr}`,
    `💰 캐시: ${res.startCash.toLocaleString()}원 → ${res.endCash.toLocaleString()}원 (${res.cashDiff >= 0 ? `+${res.cashDiff.toLocaleString()}` : `${res.cashDiff.toLocaleString()}`}원)`,
  ];

  // 1. 출석체크
  if (res.attendance.status === 'SUCCESS') {
    lines.push(`✅ 출석체크: 완료 (+${res.attendance.rewardCash ?? 0}원)`);
  } else if (res.attendance.status === 'ALREADY') {
    lines.push('ℹ️ 출석체크: 이미 오늘 출석 완료');
  } else {
    lines.push(`⚠️ 출석체크 실패: ${res.attendance.message}`);
  }

  // 2. 배너 클릭
  if (res.bannerClicks && res.bannerClicks.length > 0) {
    const successClicks = res.bannerClicks.filter((b) => b.status === 'SUCCESS');
    const totalBannerCash = successClicks.reduce((sum, b) => sum + (b.rewardCash || 0), 0);
    const cashStr = totalBannerCash > 0 ? ` (+${totalBannerCash.toLocaleString()}원)` : '';

    lines.push(`\n🎯 배너 클릭 (${res.bannerClicks.length}건, 성공 ${successClicks.length}건${cashStr}):`);
    res.bannerClicks.forEach((b, idx) => {
      const statusIcon = b.status === 'SUCCESS' ? '✅' : b.status === 'ALREADY' ? 'ℹ️' : '⚠️';
      const nameText = b.accountName ? ` [${b.accountName}]` : '';
      const flagText = b.rewardFlagText ? ` (${b.rewardFlagText})` : '';
      lines.push(`  ${idx + 1}. ${statusIcon}${nameText}${flagText} ${b.message}`);
    });
  } else if (res.bannerClick) {
    if (res.bannerClick.status === 'SUCCESS') {
      const nameText = res.bannerClick.accountName ? ` [${res.bannerClick.accountName}]` : '';
      lines.push(`🎯 배너 클릭: 완료 (+${res.bannerClick.rewardCash}원)${nameText}`);
    } else if (res.bannerClick.status === 'ALREADY') {
      lines.push('ℹ️ 배너 클릭: 이미 오늘 클릭 완료');
    } else if (res.bannerClick.status === 'SKIPPED') {
      lines.push('ℹ️ 배너 클릭: 참여 가능한 리워드 배너 없음');
    } else {
      lines.push(`⚠️ 배너 클릭 실패: ${res.bannerClick.message}`);
    }
  }

  // 3. 퀴즈 URL
  lines.push(`\n💊 e-디테일링 Quiz (${res.quizList.length}건):`);
  if (res.quizList.length > 0) {
    res.quizList.forEach((q, idx) => {
      const statusText = q.status ? ` (${q.status})` : '';
      lines.push(`  ${idx + 1}. [${q.name}]${statusText}\n     URL: ${q.url}`);
    });
  } else {
    lines.push('  • 진행 중인 퀴즈 대상 의약품이 없습니다.');
  }

  // 4. 커뮤니티 추천
  lines.push(`\n👍 커뮤니티 추천 (${res.recommendedPosts.length}건):`);
  if (res.recommendedPosts.length > 0) {
    res.recommendedPosts.forEach((p, idx) => {
      const statusIcon = p.success ? '✅' : '❌';
      lines.push(`  ${idx + 1}. ${statusIcon} [${p.tid}] ${p.title} (${p.message})`);
    });
  } else {
    lines.push('  • 추천 가능한 최신 일반 게시글이 없습니다.');
  }

  // 5. 닥플캐스트 VOD 리워드
  if (res.castRewards && res.castRewards.length > 0) {
    const successCasts = res.castRewards.filter((c) => c.status === 'SUCCESS');
    const totalCastCash = successCasts.reduce((sum, c) => sum + (c.rewardCash || 0), 0);
    const cashStr = totalCastCash > 0 ? ` (+${totalCastCash.toLocaleString()}원)` : '';

    lines.push(`\n🎬 닥플캐스트 VOD (${res.castRewards.length}건, 성공 ${successCasts.length}건${cashStr}):`);
    res.castRewards.forEach((c, idx) => {
      const statusIcon =
        c.status === 'SUCCESS' ? '✅' : c.status === 'ALREADY' ? 'ℹ️' : c.status === 'EXHAUSTED' ? '⏹️' : '⚠️';
      const typeStr = c.rewardType ? ` [${c.rewardType}]` : '';
      lines.push(`  ${idx + 1}. ${statusIcon} [${c.seminarId}] ${c.title}${typeStr} (${c.message})`);
    });
  } else if (res.castRewards && res.castRewards.length === 0) {
    lines.push('\n🎬 닥플캐스트 VOD: 참여 가능한 리워드 세미나 없음');
  }

  // 6. 오류 내역
  if (res.errors.length > 0) {
    lines.push(`\n⚠️ 기타 오류/경고 (${res.errors.length}건):`);
    res.errors.forEach((err) => lines.push(`  • ${err}`));
  }

  return lines.join('\n');
}

export async function executeDocpleDaily(
  customUser?: string,
  customPass?: string,
  customCommPass?: string,
): Promise<DocpleDailyWorkflowResult> {
  const username = customUser || process.env.DOCPLE_USER || '';
  const password = customPass || process.env.DOCPLE_PASS || '';
  const commPass = customCommPass || process.env.DOCPLE_COMM_PASS || password;

  const errors: string[] = [];

  if (!username || !password) {
    throw new Error('닥플 로그인 자격 증명이 설정되지 않았습니다 (DOCPLE_USER, DOCPLE_PASS).');
  }

  logger.info('Docple daily: Step 1. Logging in...');
  const loginRes = await loginDocple(username, password);
  if (!loginRes.success || !loginRes.data?.accessToken) {
    throw new Error(`닥플 로그인 실패: ${loginRes.message}`);
  }

  const accessToken = loginRes.data.accessToken;

  // 시작 캐시 확인
  logger.info('Docple daily: Step 2. Checking initial cash balance...');
  const initialCashInfo = await getDocpleCash(accessToken);
  const startCash = initialCashInfo?.totalCash ?? 0;

  // 출석체크 상태 확인 및 실행
  logger.info('Docple daily: Step 3. Checking attendance...');
  const cal = await getDocpleAttendanceCalendar(accessToken);
  let attendanceRes: DocpleAttendanceResult;
  if (cal.attendedToday) {
    attendanceRes = {
      status: 'ALREADY',
      message: '이미 오늘 출석 완료',
    };
  } else {
    attendanceRes = await checkDocpleAttendance(accessToken);
  }

  // e-디테일링 퀴즈 처리 (족보 확인 -> 자동 제출 또는 텔레그램 알림)
  logger.info('Docple daily: Step 4. Processing e-detailing quizzes with cheatsheet...');
  const quizList: Array<{ id: number | string; name: string; url: string; status?: string }> = [];
  try {
    const cheatsheet = await loadCheatsheet();
    const activeQuizzes = await getDocpleActiveQuizzes(accessToken);

    if (activeQuizzes.length > 0) {
      for (const q of activeQuizzes) {
        const medId = q.medicineId || 0;
        const [quizDetail, medDetail] = await Promise.all([
          getDocpleQuizDetail(accessToken, q.quizId),
          medId ? getDocpleMedicineDetail(accessToken, medId) : Promise.resolve(null),
        ]);

        const medName = medDetail?.medicineName || q.quizName;
        const quizUrl = `https://docple-plus.com/e-detailing/${medId || ''}`;

        if (!quizDetail) {
          quizList.push({ id: medId || q.quizId, name: medName, url: quizUrl });
          continue;
        }

        // 1. 이미 퀴즈를 통과한 경우
        if (quizDetail.hasPassedBefore) {
          quizList.push({ id: medId || q.quizId, name: medName, url: quizUrl, status: '이미 참여 완료' });
          continue;
        }

        // 2. 족보 매칭 시도
        const matchResult = matchDocpleQuizAnswersWithCheatsheet(quizDetail, cheatsheet);
        if (matchResult.isFullyMatched && quizDetail.canAttempt !== false) {
          logger.info(`Docple daily: Submitting quiz ${q.quizId} using cheatsheet...`);
          const submitRes = await submitDocpleQuiz(
            accessToken,
            q.quizId,
            matchResult.answers.map((a) => ({
              questionId: a.questionId,
              selectedOptionId: a.selectedOptionId,
            })),
          );

          if (submitRes.isPassed) {
            const rewardMsg = submitRes.grantedCash ? ` (+${submitRes.grantedCash} 캐시)` : '';
            quizList.push({
              id: medId || q.quizId,
              name: medName,
              url: quizUrl,
              status: `족보 자동 제출 완료${rewardMsg}`,
            });

            await sendTelegram(
              `✅ [닥플 퀴즈 정답 자동 제출 완료]\n\n• 의약품: ${medName}\n• 결과: 정답${rewardMsg}\n• 제출 정답:\n${matchResult.answers.map((a, i) => `  Q${i + 1}: ${a.optionText}`).join('\n')}`,
            ).catch((sendErr) => {
              logger.warn('Failed to send quiz success message', sendErr);
            });
            continue;
          }
        }

        // 3. 족보가 없거나 미매칭인 경우: Hermes AI로 답변 추론 후 1회 제출 시도
        let aiAnswerContent: string | null = null;
        const aiPrompt = generateDocpleQuizAiPrompt({
          quiz: quizDetail,
          medicine: medDetail,
        });

        if (aiPrompt && quizDetail.canAttempt !== false) {
          try {
            logger.info(`Docple daily: Requesting AI answer for quiz ${q.quizId}...`);
            // AI 실패 시 아래 4단계에서 문제/보기 안내 메시지를 이미 발송하므로 중복 알림을 생략한다
            aiAnswerContent = await requestHermesAiSurveyAnswer(aiPrompt, '닥플 퀴즈 AI 추천 정답', false);
            if (aiAnswerContent) {
              const parsedIndices = parseDocpleAiAnswerIndices(aiAnswerContent, quizDetail.questions.length);
              if (parsedIndices) {
                // 각 문항의 1-based index에 해당하는 optionId 매핑
                const aiAnswers: Array<{ questionId: number; selectedOptionId: number; optionText: string }> = [];
                let canSubmit = true;

                for (let idx = 0; idx < quizDetail.questions.length; idx++) {
                  const question = quizDetail.questions[idx];
                  const optIdx = parsedIndices[idx] - 1; // 0-based
                  const option = question.options[optIdx];
                  if (!option) {
                    canSubmit = false;
                    break;
                  }
                  aiAnswers.push({
                    questionId: question.questionId,
                    selectedOptionId: option.optionId,
                    optionText: option.optionText,
                  });
                }

                if (canSubmit && aiAnswers.length === quizDetail.questions.length) {
                  logger.info(
                    `Docple daily: Attempting 1-time submission for quiz ${q.quizId} using AI answers (${parsedIndices.join(', ')})...`,
                  );
                  const submitRes = await submitDocpleQuiz(
                    accessToken,
                    q.quizId,
                    aiAnswers.map((a) => ({
                      questionId: a.questionId,
                      selectedOptionId: a.selectedOptionId,
                    })),
                  );

                  if (submitRes.isPassed) {
                    const rewardMsg = submitRes.grantedCash ? ` (+${submitRes.grantedCash} 캐시)` : '';
                    quizList.push({
                      id: medId || q.quizId,
                      name: medName,
                      url: quizUrl,
                      status: `AI 자동 제출 완료${rewardMsg}`,
                    });

                    await sendTelegram(
                      `✅ [닥플 퀴즈 AI 정답 자동 제출 성공]\n\n• 의약품: ${medName}\n• 결과: 정답${rewardMsg}\n• 제출 정답:\n${aiAnswers.map((a, i) => `  Q${i + 1}: ${a.optionText}`).join('\n')}`,
                    ).catch((sendErr) => {
                      logger.warn('Failed to send quiz AI success message', sendErr);
                    });
                    continue;
                  } else {
                    logger.warn(`Docple daily: AI submission failed for quiz ${q.quizId}: ${submitRes.message}`);
                  }
                }
              }
            }
          } catch (aiErr) {
            logger.warn('Failed during Docple quiz AI answer inference/submission', aiErr);
          }
        }

        // 4. 족보가 없고 AI 제출도 실패한 경우: 관리자 봇으로 문제/보기/상세정보 안내 메시지 및 AI 추천 답변 발송
        const quizMsg = formatDocpleQuizTelegramMessage({
          quiz: quizDetail,
          medicine: medDetail,
          medicineId: medId,
        });

        await sendTelegram(quizMsg).catch((sendErr) => {
          logger.warn('Failed to send Docple quiz message to admin bot', sendErr);
        });

        if (aiAnswerContent && aiAnswerContent.trim()) {
          const aiTelegramText = `🤖 <b>[닥플 퀴즈 AI 추천 정답]</b>\n\n<pre><code class="language-text">${escapeHtml(aiAnswerContent.trim())}</code></pre>`;
          await sendTelegram(aiTelegramText, null, { parse_mode: 'HTML' }).catch((sendErr) => {
            logger.warn('Failed to send Docple quiz AI message to admin bot', sendErr);
          });
        }

        quizList.push({
          id: medId || q.quizId,
          name: medName,
          url: quizUrl,
          status: '정답 족보 필요 (텔레그램 답장 대기)',
        });
      }
    } else {
      const medicines = await getDocpleEdetailingMedicines(accessToken, { size: 50 });
      const extracted = extractDocpleQuizUrls(medicines);
      quizList.push(...extracted);
    }
  } catch (err) {
    const msg = `퀴즈 처리 오류: ${err instanceof Error ? err.message : String(err)}`;
    logger.error('Docple daily quiz error', err);
    errors.push(msg);
  }

  // 커뮤니티 인증 및 최신 일반글 5건 추천
  logger.info('Docple daily: Step 5. Community auth, recommending posts...');
  const recommendedPosts: Array<{
    tid: number;
    title: string;
    subCode?: string;
    success: boolean;
    message: string;
  }> = [];
  const bannerClicks: DocpleBannerClickResult[] = [];

  if (!commPass) {
    errors.push('커뮤니티 비밀번호가 설정되지 않아 커뮤니티 추천을 건너뜁니다.');
  } else {
    try {
      const commAuthRes = await authDocpleCommunityPassword(accessToken, commPass);
      if (!commAuthRes.success) {
        errors.push(`커뮤니티 비밀번호 인증 실패: ${commAuthRes.message}`);
      } else {
        const commToken = commAuthRes.communityToken;
        const posts = await getDocpleCommunityPosts(accessToken, {
          grpCode: 'NI',
          subCode: '',
          page: 1,
          size: 30,
          communityToken: commToken,
        });

        // 공지, 이벤트, SOS, 삭제글, 이미 추천한 글 제외하고 최신순 정렬
        const eligiblePosts = posts.filter(
          (p) => !p.isNotice && !p.isEvent && !p.isSOS && !p.isDeleted && !p.isRecommended,
        );

        const targetPosts = eligiblePosts.slice(0, 5);

        for (const post of targetPosts) {
          // 추천 게시글마다 상세 조회
          try {
            logger.info(`Docple daily: Viewing post ${post.bid || post.tid} for detail...`);
            await getDocpleCommunityPostDetail(accessToken, {
              bid: post.bid || post.tid,
              grpCode: post.grpCode || 'NI',
              subCode: post.subCode || '',
              communityToken: commToken,
            });
          } catch (viewErr) {
            logger.error(`Docple post detail error for ${post.bid || post.tid}`, viewErr);
          }

          const recRes = await recommendDocpleCommunityPost(accessToken, {
            bid: post.bid || post.tid,
            no: post.no,
            grpCode: post.grpCode || 'NI',
            subCode: post.subCode || '',
            communityToken: commToken,
          });

          recommendedPosts.push({
            tid: post.bid || post.tid,
            title: post.title,
            subCode: post.subCode,
            success: recRes.success,
            message: recRes.message,
          });
        }
      }
    } catch (err) {
      const msg = `커뮤니티 추천 프로세스 오류: ${err instanceof Error ? err.message : String(err)}`;
      logger.error('Docple daily community error', err);
      errors.push(msg);
    }
  }

  // 리워드 배너 당일 한도까지 전체 클릭 및 적립 (커뮤니티 추천 여부와 무관하게 한도까지 전부 클릭)
  try {
    logger.info('Docple daily: Step 5-2. Finding and clicking all reward banners until limit reached...');
    const clicks = await findAndClickAllDocpleRewardBanners(accessToken);
    bannerClicks.push(...clicks);
  } catch (bannerErr) {
    logger.error('Docple banner click error', bannerErr);
    bannerClicks.push({
      status: 'FAILED',
      rewardCash: 0,
      message: `배너 클릭 처리 오류: ${bannerErr instanceof Error ? bannerErr.message : String(bannerErr)}`,
    });
  }

  // 5-3. 닥플캐스트 (세미나/VOD) 리워드 탐색 및 수령
  const castRewards: DocpleCastRewardResult[] = [];
  try {
    logger.info('Docple daily: Step 5-3. Processing Docple Cast (세미나/VOD) rewards...');
    const castResults = await processAllDocpleCastRewards(accessToken);
    castRewards.push(...castResults);
  } catch (castErr) {
    logger.error('Docple cast reward error', castErr);
    errors.push(`닥플캐스트 리워드 처리 오류: ${castErr instanceof Error ? castErr.message : String(castErr)}`);
  }

  // 종료 캐시 확인
  logger.info('Docple daily: Step 6. Checking final cash balance...');
  const finalCashInfo = await getDocpleCash(accessToken);
  const endCash = finalCashInfo?.totalCash ?? startCash;
  const cashDiff = endCash - startCash;

  const result: DocpleDailyWorkflowResult = {
    success: true,
    message: '닥플 일일 자동화 완료',
    startCash,
    endCash,
    cashDiff,
    attendance: attendanceRes,
    bannerClicks,
    bannerClick: bannerClicks[0],
    quizList,
    recommendedPosts,
    castRewards,
    errors,
  };

  return result;
}

export async function run(ctx?: TaskContext): Promise<TaskResult> {
  // 닥플 자동화는 2026-12-17부터 즉시 중단 상태이다.
  // runner(스케줄/수동 실행)뿐 아니라 기타일일퀘스트처럼 이 모듈을 직접 호출하는 경로도 함께 막는다.
  if (isPlatformStopped('docple')) {
    logger.warn('[immediate-stop] 닥플 자동화가 중단되어 docple_daily 실행을 건너뜁니다.');
    return {
      success: false,
      sunsetBlocked: true,
      silent: true,
      message: buildImmediatelyStoppedMessage('docple_daily'),
    };
  }

  try {
    const customUser = ctx?.args?.user;
    const customPass = ctx?.args?.password;
    const customCommPass = ctx?.args?.communityPassword;

    const result = await executeDocpleDaily(customUser, customPass, customCommPass);
    const reportText = formatDocpleDailyReport(result);

    return {
      success: result.success && result.attendance.status !== 'FAILED',
      message: reportText,
      options: {
        result,
        endCash: result.endCash,
        startCash: result.startCash,
        cashDiff: result.cashDiff,
      },
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    logger.error('docple_daily task error:', err);
    return {
      success: false,
      message: `❌ [닥플 일일 자동화 실패]\n사유: ${errorMsg}`,
    };
  }
}
