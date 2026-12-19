/**
 * The identity boundary for daemon-session / Box-instance state in the desktop shell.
 *
 * The main process outlives many daemon connections and many Boxes. `Selector.selectionRevision`
 * does not: it counts selections inside one Box and restarts at zero when the Box is rebuilt.
 * This tracker turns the lifecycle edges the daemon state already observes into a scope string
 * that selection attempts capture. It is deliberately boolean-driven (no Electron, no generated
 * enums) so the reload / restart / remote-switch boundaries are testable under `node --test`.
 */
export class DaemonScope {
  private generation = 0;

  get current(): string {
    return String(this.generation);
  }

  /** A daemon connection session was established (first connect, reconnect or remote switch). */
  sessionStarted(): boolean {
    this.generation += 1;
    return true;
  }

  /** The service-status stream ended for this session. */
  sessionEnded(): boolean {
    this.generation += 1;
    return true;
  }

  /** Service status moved from STARTED to anything else (reload passes through STARTING). */
  statusChanged(wasStarted: boolean, isStarted: boolean): boolean {
    if (wasStarted && !isStarted) {
      this.generation += 1;
      return true;
    }
    return false;
  }

  /** The groups stream went from a populated snapshot to empty (or ended with rows). */
  groupsChanged(hadGroups: boolean, hasGroups: boolean): boolean {
    if (hadGroups && !hasGroups) {
      this.generation += 1;
      return true;
    }
    return false;
  }
}
