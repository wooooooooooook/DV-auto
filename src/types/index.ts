import type { BrowserContext, Page } from 'playwright';

export interface TaskLockData {
  owner: number;
  token: string;
  ts: number;
}

export interface TaskContext {
  page?: Page;
  context?: BrowserContext;
  notifyAdminOnSuccess?: boolean;
  maxIterations?: number;
  isAutoResume?: boolean;
  args?: Record<string, string>;
  lockToken?: string;
  isLockLost?: boolean;
}

export interface PlaywrightTaskContext extends TaskContext {
  page: Page;
  context: BrowserContext;
}

export type PlaywrightRunArgs = TaskContext & { page: Page; context?: BrowserContext };

export interface TaskResult {
  success?: boolean;
  message?: string;
  imagePath?: string;
  screenshotPaths?: string[];
  options?: Record<string, unknown>;
  silent?: boolean;
  /** 서비스 중단(HMP·메디게이트·닥플 2026-12-17, 닥터빌 2026-12-23, 키메디 2027-01-05)으로 실행이 차단된 결과인지 여부 */
  sunsetBlocked?: boolean;
}

export interface Task {
  name: string;
  run: (
    ctx: TaskContext,
    options?: Record<string, unknown>,
  ) => Promise<TaskResult | boolean | string | void> | TaskResult | boolean | string | void;
  schedule?: string;
  timezone?: string;
  lockTtlMs?: number;
  type?: string;
  options?: Record<string, unknown>;
}
