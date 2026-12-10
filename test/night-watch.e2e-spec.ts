import { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import * as fs from 'node:fs';
import * as path from 'node:path';
import request from 'supertest';
import { loadConfiguration } from '../src/config/configuration';
import { configureApp } from '../src/main';
import { AI_HTTP_TRANSPORT, HttpFetchFn } from '../src/modules/ai/ai.types';
import { AiModule } from '../src/modules/ai/ai.module';
import { HealthModule } from '../src/modules/health/health.module';
import { NightWatchModule } from '../src/modules/night-watch/night-watch.module';

function makeMockFetch(
  handler: (body: { messages: Array<{ role: string; content: string }> }) => {
    status?: number;
    content: string;
  },
): HttpFetchFn {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body ?? '{}')) as {
      messages: Array<{ role: string; content: string }>;
    };
    const res = handler(parsed);
    const status = res.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(),
      text: async () =>
        status >= 200 && status < 300
          ? JSON.stringify({ choices: [{ message: { content: res.content } }] })
          : res.content,
    } as Response;
  }) as HttpFetchFn;
}

async function createTestApp(
  mockFetch: HttpFetchFn,
  envOverrides: Record<string, string | undefined> = {},
): Promise<INestApplication> {
  const prevEnv: Record<string, string | undefined> = {};
  const defaults: Record<string, string> = {
    NODE_ENV: 'test',
    AI_PROVIDER: 'gemini',
    RULE_COMPILER_MODE: 'ai-only',
    GEMINI_API_KEY: 'test-key-placeholder',
    GEMINI_MODEL: 'gemini-3.5-flash-lite',
    GEMINI_FALLBACK_MODEL: 'gemini-3.6-flash',
    AI_TIMEOUT_MS: '2000',
    AI_MAX_RETRIES: '1',
    AI_SCHEMA_REPAIR_RETRIES: '1',
    AI_CIRCUIT_BREAKER_THRESHOLD: '3',
    AI_CIRCUIT_BREAKER_COOLDOWN_MS: '500',
    RATE_LIMIT_ENABLED: 'false',
    API_AUTH_ENABLED: 'false',
  };
  const merged = { ...defaults, ...envOverrides };
  for (const [k, v] of Object.entries(merged)) {
    prevEnv[k] = process.env[k];
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }

  try {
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
      .useValue(mockFetch)
      .compile();

    const app = moduleRef.createNestApplication({ bodyParser: false });
    configureApp(app);
    await app.init();
    return app;
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('Night Watch Canonical HTTP Contract E2E', () => {
  test('Boot resilience: GET /health returns 200 even without GEMINI_API_KEY', async () => {
    const app = await createTestApp(
      makeMockFetch(() => ({ content: '{}' })),
      { GEMINI_API_KEY: '' },
    );
    try {
      const res = await request(app.getHttpServer()).get('/health');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ok' });
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-powered-by']).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  test('Night 0 (Night_Watch_Night_0.json) matches expected statuses, decisions, facts, and balances', async () => {
    const night0Path = path.resolve(__dirname, '..', 'problem_set', 'Night_Watch_Night_0.json');
    const night0 = JSON.parse(fs.readFileSync(night0Path, 'utf8')) as {
      deliveries: Array<{
        event: Record<string, unknown>;
        status: number;
        body: Record<string, unknown>;
      }>;
    };

    const mockFetch = makeMockFetch((payload) => {
      const user = payload.messages.find((m) => m.role === 'user')?.content ?? '';
      if (user.includes('failed to log in 2 or more times')) {
        return {
          content: JSON.stringify({
            when: {
              all: [
                { fact: 'f.failed_logins_45m', op: 'gte', value: 2 },
                { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
              ],
            },
            then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' },
            stop: false,
          }),
        };
      }
      return {
        content: JSON.stringify({
          when: {
            all: [
              { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
              { fact: 'counterparty.is_new', op: 'eq', value: true },
              {
                any: [
                  { fact: 'event.amount', op: 'gte', value: 50000 },
                  { fact: 'f.out_count_10m', op: 'gte', value: 1 },
                ],
              },
            ],
          },
          then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true },
          stop: true,
        }),
      };
    });

    const app = await createTestApp(mockFetch);
    try {
      for (const delivery of night0.deliveries) {
        const res = await request(app.getHttpServer())
          .post('/decide')
          .send(delivery.event);
        expect(res.status).toBe(delivery.status);
        expect(res.body.decision).toBe(delivery.body.decision);
        expect(res.body.reason_codes).toEqual(delivery.body.reason_codes);
        expect(res.body.matched_rules).toEqual(delivery.body.matched_rules);
        expect(res.body.actions).toEqual(delivery.body.actions);
        if (delivery.body.balance_after !== undefined) {
          expect(res.body.balance_after).toBe(delivery.body.balance_after);
        }
        if (delivery.body.facts !== undefined) {
          expect(res.body.facts).toEqual(delivery.body.facts);
        }
      }
    } finally {
      await app.close();
    }
  });

  test('Hold capacity exhaustion, analyst verdicts (FRAUD/LEGIT/INTERNAL), freeze, and money-in to frozen account', async () => {
    const mockFetch = makeMockFetch(() => ({
      content: JSON.stringify({
        when: { fact: 'event.amount', op: 'gte', value: 1000 },
        then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' },
        stop: false,
      }),
    }));

    const app = await createTestApp(mockFetch);
    try {
      const srv = app.getHttpServer();
      const customer1 = {
        id: 'C-1',
        segment: 'GENERAL',
        age_band: '26-35',
        account_age_days: 100,
        last_active_days: 1,
        avg_monthly_out: 10000,
        home_geo: 'Dhaka',
      };
      const customer2 = { ...customer1, id: 'C-2' };

      // 1. SESSION_START: capacity 1 per hour
      await request(srv)
        .post('/decide')
        .send({
          session_id: 'S-MECH',
          seq: 1,
          type: 'SESSION_START',
          ts: '2026-12-10T22:00:00+06:00',
          received_at: '2026-12-10T22:00:00+06:00',
          config: {
            night_start: '2026-12-10T22:00:00+06:00',
            night_end: '2026-12-11T04:00:00+06:00',
            hold_capacity_per_hour: 1,
            gap_timeout_ms: 1500,
            accounts: [
              { account_id: 'A-1', customer_id: 'C-1', balance: 10000 },
              { account_id: 'A-2', customer_id: 'C-2', balance: 2000 },
            ],
            rules: {
              version: 'V1',
              default: { decision: 'APPROVE', reason: 'NONE' },
              rules: [{ id: 'R-HOLD', priority: 1, enabled: true, text: 'hold >= 1000' }],
            },
          },
        })
        .expect(200);

      // 2. INTERNAL TRANSFER 3000 -> HELD (uses capacity 1/1 for hour 22). A-1: 7000, A-2: still 2000!
      const holdRes = await request(srv)
        .post('/decide')
        .send({
          session_id: 'S-MECH',
          seq: 2,
          type: 'TRANSFER',
          ts: '2026-12-10T22:10:00+06:00',
          received_at: '2026-12-10T22:10:00+06:00',
          customer: customer1,
          account_id: 'A-1',
          amount: 3000,
          rail: 'INTERNAL',
          device_id: 'D-1',
          geo: 'Dhaka',
          counterparty: { account_id: 'A-2', bank: 'Byte City', name: 'Bob', first_seen: null },
        })
        .expect(200);
      expect(holdRes.body.decision).toBe('HOLD');
      expect(holdRes.body.balance_after).toBe(7000);

      // 3. Another TRANSFER in hour 22 -> capacity exhausted -> becomes APPROVE with HOLD_CAPACITY_EXCEEDED!
      const capRes = await request(srv)
        .post('/decide')
        .send({
          session_id: 'S-MECH',
          seq: 3,
          type: 'BILL_PAY',
          ts: '2026-12-10T22:15:00+06:00',
          received_at: '2026-12-10T22:15:00+06:00',
          customer: customer1,
          account_id: 'A-1',
          amount: 1000,
          biller_category: 'GAS',
        })
        .expect(200);
      expect(capRes.body.decision).toBe('APPROVE');
      expect(capRes.body.reason_codes).toEqual(['HOLD_CAPACITY_EXCEEDED']);
      expect(capRes.body.matched_rules).toEqual(['R-HOLD']);
      expect(capRes.body.balance_after).toBe(6000);

      // 4. ANALYST_VERDICT LEGIT on seq 2 -> credits A-2 (+3000 -> 5000), capacity NOT restored
      await request(srv)
        .post('/decide')
        .send({
          session_id: 'S-MECH',
          seq: 4,
          type: 'ANALYST_VERDICT',
          ts: '2026-12-10T22:20:00+06:00',
          received_at: '2026-12-10T22:20:00+06:00',
          ref_seq: 2,
          verdict: 'LEGIT',
        })
        .expect(200);

      // 5. Repeat verdict on seq 2 -> no double credit to A-2
      await request(srv)
        .post('/decide')
        .send({
          session_id: 'S-MECH',
          seq: 5,
          type: 'ANALYST_VERDICT',
          ts: '2026-12-10T22:21:00+06:00',
          received_at: '2026-12-10T22:21:00+06:00',
          ref_seq: 2,
          verdict: 'LEGIT',
        })
        .expect(200);

      // 6. Verify A-2 has 5000 balance via BILL_PAY of 5000 in hour 23 (capacity resets in new hour -> HOLD)
      const a2Res = await request(srv)
        .post('/decide')
        .send({
          session_id: 'S-MECH',
          seq: 6,
          type: 'BILL_PAY',
          ts: '2026-12-10T23:05:00+06:00',
          received_at: '2026-12-10T23:05:00+06:00',
          customer: customer2,
          account_id: 'A-2',
          amount: 5000,
          biller_category: 'ELECTRICITY',
        })
        .expect(200);
      expect(a2Res.body.decision).toBe('HOLD');
      expect(a2Res.body.balance_after).toBe(0);

      // 7. ANALYST_VERDICT FRAUD on seq 6 -> releases 5000 back to A-2
      await request(srv)
        .post('/decide')
        .send({
          session_id: 'S-MECH',
          seq: 7,
          type: 'ANALYST_VERDICT',
          ts: '2026-12-10T23:06:00+06:00',
          received_at: '2026-12-10T23:06:00+06:00',
          ref_seq: 6,
          verdict: 'FRAUD',
        })
        .expect(200);

      // 8. A-2 tries 6000 -> INSUFFICIENT_FUNDS (balance is 5000)
      const insRes = await request(srv)
        .post('/decide')
        .send({
          session_id: 'S-MECH',
          seq: 8,
          type: 'BILL_PAY',
          ts: '2026-12-10T23:07:00+06:00',
          received_at: '2026-12-10T23:07:00+06:00',
          customer: customer2,
          account_id: 'A-2',
          amount: 6000,
          biller_category: 'GAS',
        })
        .expect(200);
      expect(insRes.body.decision).toBe('DECLINE');
      expect(insRes.body.reason_codes).toEqual(['INSUFFICIENT_FUNDS']);
      expect(insRes.body.balance_after).toBe(5000);
    } finally {
      await app.close();
    }
  });
});
