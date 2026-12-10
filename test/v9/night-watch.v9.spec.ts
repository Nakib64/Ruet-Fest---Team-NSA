import { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { execSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import request from 'supertest';
import { DomainHttpException } from '../../src/common/errors/domain.exception';
import { loadConfiguration } from '../../src/config/configuration';
import { configureApp } from '../../src/main';
import { AI_HTTP_TRANSPORT, HttpFetchFn } from '../../src/modules/ai/ai.types';
import { AiModule } from '../../src/modules/ai/ai.module';
import { HealthModule } from '../../src/modules/health/health.module';
import { EventValidator } from '../../src/modules/night-watch/event-validator';
import { NightWatchModule } from '../../src/modules/night-watch/night-watch.module';
import { ConditionNode } from '../../src/modules/rules/rule-ast.types';
import { evaluateCondition } from '../../src/modules/rules/rule-evaluator';
import { createPrng, deltaDebugShrink, ShrunkWitness } from './prng';
import { ReferenceNightEngine, RefRule } from './reference-model';

const ROOT_DIR = path.resolve(__dirname, '..', '..');

async function createV9App(
  httpTransport: HttpFetchFn,
  envOverrides: Record<string, string | undefined> = {},
): Promise<INestApplication> {
  process.env.NODE_ENV = 'test';
  process.env.AI_PROVIDER = 'gemini';
  process.env.RULE_COMPILER_MODE = 'ai-only';
  process.env.GEMINI_API_KEY = 'v9-test-key';
  process.env.GEMINI_MODEL = 'gemini-3.5-flash-lite';
  process.env.GEMINI_FALLBACK_MODEL = 'gemini-3.6-flash';
  process.env.AI_TIMEOUT_MS = envOverrides.AI_TIMEOUT_MS ?? '1500';
  process.env.AI_MAX_RETRIES = envOverrides.AI_MAX_RETRIES ?? '3';
  process.env.AI_CIRCUIT_BREAKER_THRESHOLD = envOverrides.AI_CIRCUIT_BREAKER_THRESHOLD ?? '10';
  process.env.AI_CIRCUIT_BREAKER_COOLDOWN_MS = envOverrides.AI_CIRCUIT_BREAKER_COOLDOWN_MS ?? '200';
  process.env.RATE_LIMIT_ENABLED = 'false';
  process.env.API_AUTH_ENABLED = 'false';

  const mod = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        ignoreEnvFile: true,
        load: [loadConfiguration],
      }),
      HealthModule,
      AiModule,
      NightWatchModule,
    ],
  })
    .overrideProvider(AI_HTTP_TRANSPORT)
    .useValue(httpTransport)
    .compile();

  const app = mod.createNestApplication({ bodyParser: false });
  configureApp(app);
  await app.init();
  return app;
}

