import { MONEY_OUT_TYPES } from '../rules/keyword-table';
import { FactValue } from '../rules/rule-evaluator';
import { parseDhakaTimestampMs } from './event-validator';
import { NightWatchEvent } from './night-watch.types';

export interface HistoryEntry {
  seq: number;
  tsMs: number;
  event: NightWatchEvent;
}

export interface FeatureContext {
  currentEvent: NightWatchEvent;
  currentTsMs: number;
  accountBalanceBefore: number;
  confirmedFraudPayees: ReadonlySet<string>;
  history: readonly HistoryEntry[];
}

const OUTGOING_TYPES = new Set(['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY']);

function getDhakaHour(ts: string): number {
  return Number(ts.slice(11, 13));
}

function getDhakaDateYmd(ts: string): string {
  return ts.slice(0, 10);
}

function parseYmdToDayIndex(ymd: string): number {
  const year = Number(ymd.slice(0, 4));
  const month = Number(ymd.slice(5, 7));
  const day = Number(ymd.slice(8, 10));
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

function getEventKey(event: NightWatchEvent, keyKind: KeyKind): string | undefined {
  switch (keyKind) {
    case 'account_id':
      return 'account_id' in event ? event.account_id : undefined;
    case 'customer.id':
      return 'customer' in event ? event.customer.id : undefined;
    case 'card_id':
      return event.type === 'CARD_TXN' ? event.card_id : undefined;
    case 'device_id':
      return 'device_id' in event ? event.device_id : undefined;
    case 'counterparty.account_id':
      return event.type === 'TRANSFER' ? event.counterparty.account_id : undefined;
  }
}

type KeyKind =
  | 'account_id'
  | 'customer.id'
  | 'card_id'
  | 'device_id'
  | 'counterparty.account_id';

function lookupEventField(event: NightWatchEvent, dottedPath: string): FactValue {
  const parts = dottedPath.slice('event.'.length).split('.');
  let cur: unknown = event;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object' || Array.isArray(cur)) {
      return undefined;
    }
    if (!Object.hasOwn(cur, part)) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  if (cur === null || cur === undefined) return undefined;
  if (typeof cur === 'string' || typeof cur === 'number' || typeof cur === 'boolean') {
    return cur;
  }
  return undefined;
}

export function resolveFact(factName: string, ctx: FeatureContext): FactValue {
  if (factName.startsWith('event.')) {
    return lookupEventField(ctx.currentEvent, factName);
  }

  const ev = ctx.currentEvent;

  // Built-in facts
  switch (factName) {
    case 'account.balance':
      return MONEY_OUT_TYPES.has(ev.type) ? ctx.accountBalanceBefore : undefined;

    case 'txn.hour':
      return MONEY_OUT_TYPES.has(ev.type) ? getDhakaHour(ev.ts) : undefined;

    case 'txn.geo_is_home':
      return MONEY_OUT_TYPES.has(ev.type) && 'geo' in ev
        ? ev.geo === ev.customer.home_geo
        : undefined;

    case 'txn.amount_pct_of_monthly_avg': {
      if (!MONEY_OUT_TYPES.has(ev.type) || !('amount' in ev)) return undefined;
      const denom = BigInt(Math.max(1, ev.customer.avg_monthly_out));
      const pct = (BigInt(ev.amount) * 100n) / denom;
      return pct <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(pct) : pct;
    }

    case 'counterparty.is_new':
      return ev.type === 'TRANSFER' ? ev.counterparty.first_seen === null : undefined;

    case 'counterparty.first_seen_days': {
      if (ev.type !== 'TRANSFER' || ev.counterparty.first_seen === null) {
        return undefined;
      }
      const curDay = parseYmdToDayIndex(getDhakaDateYmd(ev.ts));
      const firstDay = parseYmdToDayIndex(ev.counterparty.first_seen);
      return curDay - firstDay;
    }

    case 'counterparty.confirmed_fraud':
      return ev.type === 'TRANSFER'
        ? ctx.confirmedFraudPayees.has(ev.counterparty.account_id)
        : undefined;

    case 'counterparty.mins_since_beneficiary_add': {
      if (ev.type !== 'TRANSFER') return undefined;
      const custId = ev.customer.id;
      const cpId = ev.counterparty.account_id;
      for (let i = ctx.history.length - 1; i >= 0; i -= 1) {
        const h = ctx.history[i]!;
        if (
          h.event.type === 'BENEFICIARY_ADD' &&
          h.event.customer.id === custId &&
          h.event.beneficiary.account_id === cpId
        ) {
          return Math.floor((ctx.currentTsMs - h.tsMs) / 60_000);
        }
      }
      return undefined;
    }
  }

  if (factName.startsWith('f.')) {
    return computeHistoryFeature(factName, ctx);
  }

  return undefined;
}

