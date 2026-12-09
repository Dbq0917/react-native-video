/**
 * Watch-progress ledger and resume coordination for "continue watching" flows.
 *
 * The whole layer speaks **seconds**, the same unit as `player.currentTime`,
 * `player.seekTo()` and the `onProgress` event (`currentTime`). The native source
 * config `startPosition` is in milliseconds and is a separate, lower-level path.
 *
 * The bug this module fixes is an ordering race: the saved spot is handed to the
 * player at playback start, but the media metadata (and therefore the seekable
 * range / duration) is not back yet, so the seek has nowhere to land and is
 * dropped. The spot must be held until the player can actually seek, then applied
 * exactly once. The same coordinator also keeps one authoritative value per
 * video so every entry point (continue card, player clock, progress query) reads
 * the same minute, and keeps episodes isolated from each other.
 *
 * The module is framework- and platform-free: it only needs a structural player
 * ({@link SeekablePlayer}), so it works with the native `VideoPlayer`, the web
 * player and test doubles alike.
 */

/** A position in seconds (1 = one second), as used by the player API. */
export type Seconds = number;

/**
 * What is known about the media timeline at a given moment.
 * - `unknown`: metadata/duration not available yet (NaN, 0 or missing). The resume
 *   target has to keep waiting.
 * - `finite`: a normal VOD timeline with `duration` seconds.
 * - `live`: the duration is infinite (a live stream). There is no fixed VOD point
 *   to resume to, so a saved VOD position must not be seeked blindly.
 */
export type DurationState =
  | { kind: 'unknown' }
  | { kind: 'finite'; duration: Seconds }
  | { kind: 'live' };

/** Reads a player/element duration into the three-state timeline model. */
export function readDurationState(
  duration: number | undefined | null
): DurationState {
  if (typeof duration !== 'number' || Number.isNaN(duration) || duration <= 0) {
    return { kind: 'unknown' };
  }
  if (!Number.isFinite(duration)) {
    return { kind: 'live' };
  }
  return { kind: 'finite', duration };
}

/**
 * The decision made for one resume handoff.
 * - `pending`: the timeline is not known yet; the target is held.
 * - `apply`: the target is inside a finite timeline and was sent to the player.
 * - `end`: the target was at/over the duration; it is clamped to the end (the
 *   operation is honoured, never rejected or reset to zero).
 * - `live-skip`: the media is live; no seek is performed.
 * - `invalid`: the requested value was not a usable finite non-negative time.
 */
export type ResumeOutcome =
  | { outcome: 'pending'; requested: Seconds; target: Seconds }
  | { outcome: 'apply'; requested: Seconds; target: Seconds; duration: Seconds }
  | { outcome: 'end'; requested: Seconds; target: Seconds; duration: Seconds }
  | { outcome: 'live-skip'; requested: Seconds; target: Seconds }
  | { outcome: 'invalid'; requested: unknown; target: 0 };

/**
 * Pure clamping/decision rule for a resume position against the timeline that is
 * currently known. Does not touch the player, which makes the "position before vs
 * after ready" behaviour directly testable.
 */
export function resolveResumeTarget(
  requested: number | undefined | null,
  duration: number | undefined | null
): ResumeOutcome {
  if (
    typeof requested !== 'number' ||
    Number.isNaN(requested) ||
    !Number.isFinite(requested) ||
    requested < 0
  ) {
    return { outcome: 'invalid', requested, target: 0 };
  }

  const state = readDurationState(duration);

  if (state.kind === 'unknown') {
    return { outcome: 'pending', requested, target: requested };
  }

  if (state.kind === 'live') {
    return { outcome: 'live-skip', requested, target: requested };
  }

  const { duration: end } = state;
  if (requested >= end) {
    return { outcome: 'end', requested, target: end, duration: end };
  }

  return { outcome: 'apply', requested, target: requested, duration: end };
}

/** Minimal player surface the coordinator needs (both RNV players satisfy it). */
export interface SeekablePlayer {
  /** Duration in seconds; NaN/0 while loading, Infinity for live. */
  readonly duration: number;
  /** Seeks to a time in seconds. */
  seekTo(timeSeconds: Seconds): void;
}

/**
 * The authoritative progress ledger: one latest position per video id.
 *
 * An app normally backs this with its server "ledger" (the account progress API)
 * and/or `AsyncStorage`; this interface is the synchronous read side every entry
 * point goes through. {@link MemoryWatchProgressLedger} is the built-in lean
 * implementation and the in-process single source of truth for a session.
 */
