import { describe, expect, test } from 'vitest';
import { queueLane, visibleToViewer } from '../src/core/shadowban';
import { refreshMatchmakingQueue, type MatchmakingQueueEntry } from '../src/core/matchmakingQueue';

const entry = (guestId: string): MatchmakingQueueEntry => ({ guestId, attemptId: `${guestId}-attempt`,
  name: guestId, rating: 1500, equippedEmblem: null, queuedAt: 1_000 });

describe('shadowban isolation rules', () => {
  test('public and shadow queues cannot pair across lanes', () => {
    const queues = { public: [entry('ordinary')], shadow: [entry('banned')] };
    const lane = queueLane(true);
    const first = refreshMatchmakingQueue(queues[lane], 'second-banned', 'second-attempt', 'Second', 1500, 2_000, 5_000);
    expect(first.opponent?.guestId).toBe('banned');
    expect(queues.public.map((player) => player.guestId)).toEqual(['ordinary']);
    const publicResult = refreshMatchmakingQueue(queues[queueLane(false)], 'other-ordinary', 'ordinary-attempt', 'Other', 1500, 2_000, 5_000);
    expect(publicResult.opponent?.guestId).toBe('ordinary');
  });

  test('lobby viewers see public players and themselves', () => {
    const banned = new Set(['banned']);
    expect(visibleToViewer('banned', 'ordinary', banned)).toBe(false);
    expect(visibleToViewer('banned', 'banned', banned)).toBe(true);
    expect(visibleToViewer('ordinary', 'banned', banned)).toBe(true);
  });
});
