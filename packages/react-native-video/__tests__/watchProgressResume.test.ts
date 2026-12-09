import { test, expect } from 'bun:test';
import {
  MemoryWatchProgressLedger,
  ResumeController,
  resolveResumeTarget,
  readDurationState,
} from '../src/core/utils/watchProgress';

// Scenario numbers from the incident report, in seconds (the player's unit):
// 2532s = 42m12s saved at the 42-minute exit; 1266s is the half-bar release;
// 3000s is the 50-minute film that used to jump back to the first second.
const SAVED_42MIN = 2532;
const HALF_DRAG = 1266;
const FILM_50MIN = 3000;

class FakeSeekablePlayer {
  duration: number;
  readonly seeks: number[] = [];
  constructor(duration: number = Number.NaN) {
    this.duration = duration;
  }
  seekTo(timeSeconds: number) {
    this.seeks.push(timeSeconds);
  }
}

test('the ledger keeps the exact ledger seconds (2532 and the 1266 drag)', () => {
  const ledger = new MemoryWatchProgressLedger();

  ledger.saveProgress('drama-ep-42', SAVED_42MIN);
  ledger.saveProgress('drama-ep-half', HALF_DRAG);

  // "翻两天底账，2532 秒一分不差"
  expect(ledger.getProgress('drama-ep-42')).toBe(SAVED_42MIN);
  expect(ledger.getProgress('drama-ep-half')).toBe(HALF_DRAG);
  expect(ledger.size).toBe(2);
  expect(Object.fromEntries(ledger.entries())).toEqual({
    'drama-ep-42': SAVED_42MIN,
    'drama-ep-half': HALF_DRAG,
  });

  for (const bad of [Number.NaN, Infinity, -Infinity, -1, '2532', null]) {
    // @ts-expect-error runtime guard against non-numeric input
    ledger.saveProgress('bad', bad);
  }
  expect(ledger.getProgress('bad')).toBeUndefined();
  expect(ledger.removeProgress('drama-ep-half')).toBe(true);
  expect(ledger.removeProgress('drama-ep-half')).toBe(false);
  ledger.clearProgress();
  expect(ledger.size).toBe(0);
});

test('every entry point reads the same minute, also after re-entering the page', () => {
  const ledger = new MemoryWatchProgressLedger();
  // The server ledger already has the exact spot before any client read.
  ledger.saveProgress('drama-ep-42', SAVED_42MIN);

  // Entry point 1: the "continue watching" card reads the ledger directly.
  const cardValue = ledger.getProgress('drama-ep-42');
  // Entry point 2: the player page coordinator resolves the same id.
  const player = new FakeSeekablePlayer(FILM_50MIN + 2400);
  const page = new ResumeController({ ledger, player });
  const startOutcome = page.start('drama-ep-42');
  // Entry point 3: a later progress query goes through the same ledger.
  const queryValue = ledger.getProgress('drama-ep-42');

  expect(cardValue).toBe(SAVED_42MIN);
  expect(queryValue).toBe(SAVED_42MIN);
  expect(startOutcome.outcome).toBe('apply');
  expect(page.displayPosition).toBe(SAVED_42MIN);
  expect(player.seeks).toEqual([SAVED_42MIN]);

  // The user drags the bar to halfway and releases: 1266 is recorded exactly.
  page.recordSeek('drama-ep-42', HALF_DRAG);
  expect(ledger.getProgress('drama-ep-42')).toBe(HALF_DRAG);
  expect(player.seeks[player.seeks.length - 1]).toBe(HALF_DRAG);

  // Exit and come back the next day: a brand-new page/controller over the same
  // ledger must resume at 1266, never at 0.
  const nextDayPlayer = new FakeSeekablePlayer(FILM_50MIN + 2400);
  const nextDay = new ResumeController({ ledger, player: nextDayPlayer });
  const reenter = nextDay.start('drama-ep-42');
  expect(reenter.outcome).toBe('apply');
  expect(nextDay.displayPosition).toBe(HALF_DRAG);
  expect(nextDayPlayer.seeks).toEqual([HALF_DRAG]);
  expect(ledger.getProgress('drama-ep-42')).toBe(HALF_DRAG);
});