export interface ProgressLedger {
  /** Latest saved position in seconds, or `undefined` when the video has none. */
  getProgress(videoId: string): Seconds | undefined;
  /** Stores the position reached (e.g. a drag release or a periodic sample). */
  saveProgress(videoId: string, positionSeconds: Seconds): void;
  /** Removes one video's record; returns whether a record existed. */
  removeProgress(videoId: string): boolean;
  /** Drops every record. */
  clearProgress(): void;
  /** Number of videos currently held. */
  readonly size: number;
}

/**
 * A compact, bounded in-memory ledger.
 *
 * Storage is a single `Map<string, number>`: every operation is O(1) and the
 * retained footprint for a few thousand short video ids stays well under a
 * megabyte. Reads touch recency and the map evicts the least recently used entry
 * past `maxEntries`, so a long session cannot grow without bound.
 */
export class MemoryWatchProgressLedger implements ProgressLedger {
  private readonly records = new Map<string, Seconds>();
  private readonly maxEntries: number;

  constructor(options: { maxEntries?: number } = {}) {
    const cap = options.maxEntries;
    this.maxEntries =
      typeof cap === 'number' && Number.isFinite(cap) && cap > 0
        ? Math.floor(cap)
        : 4096;
  }

  get size(): number {
    return this.records.size;
  }

  getProgress(videoId: string): Seconds | undefined {
    const value = this.records.get(videoId);
    if (value === undefined) return undefined;
    // Touch recency for LRU eviction without changing the stored value.
    this.records.delete(videoId);
    this.records.set(videoId, value);
    return value;
  }

  saveProgress(videoId: string, positionSeconds: Seconds): void {
    if (typeof videoId !== 'string' || videoId.length === 0) return;
    if (
      typeof positionSeconds !== 'number' ||
      Number.isNaN(positionSeconds) ||
      !Number.isFinite(positionSeconds) ||
      positionSeconds < 0
    ) {
      // Never poison the ledger with NaN/Infinity/negative positions.
      return;
    }

    if (this.records.has(videoId)) this.records.delete(videoId);
    this.records.set(videoId, positionSeconds);

    if (this.records.size > this.maxEntries) {
      const oldestKey = this.records.keys().next().value;
      if (oldestKey !== undefined) this.records.delete(oldestKey);
    }
  }

  removeProgress(videoId: string): boolean {
    return this.records.delete(videoId);
  }

  clearProgress(): void {
    this.records.clear();
  }

  /** Snapshot of `[videoId, position]` pairs, oldest first (for diagnostics). */
  entries(): Array<[string, Seconds]> {
    return Array.from(this.records.entries());
  }
}

/** Phase of one resume session, surfaced to UI/tests via {@link ResumeChange}. */
export type ResumePhase =
  | 'idle' // no active video / no usable position
  | 'waiting' // position held, timeline not ready yet
  | 'applied' // resume seek was sent inside a finite timeline
  | 'at-end' // target was clamped to the end of the video
  | 'skipped-live'; // live timeline: no resume seek

export interface ResumeChange {
  phase: ResumePhase;
  videoId: string | null;
  /**
   * The position the UI clock should render synchronously. While a resume target
   * is held it is that target (so the page never paints 0 first); afterwards it
   * is the last applied/recorded position until playback events update the clock.
   */
  displayPosition: Seconds;
  /** The target still waiting for readiness, or `null`. */
  pendingPosition: Seconds | null;
  /** The position last handed to the player, or `null`. */
  appliedPosition: Seconds | null;
  lastOutcome: ResumeOutcome | null;
}

export interface ResumeControllerOptions {
  /** Ledger all entry points read/write. A private memory ledger is used if omitted. */
  ledger?: ProgressLedger;
  /** The player to drive; can also be attached later with {@link ResumeController.attachPlayer}. */
  player?: SeekablePlayer | null;
  /** Called after every state change (e.g. to sync a React clock state). */
  onChange?: (change: ResumeChange) => void;
}

/**
 * Coordinates the resume handoff for one player/screen.
 *
 * Typical wiring in an app:
 *
 * ```ts
 * const ledger = new MemoryWatchProgressLedger(); // or a server/Storage adapter
 * const resume = new ResumeController({ ledger, player });
 *
 * // "Continue watching" tap: the server gives 2532s for this video.
 * resume.start('video-42', 2532);
 * setClock(resume.displayPosition); // renders 42:12 immediately, never 0
 *
 * player.addEventListener('onLoad', (e) => resume.notifyReady(e.duration));
 * player.addEventListener('onProgress', (e) => resume.reportProgress('video-42', e.currentTime));
 * // Scrubber release:
 * resume.recordSeek('video-42', 1266);
 * // Opening episode 3:
 * resume.switchVideo('video-3', ledger.getProgress('video-3'));
 * ```
 *
 * Invariants:
 * - A position arriving before readiness is retained and applied once the
 *   duration is known; repeated pre-ready handoffs collapse to the last one.
 * - Over-long targets clamp to the end; live streams are not seeked.
 * - Switching video ids clears the previous episode's held target, so seconds
 *   from episode 2 can never leak into episode 3.
 * - Every read goes through the same ledger/controller state.
 */