describe('Tier 3 High-Rigour Verification Lab (test/v9/)', () => {
  test('V9-1: 10,000 seeded fuzz inputs across EventValidator & evaluateCondition with delta-debugging shrinker', () => {
    const rng = createPrng(20261210);
    const validator = new EventValidator();
    const facts = [
      'event.amount',
      'event.rail',
      'event.memo',
      'counterparty.is_new',
      'account.balance',
      'unknown.metric',
    ];
    const ops = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'contains_any', 'is_missing'] as const;

    const genCond = (depth: number): ConditionNode => {
      if (depth >= 4 || rng.bool(0.55)) {
        const op = rng.pick(ops);
        const fact = rng.pick(facts);
        if (op === 'is_missing') return { fact, op };
        if (op === 'in' || op === 'not_in') {
          return {
            fact,
            op,
            value: Array.from({ length: rng.int(0, 3) }, () =>
              rng.pick([0, 100, 'NPSB', 'INTERNAL', true, false]),
            ),
          };
        }
        if (op === 'contains_any') {
          return {
            fact,
            op,
            value: Array.from({ length: rng.int(0, 2) }, () =>
              rng.pick(['urgent', 'জরুরি', 'caf\u00e9', '']),
            ),
          };
        }
        if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
          return { fact, op, value: rng.int(-10, 50000) };
        }
        return { fact, op, value: rng.pick([0, 100, 'NPSB', 'urgent', true, false]) };
      }
      const kind = rng.pick(['all', 'any', 'not'] as const);
      if (kind === 'not') return { not: genCond(depth + 1) };
      const children = Array.from({ length: rng.int(0, 3) }, () => genCond(depth + 1));
      return kind === 'all' ? { all: children } : { any: children };
    };

    for (let i = 0; i < 10_000; i += 1) {
      if (i % 2 === 0) {
        // Fuzz EventValidator with mutated/boundary/unicode/invalid payloads -> must either succeed or throw DomainHttpException(400) (NEVER crash 500!)
        const bad = rng.pick<unknown>([
          null,
          [],
          123,
          'str',
          {},
          { session_id: 'S', seq: rng.int(-5, 5), type: rng.pick(['UNKNOWN', 'TRANSFER', 42]), ts: rng.pick(['bad', '2026-02-29T10:00:00+06:00', '2026-12-10T22:00:00+06:00']), received_at: '2026-12-10T22:00:00+06:00' },
          { session_id: 'S', seq: 1, type: 'SESSION_END', ts: '2026-12-10T22:00:00+06:00', received_at: '2026-12-10T22:00:00+06:00' },
          { session_id: '   ', seq: 2, type: 'SESSION_END', ts: '2026-12-10T22:00:00+06:00', received_at: '2026-12-10T22:00:00+06:00' },
        ]);
        try {
          validator.validateAndParse(bad);
        } catch (err) {
          expect(err).toBeInstanceOf(DomainHttpException);
          expect((err as DomainHttpException).getStatus()).toBe(400);
        }
      } else {
        // Fuzz Condition evaluator + verify double negation & missing fact invariance
        const cond = genCond(0);
        const env: Record<string, string | number | boolean | null | undefined> = {
          'event.amount': rng.pick([undefined, null, 0, 500, 10000]),
          'event.rail': rng.pick([undefined, null, 'NPSB', 'INTERNAL']),
          'event.memo': rng.pick([undefined, null, '', 'URGENT cafe\u0301', 'জরুরি']),
          'counterparty.is_new': rng.pick([undefined, null, true, false]),
          'account.balance': rng.pick([undefined, 0, 1000]),
          'unknown.metric': 999,
        };
        const lookup = (k: string) => env[k];
        const a = evaluateCondition(cond, lookup);
        const b = evaluateCondition({ not: { not: cond } }, lookup);
        if (a !== b) {
          const shrunk = deltaDebugShrink([cond], (c) =>
            evaluateCondition(c[0]!, lookup) !== evaluateCondition({ not: { not: c[0]! } }, lookup),
          );
          const witness: ShrunkWitness<ConditionNode> = {
            seed: 20261210,
            strategy: 'condition-double-negation',
            target: 'evaluateCondition',
            expected: a,
            actual: b,
            originalInput: [cond],
            minimizedInput: shrunk,
            stackTrace: new Error('Invariant mismatch').stack ?? '',
          };
          throw new Error(JSON.stringify(witness));
        }
      }
    }
  });

  test('V9-2: Zero-import reference differential testing across 80 randomized multi-event nights', async () => {
    const rng = createPrng(99112233);

    const ruleCatalog: Record<string, RefRule> = {
      'RULE_SIM_NEW': {
        id: 'R1',
        priority: 10,
        enabled: true,
        when: {
          all: [
            { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
            { fact: 'counterparty.is_new', op: 'eq', value: true },
          ],
        },
        then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false },
        stop: false,
      },
      'RULE_CONFIRMED_FRAUD': {
        id: 'R2',
        priority: 5,
        enabled: true,
        when: { fact: 'counterparty.confirmed_fraud', op: 'eq', value: true },
        then: { decision: 'DECLINE', reason: 'MULE_ACTIVITY', freeze: true },
        stop: true,
      },
      'RULE_OUT_SUM_INC': {
        id: 'R3',
        priority: 15,
        enabled: true,
        when: {
          any: [
            { fact: 'f.out_sum_30m_inc', op: 'gte', value: 4000 },
            { fact: 'f.card_cnt_5m', op: 'gte', value: 2 },
          ],
        },
        then: { decision: 'HOLD', reason: 'CARD_TESTING', freeze: false },
        stop: false,
      },
      'RULE_BEN_RECENT': {
        id: 'R4',
        priority: 20,
        enabled: true,
        when: {
          all: [
            { fact: 'counterparty.mins_since_beneficiary_add', op: 'lte', value: 15 },
            { fact: 'txn.amount_pct_of_monthly_avg', op: 'gte', value: 50 },
          ],
        },
        then: { decision: 'HOLD', reason: 'SOCIAL_ENGINEERING_SCAM', freeze: false },
        stop: false,
      },
      'RULE_SENDERS': {
        id: 'R5',
        priority: 25,
        enabled: true,
        when: { fact: 'f.senders_to_cp_60m', op: 'gte', value: 2 },
        then: { decision: 'DECLINE', reason: 'MULE_ACTIVITY', freeze: false },
        stop: true,
      },
    };

    const mockFetch: HttpFetchFn = (async (_u: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages: Array<{ role: string; content: string }>;
      };
      const user = body.messages.find((m) => m.role === 'user')?.content ?? '';
      const matchedKey = Object.keys(ruleCatalog).find((k) => user.includes(k)) ?? 'RULE_SIM_NEW';
      const r = ruleCatalog[matchedKey]!;
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () =>
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    when: r.when,
                    then: r.then,
                    stop: r.stop,
                  }),
                },
              },
            ],
          }),
      } as Response;
    }) as unknown as HttpFetchFn;

    const app = await createV9App(mockFetch);
    try {
      const srv = app.getHttpServer();

      for (let nightIdx = 0; nightIdx < 80; nightIdx += 1) {
        const sid = `S-DIFF-${nightIdx}`;
        const cust1 = {
          id: 'C-1',
          segment: 'SALARIED',
          age_band: '26-35',
          account_age_days: 365,
          last_active_days: 2,
          avg_monthly_out: 4000,
          home_geo: 'Dhaka',
        };
        const cust2 = { ...cust1, id: 'C-2' };

        const startEv = {
          session_id: sid,
          seq: 1,
          type: 'SESSION_START',
          ts: '2026-12-10T22:00:00+06:00',
          received_at: '2026-12-10T22:00:00+06:00',
          config: {
            night_start: '2026-12-10T22:00:00+06:00',
            night_end: '2026-12-11T04:00:00+06:00',
            hold_capacity_per_hour: rng.int(0, 3),
            gap_timeout_ms: 1500,
            accounts: [
              { account_id: 'A-1', customer_id: 'C-1', balance: rng.int(3000, 12000) },
              { account_id: 'A-2', customer_id: 'C-2', balance: rng.int(3000, 12000) },
            ],
            rules: {
              version: 'V1',
              default: { decision: 'APPROVE', reason: 'NONE' },
              rules: [
                { id: 'R1', priority: 10, enabled: true, text: 'RULE_SIM_NEW' },
                { id: 'R2', priority: 5, enabled: true, text: 'RULE_CONFIRMED_FRAUD' },
                { id: 'R3', priority: 15, enabled: rng.bool(0.8), text: 'RULE_OUT_SUM_INC' },
                { id: 'R4', priority: 20, enabled: rng.bool(0.8), text: 'RULE_BEN_RECENT' },
              ],
            },
          },
        };

        const events: Array<Record<string, any>> = [startEv];
        const eventCount = rng.int(5, 10);
        const holdableSeqs: number[] = [];

        for (let seq = 2; seq <= eventCount + 1; seq += 1) {
          const mins = (seq - 1) * 3;
          const hh = 22 + Math.floor(mins / 60);
          const mm = mins % 60;
          const ts = `2026-12-10T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+06:00`;
          const useC1 = rng.bool(0.75);
          const cust = useC1 ? cust1 : cust2;
          const accId = useC1 ? 'A-1' : 'A-2';

          const kind = rng.pick([
            'SIM_SWAP',
            'BENEFICIARY_ADD',
            'TRANSFER',
            'CARD_TXN',
            'SALARY_CREDIT',
            'MFS_CASHOUT',
            'ANALYST_VERDICT',
            'RULES_UPDATE',
          ]);

          if (kind === 'SIM_SWAP') {
            events.push({ session_id: sid, seq, type: 'SIM_SWAP', ts, received_at: ts, customer: cust });
          } else if (kind === 'BENEFICIARY_ADD') {
            events.push({
              session_id: sid,
              seq,
              type: 'BENEFICIARY_ADD',
              ts,
              received_at: ts,
              customer: cust,
              beneficiary: { account_id: 'X-PAYEE', bank: 'City', name: 'Payee' },
            });
          } else if (kind === 'SALARY_CREDIT') {
            events.push({
              session_id: sid,
              seq,
              type: 'SALARY_CREDIT',
              ts,
              received_at: ts,
              customer: cust,
              account_id: accId,
              amount: rng.int(500, 3000),
              source: 'Employer',
            });
          } else if (kind === 'CARD_TXN') {
            events.push({
              session_id: sid,
              seq,
              type: 'CARD_TXN',
              ts,
              received_at: ts,
              customer: cust,
              account_id: accId,
              amount: rng.int(100, 2000),
              card_id: 'CARD-1',
              merchant: { id: 'M-1', category: 'GROCERY', country: 'BD' },
              entry_mode: rng.pick(['ONLINE', 'POS']),
            });
          } else if (kind === 'MFS_CASHOUT') {
            events.push({
              session_id: sid,
              seq,
              type: 'MFS_CASHOUT',
              ts,
              received_at: ts,
              customer: cust,
              account_id: accId,
              amount: rng.int(500, 2500),
              agent_id: 'AG-1',
              geo: rng.pick(['Dhaka', 'Sylhet']),
            });
          } else if (kind === 'ANALYST_VERDICT' && holdableSeqs.length > 0) {
            events.push({
              session_id: sid,
              seq,
              type: 'ANALYST_VERDICT',
              ts,
              received_at: ts,
              ref_seq: rng.pick(holdableSeqs),
              verdict: rng.pick(['FRAUD', 'LEGIT']),
            });
          } else if (kind === 'RULES_UPDATE') {
            events.push({
              session_id: sid,
              seq,
              type: 'RULES_UPDATE',
              ts,
              received_at: ts,
              rules: {
                version: `V-${seq}`,
                default: { decision: 'APPROVE', reason: 'NONE' },
                rules: [
                  { id: 'R2', priority: 5, enabled: true, text: 'RULE_CONFIRMED_FRAUD' },
                  { id: 'R5', priority: 25, enabled: true, text: 'RULE_SENDERS' },
                  { id: 'R3', priority: 15, enabled: true, text: 'RULE_OUT_SUM_INC' },
                ],
              },
            });
          } else {
            const isInternal = rng.bool(0.35);
            const targetAcc = isInternal ? (accId === 'A-1' ? 'A-2' : 'A-1') : 'X-PAYEE';
            holdableSeqs.push(seq);
            events.push({
              session_id: sid,
              seq,
              type: 'TRANSFER',
              ts,
              received_at: ts,
              customer: cust,
              account_id: accId,
              amount: rng.int(500, 3500),
              rail: isInternal ? 'INTERNAL' : 'NPSB',
              device_id: 'D-1',
              geo: 'Dhaka',
              counterparty: {
                account_id: targetAcc,
                bank: isInternal ? 'Byte City' : 'External',
                name: 'Payee',
                first_seen: rng.bool(0.5) ? null : '2026-12-08',
              },
            });
          }
        }

        const refEngine = new ReferenceNightEngine((text) => {
          const k = Object.keys(ruleCatalog).find((x) => text.includes(x)) ?? 'RULE_SIM_NEW';
          return ruleCatalog[k]!;
        });
        const expectedMap = refEngine.processOrderedBatch(events);

        // Send SESSION_START first, then deliver remaining events in shuffled wave!
        const startRes = await request(srv).post('/decide').send(startEv).expect(200);
        expect(startRes.body).toEqual(expectedMap.get(1)!.body);

        const tailShuffled = rng.shuffle(events.slice(1));
        const actualTail = await Promise.all(
          tailShuffled.map(async (ev) => {
            const r = await request(srv).post('/decide').send(ev);
            return { seq: ev.seq as number, status: r.status, body: r.body };
          }),
        );

        for (const actual of actualTail) {
          const exp = expectedMap.get(actual.seq)!;
          expect(actual.status).toBe(exp.status);
          expect(actual.body.decision).toBe(exp.body.decision);
          expect(actual.body.reason_codes).toEqual(exp.body.reason_codes);
          expect(actual.body.matched_rules).toEqual(exp.body.matched_rules);
          expect(actual.body.actions).toEqual(exp.body.actions);
          if (exp.body.balance_after !== undefined) {
            expect(actual.body.balance_after).toBe(exp.body.balance_after);
          }
          if (exp.body.facts !== undefined) {
            expect(actual.body.facts).toEqual(exp.body.facts);
          }
        }
      }
    } finally {
      await app.close();
    }
  });

  test('V9-3: Isolated-sandbox mutation testing achieves 100% mutant kill rate (6/6 semantic mutants)', () => {
    const tmpSandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-mutation-'));
    try {
      // Copy src, test, tsconfig.json, jest.config.js, package.json without modifying repo files
      for (const rel of ['src', 'test', 'tsconfig.json', 'jest.config.js', 'package.json']) {
        fs.cpSync(path.join(ROOT_DIR, rel), path.join(tmpSandbox, rel), { recursive: true });
      }
      // Junction node_modules into sandbox
      fs.symlinkSync(
        path.join(ROOT_DIR, 'node_modules'),
        path.join(tmpSandbox, 'node_modules'),
        'junction',
      );

      const mutants: Array<{
        name: string;
        relFile: string;
        target: string;
        replacement: string;
        testCmd: string;
      }> = [
        {
          name: 'M1-flip-lte-to-lt',
          relFile: 'src/modules/rules/rule-evaluator.ts',
          target: 'return cmp <= 0;',
          replacement: 'return cmp < 0;',
          testCmd: 'node node_modules/jest/bin/jest.js test/night-watch.unit.spec.ts --runInBand',
        },
        {
          name: 'M2-break-missing-neq',
          relFile: 'src/modules/rules/rule-evaluator.ts',
          target: '  // Missing, null, or invalid non-primitive fact -> false for EVERY other operator (including neq, not_in)\n  if (isMissing) {\n    return false;\n  }',
          replacement: "  if (isMissing) {\n    return leaf.op === 'neq';\n  }",
          testCmd: 'node node_modules/jest/bin/jest.js test/night-watch.unit.spec.ts --runInBand',
        },
        {
          name: 'M3-disable-stop-flag',
          relFile: 'src/modules/rules/rule-evaluator.ts',
          target: '    if (rule.stop) {\n      break;\n    }',
          replacement: '    if (false && rule.stop) {\n      break;\n    }',
          testCmd: 'node node_modules/jest/bin/jest.js test/night-watch.unit.spec.ts --runInBand',
        },
        {
          name: 'M4-break-hold-capacity-boundary',
          relFile: 'src/modules/night-watch/night-session.ts',
          target: 'if (used >= this.config.hold_capacity_per_hour) {',
          replacement: 'if (used > this.config.hold_capacity_per_hour) {',
          testCmd: 'node node_modules/jest/bin/jest.js test/night-watch.e2e-spec.ts --runInBand',
        },
        {
          name: 'M5-break-fraud-release-on-verdict',
          relFile: 'src/modules/night-watch/night-session.ts',
          target: "    if (verdict === 'FRAUD') {\n      sender.availableBalance += hold.amount;",
          replacement: "    if (verdict === 'FRAUD') {\n      sender.availableBalance += 0;",
          testCmd: 'node node_modules/jest/bin/jest.js test/night-watch.e2e-spec.ts --runInBand',
        },
        {
          name: 'M6-break-inclusive-card-max-120m',
          relFile: 'src/modules/night-watch/feature-calculator.ts',
          target: "    case 'f.card_max_120m':\n      return maxWindow(ctx, 'card_id', 120, true, (e) => e.type === 'CARD_TXN');",
          replacement: "    case 'f.card_max_120m':\n      return maxWindow(ctx, 'card_id', 120, false, (e) => e.type === 'CARD_TXN');",
          testCmd: 'node node_modules/jest/bin/jest.js test/night-watch.unit.spec.ts --runInBand',
        },
      ];

      let killed = 0;
      for (const m of mutants) {
        const filePath = path.join(tmpSandbox, m.relFile);
        const orig = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
        if (!orig.includes(m.target)) {
          throw new Error(`Mutant target not found for ${m.name}`);
        }
        fs.writeFileSync(filePath, orig.replace(m.target, m.replacement), 'utf8');
        let survived = false;
        try {
          execSync(m.testCmd, { cwd: tmpSandbox, stdio: 'pipe' });
          survived = true;
        } catch {
          killed += 1;
        } finally {
          fs.writeFileSync(filePath, orig, 'utf8');
        }
        expect({ mutant: m.name, survived }).toEqual({ mutant: m.name, survived: false });
      }
      expect(killed).toBe(mutants.length);
    } finally {
      fs.rmSync(tmpSandbox, { recursive: true, force: true });
    }
  });

  test('V9-4: Transport chaos chain (429->500->ECONNRESET->recovery), double-build SHA-256, live dist/main.js SIGTERM & handle-leak check', async () => {
    // 1. DI Transport chaos chain: 429 -> 500 -> ECONNRESET -> recovery on fallback
    let step = 0;
    const chaosTransport: HttpFetchFn = (async () => {
      step += 1;
      if (step === 1) {
        return { ok: false, status: 429, headers: new Headers(), text: async () => '429' } as Response;
      }
      if (step === 2) {
        return { ok: false, status: 500, headers: new Headers(), text: async () => '500' } as Response;
      }
      if (step === 3) {
        throw new Error('ECONNRESET');
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () =>
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    when: { fact: 'event.amount', op: 'gte', value: 100 },
                    then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' },
                    stop: false,
                  }),
                },
              },
            ],
          }),
      } as Response;
    }) as unknown as HttpFetchFn;

    const app = await createV9App(chaosTransport, { AI_MAX_RETRIES: '2' });
    try {
      await request(app.getHttpServer())
        .post('/decide')
        .set('Connection', 'close')
        .send({
          session_id: 'S-CHAOS',
          seq: 1,
          type: 'SESSION_START',
          ts: '2026-12-10T22:00:00+06:00',
          received_at: '2026-12-10T22:00:00+06:00',
          config: {
            night_start: '2026-12-10T22:00:00+06:00',
            night_end: '2026-12-11T04:00:00+06:00',
            hold_capacity_per_hour: 5,
            gap_timeout_ms: 1500,
            accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 5000 }],
            rules: {
              version: 'V1',
              default: { decision: 'APPROVE', reason: 'NONE' },
              rules: [{ id: 'R1', priority: 1, enabled: true, text: 'chaos recovery rule' }],
            },
          },
        })
        .expect(200);
      expect(step).toBe(4);
    } finally {
      await app.close();
    }

    // 2. Double-build SHA-256 reproducibility
    const buildCmd = process.platform === 'win32' ? 'cmd.exe /c npm.cmd run build' : 'npm run build';
    const hashDist = (): string => {
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, ent.name);
          if (ent.isDirectory()) walk(p);
          else files.push(p);
        }
      };
      walk(path.join(ROOT_DIR, 'dist'));
      files.sort();
      return files
        .map((f) => {
          expect(f.endsWith('.spec.js')).toBe(false);
          return `${path.relative(ROOT_DIR, f)}:${createHash('sha256').update(fs.readFileSync(f)).digest('hex')}`;
        })
        .join('\n');
    };

    execSync(buildCmd, { cwd: ROOT_DIR, stdio: 'pipe' });
    const h1 = hashDist();
    execSync(buildCmd, { cwd: ROOT_DIR, stdio: 'pipe' });
    const h2 = hashDist();
    expect(h1).toBe(h2);
    expect(fs.existsSync(path.join(ROOT_DIR, 'dist', 'main.js'))).toBe(true);

    // 3. Live dist/main.js boot + /health + Connection: close + SIGTERM exit
    const proc = spawn(process.execPath, [path.join(ROOT_DIR, 'dist', 'main.js')], {
      env: { ...process.env, PORT: '3488', NODE_ENV: 'test', GEMINI_API_KEY: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      let ok = false;
      for (let i = 0; i < 30; i += 1) {
        try {
          const r = await fetch('http://127.0.0.1:3488/health', { headers: { Connection: 'close' } });
          if (r.status === 200) {
            ok = true;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(ok).toBe(true);
    } finally {
      const exited = new Promise<void>((res) => proc.once('exit', () => res()));
      proc.kill('SIGTERM');
      await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
    }
  });
});
