export type MissionState = 'needs_you' | 'failed' | 'working' | 'settled' | 'ended';

export interface MissionStateInput {
  hasUnansweredQuestions: boolean;
  hasWaitingApprovals: boolean;
  hasFailedMembers: boolean;
  hasBusyMembers: boolean;
  hasUnreadMessages: boolean;
  allMembersIdleSince: number | null;
  hasRunningMembers: boolean;
  now: number;
}

/**
 * design.md §8.2 mission 状态
 * needs_you > failed > working > settled > ended
 */
export function computeMissionState(input: MissionStateInput): MissionState {
  // 1. needs_you
  if (input.hasUnansweredQuestions || input.hasWaitingApprovals) {
    return 'needs_you';
  }

  // 2. failed
  if (input.hasFailedMembers) {
    return 'failed';
  }

  // 3. working
  if (input.hasBusyMembers || input.hasUnreadMessages) {
    return 'working';
  }

  // 4. settled
  if (
    input.hasRunningMembers &&
    input.allMembersIdleSince !== null &&
    input.now - input.allMembersIdleSince >= 30000
  ) {
    return 'settled';
  }

  // 5. ended
  if (!input.hasRunningMembers) {
    return 'ended';
  }

  return 'working';
}
