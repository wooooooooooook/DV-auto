import { describe, it, vi, beforeEach, afterEach, expect } from 'vitest';
import { isEligibleApplyTarget, syncSeminarsTask } from '../src/tasks/apply_seminar';
import * as seminarApiModule from '../src/modules/seminar_api';
import type { FutureSeminarApiItem } from '../src/modules/seminar_api';
import * as seminarPointSyncModule from '../src/services/seminar_point_sync';
import * as seminarRepo from '../src/services/seminar_repository';
import * as seminarSyncService from '../src/services/seminar_sync_service';
import * as storage from '../src/services/storage';

describe('syncSeminarsTask auto-apply integration', () => {
  beforeEach(() => {
    storage.clear();
    seminarRepo.setAllSeminars([]);
    vi.spyOn(seminarPointSyncModule, 'refreshSeminarPointStatus').mockResolvedValue({
      pointChanges: [],
      updatedSeminars: [],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('신청 대상(PROCESS_APPLY) 세미나가 있는 경우 syncSeminarsTask가 자동으로 세미나 신청을 실행한다', async () => {
    // 1. mock 세미나 데이터 준비 (processState: PROCESS_APPLY)
    const mockItem: FutureSeminarApiItem = {
      seminarId: '9999',
      seminarNm: '신청 가능 테스트 세미나',
      startDt: '2026-09-10 19:00:00',
      endDt: '2026-09-10 20:00:00',
      applyCnt: 10,
      maxPeopleCnt: 100,
      processState: seminarApiModule.ProcessState.PROCESS_APPLY, // 2: 신청 가능
      cancelProcessState: 0,
      useDepthSurvey: 'N',
    };

    vi.spyOn(seminarApiModule, 'fetchMainFutureSeminars').mockResolvedValue({
      success: true,
      items: [mockItem],
      rawResponse: {},
    });

    const applySpy = vi.spyOn(seminarApiModule, 'applySeminarWithTerms').mockResolvedValue({
      success: true,
      processState: seminarApiModule.ProcessState.PROCESS_CANCEL, // 3: 신청 완료
    });

    // 2. syncSeminarsTask 실행
    const result = await syncSeminarsTask.run({}, { notifyNewSeminarsToTelegram: false });

    // 3. 검증: applySeminarWithTerms가 세미나 ID 9999로 호출되었는지 확인
    expect(applySpy).toHaveBeenCalledWith('9999');
    expect(result).toBeDefined();
    expect(result && typeof result === 'object' && result.success).toBe(true);
    expect(result && typeof result === 'object' && result.message).toContain('신청 완료');
    expect(result && typeof result === 'object' && result.silent).toBeUndefined();
  });

  it('신청 대상(PROCESS_APPLY) 세미나가 없는 경우 applySeminarWithTerms가 호출되지 않고 silent=true가 된다', async () => {
    const mockItem: FutureSeminarApiItem = {
      seminarId: '8888',
      seminarNm: '이미 신청된 세미나',
      startDt: '2026-09-10 19:00:00',
      endDt: '2026-09-10 20:00:00',
      applyCnt: 10,
      maxPeopleCnt: 100,
      processState: seminarApiModule.ProcessState.PROCESS_CANCEL, // 3: 이미 신청됨
      cancelProcessState: 0,
      useDepthSurvey: 'N',
    };

    vi.spyOn(seminarApiModule, 'fetchMainFutureSeminars').mockResolvedValue({
      success: true,
      items: [mockItem],
      rawResponse: {},
    });

    const applySpy = vi.spyOn(seminarApiModule, 'applySeminarWithTerms');

    const result = await syncSeminarsTask.run({}, { notifyNewSeminarsToTelegram: false });

    expect(applySpy).not.toHaveBeenCalled();
    expect(result).toBeDefined();
    expect(result && typeof result === 'object' && result.success).toBe(true);
  });

  it('기존에 DB에 저장되어 있던 비공개 세미나는 PROCESS_APPLY 상태여도 신청으로 빠지지 않는다', async () => {
    // 기존 DB에 저장되어 있던 비공개 세미나 (이전에 이미 발견되었던 건)
    seminarRepo.setAllSeminars([
      {
        seminarId: '5674',
        name: '기존 비공개 세미나',
        url: 'https://m.doctorville.co.kr/cme/seminar/5674',
        date: '2026-09-15',
        time: '19:00',
        currentCount: '10',
        totalCount: '100',
        nightTime: false,
        hiddenYn: 'Y',
        processState: seminarApiModule.ProcessState.PROCESS_APPLY, // 신청 가능 상태이지만 기존 비공개 건
        isAdvancedSurvey: false,
      },
    ]);

    vi.spyOn(seminarApiModule, 'fetchMainFutureSeminars').mockResolvedValue({
      success: true,
      items: [],
      rawResponse: {},
    });

    vi.spyOn(seminarSyncService, 'enrichSeminarsWithDetail').mockResolvedValue({
      seminars: [
        {
          seminarId: '5674',
          name: '기존 비공개 세미나',
          url: 'https://m.doctorville.co.kr/cme/seminar/5674',
          date: '2026-09-15',
          time: '19:00',
          currentCount: '10',
          totalCount: '100',
          nightTime: false,
          hiddenYn: 'Y',
          processState: seminarApiModule.ProcessState.PROCESS_APPLY,
          isAdvancedSurvey: false,
        },
      ],
      isAuthExpired: false,
      deletedSeminarIds: [],
    });

    const applySpy = vi.spyOn(seminarApiModule, 'applySeminarWithTerms');

    const result = await syncSeminarsTask.run({}, { notifyNewSeminarsToTelegram: false });

    expect(applySpy).not.toHaveBeenCalled();
    expect(result).toBeDefined();
    expect(result && typeof result === 'object' && result.success).toBe(true);
  });

  it('정원 초과(PROCESS_EXCESS) 또는 마감(isClosed) 세미나는 신청 대상에서 제외된다', async () => {
    const mockItem: FutureSeminarApiItem = {
      seminarId: '7777',
      seminarNm: '정원 초과 세미나',
      startDt: '2026-09-10 19:00:00',
      endDt: '2026-09-10 20:00:00',
      applyCnt: 100,
      maxPeopleCnt: 100,
      processState: seminarApiModule.ProcessState.PROCESS_EXCESS, // 4: 정원 초과
      cancelProcessState: 0,
      useDepthSurvey: 'N',
    };

    vi.spyOn(seminarApiModule, 'fetchMainFutureSeminars').mockResolvedValue({
      success: true,
      items: [mockItem],
      rawResponse: {},
    });

    const applySpy = vi.spyOn(seminarApiModule, 'applySeminarWithTerms');

    const result = await syncSeminarsTask.run({}, { notifyNewSeminarsToTelegram: false });

    expect(applySpy).not.toHaveBeenCalled();
    expect(result).toBeDefined();
    expect(result && typeof result === 'object' && result.success).toBe(true);
  });

  it('DB에 있던 비공개 세미나라도 마감에서 다시 신청 가능으로 풀리면 자동 신청한다', async () => {
    // 12-01에 발견되어 DB에 저장된 비공개 세미나(6025)가 12-14 17:40에 정원 초과(5) → 신청 가능(2)으로 풀린 상황
    seminarRepo.setAllSeminars([
      {
        seminarId: '6025',
        name: '고혈압 치료에서 3제 병용요법의 역할',
        url: 'https://m.doctorville.co.kr/cme/seminar/6025',
        date: '2026-12-15',
        time: '13:00',
        currentCount: '4000',
        totalCount: '4000',
        nightTime: false,
        hiddenYn: 'Y',
        processState: seminarApiModule.ProcessState.PROCESS_EXCESS, // 직전에는 정원 초과
        isAdvancedSurvey: false,
      },
    ]);

    vi.spyOn(seminarApiModule, 'fetchMainFutureSeminars').mockResolvedValue({
      success: true,
      items: [],
      rawResponse: {},
    });

    vi.spyOn(seminarSyncService, 'enrichSeminarsWithDetail').mockResolvedValue({
      seminars: [
        {
          seminarId: '6025',
          name: '고혈압 치료에서 3제 병용요법의 역할',
          url: 'https://m.doctorville.co.kr/cme/seminar/6025',
          date: '2026-12-15',
          time: '13:00',
          currentCount: '3000',
          totalCount: '4000',
          nightTime: false,
          hiddenYn: 'Y',
          processState: seminarApiModule.ProcessState.PROCESS_APPLY, // 신청 가능으로 재오픈
          isAdvancedSurvey: false,
        },
      ],
      isAuthExpired: false,
      deletedSeminarIds: [],
    });

    const applySpy = vi.spyOn(seminarApiModule, 'applySeminarWithTerms').mockResolvedValue({
      success: true,
      processState: seminarApiModule.ProcessState.PROCESS_CANCEL,
    });

    const result = await syncSeminarsTask.run({}, { notifyNewSeminarsToTelegram: false });

    expect(applySpy).toHaveBeenCalledWith('6025');
    expect(result && typeof result === 'object' && result.success).toBe(true);
  });

  describe('isEligibleApplyTarget 비공개 세미나 재오픈 판정', () => {
    const basePrivate = {
      seminarId: '6025',
      url: 'https://m.doctorville.co.kr/cme/seminar/6025',
      processState: seminarApiModule.ProcessState.PROCESS_APPLY,
      hiddenYn: 'Y',
      totalCount: '4000',
    };

    it('직전 상태가 정원 초과(5)·대기(4)면 재신청 대상이다', () => {
      for (const prev of [
        seminarApiModule.ProcessState.PROCESS_EXCESS,
        seminarApiModule.ProcessState.PROCESS_PREPARING,
      ]) {
        expect(isEligibleApplyTarget(basePrivate, { previousProcessStateById: new Map([['6025', prev]]) })).toBe(true);
      }
    });

    it('직전 상태가 이미 신청 가능(2)이었거나 신청 완료(3)·진행/종료(6,7,8)면 재신청하지 않는다', () => {
      for (const prev of [
        seminarApiModule.ProcessState.PROCESS_APPLY,
        seminarApiModule.ProcessState.PROCESS_CANCEL,
        seminarApiModule.ProcessState.PROCESS_STARTED,
        seminarApiModule.ProcessState.PROCESS_END,
        seminarApiModule.ProcessState.PROCESS_COMPLETED,
      ]) {
        expect(isEligibleApplyTarget(basePrivate, { previousProcessStateById: new Map([['6025', prev]]) })).toBe(false);
      }
    });

    it('직전 상태를 모르는 기존 비공개 세미나는 기존 정책대로 제외한다', () => {
      expect(isEligibleApplyTarget(basePrivate, { previousProcessStateById: new Map() })).toBe(false);
      expect(isEligibleApplyTarget(basePrivate, { initialStoredIdSet: new Set(['6025']) })).toBe(false);
    });

    it('이번에 새로 발견된 비공개 세미나는 직전 상태가 없어도 신청 대상이다', () => {
      expect(isEligibleApplyTarget(basePrivate, { newlyAddedIds: new Set(['6025']) })).toBe(true);
    });

    it('취소 가능 상태(cancelProcessState=3)이거나 마감/정원 초과 상태면 제외한다', () => {
      expect(
        isEligibleApplyTarget(
          { ...basePrivate, cancelProcessState: seminarApiModule.ProcessState.PROCESS_CANCEL },
          { previousProcessStateById: new Map([['6025', seminarApiModule.ProcessState.PROCESS_EXCESS]]) },
        ),
      ).toBe(false);
      expect(
        isEligibleApplyTarget(
          { ...basePrivate, processState: seminarApiModule.ProcessState.PROCESS_EXCESS },
          { previousProcessStateById: new Map([['6025', seminarApiModule.ProcessState.PROCESS_PREPARING]]) },
        ),
      ).toBe(false);
    });

    it('일반(비공개 아님) 세미나는 기존과 같이 신청 대상이다', () => {
      expect(
        isEligibleApplyTarget(
          { ...basePrivate, seminarId: '6008', hiddenYn: 'N' },
          { previousProcessStateById: new Map([['6008', seminarApiModule.ProcessState.PROCESS_EXCESS]]) },
        ),
      ).toBe(true);
    });
  });
});
