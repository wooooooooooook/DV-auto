import { Telegraf } from 'telegraf';
import { spawn } from 'child_process';
import fs from 'fs/promises';
import * as logger from '../../logger';
import * as scheduler from '../../../core/scheduler';
import { inspect } from '../../../modules/inspect';
import { replyWithSplit } from '../../../modules/utils';
import { getChannelMessagesByDate, getSeoulDateString } from '../../channel_message_repository';
import { isDockerEnv } from '../../../core/runtime_env';
import { isPortainerConfigured, triggerPortainerStackRedeploy } from '../../portainer_client';
import { runShellCommand, runShellCommandWithAllowedExitCodes } from '../quiz_cheatsheet';
import { requestHermesAiSurveyAnswer, HERMES_API_BASE_URL, HERMES_DEFAULT_MODEL } from '../../../tasks/seminar_quiz';
import { enqueueLlmJob } from '../../../services/llm_queue';
import { buildServiceStatusMessage } from '../../../core/service_status';

export function setupSystemCommands(adminBot: Telegraf): void {
  // 헬스체크: 닥터빌 중단 여부와 무관하게 항상 동작해야 한다.
  adminBot.command('status', async (ctx) => {
    try {
      await replyWithSplit(ctx, buildServiceStatusMessage());
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      logger.error('status command failed', e);
      await replyWithSplit(ctx, `상태 조회 실패: ${message}`);
    }
  });

  adminBot.command('schedules', (ctx) => {
    const tasks = scheduler.getScheduledTasks();
    if (tasks.length === 0) {
      return replyWithSplit(ctx, 'No scheduled tasks.');
    }

    let message = 'Scheduled Tasks:\n\n';
    tasks.forEach((task) => {
      message += `Name: ${task.name}\n`;
      message += `Schedule: ${task.schedule}\n`;
      message += `Timezone: ${task.timezone}\n\n`;
    });

    replyWithSplit(ctx, message);
  });

  adminBot.command('log', async (ctx) => {
    const messageText = ctx.message?.text || '';
    const args = messageText.split(' ').slice(1);

    let lineCount = 20;
    if (args.length > 0) {
      const parsedCount = parseInt(args[0], 10);
      if (!isNaN(parsedCount) && parsedCount > 0) {
        lineCount = parsedCount;
      }
    }

    logger.info(`User requested to fetch recent ${lineCount} logs`, { from: ctx.from?.username });

    // 도커 컨테이너에는 systemd/journalctl 이 없어 인메모리 로그 버퍼로 대체합니다
    if (isDockerEnv()) {
      try {
        const lines = logger.getRecentLogs(lineCount);
        let message = `로그 결과 (${lines.length}줄, 인메모리 버퍼)`;
        if (lines.length > 0) {
          message += `\n\nstdout:\n${lines.join('\n')}`;
        } else {
          message += '\n\n출력된 로그가 없습니다.';
        }
        await replyWithSplit(ctx, message);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        logger.error('log fetch failed', e);
        await replyWithSplit(ctx, `로그 가져오기 실패: ${message}`);
      }
      return;
    }

    try {
      await replyWithSplit(ctx, `최근 ${lineCount}개 로그를 불러옵니다... (최대 5초)`);

      const cmd = `journalctl --no-pager -u doctorville-auto.service -n ${lineCount}`;
      const { stdout, stderr, exitCode } = await runShellCommandWithAllowedExitCodes(`timeout 5s ${cmd}`, [124, 143]);

      let message = `로그 결과 (${lineCount}줄)`;
      if (exitCode) {
        message += ' (시간 제한으로 일부 로그만 표시됩니다)';
      }

      if (stdout.trim()) {
        const cleanedStdout = stdout
          .split('\n')
          .map((line) => line.replace(/([A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2})\s+[^:]+:\s*/, '$1 '))
          .join('\n')
          .trim();

        message += `\n\nstdout:\n${cleanedStdout}`;
      }
      if (stderr.trim()) {
        message += `\n\nstderr:\n${stderr.trim()}`;
      }
      if (!stdout.trim() && !stderr.trim()) {
        message += '\n\n출력된 로그가 없습니다.';
      }
      await replyWithSplit(ctx, message);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      logger.error('log fetch failed', e);
      await replyWithSplit(ctx, `로그 가져오기 실패: ${message}`);
    }
  });

  adminBot.command('update_app', async (ctx) => {
    logger.info('User requested to run update_app', { from: ctx.from?.username });

    // 도커 컨테이너에서는 systemd/git 소스 트리가 없어 자체 재빌드가 불가능합니다.
    // Portainer 가 설정되면 Portainer API 로 스택을 재배포하고, 아니면 호스트에서의 재빌드를 안내합니다.
    if (isDockerEnv()) {
      if (isPortainerConfigured()) {
        await replyWithSplit(
          ctx,
          '🔄 Portainer로 스택 업데이트(latest 이미지 pull + 재배포)를 요청합니다...\n' +
            '재배포 중에는 컨테이너가 교체되어 이 채팅의 응답이 중단될 수 있습니다.\n' +
            '(새 컨테이너의 "앱이 온라인 상태입니다" 메시지로 완료를 확인하세요)',
        );
        triggerPortainerStackRedeploy()
          .then(async (message) => {
            await replyWithSplit(ctx, `✅ Portainer 재배포 완료\n${message}`).catch(() => {});
          })
          .catch(async (error) => {
            const message = error instanceof Error ? error.message : String(error);
            logger.error('Portainer update_app failed', error);
            await replyWithSplit(ctx, `❌ Portainer 업데이트 실패: ${message}`).catch(() => {});
          });
        return;
      }

      await replyWithSplit(
        ctx,
        '🐳 도커 컨테이너 환경에서는 /update_app 으로 재빌드할 수 없습니다.\n' +
          'Portainer의 Stack을 통해 업데이트해주세요:\n\n' +
          'Portainer 웹 콘솔 > Stacks > 해당 스택 선택 후 [Update the stack] (Pull latest image and redeploy) 버튼을 눌러 업데이트를 진행해주세요.\n' +
          '(호스트 직접 실행 시: docker compose up -d --build)\n\n' +
          '재시작 시 현재 실행 중인 작업은 중단될 수 있습니다.\n' +
          '(PORTAINER_URL/PORTAINER_API_KEY 설정 시 봇에서 /update_app 으로 즉시 자동 재배포됩니다)',
      );
      return;
    }

    try {
      await replyWithSplit(
        ctx,
        '🔄 앱 업데이트 및 빌드를 시작합니다...\n' +
          '1. Git Pull & 의존성 설치\n' +
          '2. TypeScript 빌드\n' +
          '3. 서비스 파일 갱신',
      );

      // 1. 빌드 및 설정 동기 실행 (재시작 제외)
      const buildCommand =
        'git pull && pnpm install --frozen-lockfile && pnpm run build && cp deploy/doctorville-auto.service /etc/systemd/system/ && systemctl daemon-reload';

      runShellCommand(buildCommand)
        .then(async ({ stdout, stderr }) => {
          let message = '✅ 앱 업데이트 및 빌드 성공!';
          if (stdout.trim()) {
            message += `\n\nstdout:\n${stdout.trim()}`;
          }
          if (stderr.trim()) {
            message += `\n\nstderr:\n${stderr.trim()}`;
          }
          message += '\n\n🚀 서비스를 재시작합니다...';
          await replyWithSplit(ctx, message);

          // 2. 서비스 재시작을 독립(detached) 프로세스로 실행하여 데드락 및 타임아웃 방지
          const restartProcess = spawn('systemctl', ['restart', 'doctorville-auto.service'], {
            detached: true,
            stdio: 'ignore',
          });
          restartProcess.unref();
        })
        .catch(async (error) => {
          const message = error instanceof Error ? error.message : String(error);
          const stdout = (error as Error & { stdout?: string }).stdout ?? '';
          const stderr = (error as Error & { stderr?: string }).stderr ?? '';
          logger.error('update_app failed', error);
          let reply = `❌ 업데이트 실패:\n${message}`;
          if (stdout.trim()) {
            reply += `\n\nstdout:\n${stdout.trim()}`;
          }
          if (stderr.trim()) {
            reply += `\n\nstderr:\n${stderr.trim()}`;
          }
          await replyWithSplit(ctx, reply);
        });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      replyWithSplit(ctx, `Failed to start update_app: ${message}`);
    }
  });

  adminBot.command('inspect', async (ctx) => {
    logger.info('User requested to inspect a page', { from: ctx.from?.username });
    const messageText = ctx.message?.text || '';
    const args = messageText.split(' ').slice(1);

    if (args.length < 2) {
      return replyWithSplit(ctx, 'Usage: /inspect <url> <selector> [waitUntil]');
    }

    const url = args[0];
    let selector: string;
    let waitUntil: 'load' | 'domcontentloaded' | 'networkidle' | 'commit' | undefined;

    const lastArg = args[args.length - 1];
    const validWaitUntil = ['load', 'domcontentloaded', 'networkidle', 'commit'];

    if (args.length > 2 && validWaitUntil.includes(lastArg)) {
      waitUntil = lastArg as 'load' | 'domcontentloaded' | 'networkidle' | 'commit';
      selector = args.slice(1, args.length - 1).join(' ');
    } else {
      selector = args.slice(1).join(' ');
    }

    if ((selector.startsWith('"') && selector.endsWith('"')) || (selector.startsWith("'") && selector.endsWith("'"))) {
      selector = selector.substring(1, selector.length - 1);
    }

    let screenshotPath: string | null = null;

    try {
      replyWithSplit(ctx, `Inspecting ${url} with selector "${selector}"... (waitUntil: ${waitUntil || 'load'})`);
      const result = await inspect(url, selector, { waitUntil });
      screenshotPath = result.screenshotPath;
      let message = `Found ${result.count} elements matching selector "${selector}".\n\n`;

      if (result.warnings && result.warnings.length > 0) {
        message += 'Warnings:\n';
        result.warnings.forEach((warning) => {
          message += `- ${warning}\n`;
        });
        message += '\n';
      }

      if (result.count > 0) {
        result.elements.forEach((element, i) => {
          message += `Element ${i + 1}:\n`;
          message += `  - Inner Text: ${element.innerText}\n`;
          if (element.id) message += `  - ID: ${element.id}\n`;
          if (element.className) message += `  - Class: ${element.className}\n`;
          if (element.selectorPath) message += `  - Selector Path: ${element.selectorPath}\n`;

          const otherAttributes = Object.entries(element.attributes).filter(([key]) => key !== 'id' && key !== 'class');
          if (otherAttributes.length > 0) {
            message += `  - Other Attributes:\n`;
            otherAttributes.forEach(([key, value]) => {
              message += `    - ${key}: ${value}\n`;
            });
          }
          message += '\n';
        });
      }
      await replyWithSplit(ctx, message);

      if (screenshotPath) {
        await ctx.replyWithPhoto({ source: screenshotPath });
      }
    } catch (e) {
      let errorMessage = `An error occurred while inspecting ${url}.`;
      if (e instanceof Error && e.message.includes('Timeout')) {
        errorMessage = `Navigation timeout: The page at ${url} took too long to load or was unreachable.`;
      } else if (e instanceof Error) {
        errorMessage += `\nDetails: ${e.message}`;
      }
      replyWithSplit(ctx, errorMessage);
    } finally {
      if (screenshotPath) {
        await fs
          .unlink(screenshotPath)
          .catch((err) => logger.error(`Failed to delete screenshot: ${screenshotPath}`, err));
      }
    }
  });

  adminBot.command(['channel_messages', 'list_channel_messages'], async (ctx) => {
    try {
      const parts = ctx.message.text.trim().split(/\s+/);
      const targetDate = parts[1] || getSeoulDateString();
      const messages = getChannelMessagesByDate(targetDate);

      if (messages.length === 0) {
        await replyWithSplit(ctx, `ℹ️ [${targetDate}] 공지방에 전송된 메시지 기록이 없습니다.`);
        return;
      }

      const lines: string[] = [`📢 [${targetDate}] 공지방 전송 메시지 목록 (총 ${messages.length}건):\n`];
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        const timeStr = new Date(m.createdAt).toLocaleTimeString('ko-KR', { timeZone: 'Asia/Seoul', hour12: false });
        const chunkInfo = m.totalChunks > 1 ? ` (${m.chunkIndex + 1}/${m.totalChunks}청크)` : '';
        const preview = (m.text || '').replace(/\n+/g, ' ').slice(0, 50);
        lines.push(
          `${i + 1}. ID: \`${m.messageId}\`${chunkInfo} [${m.mediaType}, ${m.status}] (${timeStr})\n   내용: ${preview || '(내용 없음)'}`,
        );
      }

      await replyWithSplit(ctx, lines.join('\n'));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await replyWithSplit(ctx, `❌ 공지방 메시지 목록 조회 실패: ${message}`);
    }
  });

  adminBot.command(['test_llm', 'llm'], async (ctx) => {
    try {
      const messageText = ctx.message?.text || '';
      // /test_llm 또는 /llm 뒤의 인자 파싱 (여러 줄 줄바꿈 포함 전체)
      const rawPrompt = messageText.replace(/^\/(?:test_llm|llm)(?:@\w+)?\s*/i, '').trim();

      // 메시지 답장(Reply)으로 명령어를 보낸 경우, 답장 대상 메시지의 텍스트를 프롬프트로 활용
      const replyTo = ctx.message && 'reply_to_message' in ctx.message ? ctx.message.reply_to_message : undefined;
      const replyText =
        replyTo && 'text' in replyTo && typeof replyTo.text === 'string'
          ? replyTo.text
          : replyTo && 'caption' in replyTo && typeof replyTo.caption === 'string'
            ? replyTo.caption
            : '';

      let prompt = rawPrompt;
      if (!prompt && replyText) {
        prompt = replyText;
      } else if (prompt && replyText) {
        prompt = `${prompt}\n\n[참조 메시지]\n${replyText}`;
      }

      if (!prompt) {
        prompt = '안녕하세요! 연결 및 응답 테스트입니다. 1줄 이내로 간단하게 자기소개와 현재 상태를 응답해주세요.';
      }

      const rawUrl = process.env.HERMES_URL || `${HERMES_API_BASE_URL}/chat/completions`;
      const url = rawUrl.endsWith('/chat/completions') ? rawUrl : `${rawUrl.replace(/\/+$/, '')}/chat/completions`;
      const model = process.env.HERMES_MODEL || HERMES_DEFAULT_MODEL;
      const hasApiKey = Boolean(process.env.HERMES_API_KEY?.trim());

      logger.info('User requested LLM test', { from: ctx.from?.username, prompt: prompt.slice(0, 50) });

      await replyWithSplit(
        ctx,
        `⏳ [Hermes AI 질의 중...]\n- Endpoint: ${url}\n- Model: ${model}\n- API Key: ${hasApiKey ? '설정됨 (Bearer ***)' : '미설정'}\n- Prompt: ${prompt.length > 100 ? `${prompt.slice(0, 100)}...` : prompt}`,
      );

      const startTime = Date.now();
      // LLM 응답 대기 동안 명령어 핸들러가 멈추지 않도록 백그라운드 큐에서 실행하고,
      // 응답이 도착하면 결과를 나중에 회신한다.
      // 명령어 핸들러가 직접 실패 안내 메시지를 회신하므로 중복 알림을 생략한다
      enqueueLlmJob({
        label: 'Hermes LLM 테스트',
        run: () => requestHermesAiSurveyAnswer(prompt, 'Hermes LLM 테스트', false),
        onResult: async (aiAnswer) => {
          const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(2);

          if (!aiAnswer) {
            await replyWithSplit(
              ctx,
              `❌ [Hermes AI 테스트 실패] (${elapsedSec}s)\n\n서버 응답이 없거나 에러가 발생했습니다.\n- Endpoint: ${url}\n- Model: ${model}\n- API Key: ${hasApiKey ? '설정됨' : '미설정'}\n\nHERMES_URL, HERMES_API_KEY 설정 및 Hermes 서버 상태를 확인해주세요.`,
            );
            return;
          }

          await replyWithSplit(
            ctx,
            `🤖 [Hermes AI 테스트 성공] (${elapsedSec}s)\n- Model: ${model}\n- Endpoint: ${url}\n\n📝 [질의 내용]\n${prompt}\n\n💡 [AI 응답]\n${aiAnswer}`,
          );
        },
        onError: async (err) => {
          const message = err instanceof Error ? err.message : String(err);
          await replyWithSplit(ctx, `❌ [Hermes AI 테스트 에러]: ${message}`);
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error('LLM test command failed', err);
      await replyWithSplit(ctx, `❌ [Hermes AI 테스트 에러]: ${message}`);
    }
  });

  adminBot.command('help', (ctx) => {
    const message = `사용 가능한 명령어:

🔄 루틴 / 실행:
- /run_routine_now: 즉시 daily_routine 작업을 실행합니다.
- /today_links [날짜]: 오늘의 세미나/퀴즈/출석 링크를 가져옵니다. (날짜 지정 가능: 예 /today_links 8/20, /today_links 내일)
- /broadcast_today_links: 즉시 오늘의 링크를 채널에 공지합니다.
- /apply_seminar_now: 즉시 세미나 신청 작업(apply_seminars)을 실행합니다.
- /sync_seminars_now: 즉시 세미나 목록/포인트 동기화 작업(sync_seminars)을 실행합니다.
- /run_quiz_now: 즉시 오늘의 퀴즈 작업(today_quiz)을 실행합니다.
- /run_intermd_quiz_now: 즉시 인터엠디 오늘의 퀴즈 작업(intermd_quiz)을 실행합니다.
- /run_docple_daily_now: 🛑 중단됨 — 닥플 일일 자동화(docple_daily)는 2026-12-17부터 실행되지 않습니다.
- /run_keymedi_attendance_now: 즉시 키메디 출석체크 & 포인트 확인(keymedi_attendance)을 실행합니다. (2027-01-05부터 자동 중단)
- /run_hmp_attendance_now: 🛑 중단됨 — HMP 출석체크(hmp_attendance)는 2026-12-17부터 실행되지 않습니다.
- /run_medigate_apply_now: 🛑 중단됨 — 메디게이트 심포지움 자동 신청은 2026-12-17부터 실행되지 않습니다.
- /run_medigate_watch_now: 🛑 중단됨 — 메디게이트 심포지움 시청은 2026-12-17부터 실행되지 않습니다.
- /run_etc_daily_quests_now: 즉시 기타일일퀘스트(인터엠디/키메디 순차 실행)를 실행합니다. (HMP·메디게이트·닥플은 2026-12-17부터 중단, 키메디 단계는 2027-01-05부터 건너뜀)
- /monitor_lunch_seminar_now: 즉시 점심 세미나 모니터링을 시작합니다.
- /monitor_dinner_seminar_now: 즉시 저녁 세미나 모니터링을 시작합니다.

📚 세미나 & 퀴즈 족보:
- /run_seminar_quiz <seminarId> [advanced]: 특정 세미나의 설문 퀴즈를 수동 실행합니다. (advanced: 심화설문)
- /set_seminar_quiz <seminarId> <정답>: 공지방 세미나 항목의 퀴즈 정답을 수동으로 등록/수정합니다.
- /set_survey_answer <seminarId> [문항:보기 ...]: 퀴즈 없이 설문만인 세미나의 설문 정답(보기)를 등록합니다. (문항이 1개면 보기번호만)
- /survey_questions <seminarId>: 저장된 설문 문항/보기를 확인합니다.
- /add_seminar_answer_batch: 알림 내용을 복사하여 일괄 등록 (마지막 줄에 정답번호 포함)
- /list_seminar_quiz: 등록된 족보 목록
- /delete_seminar_quiz <키워드>: 족보 삭제
- /seminar_detail <세미나번호>: 세미나 상세 정보 실시간 조회 (예: /seminar_detail 5566 또는 /seminar_detail 5566 5567)

💰 포인트 & 교환:
- /check_point: 현재 포인트를 확인합니다.
- /check_seminar_point <세미나번호>: 세미나 번호로 포인트 지급 확인 및 DB 동기화
- /set_seminar_point <세미나번호> [paid|unpaid] [포인트] [내용]: 세미나 포인트 지급 상태 수동 갱신 (기본: 지급완료)
- /check_advanced_seminars: 최근 2주 심화 세미나 포인트 일괄 확인 (방장 계정 기준)
- /point_exchange <URL/guid> [횟수]: 상품 URL 또는 guid로 포인트교환을 실행합니다. (기본값: 1)
- /naverpay_point_exchange [상품별 횟수]: 네이버페이포인트교환 작업을 실행합니다. (4개 상품, 기본값: 2회씩)
- /baemin_point_exchange [횟수]: 배민포인트교환 작업을 실행합니다. (기본값: 1)
- /kakaopay_point_exchange [횟수]: 카카오페이 1만원권 포인트교환 작업을 실행합니다. (기본값: 1)
- /kakaopay5k_point_exchange [횟수]: 카카오페이 5천원권 포인트교환 작업을 실행합니다. (기본값: 1)
- /kakaopay3k_point_exchange [횟수]: 카카오페이 3천원권 포인트교환 작업을 실행합니다. (기본값: 1)

📢 공지방 메시지 관리:
- /channel_messages [날짜]: 공지방 전송 메시지 ID 목록 조회 (기본: 오늘)

⚙️ 시스템 & 관리:
- /status: 봇 상태(업타임·닥터빌/키메디 중단 여부·HMP/메디게이트/닥플 중단 상태·스케줄 수) 확인
- /test_llm [프롬프트]: Hermes LLM 연결 및 질의 테스트 (/llm 으로도 실행 가능)
- /schedules: 스케줄된 작업 목록을 확인합니다.
- /log [수량]: 최근 로그를 가져옵니다. (기본값: 20, 도커에서는 인메모리 로그)
- /update_app: 앱 업데이트를 실행합니다. (시스템드: 빌드+재시작 / 도커: Portainer 재배포 또는 호스트 안내)
- /inspect <url> <selector> [waitUntil]: 지정한 URL에서 셀렉터에 해당하는 요소를 검사하고 스크린샷을 전송합니다.

사용 예: /inspect https://example.com "div.article" networkidle`;
    replyWithSplit(ctx, message);
  });
}
