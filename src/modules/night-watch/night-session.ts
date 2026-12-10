import { DomainHttpException } from '../../common/errors/domain.exception';
import { canonicalJson } from '../../common/utils/json-safety.util';
import { RuleCompilerService } from '../ai/rule-compiler.service';
import { MONEY_IN_TYPES, MONEY_OUT_TYPES } from '../rules/keyword-table';
import { CompiledRuleset } from '../rules/rule-ast.types';
import { evaluateRuleset } from '../rules/rule-evaluator';
import { parseDhakaTimestampMs } from './event-validator';
import { HistoryEntry, resolveFact } from './feature-calculator';
import {
  DecideSuccessResponse,
  ExecutionResult,
  FreezeAction,
  NightWatchEvent,
  ResponseReasonCode,
  SessionConfig,
} from './night-watch.types';

interface AccountState {
  accountId: string;
  customerId: string;
  availableBalance: number;
  frozen: boolean;
}

interface OpenHold {
  seq: number;
  accountId: string;
  amount: number;
  isInternalTransfer: boolean;
  targetAccountId?: string;
}

interface PendingDelivery {
  seq: number;
  event: NightWatchEvent;
  canonical: string;
  requestStartMs: number;
  resolve: (result: ExecutionResult) => void;
  reject: (err: unknown) => void;
}

const ACK_BODY: DecideSuccessResponse = {
  decision: 'ACK',
  reason_codes: ['NONE'],
  matched_rules: [],
  actions: [],
};

export class NightSession {
  public readonly sessionId: string;
  private readonly config: SessionConfig;
  private readonly accounts = new Map<string, AccountState>();
  private ruleset: CompiledRuleset;
  private readonly holdsByHour = new Map<string, number>();
  private readonly openHolds = new Map<number, OpenHold>();
  private readonly confirmedFraudPayees = new Set<string>();
  private readonly history: HistoryEntry[] = [];
  private readonly processedBySeq = new Map<number, NightWatchEvent>();
  private readonly completed = new Map<number, { canonical: string; result: ExecutionResult }>();
  private readonly skippedSeqs = new Set<number>();

  private nextSeq = 1;
  private executingSeq: number | null = null;
  private readonly pendingBuffer = new Map<number, PendingDelivery[]>();
  private readonly missingSlotTimers = new Map<number, NodeJS.Timeout>();
  private serialChain: Promise<void> = Promise.resolve();
  private destroyed = false;

  constructor(
    sessionId: string,
    config: SessionConfig,
    initialRuleset: CompiledRuleset,
    private readonly ruleCompiler: RuleCompilerService,
  ) {
    this.sessionId = sessionId;
    this.config = config;
    this.ruleset = initialRuleset;
    for (const acc of config.accounts) {
      this.accounts.set(acc.account_id, {
        accountId: acc.account_id,
        customerId: acc.customer_id,
        availableBalance: acc.balance,
        frozen: false,
      });
    }
  }

  hasAccount(accountId: string): boolean {
    return this.accounts.has(accountId);
  }

  validateAccountMembership(event: NightWatchEvent): void {
    if (MONEY_IN_TYPES.has(event.type) || MONEY_OUT_TYPES.has(event.type)) {
      if ('account_id' in event && !this.accounts.has(event.account_id)) {
        throw new DomainHttpException(400, 'UNKNOWN_ACCOUNT');
      }
      if (event.type === 'TRANSFER' && event.rail === 'INTERNAL') {
        if (!this.accounts.has(event.counterparty.account_id)) {
          throw new DomainHttpException(400, 'UNKNOWN_ACCOUNT');
        }
      }
    }
  }

  recordInitialStart(canonical: string, result: ExecutionResult): void {
    this.completed.set(1, { canonical, result });
    this.nextSeq = 2;
  }