function inWindow(pastTsMs: number, currentTsMs: number, windowMinutes: number): boolean {
  const minTs = currentTsMs - windowMinutes * 60_000;
  return pastTsMs >= minTs && pastTsMs <= currentTsMs;
}

function countWindow(
  ctx: FeatureContext,
  keyKind: KeyKind,
  windowMinutes: number,
  predicate: (e: NightWatchEvent) => boolean,
): FactValue {
  const key = getEventKey(ctx.currentEvent, keyKind);
  if (key === undefined) return undefined;
  let count = 0;
  for (let i = ctx.history.length - 1; i >= 0; i -= 1) {
    const h = ctx.history[i]!;
    if (h.tsMs < ctx.currentTsMs - windowMinutes * 60_000) break;
    if (h.tsMs <= ctx.currentTsMs && getEventKey(h.event, keyKind) === key && predicate(h.event)) {
      count += 1;
    }
  }
  return count;
}

function sumWindow(
  ctx: FeatureContext,
  keyKind: KeyKind,
  windowMinutes: number,
  includeCurrent: boolean,
  predicate: (e: NightWatchEvent) => boolean,
): FactValue {
  const key = getEventKey(ctx.currentEvent, keyKind);
  if (key === undefined) return undefined;
  let total = 0n;
  for (let i = ctx.history.length - 1; i >= 0; i -= 1) {
    const h = ctx.history[i]!;
    if (h.tsMs < ctx.currentTsMs - windowMinutes * 60_000) break;
    if (
      h.tsMs <= ctx.currentTsMs &&
      getEventKey(h.event, keyKind) === key &&
      predicate(h.event) &&
      'amount' in h.event
    ) {
      total += BigInt(h.event.amount);
    }
  }
  if (includeCurrent && predicate(ctx.currentEvent) && 'amount' in ctx.currentEvent) {
    total += BigInt(ctx.currentEvent.amount);
  }
  return total <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(total) : total;
}

function maxWindow(
  ctx: FeatureContext,
  keyKind: KeyKind,
  windowMinutes: number,
  includeCurrent: boolean,
  predicate: (e: NightWatchEvent) => boolean,
): FactValue {
  const key = getEventKey(ctx.currentEvent, keyKind);
  if (key === undefined) return undefined;
  let maxVal: number | undefined;
  for (let i = ctx.history.length - 1; i >= 0; i -= 1) {
    const h = ctx.history[i]!;
    if (h.tsMs < ctx.currentTsMs - windowMinutes * 60_000) break;
    if (
      h.tsMs <= ctx.currentTsMs &&
      getEventKey(h.event, keyKind) === key &&
      predicate(h.event) &&
      'amount' in h.event
    ) {
      if (maxVal === undefined || h.event.amount > maxVal) {
        maxVal = h.event.amount;
      }
    }
  }
  if (includeCurrent && predicate(ctx.currentEvent) && 'amount' in ctx.currentEvent) {
    if (maxVal === undefined || ctx.currentEvent.amount > maxVal) {
      maxVal = ctx.currentEvent.amount;
    }
  }
  return maxVal;
}

function distinctWindow(
  ctx: FeatureContext,
  keyKind: KeyKind,
  windowMinutes: number,
  includeCurrent: boolean,
  predicate: (e: NightWatchEvent) => boolean,
  extractor: (e: NightWatchEvent) => string | undefined,
): FactValue {
  const key = getEventKey(ctx.currentEvent, keyKind);
  if (key === undefined) return undefined;
  const values = new Set<string>();
  for (let i = ctx.history.length - 1; i >= 0; i -= 1) {
    const h = ctx.history[i]!;
    if (h.tsMs < ctx.currentTsMs - windowMinutes * 60_000) break;
    if (
      h.tsMs <= ctx.currentTsMs &&
      getEventKey(h.event, keyKind) === key &&
      predicate(h.event)
    ) {
      const v = extractor(h.event);
      if (v !== undefined) values.add(v);
    }
  }
  if (includeCurrent && predicate(ctx.currentEvent)) {
    const v = extractor(ctx.currentEvent);
    if (v !== undefined) values.add(v);
  }
  return values.size;
}