export class ResumeController {
  private readonly ledger: ProgressLedger;
  private player: SeekablePlayer | null;
  private readonly changeListeners = new Set<(change: ResumeChange) => void>();

  private videoId: string | null = null;
  private pending: Seconds | null = null;
  private applied: Seconds | null = null;
  private _phase: ResumePhase = 'idle';
  private lastOutcome: ResumeOutcome | null = null;
  // Bumped on every new video/session so an stale readiness flush from a previous
  // source can never apply into the current one.
  private generation = 0;

  constructor(options: ResumeControllerOptions = {}) {
    this.ledger = options.ledger ?? new MemoryWatchProgressLedger();
    this.player = options.player ?? null;
    if (options.onChange) this.changeListeners.add(options.onChange);
  }

  /** The ledger backing this controller (share it across entry points). */
  get progressLedger(): ProgressLedger {
    return this.ledger;
  }

  get currentVideoId(): string | null {
    return this.videoId;
  }

  get phase(): ResumePhase {
    return this._phase;
  }

  get pendingPosition(): Seconds | null {
    return this.pending;
  }

  get appliedPosition(): Seconds | null {
    return this.applied;
  }

  /**
   * Synchronous position for the UI clock. While a resume target is waiting for
   * the media it returns that target, guaranteeing the correct minute is visible
   * on the first frame of the screen instead of a flash of zero.
   */
  get displayPosition(): Seconds {
    if (this.pending !== null) return this.pending;
    if (this.applied !== null) return this.applied;
    if (this.videoId !== null) {
      return this.ledger.getProgress(this.videoId) ?? 0;
    }
    return 0;
  }

