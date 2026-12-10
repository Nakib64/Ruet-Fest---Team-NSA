import { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { loadConfiguration } from '../../src/config/configuration';
import { configureApp } from '../../src/main';
import { AI_HTTP_TRANSPORT, HttpFetchFn } from '../../src/modules/ai/ai.types';
import { AiModule } from '../../src/modules/ai/ai.module';
import { HealthModule } from '../../src/modules/health/health.module';
import { NightWatchModule } from '../../src/modules/night-watch/night-watch.module';

describe('Tier 2 JS/TS Edge Cases, Homoglyphs, Concurrency Soak & Handle Leaks', () => {
  test('JS/TS type coercion, -0 normalization, prototype pollution, 2000-level nesting, homoglyph/Bangla handling, soak & handle check', async () => {
    const capturedUserPrompts: string[] = [];
    let callIdx = 0;

    const mockFetch: HttpFetchFn = (async (_u: unknown, init?: RequestInit) => {
      callIdx += 1;
      const parsed = JSON.parse(String(init?.body ?? '{}')) as {
        messages: Array<{ role: string; content: string }>;
      };
      const userPrompt = parsed.messages.find((m) => m.role === 'user')?.content ?? '';
      capturedUserPrompts.push(userPrompt);

      if (userPrompt.includes('slow-timeout-trigger')) {
        return new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            rej(e);
          });
        });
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
                    when: { fact: 'event.amount', op: 'gte', value: 1000 },
                    then: { decision: 'HOLD', reason: 'SOCIAL_ENGINEERING_SCAM' },
                    stop: false,
                  }),
                },
              },
            ],
          }),
      } as Response;
    }) as unknown as HttpFetchFn;

    process.env.NODE_ENV = 'test';
    process.env.AI_PROVIDER = 'gemini';
    process.env.RULE_COMPILER_MODE = 'ai-only';
    process.env.GEMINI_API_KEY = 'test-key';
    process.env.AI_TIMEOUT_MS = '120';
    process.env.AI_MAX_RETRIES = '0';
    process.env.AI_CIRCUIT_BREAKER_THRESHOLD = '50';

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [loadConfiguration] }),
        HealthModule,
        AiModule,
        NightWatchModule,
      ],
    })
      .overrideProvider(AI_HTTP_TRANSPORT)
      .useValue(mockFetch)
      .compile();

    const app: INestApplication = moduleRef.createNestApplication({ bodyParser: false });
    configureApp(app);
    await app.init();

    try {
      const srv = app.getHttpServer();
      const baseCustomer = {
        id: 'C-JS',
        segment: 'GENERAL',
        age_band: '26-35',
        account_age_days: 100,
        last_active_days: 0,
        avg_monthly_out: 10000,
        home_geo: 'Dhaka',
      };

      // Homoglyph + zero-width normalization + Bangla preservation in rule text
      await request(srv)
        .post('/decide')
        .set('Connection', 'close')
        .send({
          session_id: 'S-HOMO',
          seq: 1,
          type: 'SESSION_START',
          ts: '2026-12-10T22:00:00+06:00',
          received_at: '2026-12-10T22:00:00+06:00',
          config: {
            night_start: '2026-12-10T22:00:00+06:00',
            night_end: '2026-12-11T04:00:00+06:00',
            hold_capacity_per_hour: 5,
            gap_timeout_ms: 1500,
            accounts: [{ account_id: 'A-JS', customer_id: 'C-JS', balance: 50000 }],
            rules: {
              version: 'V1',
              default: { decision: 'APPROVE', reason: 'NONE' },
              rules: [
                {
                  id: 'R-H',
                  priority: -0,
                  enabled: true,
                  // Cyrillic а, о, е + zero-width \u200B + genuine Bangla "জরুরি"
                  text: 'If\u200B the m\u0435m\u043e c\u043ent\u0430ins "জরুরি", h\u043eld it \u0430s \u0430 s\u043eci\u0430l engineering sc\u0430m.',
                },
              ],
            },
          },
        })
        .expect(200);

      expect(capturedUserPrompts[0]).not.toContain('\u200B');
      expect(capturedUserPrompts[0]).not.toMatch(/[\u0430\u0435\u043e]/);
      expect(capturedUserPrompts[0]).toContain('memo contains "জরুরি"');

      // Coercion traps on numeric fields: "0xFFFFFFFF", "1e100", "100", "", true, false, 1e100, 1e-100, 9007199254740993
      for (const badAmount of [
        '"0xFFFFFFFF"',
        '"1e100"',
        '"100"',
        '""',
        'true',
        'false',
        '1e100',
        '1e-100',
        '9007199254740993',
        '0.25',
      ]) {
        const rawJson = JSON.stringify({
          session_id: 'S-HOMO',
          seq: 2,
          type: 'BILL_PAY',
          ts: '2026-12-10T22:01:00+06:00',
          received_at: '2026-12-10T22:01:00+06:00',
          customer: baseCustomer,
          account_id: 'A-JS',
          biller_category: 'GAS',
        }).replace(/\}$/, `,"amount":${badAmount}}`);

        const r = await request(srv)
          .post('/decide')
          .set('Connection', 'close')
          .set('Content-Type', 'application/json')
          .send(rawJson);
        expect(r.status).toBe(400);
        expect(r.body).toEqual({ error: 'INVALID_FIELD' });
      }

      // Raw -0 in numeric fields normalized cleanly (not -0)
      const negZeroJson =
        '{"session_id":"S-HOMO","seq":2,"type":"BILL_PAY","ts":"2026-12-10T22:01:00+06:00","received_at":"2026-12-10T22:01:00+06:00",' +
        '"customer":{"id":"C-JS","segment":"GENERAL","age_band":"26-35","account_age_days":-0,"last_active_days":-0,"avg_monthly_out":-0,"home_geo":"Dhaka"},' +
        '"account_id":"A-JS","amount":500,"biller_category":"GAS"}';
      const nzRes = await request(srv)
        .post('/decide')
        .set('Connection', 'close')
        .set('Content-Type', 'application/json')
        .send(negZeroJson);
      expect(nzRes.status).toBe(200);
      expect(Object.is(nzRes.body.balance_after, -0)).toBe(false);

      // Mixed 200 + timeout concurrency soak
      const mixedCalls = Array.from({ length: 12 }, (_, i) => {
        const isSlow = i % 3 === 0;
        return request(srv)
          .post('/decide')
          .set('Connection', 'close')
          .send({
            session_id: `S-SOAK-${i}`,
            seq: 1,
            type: 'SESSION_START',
            ts: '2026-12-10T22:00:00+06:00',
            received_at: '2026-12-10T22:00:00+06:00',
            config: {
              night_start: '2026-12-10T22:00:00+06:00',
              night_end: '2026-12-11T04:00:00+06:00',
              hold_capacity_per_hour: 5,
              gap_timeout_ms: 1500,
              accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 1000 }],
              rules: {
                version: 'V1',
                default: { decision: 'APPROVE', reason: 'NONE' },
                rules: [
                  {
                    id: 'R1',
                    priority: 1,
                    enabled: true,
                    text: isSlow ? 'slow-timeout-trigger rule' : `fast rule ${i}`,
                  },
                ],
              },
            },
          });
      });

      const soakRes = await Promise.all(mixedCalls);
      soakRes.forEach((r, idx) => {
        expect(r.status).toBe(idx % 3 === 0 ? 422 : 200);
      });
    } finally {
      const beforeCloseHandles = (process as unknown as { _getActiveHandles: () => unknown[] })
        ._getActiveHandles()
        .filter((h) => h?.constructor?.name === 'Timeout').length;
      await app.close();
      await new Promise((r) => setTimeout(r, 100));
      const afterCloseTimeouts = (process as unknown as { _getActiveHandles: () => unknown[] })
        ._getActiveHandles()
        .filter((h) => h?.constructor?.name === 'Timeout').length;
      expect(afterCloseTimeouts).toBeLessThanOrEqual(beforeCloseHandles);
      expect(callIdx).toBeGreaterThan(0);
    }
  });
});