function minsSinceLatest(
  ctx: FeatureContext,
  keyKind: KeyKind,
  predicate: (e: NightWatchEvent) => boolean,
): FactValue {
  const key = getEventKey(ctx.currentEvent, keyKind);
  if (key === undefined) return undefined;
  for (let i = ctx.history.length - 1; i >= 0; i -= 1) {
    const h = ctx.history[i]!;
    if (getEventKey(h.event, keyKind) === key && predicate(h.event)) {
      return Math.floor((ctx.currentTsMs - h.tsMs) / 60_000);
    }
  }
  return undefined;
}

function latestEarlierField(
  ctx: FeatureContext,
  keyKind: KeyKind,
  predicate: (e: NightWatchEvent) => boolean,
  extractor: (e: NightWatchEvent) => FactValue,
): FactValue {
  const key = getEventKey(ctx.currentEvent, keyKind);
  if (key === undefined) return undefined;
  for (let i = ctx.history.length - 1; i >= 0; i -= 1) {
    const h = ctx.history[i]!;
    if (getEventKey(h.event, keyKind) === key && predicate(h.event)) {
      return extractor(h.event);
    }
  }
  return undefined;
}

function computeHistoryFeature(featureName: string, ctx: FeatureContext): FactValue {
  switch (featureName) {
    case 'f.agents_90m':
      return distinctWindow(
        ctx,
        'account_id',
        90,
        true,
        (e) => e.type === 'MFS_CASHOUT',
        (e) => (e.type === 'MFS_CASHOUT' ? e.agent_id : undefined),
      );

    case 'f.bills_20m':
      return countWindow(ctx, 'account_id', 20, (e) => e.type === 'BILL_PAY');

    case 'f.card_30m':
      return countWindow(ctx, 'card_id', 30, (e) => e.type === 'CARD_TXN');

    case 'f.card_cnt_5m':
      return countWindow(ctx, 'card_id', 5, (e) => e.type === 'CARD_TXN');

    case 'f.card_count_10m':
      return countWindow(ctx, 'card_id', 10, (e) => e.type === 'CARD_TXN');

    case 'f.card_max_120m':
      return maxWindow(ctx, 'card_id', 120, true, (e) => e.type === 'CARD_TXN');

    case 'f.card_max_30m':
      return maxWindow(ctx, 'card_id', 30, false, (e) => e.type === 'CARD_TXN');

    case 'f.card_txn_15m':
      return countWindow(ctx, 'card_id', 15, (e) => e.type === 'CARD_TXN');

    case 'f.cash_count_60m':
      return countWindow(ctx, 'customer.id', 60, (e) => e.type === 'MFS_CASHOUT');

    case 'f.cash_max_45m':
      return maxWindow(ctx, 'account_id', 45, false, (e) => e.type === 'MFS_CASHOUT');

    case 'f.cashouts_10m':
      return countWindow(ctx, 'account_id', 10, (e) => e.type === 'MFS_CASHOUT');

    case 'f.cp_senders_30m':
      return distinctWindow(
        ctx,
        'counterparty.account_id',
        30,
        true,
        (e) => e.type === 'TRANSFER',
        (e) => (e.type === 'TRANSFER' ? e.account_id : undefined),
      );

    case 'f.cust_amt_60m':
      return sumWindow(
        ctx,
        'customer.id',
        60,
        false,
        (e) => e.type === 'TRANSFER' || e.type === 'LOGIN',
      );

    case 'f.dev_big_60m':
      return countWindow(
        ctx,
        'device_id',
        60,
        (e) => (e.type === 'TRANSFER' || e.type === 'MFS_CASHOUT') && e.amount >= 10_000,
      );

    case 'f.dev_fail_30m':
      return countWindow(
        ctx,
        'device_id',
        30,
        (e) => e.type === 'LOGIN' && e.success === false,
      );

    case 'f.dev_people_60m':
      return distinctWindow(
        ctx,
        'device_id',
        60,
        false,
        (e) => e.type === 'LOGIN' || e.type === 'TRANSFER',
        (e) => ('customer' in e ? e.customer.id : undefined),
      );

    case 'f.devices_60m':
      return distinctWindow(
        ctx,
        'customer.id',
        60,
        false,
        (e) => e.type === 'LOGIN',
        (e) => (e.type === 'LOGIN' ? e.device_id : undefined),
      );

    case 'f.failed_25m':
      return countWindow(
        ctx,
        'customer.id',
        25,
        (e) => e.type === 'LOGIN' && e.success === false,
      );

    case 'f.failed_logins_20m':
    case 'f.failed_logins_30m':
    case 'f.failed_logins_45m':
    case 'f.failed_logins_60m': {
      const mins = Number(featureName.slice('f.failed_logins_'.length, -1));
      return countWindow(
        ctx,
        'customer.id',
        mins,
        (e) => e.type === 'LOGIN' && e.success === false,
      );
    }

    case 'f.last_memo':
      return latestEarlierField(
        ctx,
        'account_id',
        (e) => e.type === 'TRANSFER',
        (e) => (e.type === 'TRANSFER' && e.memo !== null ? e.memo : undefined),
      );

    case 'f.last_out_memo':
      return latestEarlierField(
        ctx,
        'account_id',
        (e) => e.type === 'TRANSFER' || e.type === 'MFS_CASHOUT',
        (e) =>
          (e.type === 'TRANSFER' || e.type === 'MFS_CASHOUT') && e.memo !== null
            ? e.memo
            : undefined,
      );

    case 'f.last_reset_method':
      return latestEarlierField(
        ctx,
        'customer.id',
        (e) => e.type === 'PASSWORD_RESET',
        (e) => (e.type === 'PASSWORD_RESET' ? e.method : undefined),
      );

    case 'f.mins_since_device_change':
      return minsSinceLatest(ctx, 'customer.id', (e) => e.type === 'DEVICE_CHANGE');

    case 'f.mins_since_fail':
      return minsSinceLatest(
        ctx,
        'customer.id',
        (e) => e.type === 'LOGIN' && e.success === false,
      );

    case 'f.mins_since_login':
      return minsSinceLatest(
        ctx,
        'customer.id',
        (e) => e.type === 'LOGIN' && e.success === true,
      );

    case 'f.mins_since_out':
      return minsSinceLatest(ctx, 'account_id', (e) => OUTGOING_TYPES.has(e.type));

    case 'f.mins_since_reset':
      return minsSinceLatest(ctx, 'customer.id', (e) => e.type === 'PASSWORD_RESET');

    case 'f.mins_since_sim_swap':
      return minsSinceLatest(ctx, 'customer.id', (e) => e.type === 'SIM_SWAP');

    case 'f.new_device':
      return latestEarlierField(
        ctx,
        'customer.id',
        (e) => e.type === 'DEVICE_CHANGE',
        (e) => (e.type === 'DEVICE_CHANGE' ? e.new_device_id : undefined),
      );

    case 'f.out_cnt_60m':
      return countWindow(ctx, 'account_id', 60, (e) => OUTGOING_TYPES.has(e.type));

    case 'f.out_count_10m':
    case 'f.out_count_15m':
    case 'f.out_count_20m':
    case 'f.out_count_25m':
    case 'f.out_count_30m': {
      const mins = Number(featureName.slice('f.out_count_'.length, -1));
      return countWindow(ctx, 'account_id', mins, (e) => OUTGOING_TYPES.has(e.type));
    }

    case 'f.out_new_sum_90m':
      return sumWindow(
        ctx,
        'account_id',
        90,
        false,
        (e) => e.type === 'TRANSFER' && e.counterparty.first_seen === null,
      );

    case 'f.out_sum_30m_inc':
      return sumWindow(ctx, 'account_id', 30, true, (e) => OUTGOING_TYPES.has(e.type));

    case 'f.out_sum_15m':
    case 'f.out_sum_30m':
    case 'f.out_sum_60m':
    case 'f.out_sum_90m': {
      const mins = Number(featureName.slice('f.out_sum_'.length, -1));
      return sumWindow(ctx, 'account_id', mins, false, (e) => OUTGOING_TYPES.has(e.type));
    }

    case 'f.payers_60m':
      return distinctWindow(
        ctx,
        'counterparty.account_id',
        60,
        false,
        (e) => e.type === 'TRANSFER',
        (e) => (e.type === 'TRANSFER' ? e.account_id : undefined),
      );

    case 'f.senders_15m':
      return distinctWindow(
        ctx,
        'counterparty.account_id',
        15,
        true,
        (e) => e.type === 'TRANSFER',
        (e) => (e.type === 'TRANSFER' ? e.account_id : undefined),
      );

    case 'f.senders_to_cp_60m':
      return distinctWindow(
        ctx,
        'counterparty.account_id',
        60,
        true,
        (e) => e.type === 'TRANSFER',
        (e) => (e.type === 'TRANSFER' ? e.account_id : undefined),
      );

    case 'f.small_card_10m':
      return countWindow(
        ctx,
        'card_id',
        10,
        (e) => e.type === 'CARD_TXN' && e.amount <= 100,
      );

    case 'f.tr_max_60m':
      return maxWindow(ctx, 'account_id', 60, false, (e) => e.type === 'TRANSFER');

    default:
      return undefined;
  }
}

export { inWindow, parseDhakaTimestampMs };