  /** Subscribes to state changes; returns an unsubscribe function. */
  subscribe(listener: (change: ResumeChange) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /** Attaches (or detaches with `null`) the player that receives seeks. */
  attachPlayer(player: SeekablePlayer | null): void {
    this.player = player;
    if (this.pending !== null) this.flush();
  }

  /**
   * Starts/resumes a video. `positionSeconds` wins over the ledger (it is the
   * value the continue card/server handed over); when omitted the ledger value for
   * `videoId` is used. Calling this repeatedly before readiness replaces the held
   * target, so only the last handoff survives.
   */
  start(videoId: string, positionSeconds?: Seconds): ResumeOutcome {
    this.generation += 1;
    this.videoId = videoId;
    this.applied = null;

    const requested =
      positionSeconds !== undefined
        ? positionSeconds
        : this.ledger.getProgress(videoId);

    if (
      typeof requested !== 'number' ||
      Number.isNaN(requested) ||
      !Number.isFinite(requested) ||
      requested < 0
    ) {
      this.pending = null;
      this._phase = 'idle';
      this.lastOutcome = { outcome: 'invalid', requested, target: 0 };
      this.emit();
      return this.lastOutcome;
    }

    // Hold the latest request; flush() decides whether it can land now.
    this.pending = requested;
    return this.flush();
  }

  /**
   * Records a drag-release / scrubber commit: the exact dropped position is saved
   * to the ledger and becomes the authoritative spot. If the timeline is not ready
   * yet it coalesces into the pending target (last drag wins); otherwise it is
   * seeked immediately.
   */
  recordSeek(
    videoId: string | null | undefined,
    positionSeconds: Seconds
  ): ResumeOutcome {
    const id = videoId ?? this.videoId;
    if (typeof id !== 'string' || id.length === 0) {
      // No video context: still route a valid seek straight to the player.
      return this.routeDirectSeek(positionSeconds);
    }

    this.ledger.saveProgress(id, positionSeconds);

    if (id !== this.videoId) {
      return this.start(id, positionSeconds);
    }

    this.applied = null;
    this.pending = positionSeconds;
    return this.flush();
  }

  /**
   * Stores a periodic playback sample (`onProgress`). This never seeks and never
   * disturbs a pending resume; it keeps the ledger warm for the next launch.
   */
  reportProgress(
    videoId: string | null | undefined,
    positionSeconds: Seconds
  ): void {
    const id = videoId ?? this.videoId;
    if (typeof id !== 'string' || id.length === 0) return;
    this.ledger.saveProgress(id, positionSeconds);
    if (id === this.videoId && this.phase === 'applied') {
      this.applied = positionSeconds;
    }
  }

  /**
   * Notifies the coordinator that the media metadata/duration is available
   * (wire this to `onLoad` / `loadedmetadata` / `durationchange`). Returns the
   * resolution for the held target, or `null` when nothing is pending.
   */
  notifyReady(durationSeconds?: number): ResumeOutcome | null {
    if (this.pending === null) return null;
    return this.flush(durationSeconds);
  }

  /**
   * Switches to another episode/video. The previous episode's held and applied
   * positions are cleared immediately; the ledger keeps each id's own record.
   * When `positionSeconds` is omitted the new video's ledger entry is used.
   */
  switchVideo(videoId: string, positionSeconds?: Seconds): ResumeOutcome {
    this.generation += 1;
    this.pending = null;
    this.applied = null;
    this.lastOutcome = null;
    this.videoId = videoId;
    return this.start(videoId, positionSeconds);
  }

  /** Clears the session state (the ledger is left untouched). */
  reset(): void {
    this.generation += 1;
    this.videoId = null;
    this.pending = null;
    this.applied = null;
    this._phase = 'idle';
    this.lastOutcome = null;
    this.emit();
  }

  private routeDirectSeek(positionSeconds: Seconds): ResumeOutcome {
    const resolution = resolveResumeTarget(
      positionSeconds,
      this.player?.duration
    );
    if (resolution.outcome === 'apply' || resolution.outcome === 'end') {
      this.player?.seekTo(resolution.target);
      this.applied = resolution.target;
      this._phase = resolution.outcome === 'end' ? 'at-end' : 'applied';
      this.emit();
    } else if (resolution.outcome === 'pending') {
      this.pending = resolution.target;
      this._phase = 'waiting';
      this.emit();
    }
    this.lastOutcome = resolution;
    return resolution;
  }

  private flush(durationOverride?: number): ResumeOutcome {
    const requested = this.pending;
    if (requested === null) {
      return (
        this.lastOutcome ?? {
          outcome: 'invalid',
          requested: null,
          target: 0,
        }
      );
    }

    const generation = this.generation;
    const duration =
      durationOverride !== undefined ? durationOverride : this.player?.duration;
    const resolution = resolveResumeTarget(requested, duration);
    this.lastOutcome = resolution;

    if (resolution.outcome === 'pending') {
      this._phase = 'waiting';
      this.emit();
      return resolution;
    }

    if (resolution.outcome === 'live-skip') {
      this.pending = null;
      this._phase = 'skipped-live';
      this.emit();
      return resolution;
    }

    if (resolution.outcome === 'invalid') {
      this.pending = null;
      this._phase = 'idle';
      this.emit();
      return resolution;
    }

    // apply | end: the timeline is known and finite. Guard against a source
    // switch that happened while the flush was resolving.
    if (generation !== this.generation) {
      return resolution;
    }

    try {
      this.player?.seekTo(resolution.target);
    } catch {
      // The player rejected the seek (e.g. released/transient native state):
      // keep the target held so the next ready notification can retry.
      this._phase = 'waiting';
      this.emit();
      return {
        outcome: 'pending',
        requested,
        target: requested,
      };
    }

    this.pending = null;
    this.applied = resolution.target;
    this._phase = resolution.outcome === 'end' ? 'at-end' : 'applied';
    if (this.videoId !== null) {
      // Record the actually landed spot (clamped when the saved value ran past
      // the end) so every later entry point agrees with what the user saw.
      this.ledger.saveProgress(this.videoId, resolution.target);
    }
    this.emit();
    return resolution;
  }

  private emit(): void {
    if (this.changeListeners.size === 0) return;
    const change: ResumeChange = {
      phase: this.phase,
      videoId: this.videoId,
      displayPosition: this.displayPosition,
      pendingPosition: this.pending,
      appliedPosition: this.applied,
      lastOutcome: this.lastOutcome,
    };
    this.changeListeners.forEach((listener) => listener(change));
  }
}

/**
 * Creates a controller with a shared ledger and binds it to a player. Convenience
 * for screens that own one player; pass the same `ledger` to other screens/entry
 * points so all readers see one value.
 */
export function createResumeController(
  player?: SeekablePlayer | null,
  ledger?: ProgressLedger
): ResumeController {
  return new ResumeController({ player: player ?? null, ledger });
}
