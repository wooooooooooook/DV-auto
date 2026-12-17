import { Telegraf } from 'telegraf';
import * as logger from '../../logger';
import { replyWithSplit } from '../../../modules/utils';
import { isAuthorizedAdmin } from '../auth';
import {
  buildSunsetBlockedMessage,
  isDoctorvilleAdminCommand,
  isDoctorvilleServiceStopped,
  parseBotCommand,
} from '../../../core/sunset';
import {
  buildKeymediSunsetBlockedMessage,
  isKeymediAdminCommand,
  isKeymediServiceStopped,
} from '../../../core/keymedi_sunset';
import {
  buildImmediatelyStoppedMessage,
  isImmediatelyStoppedAdminCommand,
  isPlatformStopped,
} from '../../../core/immediate_stop';
import { createSeminarDetailHandler } from '../seminar_detail_handler';
import { createSeminarDeleteHandler } from '../seminar_delete_handler';
import { createSeminarPointHandler } from '../seminar_point_handler';
import { setupExecutionCommands } from './execution';
import { setupQuizCommands } from './quiz';
import { setupPointsCommands } from './points';
import { setupSystemCommands } from './system';

export function setupAdminBotMiddleware(adminBot: Telegraf): void {
  adminBot.catch((err, ctx) => {
    logger.error(`Admin Bot Error for ${ctx.updateType}`, err);
    replyWithSplit(ctx, '오류가 발생했습니다. 로그를 확인해주세요.').catch(() => {});
  });

  // 관리자 권한 검증 미들웨어
  adminBot.use(async (ctx, next) => {
    if (!isAuthorizedAdmin(ctx)) {
      const fromInfo = ctx.from ? `${ctx.from.id} (@${ctx.from.username || 'unknown'})` : 'unknown';
      const chatInfo = ctx.chat ? `${ctx.chat.id} (${ctx.chat.type})` : 'unknown';
      logger.warn(`Unauthorized access attempt to adminBot from: ${fromInfo} in chat: ${chatInfo}`);
      await replyWithSplit(ctx, '⛔ 접근 권한이 없습니다.').catch(() => {});
      return;
    }

    // 닥터빌 서비스 중단(2026-12-23 KST) 이후에는 닥터빌 관련 명령만 안내로 대체하고,
    // 비-닥터빌 명령(인터엠디/키메디, /status, /log 등)은 그대로 처리한다.
    // 키메디 자동화 중단(2027-01-05 KST) 이후에도 같은 방식으로 키메디 명령만 안내로 대체한다.
    // HMP·메디게이트·닥플 자동화는 2026-12-17부터 즉시 중단되어 전용 명령만 안내로 대체한다.
    const text = ctx.message && 'text' in ctx.message ? ctx.message.text : undefined;
    const command = parseBotCommand(text);

    if (command && isDoctorvilleServiceStopped() && isDoctorvilleAdminCommand(command)) {
      logger.warn(`[sunset] 중단된 닥터빌 명령 차단: /${command} (from: ${ctx.from?.username || ctx.from?.id})`);
      await replyWithSplit(ctx, buildSunsetBlockedMessage(command)).catch(() => {});
      return;
    }

    if (command && isKeymediServiceStopped() && isKeymediAdminCommand(command)) {
      logger.warn(`[sunset] 중단된 키메디 명령 차단: /${command} (from: ${ctx.from?.username || ctx.from?.id})`);
      await replyWithSplit(ctx, buildKeymediSunsetBlockedMessage(command)).catch(() => {});
      return;
    }

    // HMP·메디게이트·닥플 자동화는 2026-12-17부터 즉시 중단되어, 해당 전용 명령만 안내로 대체한다.
    // (/run_etc_daily_quests_now, 인터엠디 명령, /status, /log 등 나머지 명령은 그대로 처리)
    if (command && isPlatformStopped('hmp') && isImmediatelyStoppedAdminCommand(command)) {
      logger.warn(`[immediate-stop] 중단된 명령 차단: /${command} (from: ${ctx.from?.username || ctx.from?.id})`);
      await replyWithSplit(ctx, buildImmediatelyStoppedMessage(command)).catch(() => {});
      return;
    }

    return next();
  });

  adminBot.start((ctx) => replyWithSplit(ctx, 'Welcome, Admin!'));
}

export function setupAdminBotCommands(adminBot: Telegraf): void {
  setupExecutionCommands(adminBot);
  setupQuizCommands(adminBot);
  setupPointsCommands(adminBot);

  // 세미나 상세 정보 조회 및 수동 DB 삭제/포인트 갱신
  adminBot.command('seminar_detail', createSeminarDetailHandler({ alwaysRefresh: true, showRawMessages: true }));
  adminBot.command(['delete_seminar', 'seminar_delete'], createSeminarDeleteHandler());
  adminBot.command(['set_seminar_point', 'seminar_point_set'], createSeminarPointHandler());

  setupSystemCommands(adminBot);
}

export function setupAdminBot(adminBot: Telegraf): void {
  setupAdminBotMiddleware(adminBot);
  setupAdminBotCommands(adminBot);
}
