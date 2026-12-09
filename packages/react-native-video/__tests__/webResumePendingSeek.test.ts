import { test, expect, beforeEach, afterEach } from 'bun:test';

// The web player must hold a seek handed over before metadata exists and apply it
// once the timeline is known (the "continue at 2532s" race). These tests drive the
// real VideoPlayer.web with the same hand-rolled media element fake as the other
// web suites; the DOM lib is not in the test tsconfig, so the path is a string.
const webVideoPlayer: string = '../src/core/VideoPlayer.web';
const { VideoPlayer } = await import(webVideoPlayer);

const g = globalThis as any;
const saved = { window: g.window, document: g.document };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

class FakeVideo extends EventTarget {
  paused = true;
  ended = false;
  readyState = 0;
  networkState = 0;
  preload = '';
  currentTime = 0;
  duration = Number.NaN;
  volume = 1;
  muted = false;
  playbackRate = 1;
  loop = false;
  error = null;
  src = '';
  currentSrc = '';
  parentElement: unknown = null;
  isConnected = false;
  buffered = { length: 0 };
  textTracks = Object.assign(new EventTarget(), { length: 0 });
  videoWidth = 640;
  videoHeight = 360;
  removeAttribute() {}
  querySelectorAll() {
    return [];
  }
  appendChild() {}
  pause() {}
  play() {
    return Promise.resolve();
  }
  load() {}
}

let video: FakeVideo;
beforeEach(() => {
  g.window = {};
  g.document = {
    createElement: (tag: string) =>
      tag === 'video' ? (video = new FakeVideo()) : {},
  };
});
afterEach(() => {
  g.window = saved.window;
  g.document = saved.document;
});

const becomeReady = (duration: number) => {
  video.readyState = 1; // HAVE_METADATA
  video.duration = duration;
  video.dispatchEvent(new Event('loadedmetadata'));
};

test('web: an early resume seek at 2532s is held, then applied when metadata arrives', async () => {
  const player = new VideoPlayer('https://x/ep42.mp4');
  await tick();

  player.seekTo(2532);
  // Nothing is written to the element before it can seek: no fake zero/old position.
  expect(video.currentTime).toBe(0);

  becomeReady(5400); // a 90-minute episode
  expect(video.currentTime).toBe(2532);

  // A later metadata event does not re-seek.
  video.dispatchEvent(new Event('durationchange'));
  expect(video.currentTime).toBe(2532);
  player.release();
});

test('web: repeated early seeks keep only the last one (half-bar release 1266)', () => {
  const player = new VideoPlayer('https://x/film.mp4');

  player.seekTo(2532);
  player.seekTo(2000);
  player.seekTo(1266);
  expect(video.currentTime).toBe(0);

  becomeReady(2532); // the film is 42m12s long; half the bar is 1266
  expect(video.currentTime).toBe(1266);
  player.release();
});

test('web: an early seek beyond the duration lands at the end (3500 on a 3000s film)', () => {
  const player = new VideoPlayer('https://x/film50.mp4');

  player.seekTo(3500);
  becomeReady(3000); // 50 minutes
  expect(video.currentTime).toBe(3000);
  player.release();
});

test('web: an early seek on a live timeline (Infinity duration) is dropped', () => {
  const player = new VideoPlayer('https://x/live.m3u8');

  player.seekTo(2532);
  becomeReady(Number.POSITIVE_INFINITY);
  expect(video.currentTime).toBe(0);
  player.release();
});

test('web: replacing the source cancels a held seek so episode 3 never gets episode 2 seconds', async () => {
  const player = new VideoPlayer('https://x/ep2.mp4');
  await tick();

  player.seekTo(2532); // ep2 resume held before metadata
  await player.replaceSourceAsync('https://x/ep3.mp4');
  // The old flush listener was removed with the pending seek.
  becomeReady(5400);
  expect(video.src).toBe('https://x/ep3.mp4');
  expect(video.currentTime).toBe(0);

  // Ep3's own resume handoff now works through the same hold/apply path.
  video.readyState = 0;
  video.duration = Number.NaN;
  player.seekTo(500);
  expect(video.currentTime).toBe(0);
  becomeReady(1800);
  expect(video.currentTime).toBe(500);
  player.release();
});

test('web: a seek after readiness applies immediately and supersedes a queued one', () => {
  const player = new VideoPlayer('https://x/a.mp4');
  becomeReady(3000);

  player.seekTo(100);
  expect(video.currentTime).toBe(100);

  // Simulate a queued request that is then overtaken by a ready seek.
  video.readyState = 0;
  player.seekTo(900); // queued
  video.readyState = 1;
  player.seekTo(200); // ready now: cancels the queue and applies at once
  expect(video.currentTime).toBe(200);

  video.dispatchEvent(new Event('loadedmetadata'));
  expect(video.currentTime).toBe(200); // stale queued 900 never flushes
  player.release();
});

test('web: releasing while a seek is held removes the flush and does not throw', () => {
  const player = new VideoPlayer('https://x/a.mp4');
  player.seekTo(2532);
  expect(() => player.release()).not.toThrow();
  expect(() => becomeReady(3000)).not.toThrow();
  expect(video.currentTime).toBe(0);
});

test('web: the config startPosition path still applies once metadata arrives', async () => {
  const player = new VideoPlayer({
    uri: 'https://x/b.mp4',
    startPosition: 4000,
  });
  await tick();
  expect(video.currentTime).toBe(0);
  becomeReady(8);
  expect(video.currentTime).toBe(4);
  player.release();
});
