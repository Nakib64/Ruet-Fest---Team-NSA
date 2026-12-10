import { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import * as fc from 'fast-check';
import request from 'supertest';
import { loadConfiguration } from '../../src/config/configuration';
import { configureApp } from '../../src/main';
import { AI_HTTP_TRANSPORT, HttpFetchFn } from '../../src/modules/ai/ai.types';
import { AiModule } from '../../src/modules/ai/ai.module';
import { HealthModule } from '../../src/modules/health/health.module';
import { NightWatchModule } from '../../src/modules/night-watch/night-watch.module';
import { evaluateCondition } from '../../src/modules/rules/rule-evaluator';
import { ConditionNode } from '../../src/modules/rules/rule-ast.types';

const MOCK_FETCH: HttpFetchFn = (async () => ({
  ok: true,
  status: 200,
  headers: new Headers(),
  text: async () =>
    JSON.stringify({
      choices: [
        {
          message: {
            content: JSON.stringify({
              when: {
                all: [
                  { fact: 'f.out_count_10m', op: 'gte', value: 2 },
                  { fact: 'event.amount', op: 'gt', value: 500 },
                ],
              },
              then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' },
              stop: false,
            }),
          },
        },
      ],
    }),
})) as unknown as HttpFetchFn;

async function createAdvApp(): Promise<INestApplication> {
  process.env.NODE_ENV = 'test';
  process.env.AI_PROVIDER = 'gemini';
  process.env.GEMINI_API_KEY = 'test-key';
  process.env.AI_TIMEOUT_MS = '1500';

  const moduleRef = await Test.createTestingModule({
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
    .useValue(MOCK_FETCH)
    .compile();

  const app = moduleRef.createNestApplication({ bodyParser: false });
  configureApp(app);
  await app.init();
  return app;
}

describe('Tier 2 Property-Based & Handle-Leak Verification', () => {
  test('Property: 1,000 seeded Boolean/missing-fact rule evaluator invariants', () => {
    const factsPool = ['event.amount', 'event.rail', 'counterparty.is_new', 'unknown.foo'];
    const condArb: fc.Arbitrary<ConditionNode> = fc.letrec((tie) => ({
      cond: fc.oneof(
        { depthSize: 'small' },
        fc.record({
          fact: fc.constantFrom(...factsPool),
          op: fc.constantFrom('eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is_missing'),
          value: fc.oneof(fc.integer({ min: -10, max: 1000 }), fc.string(), fc.boolean()),
        }) as fc.Arbitrary<ConditionNode>,
        fc.record({ not: tie('cond') }) as fc.Arbitrary<ConditionNode>,
        fc.record({ all: fc.array(tie('cond'), { maxLength: 3 }) }) as fc.Arbitrary<ConditionNode>,
        fc.record({ any: fc.array(tie('cond'), { maxLength: 3 }) }) as fc.Arbitrary<ConditionNode>,
      ),
    })).cond;

    fc.assert(
      fc.property(
        condArb,
        fc.option(fc.integer({ min: 0, max: 500 }), { nil: undefined }),
        fc.option(fc.constantFrom('NPSB', 'RTGS', 'INTERNAL'), { nil: undefined }),
        fc.option(fc.boolean(), { nil: undefined }),
        (cond, amount, rail, isNew) => {
          const lookup = (k: string) => {
            if (k === 'event.amount') return amount;
            if (k === 'event.rail') return rail;
            if (k === 'counterparty.is_new') return isNew;
            return undefined;
          };

          const v = evaluateCondition(cond, lookup);
          const doubleNot = evaluateCondition({ not: { not: cond } }, lookup);
          expect(typeof v).toBe('boolean');
          expect(doubleNot).toBe(v);
        },
      ),
      { numRuns: 1000, seed: 20261210 },
    );
  });

  test('Property: Out-of-order wave permutation invariance & ledger conservation across 40 shuffled nights', async () => {
    const app = await createAdvApp();
    try {
      const srv = app.getHttpServer();
      let counter = 0;

      await fc.assert(
        fc.asyncProperty(
          fc.array(
            fc.record({
              kind: fc.constantFrom<'IN' | 'OUT'>('IN', 'OUT'),
              amount: fc.integer({ min: 100, max: 2000 }),
            }),
            { minLength: 3, maxLength: 6 },
          ),
          fc.integer({ min: 1, max: 1000000 }),
          async (txns, permSeed) => {
            counter += 1;
            const sessOrdered = `S-ORD-${counter}`;
            const sessShuffled = `S-SHUF-${counter}`;
            const startBal = 5000;

            const makeInit = (sid: string) => ({
              session_id: sid,
              seq: 1,
              type: 'SESSION_START',
              ts: '2026-12-10T22:00:00+06:00',
              received_at: '2026-12-10T22:00:00+06:00',
              config: {
                night_start: '2026-12-10T22:00:00+06:00',
                night_end: '2026-12-11T04:00:00+06:00',
                hold_capacity_per_hour: 10,
                gap_timeout_ms: 1500,
                accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: startBal }],
                rules: {
                  version: 'V1',
                  default: { decision: 'APPROVE', reason: 'NONE' },
                  rules: [{ id: 'R-M', priority: 1, enabled: true, text: 'hold rule' }],
                },
              },
            });

            await request(srv).post('/decide').send(makeInit(sessOrdered)).expect(200);
            await request(srv).post('/decide').send(makeInit(sessShuffled)).expect(200);

            const makeEvents = (sid: string) =>
              txns.map((t, idx) => {
                const seq = idx + 2;
                const ts = `2026-12-10T22:01:${String(seq).padStart(2, '0')}+06:00`;
                if (t.kind === 'IN') {
                  return {
                    session_id: sid,
                    seq,
                    type: 'SALARY_CREDIT',
                    ts,
                    received_at: ts,
                    customer: {
                      id: 'C-1',
                      segment: 'SALARIED',
                      age_band: '26-35',
                      account_age_days: 100,
                      last_active_days: 1,
                      avg_monthly_out: 10000,
                      home_geo: 'Dhaka',
                    },
                    account_id: 'A-1',
                    amount: t.amount,
                    source: 'Corp',
                  };
                }
                return {
                  session_id: sid,
                  seq,
                  type: 'BILL_PAY',
                  ts,
                  received_at: ts,
                  customer: {
                    id: 'C-1',
                    segment: 'SALARIED',
                    age_band: '26-35',
                    account_age_days: 100,
                    last_active_days: 1,
                    avg_monthly_out: 10000,
                    home_geo: 'Dhaka',
                  },
                  account_id: 'A-1',
                  amount: t.amount,
                  biller_category: 'ELECTRICITY',
                };
              });

            const orderedEvents = makeEvents(sessOrdered);
            const orderedResults: Array<{ seq: number; body: Record<string, unknown> }> = [];
            for (const ev of orderedEvents) {
              const r = await request(srv).post('/decide').send(ev).expect(200);
              expect(r.body.balance_after).toBeGreaterThanOrEqual(0);
              orderedResults.push({ seq: ev.seq, body: r.body });
            }

            // Deterministic permutation
            const shuffledEvents = [...makeEvents(sessShuffled)];
            let s = permSeed;
            for (let i = shuffledEvents.length - 1; i > 0; i -= 1) {
              s = (s * 1664525 + 1013904223) >>> 0;
              const j = s % (i + 1);
              [shuffledEvents[i], shuffledEvents[j]] = [shuffledEvents[j]!, shuffledEvents[i]!];
            }

            const shuffledResponses = await Promise.all(
              shuffledEvents.map(async (ev) => {
                const r = await request(srv).post('/decide').send(ev).expect(200);
                return { seq: ev.seq, body: r.body };
              }),
            );
            shuffledResponses.sort((a, b) => a.seq - b.seq);

            expect(shuffledResponses).toEqual(orderedResults);
          },
        ),
        { numRuns: 40, seed: 20261211 },
      );
    } finally {
      await app.close();
    }
  });
});