test('continue at 2532 before source readiness: the correct minute shows immediately and the seek waits', () => {
  const ledger = new MemoryWatchProgressLedger();
  const player = new FakeSeekablePlayer(Number.NaN); // metadata not back yet
  const resume = new ResumeController({ ledger, player });

  const outcome = resume.start('drama-ep-42', SAVED_42MIN);

  expect(outcome.outcome).toBe('pending');
  expect(resume.phase).toBe('waiting');
  expect(resume.pendingPosition).toBe(SAVED_42MIN);
  // No gap where the top-right clock can paint zero: the synchronous display is
  // the saved minute from the very first read.
  expect(resume.displayPosition).toBe(SAVED_42MIN);
  expect(player.seeks).toEqual([]);

  // Duration still unknown on the first ready ping: keep holding.
  expect(resume.notifyReady(Number.NaN)?.outcome).toBe('pending');
  expect(resume.notifyReady(0)?.outcome).toBe('pending');
  expect(player.seeks).toEqual([]);

  // The 90-minute timeline becomes known: align exactly once.
  const applied = resume.notifyReady(5400);
  expect(applied?.outcome).toBe('apply');
  expect(player.seeks).toEqual([SAVED_42MIN]);
  expect(resume.appliedPosition).toBe(SAVED_42MIN);
  expect(resume.displayPosition).toBe(SAVED_42MIN);
  expect(ledger.getProgress('drama-ep-42')).toBe(SAVED_42MIN);

  // A duplicate ready notification does not seek again.
  expect(resume.notifyReady(5400)).toBeNull();
  expect(player.seeks).toEqual([SAVED_42MIN]);
});

test('a position handed over with no player attached is flushed when the player attaches', () => {
  const resume = new ResumeController();
  expect(resume.start('v', SAVED_42MIN).outcome).toBe('pending');
  expect(resume.displayPosition).toBe(SAVED_42MIN);

  const player = new FakeSeekablePlayer(5400);
  resume.attachPlayer(player);
  expect(player.seeks).toEqual([SAVED_42MIN]);
  expect(resume.phase).toBe('applied');
});

test('the 50-minute film (3000s) resumes the saved spot instead of the first second', () => {
  const player = new FakeSeekablePlayer(Number.NaN);
  const resume = new ResumeController({ player });
  resume.start('film-50min', SAVED_42MIN); // a 42:12 spot inside the 50-min film

  const result = resume.notifyReady(FILM_50MIN);
  expect(result?.outcome).toBe('apply');
  expect(player.seeks).toEqual([SAVED_42MIN]);
  expect(player.seeks[0]).not.toBe(0);
  expect(player.seeks[0]).not.toBe(1);
});

test('repeated pre-ready handoffs and drags collapse to the last position', () => {
  const player = new FakeSeekablePlayer(Number.NaN);
  const resume = new ResumeController({ player });

  resume.start('v', SAVED_42MIN); // the continue handoff
  resume.recordSeek('v', 2000); // early scrubs before metadata
  resume.recordSeek('v', HALF_DRAG);
  resume.recordSeek('v', 999);

  expect(resume.pendingPosition).toBe(999);
  expect(player.seeks).toEqual([]);

  const result = resume.notifyReady(2532);
  expect(result?.outcome).toBe('apply');
  expect(player.seeks).toEqual([999]); // only the last request is applied
});

test('a drag release at the half bar records 1266 and seeks there once ready', () => {
  const player = new FakeSeekablePlayer(2532); // the 42m12s film itself
  const resume = new ResumeController({ player });

  const outcome = resume.recordSeek('film', HALF_DRAG);
  expect(outcome.outcome).toBe('apply');
  expect(player.seeks).toEqual([HALF_DRAG]);
  expect(resume.progressLedger.getProgress('film')).toBe(HALF_DRAG);
});

test('a position past the duration parks at the end instead of being rejected or reset', () => {
  expect(resolveResumeTarget(3500, FILM_50MIN)).toEqual({
    outcome: 'end',
    requested: 3500,
    target: FILM_50MIN,
    duration: FILM_50MIN,
  });
  expect(resolveResumeTarget(FILM_50MIN, FILM_50MIN).outcome).toBe('end');

  const player = new FakeSeekablePlayer(FILM_50MIN);
  const resume = new ResumeController({ player });
  const outcome = resume.start('long-saved', 3500);
  expect(outcome.outcome).toBe('end');
  expect(player.seeks).toEqual([FILM_50MIN]);
  expect(resume.phase).toBe('at-end');
  // The clamped spot is what later re-entries read.
  expect(resume.progressLedger.getProgress('long-saved')).toBe(FILM_50MIN);
});

test('live streams (infinite duration) are not seeked to a VOD position', () => {
  expect(readDurationState(Number.POSITIVE_INFINITY).kind).toBe('live');
  expect(
    resolveResumeTarget(SAVED_42MIN, Number.POSITIVE_INFINITY).outcome
  ).toBe('live-skip');

  const player = new FakeSeekablePlayer(Number.POSITIVE_INFINITY);
  const resume = new ResumeController({ player });
  const outcome = resume.start('live-channel', SAVED_42MIN);
  expect(outcome.outcome).toBe('live-skip');
  expect(player.seeks).toEqual([]);
  expect(resume.phase).toBe('skipped-live');
  expect(resume.pendingPosition).toBeNull();
});

test('invalid positions never become a zero resume', () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -5]) {
    const resume = new ResumeController({
      player: new FakeSeekablePlayer(3000),
    });
    const outcome = resume.start('v', bad);
    expect(outcome.outcome).toBe('invalid');
    expect(resume.displayPosition).toBe(0);
  }
});