  async handleEvent(
    event: NightWatchEvent,
    rawBody: unknown,
    requestStartMs = Date.now(),
  ): Promise<ExecutionResult> {
    this.validateAccountMembership(event);
    const canonical = canonicalJson(rawBody);
    const seq = event.seq;

    // Fast check against completed deliveries (idempotency or payload mismatch)
    const done = this.completed.get(seq);
    if (done) {
      if (done.canonical !== canonical) {
        throw new DomainHttpException(409, 'PAYLOAD_MISMATCH');
      }
      return done.result;
    }

    // Fast check against skipped/stale sequences
    if (this.skippedSeqs.has(seq) || (seq < this.nextSeq && this.executingSeq !== seq)) {
      throw new DomainHttpException(409, 'STALE_SEQ');
    }

    // Check against already buffered in-flight deliveries for the same seq
    const existingWaiters = this.pendingBuffer.get(seq);
    if (existingWaiters && existingWaiters.length > 0) {
      const first = existingWaiters[0]!;
      if (first.canonical !== canonical) {
        throw new DomainHttpException(409, 'PAYLOAD_MISMATCH');
      }
    }

    return new Promise<ExecutionResult>((resolve, reject) => {
      const delivery: PendingDelivery = { seq, event, canonical, requestStartMs, resolve, reject };
      const list = this.pendingBuffer.get(seq);
      if (list) {
        list.push(delivery);
      } else {
        this.pendingBuffer.set(seq, [delivery]);
        if (event.type === 'RULES_UPDATE' && seq > this.nextSeq) {
          // Pre-compile buffered future RULES_UPDATE immediately so out-of-order waves don't queue AI latency
          void this.ruleCompiler
            .compileRuleset(event.rules, requestStartMs + 7100)
            .catch(() => undefined);
        }
      }

      // If this seq was considered missing, cancel its gap timer immediately
      const existingTimer = this.missingSlotTimers.get(seq);
      if (existingTimer) {
        clearTimeout(existingTimer);
        this.missingSlotTimers.delete(seq);
      }

      // Ensure missing-slot timers exist for any gap k in [nextSeq, seq - 1]
      this.ensureGapTimersUpTo(seq - 1);

      // Enqueue sequential drain
      this.enqueueSerial(() => this.drainReady());
    });
  }

  destroy(): void {
    this.destroyed = true;
    for (const timer of this.missingSlotTimers.values()) {
      clearTimeout(timer);
    }
    this.missingSlotTimers.clear();
  }

  private ensureGapTimersUpTo(maxMissingSeq: number): void {
    const gapMs = this.config.gap_timeout_ms;
    for (let k = this.nextSeq; k <= maxMissingSeq; k += 1) {
      if (
        k === this.executingSeq ||
        this.completed.has(k) ||
        this.skippedSeqs.has(k) ||
        this.pendingBuffer.has(k) ||
        this.missingSlotTimers.has(k)
      ) {
        continue;
      }
      const timer = setTimeout(() => {
        this.missingSlotTimers.delete(k);
        if (this.destroyed) return;
        this.enqueueSerial(async () => {
          if (
            this.nextSeq <= k &&
            this.executingSeq !== k &&
            !this.completed.has(k) &&
            !this.pendingBuffer.has(k)
          ) {
            for (let m = this.nextSeq; m <= k; m += 1) {
              if (!this.completed.has(m) && !this.pendingBuffer.has(m) && this.executingSeq !== m) {
                this.skippedSeqs.add(m);
                const t = this.missingSlotTimers.get(m);
                if (t) {
                  clearTimeout(t);
                  this.missingSlotTimers.delete(m);
                }
              }
            }
            if (this.nextSeq <= k) {
              this.nextSeq = k + 1;
            }
            await this.drainReady();
          }
        });
      }, gapMs);

      if (typeof timer.unref === 'function') {
        timer.unref();
      }
      this.missingSlotTimers.set(k, timer);
    }
  }

  private enqueueSerial(task: () => Promise<void>): void {
    this.serialChain = this.serialChain.then(task).catch(() => undefined);
  }

