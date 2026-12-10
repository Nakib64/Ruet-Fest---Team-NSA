import { assertSafeJsonStructure, canonicalJson, normalizeNegativeZero } from '../src/common/utils/json-safety.util';
import { redactSecrets, sanitizeErrorDetails } from '../src/common/utils/redact.util';
import { HistoryEntry, resolveFact } from '../src/modules/night-watch/feature-calculator';
import { parseDhakaTimestampMs } from '../src/modules/night-watch/event-validator';
import { NightWatchEvent } from '../src/modules/night-watch/night-watch.types';
import {
  BUILTIN_FACT_KEYWORDS,
  EVENT_FIELD_KEYWORDS,
  FEATURE_KEYWORDS,
} from '../src/modules/rules/keyword-table';
import { CompiledRuleset } from '../src/modules/rules/rule-ast.types';
import { evaluateCondition, evaluateRuleset } from '../src/modules/rules/rule-evaluator';

const BASE_CUSTOMER = {
  id: 'C-1',
  segment: 'SALARIED' as const,
  age_band: '26-35' as const,
  account_age_days: 300,
  last_active_days: 2,
  avg_monthly_out: 30000,
  home_geo: 'Rajshahi',
};

function makeTransfer(
  seq: number,
  ts: string,
  overrides: Partial<Extract<NightWatchEvent, { type: 'TRANSFER' }>> = {},
): Extract<NightWatchEvent, { type: 'TRANSFER' }> {
  return {
    session_id: 'S-UNIT',
    seq,
    type: 'TRANSFER',
    ts,
    received_at: ts,
    customer: { ...BASE_CUSTOMER },
    account_id: 'A-1',
    amount: 5000,
    rail: 'NPSB',
    device_id: 'D-1',
    geo: 'Rajshahi',
    counterparty: {
      account_id: 'X-1',
      bank: 'City Bank',
      name: 'Alice',
      first_seen: null,
    },
    ...overrides,
  };
}