test('switching episodes never carries the previous episode seconds over', () => {
  const ledger = new MemoryWatchProgressLedger();
  ledger.saveProgress('ep-2', SAVED_42MIN);
  const player = new FakeSeekablePlayer(Number.NaN);
  const resume = new ResumeController({ ledger, player });

  // Episode 2's spot is waiting for its source to become ready.
  resume.start('ep-2', SAVED_42MIN);
  expect(resume.pendingPosition).toBe(SAVED_42MIN);

  // User taps episode 3: the stale ep-2 target is dropped before ep-3 is handed.
  const switched = resume.switchVideo('ep-3', 500);
  expect(switched.outcome).toBe('pending');
  expect(resume.currentVideoId).toBe('ep-3');
  expect(resume.pendingPosition).toBe(500);
  expect(resume.displayPosition).toBe(500);

  // Readiness arrives for episode 3: only 500 is seeked; 2532 is gone.
  const applied = resume.notifyReady(1800);
  expect(applied?.outcome).toBe('apply');
  expect(player.seeks).toEqual([500]);

  // The ledger stays keyed per episode: ep-2 still has its own 2532, ep-3 its 500.
  expect(ledger.getProgress('ep-2')).toBe(SAVED_42MIN);
  expect(ledger.getProgress('ep-3')).toBe(500);

  // Switching to an episode with no record starts at 0 and does not inherit.
  resume.switchVideo('ep-4');
  expect(resume.displayPosition).toBe(0);
  expect(player.seeks).toEqual([500]);
});

test('a stale readiness flush from a replaced session cannot apply', () => {
  const player = new FakeSeekablePlayer(Number.NaN);
  const resume = new ResumeController({ player });
  resume.start('old-source', SAVED_42MIN);
  resume.reset();
  expect(resume.pendingPosition).toBeNull();
  expect(resume.notifyReady(3000)).toBeNull();
  expect(player.seeks).toEqual([]);
});

test('subscribers receive synchronous change snapshots', () => {
  const changes: Array<{ phase: string; displayPosition: number }> = [];
  const resume = new ResumeController({
    player: new FakeSeekablePlayer(Number.NaN),
  });
  const unsubscribe = resume.subscribe((change) =>
    changes.push({
      phase: change.phase,
      displayPosition: change.displayPosition,
    })
  );

  resume.start('v', SAVED_42MIN);
  resume.notifyReady(3000);
  unsubscribe();
  resume.recordSeek('v', 100);

  expect(changes).toContainEqual({
    phase: 'waiting',
    displayPosition: SAVED_42MIN,
  });
  expect(changes).toContainEqual({
    phase: 'applied',
    displayPosition: SAVED_42MIN,
  });
  // The unsubscribe callback must not receive the later recordSeek.
  expect(changes.some((c) => c.displayPosition === 100)).toBe(false);
});

test('hot path stays cheap for 2000 starts and the ledger stays bounded', () => {
  const ledger = new MemoryWatchProgressLedger();
  const waitingPlayer = new FakeSeekablePlayer(Number.NaN);
  const waiting = new ResumeController({ ledger, player: waitingPlayer });

  const startedAt = performance.now();
  for (let i = 0; i < 2000; i += 1) {
    waiting.start('same-video', SAVED_42MIN);
  }
  const waitingMs = performance.now() - startedAt;

  const readyPlayer = new FakeSeekablePlayer(10_000);
  const ready = new ResumeController({ ledger, player: readyPlayer });
  const readyAt = performance.now();
  for (let i = 0; i < 2000; i += 1) {
    ready.start(`video-${i}`, 100 + (i % 5000));
  }
  const readyMs = performance.now() - readyAt;

  // Engineering bound for the suite (the release budget is 5ms total for 2000
  // starts on a quiet machine; this loose ceiling only guards against regressions
  // under a loaded test host).
  expect(waitingMs).toBeLessThan(100);
  expect(readyMs).toBeLessThan(100);
  expect(ledger.size).toBeLessThanOrEqual(4096);

  // Memory footprint check for 2000 realistic records is a few hundred KB; keep
  // the structural assertion strict and the heap assertion generous in-process.
  const before = process.memoryUsage().heapUsed;
  const bulk = new MemoryWatchProgressLedger();
  for (let i = 0; i < 2000; i += 1) {
    bulk.saveProgress(
      `short-drama-episode-${String(i).padStart(5, '0')}`,
      i * 7
    );
  }
  const after = process.memoryUsage().heapUsed;
  expect(bulk.size).toBe(2000);
  expect(after - before).toBeLessThan(4 * 1024 * 1024);

  console.log(
    `[watch-progress] 2000 waiting starts: ${waitingMs.toFixed(3)}ms ` +
      `(${(waitingMs / 2).toFixed(3)}us/start); 2000 ready starts: ${readyMs.toFixed(3)}ms ` +
      `(${(readyMs / 2).toFixed(3)}us/start); bulk heap delta: ${((after - before) / 1024).toFixed(0)}KB`
  );
});