  private async drainReady(): Promise<void> {
    while (!this.destroyed) {
      // Advance past any already-skipped slots
      while (this.skippedSeqs.has(this.nextSeq)) {
        this.nextSeq += 1;
      }

      const waiters = this.pendingBuffer.get(this.nextSeq);
      if (!waiters || waiters.length === 0) {
        break;
      }

      const seq = this.nextSeq;
      this.pendingBuffer.delete(seq);
      const timer = this.missingSlotTimers.get(seq);
      if (timer) {
        clearTimeout(timer);
        this.missingSlotTimers.delete(seq);
      }

      this.executingSeq = seq;
      const primary = waiters[0]!;
      let result: ExecutionResult;
      try {
        result = await this.executeSingleEvent(primary.event, primary.requestStartMs);
      } catch (err) {
        this.executingSeq = null;
        for (const w of waiters) {
          w.reject(err);
        }
        this.nextSeq = seq + 1;
        continue;
      }

      this.completed.set(seq, { canonical: primary.canonical, result });
      this.executingSeq = null;
      this.nextSeq = seq + 1;

      for (const w of waiters) {
        if (w.canonical === primary.canonical) {
          w.resolve(result);
        } else {
          w.reject(new DomainHttpException(409, 'PAYLOAD_MISMATCH'));
        }
      }
    }
  }

  private async executeSingleEvent(
    event: NightWatchEvent,
    requestStartMs: number,
  ): Promise<ExecutionResult> {
    const tsMs = parseDhakaTimestampMs(event.ts) ?? 0;

    if (event.type === 'RULES_UPDATE') {
      try {
        const deadlineMs = Math.max(Date.now() + 800, requestStartMs + 7200);
        this.ruleset = await this.ruleCompiler.compileRuleset(event.rules, deadlineMs);
        this.recordHistory(event, tsMs);
        return { status: 200, body: { ...ACK_BODY } };
      } catch (err) {
        if (err instanceof DomainHttpException && err.code === 'COMPILATION_FAILED') {
          // Rule Language §1.8: takes seq turn, previous ruleset stays in force, duplicates return 422
          return { status: 422, body: { error: 'COMPILATION_FAILED' } };
        }
        throw err;
      }
    }

    if (event.type === 'ANALYST_VERDICT') {
      this.applyAnalystVerdict(event.ref_seq, event.verdict);
      this.recordHistory(event, tsMs);
      return { status: 200, body: { ...ACK_BODY } };
    }

    if (MONEY_IN_TYPES.has(event.type)) {
      const acc = this.accounts.get((event as { account_id: string }).account_id)!;
      const amount = (event as { amount: number }).amount;
      acc.availableBalance += amount;
      this.recordHistory(event, tsMs);
      const body: DecideSuccessResponse = {
        decision: 'APPROVE',
        reason_codes: ['NONE'],
        matched_rules: [],
        actions: [],
        balance_after: acc.availableBalance,
        explanation: `APPROVE incoming ${event.type} of ${amount} Taka; new available balance is ${acc.availableBalance}.`,
      };
      return { status: 200, body: body as unknown as Record<string, unknown> };
    }

    if (MONEY_OUT_TYPES.has(event.type)) {
      return this.executeMoneyOut(event, tsMs);
    }

    // All other non-money events (LOGIN, SIM_SWAP, DEVICE_CHANGE, PASSWORD_RESET, BENEFICIARY_ADD, SESSION_END)
    this.recordHistory(event, tsMs);
    return { status: 200, body: { ...ACK_BODY } };
  }

