/**
 * The identity boundary for the Box instance whose selector revisions are in play.
 *
 * The main process outlives many daemon connections and many Boxes. `Selector.selectionRevision`
 * does not: it counts selections inside one Box and restarts at zero when the Box is rebuilt.
 * Reopening a status stream against the SAME running Box (a transport reconnect or a status
 * resubscription) is not a new identity, so it must not invalidate in-flight tray attempts or
 * drop their revision baseline. The daemon names the running Box with `GetStartedAt()`.
 *
 * `observeStatus` deliberately has no Electron or generated-enum dependency, so the whole
 * contract can be driven under `node --test` and by the real-gRPC session test.
 */
export class DaemonScope {
  private generation = 0;
  private observed = false;
  private lastStarted = false;
  private instanceStartedAt: bigint | null = null;

  get current(): string {
    return String(this.generation);
  }

  /** True when the running Box was named by GetStartedAt and can be compared. */
  get instanceNamed(): boolean {
    return this.instanceStartedAt !== null;
  }

  /**
   * Feeds one ServiceStatus snapshot from a status subscription.
   *
   * `startedAt` is what GetStartedAt returned for this message:
   *   - a positive bigint names the running Box;
   *   - null means the daemon reported no running Box (zero time);
   *   - undefined means the peer could not name its instance (old daemon, RPC failed).
   *
   * `freshSubscription` is true for the first message of a new status stream. Returns whether
   * the scope moved.
   */
  observeStatus(
    isStarted: boolean,
    startedAt: bigint | null | undefined,
    freshSubscription: boolean,
  ): boolean {
    const leftStarted = this.lastStarted && !isStarted;
    let bump = !this.observed || leftStarted;
    if (freshSubscription) {
      if (startedAt === undefined) {
        // A peer that predates GetStartedAt cannot name its Box: keep the conservative rule,
        // every fresh status subscription may be a different instance.
        bump = true;
      } else if (isStarted && startedAt !== null && startedAt > 0n) {
        bump = bump || (this.instanceStartedAt !== null && startedAt !== this.instanceStartedAt);
      }
    }
    if (leftStarted) {
      // The next Box has a new start stamp; the transition already opened its scope.
      this.instanceStartedAt = null;
    } else if (isStarted) {
      if (startedAt !== undefined && startedAt !== null && startedAt > 0n) {
        this.instanceStartedAt = startedAt;
      }
    } else {
      // A failed reload keeps the previous stamp; no Box is running while not STARTED.
      this.instanceStartedAt = null;
    }
    this.observed = true;
    this.lastStarted = isStarted;
    if (bump) {
      this.generation += 1;
    }
    return bump;
  }
}
