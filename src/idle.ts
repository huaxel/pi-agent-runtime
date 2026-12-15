export interface IdleReaperOptions<T> {
  /** Idle interval before `onIdle`. `0` or less disables reaping. */
  idleMs: number;
  /** Runs when a token stayed idle. The reaper has already forgotten it. */
  onIdle: (key: string, token: T) => void;
  /**
   * Whether the token still owns work — a queued turn, an open handshake, a
   * blocked request. A token that does is not reaped: the timer re-arms, so the
   * worker is closed after the work that justified keeping it, not beneath it.
   */
  ownsWork?: (token: T) => boolean;
}

/**
 * Close warm workers that have been idle past their prompt-cache window.
 *
 * Every adapter keeps a vendor process alive after a turn because restarting it
 * costs a spawn plus a full history replay, and because the conversation's
 * upstream prompt cache only pays off while the process that produced it is
 * still there. The lifetime therefore belongs to the cache, not to the process:
 * it starts when the worker becomes idle, restarts on each use, and ends when
 * the cache would have expired anyway.
 *
 * Two invariants live here rather than in each adapter, because both were
 * violated at least once when they were written separately:
 *
 * - a token that owns work is never reaped — waste is cheaper than closing a
 *   worker the caller is about to prompt;
 * - a token that was replaced is never reaped on behalf of the worker that
 *   replaced it. The timer carries the token it was armed for, so a stale timer
 *   that fires after a replacement finds a different token and does nothing.
 *
 * The reaper holds no worker state and removes nothing itself: `onIdle` decides
 * what closing means for its owner.
 */
export class IdleReaper<T> {
  private readonly entries = new Map<string, { token: T; timer: NodeJS.Timeout }>();

  constructor(private readonly options: IdleReaperOptions<T>) {}

  /** Start the idle clock for `key`, superseding any arm for it. */
  arm(key: string, token: T): void {
    this.forget(key);
    // A disabled idle limit still records nothing: `forget` above is the only
    // effect, so a later `arm` cannot resurrect a timer.
    if (!(this.options.idleMs > 0)) return;
    const timer = setTimeout(() => this.tick(key, token), this.options.idleMs);
    timer.unref?.();
    this.entries.set(key, { token, timer });
  }

  /** Stop the idle clock for `key` without closing anything. */
  forget(key: string): void {
    const held = this.entries.get(key);
    if (!held) return;
    clearTimeout(held.timer);
    this.entries.delete(key);
  }

  /** Whether `key` currently has an idle clock running. */
  armed(key: string): boolean {
    return this.entries.has(key);
  }

  /** Stop every clock. Does not close anything: callers own their teardown. */
  clear(): void {
    for (const key of [...this.entries.keys()]) this.forget(key);
  }

  private tick(key: string, token: T): void {
    const held = this.entries.get(key);
    // Replaced, forgotten, or re-armed for another token.
    if (!held || held.token !== token) return;
    if (this.options.ownsWork?.(token)) {
      // Re-arm rather than poll: the next check is one idle interval away, so a
      // worker that finishes its work is still reaped on the same schedule.
      this.arm(key, token);
      return;
    }
    this.entries.delete(key);
    this.options.onIdle(key, token);
  }
}

/**
 * Remove and return the least recently used entry that may be evicted.
 *
 * A pool with a cap has to choose a victim when it is full: an adapter that
 * simply rejects the new worker leaves the pool stuck at capacity while the
 * entry it should have closed sits idle. `canEvict` keeps a busy entry out of
 * the choice, and `age` supplies the ordering — the caller knows whether that
 * is a last-used timestamp or a sequence number.
 */
export function evictLeastRecent<K, V>(
  entries: Map<K, V>,
  options: { age: (value: V) => number; canEvict?: (value: V) => boolean },
): [K, V] | undefined {
  let victim: [K, V] | undefined;
  for (const entry of entries) {
    if (options.canEvict && !options.canEvict(entry[1])) continue;
    if (!victim || options.age(entry[1]) < options.age(victim[1])) victim = entry;
  }
  if (victim) entries.delete(victim[0]);
  return victim;
}