describe('Keyword Table, Rule Evaluator, Features & Security Utils', () => {
  test('Keyword Table contains exact documented counts', () => {
    expect(EVENT_FIELD_KEYWORDS.size).toBe(36);
    expect(BUILTIN_FACT_KEYWORDS.size).toBe(8);
    expect(FEATURE_KEYWORDS.size).toBe(49);
  });

  test('Rule evaluator enforces strict types, missing-fact semantics, and Unicode NFC contains_any', () => {
    const facts: Record<string, string | number | boolean | null | undefined> = {
      'counterparty.is_new': true,
      'event.memo': 'Caf\u00e9 Urgent',
      'event.amount': 7000,
      'event.rail': 'NPSB',
    };
    const lookup = (k: string) => facts[k];

    // Boolean !== number 1
    expect(
      evaluateCondition({ fact: 'counterparty.is_new', op: 'eq', value: 1 }, lookup),
    ).toBe(false);
    // Missing fact under neq and not_in is FALSE; wrapped in not -> TRUE
    expect(
      evaluateCondition({ fact: 'event.biller_category', op: 'neq', value: 'GAS' }, lookup),
    ).toBe(false);
    expect(
      evaluateCondition({ fact: 'event.biller_category', op: 'not_in', value: ['GAS'] }, lookup),
    ).toBe(false);
    expect(
      evaluateCondition(
        { not: { fact: 'event.biller_category', op: 'not_in', value: ['GAS'] } },
        lookup,
      ),
    ).toBe(true);

    // Unknown keyword outside Keyword Table counts as missing even if lookup had it
    expect(
      evaluateCondition({ fact: 'custom.risk_score', op: 'is_missing' }, () => 99),
    ).toBe(true);
    expect(
      evaluateCondition({ fact: 'custom.risk_score', op: 'gt', value: 10 }, () => 99),
    ).toBe(false);

    // Unicode NFC + lowercase contains_any
    expect(
      evaluateCondition(
        { fact: 'event.memo', op: 'contains_any', value: ['cafe\u0301', 'other'] },
        lookup,
      ),
    ).toBe(true);
    expect(
      evaluateCondition({ fact: 'event.memo', op: 'contains_any', value: [''] }, lookup),
    ).toBe(true);
    expect(
      evaluateCondition({ fact: 'event.memo', op: 'contains_any', value: [] }, lookup),
    ).toBe(false);
    expect(
      evaluateCondition({ fact: 'event.amount', op: 'contains_any', value: ['7000'] }, lookup),
    ).toBe(false);

    // Empty all is true, empty any is false
    expect(evaluateCondition({ all: [] }, lookup)).toBe(true);
    expect(evaluateCondition({ any: [] }, lookup)).toBe(false);

    // Exact numeric boundary inequalities (lt, lte, gt, gte)
    expect(evaluateCondition({ fact: 'event.amount', op: 'lte', value: 7000 }, lookup)).toBe(true);
    expect(evaluateCondition({ fact: 'event.amount', op: 'lte', value: 6999 }, lookup)).toBe(false);
    expect(evaluateCondition({ fact: 'event.amount', op: 'lt', value: 7000 }, lookup)).toBe(false);
    expect(evaluateCondition({ fact: 'event.amount', op: 'lt', value: 7001 }, lookup)).toBe(true);
    expect(evaluateCondition({ fact: 'event.amount', op: 'gte', value: 7000 }, lookup)).toBe(true);
    expect(evaluateCondition({ fact: 'event.amount', op: 'gte', value: 7001 }, lookup)).toBe(false);
    expect(evaluateCondition({ fact: 'event.amount', op: 'gt', value: 7000 }, lookup)).toBe(false);
    expect(evaluateCondition({ fact: 'event.amount', op: 'gt', value: 6999 }, lookup)).toBe(true);
  });

  test('Rule evaluator respects priority + code-point tie-breaking, stop flag, and excludes disabled facts', () => {
    const ruleset: CompiledRuleset = {
      version: 'V1',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        {
          id: 'R-B',
          priority: 10,
          enabled: true,
          when: { fact: 'txn.hour', op: 'gte', value: 0 },
          then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false },
          stop: true,
        },
        {
          id: 'R-C',
          priority: 20,
          enabled: true,
          when: { fact: 'txn.hour', op: 'gte', value: 0 },
          then: { decision: 'DECLINE', reason: 'CARD_TESTING', freeze: false },
          stop: false,
        },
        {
          id: 'R-A',
          priority: 10,
          enabled: true,
          when: { fact: 'counterparty.is_new', op: 'eq', value: true },
          then: { decision: 'DECLINE', reason: 'MULE_ACTIVITY', freeze: true },
          stop: false,
        },
        {
          id: 'R-DISABLED',
          priority: 1,
          enabled: false,
          when: { fact: 'f.agents_90m', op: 'gte', value: 1 },
          then: { decision: 'DECLINE', reason: 'CARD_TESTING', freeze: false },
          stop: true,
        },
      ],
    };

    const res = evaluateRuleset(ruleset, (k) => {
      if (k === 'counterparty.is_new') return true;
      if (k === 'txn.hour') return 22;
      if (k === 'f.agents_90m') return 5;
      return undefined;
    });

    // R-A comes before R-B on priority tie (10 === 10, 'R-A' < 'R-B'), R-A continues, R-B stops
    expect(res.matchedRules).toEqual(['R-A', 'R-B']);
    expect(res.decision).toBe('DECLINE');
    expect(res.shouldFreeze).toBe(true);
    expect(res.reasonCodes).toEqual(['MULE_ACTIVITY', 'ACCOUNT_TAKEOVER']);
    // Disabled rule's feature f.agents_90m must NOT appear
    expect(res.reportedFacts).toEqual({
      'counterparty.is_new': true,
      'txn.hour': 22,
    });
  });

  test('Built-in facts and all key/window features compute accurately (inclusive vs exclusive, missing keys, calendar days, large ints)', () => {
    const history: HistoryEntry[] = [
      {
        seq: 2,
        tsMs: parseDhakaTimestampMs('2026-12-10T22:00:00+06:00')!,
        event: {
          session_id: 'S-UNIT',
          seq: 2,
          type: 'BENEFICIARY_ADD',
          ts: '2026-12-10T22:00:00+06:00',
          received_at: '2026-12-10T22:00:00+06:00',
          customer: { ...BASE_CUSTOMER },
          beneficiary: { account_id: 'X-1', bank: 'City Bank', name: 'Alice' },
        },
      },
      {
        seq: 3,
        tsMs: parseDhakaTimestampMs('2026-12-10T22:10:00+06:00')!,
        event: makeTransfer(3, '2026-12-10T22:10:00+06:00', {
          amount: 12000,
          memo: 'first memo',
        }),
      },
      {
        seq: 4,
        tsMs: parseDhakaTimestampMs('2026-12-10T22:20:00+06:00')!,
        event: makeTransfer(4, '2026-12-10T22:20:00+06:00', {
          account_id: 'A-2',
          amount: 15000,
          memo: null,
        }),
      },
      {
        seq: 5,
        tsMs: parseDhakaTimestampMs('2026-12-10T22:25:00+06:00')!,
        event: makeTransfer(5, '2026-12-10T22:25:00+06:00', {
          amount: 3000,
          memo: null,
        }),
      },
    ];

    const current = makeTransfer(6, '2026-12-10T22:30:59+06:00', {
      account_id: 'A-1',
      amount: 10000,
      customer: { ...BASE_CUSTOMER, avg_monthly_out: 0 },
      counterparty: {
        account_id: 'X-1',
        bank: 'City Bank',
        name: 'Alice',
        first_seen: '2026-12-09',
      },
    });

    const ctx = {
      currentEvent: current,
      currentTsMs: parseDhakaTimestampMs(current.ts)!,
      accountBalanceBefore: 50000,
      confirmedFraudPayees: new Set(['X-1']),
      history,
    };

    expect(resolveFact('account.balance', ctx)).toBe(50000);
    expect(resolveFact('txn.hour', ctx)).toBe(22);
    expect(resolveFact('txn.geo_is_home', ctx)).toBe(true);
    // avg_monthly_out=0 uses max(1, 0)=1 -> 10000*100 = 1000000
    expect(resolveFact('txn.amount_pct_of_monthly_avg', ctx)).toBe(1000000);
    expect(resolveFact('counterparty.is_new', ctx)).toBe(false);
    expect(resolveFact('counterparty.first_seen_days', ctx)).toBe(1);
    expect(resolveFact('counterparty.confirmed_fraud', ctx)).toBe(true);
    // 22:00:00 -> 22:30:59 is 30 full mins rounded down
    expect(resolveFact('counterparty.mins_since_beneficiary_add', ctx)).toBe(30);
    // f.last_memo checks LATEST earlier TRANSFER (seq 5), whose memo is null -> undefined (missing)
    expect(resolveFact('f.last_memo', ctx)).toBeUndefined();
    // f.out_sum_30m does NOT count current; f.out_sum_30m_inc DOES count current
    expect(resolveFact('f.out_sum_30m', ctx)).toBe(15000);
    expect(resolveFact('f.out_sum_30m_inc', ctx)).toBe(25000);
    // f.cp_senders_30m counts distinct account_id to X-1 including current (A-1 and A-2 = 2)
    expect(resolveFact('f.cp_senders_30m', ctx)).toBe(2);
    // f.payers_60m does NOT include current, still A-1 and A-2 = 2
    expect(resolveFact('f.payers_60m', ctx)).toBe(2);
    // Feature whose key (card_id) is absent on TRANSFER must be missing (undefined), NOT 0!
    expect(resolveFact('f.card_cnt_5m', ctx)).toBeUndefined();
    expect(resolveFact('f.agents_90m', ctx)).toBe(0); // account_id is present, 0 MFS_CASHOUTs -> 0
  });

  test('All remaining history features (CARD_TXN, MFS_CASHOUT, BILL_PAY, LOGIN, PASSWORD_RESET, DEVICE_CHANGE) compute exact values', () => {
    const t0 = '2026-12-10T21:00:00+06:00';
    const history: HistoryEntry[] = [
      {
        seq: 2,
        tsMs: parseDhakaTimestampMs('2026-12-10T21:10:00+06:00')!,
        event: {
          session_id: 'S-F',
          seq: 2,
          type: 'LOGIN',
          ts: '2026-12-10T21:10:00+06:00',
          received_at: t0,
          customer: { ...BASE_CUSTOMER },
          device_id: 'D-1',
          geo: 'Dhaka',
          success: false,
        },
      },
      {
        seq: 3,
        tsMs: parseDhakaTimestampMs('2026-12-10T21:20:00+06:00')!,
        event: {
          session_id: 'S-F',
          seq: 3,
          type: 'LOGIN',
          ts: '2026-12-10T21:20:00+06:00',
          received_at: t0,
          customer: { ...BASE_CUSTOMER },
          device_id: 'D-2',
          geo: 'Dhaka',
          success: true,
        },
      },
      {
        seq: 4,
        tsMs: parseDhakaTimestampMs('2026-12-10T21:25:00+06:00')!,
        event: {
          session_id: 'S-F',
          seq: 4,
          type: 'PASSWORD_RESET',
          ts: '2026-12-10T21:25:00+06:00',
          received_at: t0,
          customer: { ...BASE_CUSTOMER },
          device_id: 'D-2',
          method: 'CALL_CENTER',
        },
      },
      {
        seq: 5,
        tsMs: parseDhakaTimestampMs('2026-12-10T21:30:00+06:00')!,
        event: {
          session_id: 'S-F',
          seq: 5,
          type: 'DEVICE_CHANGE',
          ts: '2026-12-10T21:30:00+06:00',
          received_at: t0,
          customer: { ...BASE_CUSTOMER },
          old_device_id: 'D-1',
          new_device_id: 'D-9',
        },
      },
      {
        seq: 6,
        tsMs: parseDhakaTimestampMs('2026-12-10T21:40:00+06:00')!,
        event: {
          session_id: 'S-F',
          seq: 6,
          type: 'CARD_TXN',
          ts: '2026-12-10T21:40:00+06:00',
          received_at: t0,
          customer: { ...BASE_CUSTOMER },
          account_id: 'A-1',
          amount: 50,
          card_id: 'CARD-1',
          merchant: { id: 'M-1', category: 'GROCERY', country: 'BD' },
          entry_mode: 'ONLINE',
        },
      },
      {
        seq: 7,
        tsMs: parseDhakaTimestampMs('2026-12-10T21:42:00+06:00')!,
        event: {
          session_id: 'S-F',
          seq: 7,
          type: 'MFS_CASHOUT',
          ts: '2026-12-10T21:42:00+06:00',
          received_at: t0,
          customer: { ...BASE_CUSTOMER },
          account_id: 'A-1',
          amount: 12000,
          agent_id: 'AG-1',
          geo: 'Dhaka',
          memo: 'urgent cash',
        },
      },
      {
        seq: 8,
        tsMs: parseDhakaTimestampMs('2026-12-10T21:43:00+06:00')!,
        event: {
          session_id: 'S-F',
          seq: 8,
          type: 'BILL_PAY',
          ts: '2026-12-10T21:43:00+06:00',
          received_at: t0,
          customer: { ...BASE_CUSTOMER },
          account_id: 'A-1',
          amount: 400,
          biller_category: 'ELECTRICITY',
        },
      },
    ];

    const curCard: NightWatchEvent = {
      session_id: 'S-F',
      seq: 9,
      type: 'CARD_TXN',
      ts: '2026-12-10T21:45:00+06:00',
      received_at: t0,
      customer: { ...BASE_CUSTOMER },
      account_id: 'A-1',
      amount: 5000,
      card_id: 'CARD-1',
      merchant: { id: 'M-2', category: 'ELECTRONICS', country: 'BD' },
      entry_mode: 'POS',
    };

    const cardCtx = {
      currentEvent: curCard,
      currentTsMs: parseDhakaTimestampMs(curCard.ts)!,
      accountBalanceBefore: 40000,
      confirmedFraudPayees: new Set<string>(),
      history,
    };

    expect(resolveFact('txn.geo_is_home', cardCtx)).toBeUndefined(); // CARD_TXN has no geo
    expect(resolveFact('f.small_card_10m', cardCtx)).toBe(1);
    expect(resolveFact('f.card_cnt_5m', cardCtx)).toBe(1);
    expect(resolveFact('f.card_max_30m', cardCtx)).toBe(50); // exclusive
    expect(resolveFact('f.card_max_120m', cardCtx)).toBe(5000); // inclusive!
    expect(resolveFact('f.bills_20m', cardCtx)).toBe(1);
    expect(resolveFact('f.cashouts_10m', cardCtx)).toBe(1);
    expect(resolveFact('f.cash_max_45m', cardCtx)).toBe(12000);
    expect(resolveFact('f.cash_count_60m', cardCtx)).toBe(1);
    expect(resolveFact('f.last_out_memo', cardCtx)).toBe('urgent cash');
    expect(resolveFact('f.last_reset_method', cardCtx)).toBe('CALL_CENTER');
    expect(resolveFact('f.new_device', cardCtx)).toBe('D-9');
    expect(resolveFact('f.mins_since_device_change', cardCtx)).toBe(15);
    expect(resolveFact('f.mins_since_reset', cardCtx)).toBe(20);
    expect(resolveFact('f.mins_since_login', cardCtx)).toBe(25);
    expect(resolveFact('f.mins_since_fail', cardCtx)).toBe(35);
    expect(resolveFact('f.mins_since_out', cardCtx)).toBe(2);
    expect(resolveFact('f.devices_60m', cardCtx)).toBe(2);
    expect(resolveFact('f.failed_logins_60m', cardCtx)).toBe(1);
    expect(resolveFact('f.out_count_10m', cardCtx)).toBe(3);
    expect(resolveFact('f.out_sum_15m', cardCtx)).toBe(12450);
  });

  test('Secret/path redaction and iterative JSON safety checks', () => {
    const raw =
      'Failed Bearer secret-tok123 sk-ant-1234567890 AQ.FakeTestToken000000000000000000000000000000000000 ' +
      'at C:\\Users\\NAKIB\\app\\src\\main.ts:42 and /home/user/app/dist/main.js:10 calling https://example.com/app/test?api_key=abc';
    const clean = sanitizeErrorDetails(raw);
    expect(clean).not.toContain('secret-tok123');
    expect(clean).not.toContain('sk-ant-1234567890');
    expect(clean).not.toContain('AQ.FakeTestToken');
    expect(clean).not.toContain('NAKIB');
    expect(clean).not.toContain('/home/user');
    expect(clean).toContain('https://example.com/app/test?api_key=[REDACTED]');
    expect(redactSecrets('?key=xyz123')).toBe('?key=[REDACTED]');

    // Deep nesting 2500 levels -> caught iteratively without RangeError
    let deep: Record<string, unknown> = { ok: true };
    for (let i = 0; i < 2500; i += 1) {
      deep = { nested: deep };
    }
    expect(() => assertSafeJsonStructure(deep, 32)).toThrow();

    // __proto__ rejected cleanly
    const polluted = JSON.parse('{"__proto__":{"admin":true}}') as unknown;
    expect(() => assertSafeJsonStructure(polluted, 32)).toThrow();
    expect(({} as Record<string, unknown>).admin).toBeUndefined();

    // Canonical JSON & -0 normalization
    expect(Object.is(normalizeNegativeZero(-0), -0)).toBe(false);
    expect(canonicalJson({ b: 2, a: -0 })).toBe('{"a":0,"b":2}');
  });
});
