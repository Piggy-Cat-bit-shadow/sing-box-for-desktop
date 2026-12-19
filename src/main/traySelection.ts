import {
  SelectionLedger,
  type SelectionResponse,
  type SelectionSettlement,
  type SelectionSnapshot,
} from "../shared/selectionIdentity";

export interface SelectionRequest {
  readonly groupTag: string;
  readonly outboundTag: string;
  readonly requestId: bigint;
  readonly expectedRevision: bigint;
}

export interface SelectionLogger {
  warn(message: string): void;
  error(message: string, error?: unknown): void;
}

export interface TraySelectionOptions {
  /** Sends one selection, or returns undefined when no daemon client exists right now. */
  selectOutbound: (request: SelectionRequest) => Promise<SelectionResponse> | undefined;
  /** Something observable changed (settlement, failure, scope): rebuild the tray menu. */
  changed?: () => void;
  logger?: SelectionLogger;
}

/**
 * The tray's selection owner.
 *
 * It owns the process-lifetime ledger but binds it to the daemon session/Box scope on every
 * read: a menu rebuild for a new instance clears old pending attempts and old revision
 * high-water marks, and an answer captured in an old scope is refused by the ledger even if it
 * arrives after the rebuild. Extracted from tray.ts so the real selection action can be driven
 * with controlled promises and a fake clock-free transport, without Electron.
 */
export class TraySelection {
  private readonly ledger = new SelectionLedger();
  private readonly logger: SelectionLogger;
  private readonly options: TraySelectionOptions;

  constructor(options: TraySelectionOptions) {
    this.options = options;
    this.logger = options.logger ?? console;
  }

  adoptScope(scope: string): boolean {
    return this.ledger.adoptScope(scope);
  }

  pendingSelection(
    groupTag: string,
  ): { readonly requestId: bigint; readonly outboundTag: string } | null {
    return this.ledger.pendingSelection(groupTag);
  }

  appliedRevision(groupTag: string): bigint {
    return this.ledger.appliedRevision(groupTag);
  }

  /** Starts an attempt against `scope`; the previous scope's pending/revisions are discarded. */
  select(groupTag: string, outboundTag: string, scope: string): SelectionSnapshot {
    this.ledger.adoptScope(scope);
    const snapshot = this.ledger.begin(groupTag, outboundTag, scope);
    let answer: Promise<SelectionResponse> | undefined;
    try {
      answer = this.options.selectOutbound({
        groupTag,
        outboundTag,
        requestId: snapshot.requestId,
        expectedRevision: snapshot.expectedRevision,
      });
    } catch (error: unknown) {
      this.settleFailure(snapshot, error);
      return snapshot;
    }
    if (answer === undefined) {
      // Nothing was sent: the attempt is this (new) scope's latest, so it may release its own
      // pending entry, but there is no promise that will ever settle it.
      this.ledger.fail(snapshot, "the daemon is not connected");
      this.options.changed?.();
      return snapshot;
    }
    void answer.then(
      (response) => {
        const settlement = this.ledger.settle(snapshot, response);
        this.observeSettlement(snapshot, settlement, response);
        this.options.changed?.();
      },
      (error: unknown) => {
        this.settleFailure(snapshot, error);
      },
    );
    return snapshot;
  }

  private settleFailure(snapshot: SelectionSnapshot, error: unknown): void {
    const settlement = this.ledger.fail(snapshot, String(error));
    if (settlement.kind === "failed") {
      this.logger.error("select outbound:", error);
    }
    // ignored-older-request: a newer attempt or a newer service instance owns the row. Its
    // pending state and its error banner must not be touched by this retired attempt.
    this.options.changed?.();
  }

  private observeSettlement(
    snapshot: SelectionSnapshot,
    settlement: SelectionSettlement,
    response: SelectionResponse,
  ): void {
    if (settlement.kind === "unconfirmed") {
      this.logger.warn(`select outbound: ${settlement.reason}`);
    } else if (settlement.kind === "applied" && settlement.stale) {
      this.logger.warn(
        `select outbound: request ${snapshot.requestId} was applied against a group state this client had not seen`,
      );
    } else if (settlement.kind === "ignored-older-revision") {
      this.logger.warn(
        `select outbound: request ${snapshot.requestId} answered revision ${response.appliedRevision}, older than this scope already applied`,
      );
    }
  }
}