  private executeMoneyOut(event: NightWatchEvent, tsMs: number): ExecutionResult {
    const accId = (event as { account_id: string }).account_id;
    const amount = (event as { amount: number }).amount;
    const acc = this.accounts.get(accId)!;
    const balBefore = acc.availableBalance;

    // Step 2: Frozen account
    if (acc.frozen) {
      this.recordHistory(event, tsMs);
      const body: DecideSuccessResponse = {
        decision: 'DECLINE',
        reason_codes: ['ACCOUNT_FROZEN'],
        matched_rules: [],
        actions: [],
        balance_after: acc.availableBalance,
        explanation: `DECLINE because account ${accId} is frozen (ACCOUNT_FROZEN).`,
      };
      return { status: 200, body: body as unknown as Record<string, unknown> };
    }

    // Step 3: Insufficient funds
    if (balBefore < amount) {
      this.recordHistory(event, tsMs);
      const body: DecideSuccessResponse = {
        decision: 'DECLINE',
        reason_codes: ['INSUFFICIENT_FUNDS'],
        matched_rules: [],
        actions: [],
        balance_after: acc.availableBalance,
        explanation: `DECLINE because available balance ${balBefore} is lower than amount ${amount} (INSUFFICIENT_FUNDS).`,
      };
      return { status: 200, body: body as unknown as Record<string, unknown> };
    }

    // Step 4: Rule engine
    const ruleResult = evaluateRuleset(this.ruleset, (factName) =>
      resolveFact(factName, {
        currentEvent: event,
        currentTsMs: tsMs,
        accountBalanceBefore: balBefore,
        confirmedFraudPayees: this.confirmedFraudPayees,
        history: this.history,
      }),
    );

    let finalDecision = ruleResult.decision;
    let finalReasons: ResponseReasonCode[] = [...ruleResult.reasonCodes];
    const matchedRules = [...ruleResult.matchedRules];
    let actions: FreezeAction[] = [];

    // Step 5: Hold capacity (Dhaka clock hour YYYY-MM-DDTHH)
    if (finalDecision === 'HOLD') {
      const hourBucket = event.ts.slice(0, 13);
      const used = this.holdsByHour.get(hourBucket) ?? 0;
      if (used >= this.config.hold_capacity_per_hour) {
        finalDecision = 'APPROVE';
        finalReasons = ['HOLD_CAPACITY_EXCEEDED'];
      } else {
        this.holdsByHour.set(hourBucket, used + 1);
      }
    }

    // Step 6: Freeze
    if (finalDecision === 'DECLINE' && ruleResult.shouldFreeze) {
      actions = [{ type: 'FREEZE', account_id: accId }];
      acc.frozen = true;
    }

    // Step 7: Apply money effect & record history
    if (finalDecision === 'APPROVE') {
      acc.availableBalance -= amount;
      if (event.type === 'TRANSFER' && event.rail === 'INTERNAL') {
        const target = this.accounts.get(event.counterparty.account_id);
        if (target) {
          target.availableBalance += amount;
        }
      }
    } else if (finalDecision === 'HOLD') {
      acc.availableBalance -= amount;
      this.openHolds.set(event.seq, {
        seq: event.seq,
        accountId: accId,
        amount,
        isInternalTransfer: event.type === 'TRANSFER' && event.rail === 'INTERNAL',
        targetAccountId:
          event.type === 'TRANSFER' && event.rail === 'INTERNAL'
            ? event.counterparty.account_id
            : undefined,
      });
    }

    this.recordHistory(event, tsMs);

    const factsSummary = Object.entries(ruleResult.reportedFacts)
      .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
      .join(', ');
    const ruleSummary = matchedRules.length > 0 ? matchedRules.join(',') : 'default';
    const explanation = `${finalDecision} by ${ruleSummary} (${finalReasons.join(', ')});${
      factsSummary.length > 0 ? ` facts: ${factsSummary}.` : ' no facts read.'
    }`;

    const body: DecideSuccessResponse = {
      decision: finalDecision,
      reason_codes: finalReasons,
      matched_rules: matchedRules,
      actions,
      balance_after: acc.availableBalance,
      facts: ruleResult.reportedFacts,
      explanation,
    };
    return { status: 200, body: body as unknown as Record<string, unknown> };
  }

  private applyAnalystVerdict(refSeq: number, verdict: 'FRAUD' | 'LEGIT'): void {
    const referenced = this.processedBySeq.get(refSeq);
    if (verdict === 'FRAUD' && referenced && referenced.type === 'TRANSFER') {
      this.confirmedFraudPayees.add(referenced.counterparty.account_id);
    }

    const hold = this.openHolds.get(refSeq);
    if (!hold) return;

    this.openHolds.delete(refSeq);
    const sender = this.accounts.get(hold.accountId);
    if (!sender) return;

    if (verdict === 'FRAUD') {
      sender.availableBalance += hold.amount;
    } else if (verdict === 'LEGIT') {
      if (hold.isInternalTransfer && hold.targetAccountId) {
        const receiver = this.accounts.get(hold.targetAccountId);
        if (receiver) {
          receiver.availableBalance += hold.amount;
        }
      }
    }
  }

  private recordHistory(event: NightWatchEvent, tsMs: number): void {
    this.processedBySeq.set(event.seq, event);
    this.history.push({ seq: event.seq, tsMs, event });
  }
}
