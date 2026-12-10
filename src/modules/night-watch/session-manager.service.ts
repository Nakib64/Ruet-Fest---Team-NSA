import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { DomainHttpException } from '../../common/errors/domain.exception';
import { canonicalJson } from '../../common/utils/json-safety.util';
import { RuleCompilerService } from '../ai/rule-compiler.service';
import { CompiledRuleset } from '../rules/rule-ast.types';
import { EventValidator } from './event-validator';
import { NightSession } from './night-session';
import { ExecutionResult, SessionStartEvent } from './night-watch.types';

const ACK_RESULT: ExecutionResult = {
  status: 200,
  body: {
    decision: 'ACK',
    reason_codes: ['NONE'],
    matched_rules: [],
    actions: [],
  },
};

@Injectable()
export class SessionManagerService implements OnModuleDestroy {
  private readonly sessions = new Map<string, NightSession>();
  private readonly startingSessions = new Map<
    string,
    { canonical: string; promise: Promise<ExecutionResult> }
  >();

  constructor(
    private readonly validator: EventValidator,
    private readonly ruleCompiler: RuleCompilerService,
  ) {}

  onModuleDestroy(): void {
    for (const session of this.sessions.values()) {
      session.destroy();
    }
    this.sessions.clear();
  }

  async processEvent(rawBody: unknown): Promise<ExecutionResult> {
    const requestStartMs = Date.now();
    const event = this.validator.validateAndParse(rawBody);

    if (event.type === 'SESSION_START') {
      return this.handleSessionStart(event, rawBody, requestStartMs);
    }

    // If SESSION_START is still compiling concurrently, wait for it or reject unknown session
    const pendingStart = this.startingSessions.get(event.session_id);
    if (pendingStart) {
      await pendingStart.promise.catch(() => undefined);
    }

    const session = this.sessions.get(event.session_id);
    if (!session) {
      throw new DomainHttpException(400, 'UNKNOWN_SESSION');
    }

    return session.handleEvent(event, rawBody, requestStartMs);
  }

  private async handleSessionStart(
    event: SessionStartEvent,
    rawBody: unknown,
    requestStartMs: number,
  ): Promise<ExecutionResult> {
    const canonical = canonicalJson(rawBody);

    // Existing session? Delegate seq=1 to session for duplicate / mismatch handling
    const existing = this.sessions.get(event.session_id);
    if (existing) {
      return existing.handleEvent(event, rawBody, requestStartMs);
    }

    // Concurrent SESSION_START in flight?
    const inFlight = this.startingSessions.get(event.session_id);
    if (inFlight) {
      if (inFlight.canonical !== canonical) {
        throw new DomainHttpException(409, 'PAYLOAD_MISMATCH');
      }
      return inFlight.promise;
    }

    const startPromise = this.createSession(event, canonical, requestStartMs);
    this.startingSessions.set(event.session_id, { canonical, promise: startPromise });

    try {
      return await startPromise;
    } finally {
      this.startingSessions.delete(event.session_id);
    }
  }

  private async createSession(
    event: SessionStartEvent,
    canonical: string,
    requestStartMs: number,
  ): Promise<ExecutionResult> {
    let compiledRuleset: CompiledRuleset;
    let result: ExecutionResult;

    try {
      compiledRuleset = await this.ruleCompiler.compileRuleset(
        event.config.rules,
        requestStartMs + 7100,
      );
      result = ACK_RESULT;
    } catch (err) {
      if (err instanceof DomainHttpException && err.code === 'COMPILATION_FAILED') {
        // Rule Language §1.8: night exists with config and accounts, empty rules (default applies)
        compiledRuleset = {
          version: event.config.rules.version,
          default: { ...event.config.rules.default },
          rules: [],
        };
        result = { status: 422, body: { error: 'COMPILATION_FAILED' } };
      } else {
        throw err;
      }
    }

    const session = new NightSession(
      event.session_id,
      event.config,
      compiledRuleset,
      this.ruleCompiler,
    );
    session.recordInitialStart(canonical, result);
    this.sessions.set(event.session_id, session);
    return result;
  }
}
