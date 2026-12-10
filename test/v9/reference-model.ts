/**
 * Zero-import standalone reference implementation of Night Watch semantics.
 * Intentionally shares ZERO source imports with src/.
 */

export type RefDecision = 'APPROVE' | 'HOLD' | 'DECLINE';
export type RefReason =
  | 'ACCOUNT_TAKEOVER'
  | 'MULE_ACTIVITY'
  | 'SOCIAL_ENGINEERING_SCAM'
  | 'CARD_TESTING'
  | 'DORMANT_REACTIVATION'
  | 'NONE';

export type RefCondition =
  | { fact: string; op: string; value?: unknown }
  | { all: RefCondition[] }
  | { any: RefCondition[] }
  | { not: RefCondition };

export interface RefRule {
  id: string;
  priority: number;
  enabled: boolean;
  when: RefCondition;
  then: { decision: RefDecision; reason: RefReason; freeze: boolean };
  stop: boolean;
}

export interface RefRuleset {
  version: string;
  default: { decision: RefDecision; reason: RefReason };
  rules: RefRule[];
}

export interface RefResult {
  status: number;
  body: Record<string, unknown>;
}

const KNOWN_BUILTINS = new Set([
  'account.balance',
  'txn.hour',
  'txn.geo_is_home',
  'txn.amount_pct_of_monthly_avg',
  'counterparty.is_new',
  'counterparty.first_seen_days',
  'counterparty.confirmed_fraud',
  'counterparty.mins_since_beneficiary_add',
]);

const KNOWN_EVENTS = new Set([
  'event.type',
  'event.amount',
  'event.account_id',
  'event.customer.id',
  'event.customer.segment',
  'event.customer.age_band',
  'event.customer.account_age_days',
  'event.customer.last_active_days',
  'event.customer.avg_monthly_out',
  'event.customer.home_geo',
  'event.geo',
  'event.device_id',
  'event.rail',
  'event.memo',
  'event.counterparty.account_id',
  'event.counterparty.bank',
  'event.counterparty.name',
  'event.counterparty.first_seen',
  'event.agent_id',
  'event.card_id',
  'event.merchant.id',
  'event.merchant.category',
  'event.merchant.country',
  'event.entry_mode',
  'event.biller_category',
  'event.source',
  'event.source_country',
  'event.success',
  'event.old_device_id',
  'event.new_device_id',
  'event.method',
  'event.beneficiary.account_id',
  'event.beneficiary.bank',
  'event.beneficiary.name',
  'event.ref_seq',
  'event.verdict',
]);

const KNOWN_FEATURES = new Set([
  'f.agents_90m',
  'f.bills_20m',
  'f.card_30m',
  'f.card_cnt_5m',
  'f.card_count_10m',
  'f.card_max_120m',
  'f.card_max_30m',
  'f.card_txn_15m',
  'f.cash_count_60m',
  'f.cash_max_45m',
  'f.cashouts_10m',
  'f.cp_senders_30m',
  'f.cust_amt_60m',
  'f.dev_big_60m',
  'f.dev_fail_30m',
  'f.dev_people_60m',
  'f.devices_60m',
  'f.failed_25m',
  'f.failed_logins_20m',
  'f.failed_logins_30m',
  'f.failed_logins_45m',
  'f.failed_logins_60m',
  'f.last_memo',
  'f.last_out_memo',
  'f.last_reset_method',
  'f.mins_since_device_change',
  'f.mins_since_fail',
  'f.mins_since_login',
  'f.mins_since_out',
  'f.mins_since_reset',
  'f.mins_since_sim_swap',
  'f.new_device',
  'f.out_cnt_60m',
  'f.out_count_10m',
  'f.out_count_15m',
  'f.out_count_20m',
  'f.out_count_25m',
  'f.out_count_30m',
  'f.out_new_sum_90m',
  'f.out_sum_30m_inc',
  'f.out_sum_15m',
  'f.out_sum_30m',
  'f.out_sum_60m',
  'f.out_sum_90m',
  'f.payers_60m',
  'f.senders_15m',
  'f.senders_to_cp_60m',
  'f.small_card_10m',
  'f.tr_max_60m',
]);

const MONEY_IN = new Set(['SALARY_CREDIT', 'REMITTANCE_IN']);
const MONEY_OUT = new Set(['BILL_PAY', 'CARD_TXN', 'MFS_CASHOUT', 'TRANSFER']);

function parseTsMs(ts: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/.exec(ts)!;
  return Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) - 6 * 3600 * 1000;
}

function dayDiff(a: string, b: string): number {
  const da = Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10));
  const db = Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10));
  return Math.floor((da - db) / 86400000);
}

function canonical(v: unknown): string {
  if (v === null) return 'null';
  if (typeof v !== 'object') return JSON.stringify(Object.is(v, -0) ? 0 : v);
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  const o = v as Record<string, unknown>;
  return (
    '{' +
    Object.keys(o)
      .sort()
      .filter((k) => o[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',') +
    '}'
  );
}

export class ReferenceNightEngine {
  private balances = new Map<string, number>();
  private frozen = new Map<string, boolean>();
  private holdsByHour = new Map<string, number>();
  private openHolds = new Map<
    number,
    { accountId: string; amount: number; internalTarget?: string }
  >();
  private fraudPayees = new Set<string>();
  private history: Array<{ seq: number; tsMs: number; ev: Record<string, any> }> = [];
  private bySeq = new Map<number, Record<string, any>>();
  private completed = new Map<number, { canon: string; res: RefResult }>();
  private skipped = new Set<number>();
  private nextSeq = 1;
  private holdCap = 0;
  private ruleset!: RefRuleset;

  constructor(private readonly compiledRuleLookup: (text: string) => RefRule) {}

  processOrderedBatch(events: Array<Record<string, any>>, droppedSeqs: Set<number> = new Set()): Map<number, RefResult> {
    const sorted = [...events].sort((a, b) => (a.seq as number) - (b.seq as number));
    const results = new Map<number, RefResult>();

    for (const ev of sorted) {
      const seq = ev.seq as number;
      const canon = canonical(ev);

      if (this.completed.has(seq)) {
        const prev = this.completed.get(seq)!;
        results.set(seq, prev.canon === canon ? prev.res : { status: 409, body: { error: 'PAYLOAD_MISMATCH' } });
        continue;
      }

      if (this.skipped.has(seq) || seq < this.nextSeq) {
        results.set(seq, { status: 409, body: { error: 'STALE_SEQ' } });
        continue;
      }

      while (this.nextSeq < seq) {
        if (droppedSeqs.has(this.nextSeq)) {
          this.skipped.add(this.nextSeq);
        }
        this.nextSeq += 1;
      }

      const res = this.executeOne(ev);
      this.completed.set(seq, { canon, res });
      this.nextSeq = seq + 1;
      results.set(seq, res);
    }

    return results;
  }

  private compileRuleset(raw: any): RefRuleset {
    return {
      version: raw.version,
      default: { ...raw.default },
      rules: raw.rules.map((r: any) => ({
        ...this.compiledRuleLookup(r.text),
        id: r.id,
        priority: r.priority,
        enabled: r.enabled,
      })),
    };
  }

  private executeOne(ev: Record<string, any>): RefResult {
    const tsMs = parseTsMs(ev.ts);

    if (ev.type === 'SESSION_START') {
      this.holdCap = ev.config.hold_capacity_per_hour;
      for (const a of ev.config.accounts) {
        this.balances.set(a.account_id, a.balance);
        this.frozen.set(a.account_id, false);
      }
      this.ruleset = this.compileRuleset(ev.config.rules);
      this.history.push({ seq: ev.seq, tsMs, ev });
      this.bySeq.set(ev.seq, ev);
      return { status: 200, body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] } };
    }

    if (ev.type === 'RULES_UPDATE') {
      this.ruleset = this.compileRuleset(ev.rules);
      this.history.push({ seq: ev.seq, tsMs, ev });
      this.bySeq.set(ev.seq, ev);
      return { status: 200, body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] } };
    }

    if (ev.type === 'ANALYST_VERDICT') {
      const target = this.bySeq.get(ev.ref_seq);
      if (ev.verdict === 'FRAUD' && target && target.type === 'TRANSFER') {
        this.fraudPayees.add(target.counterparty.account_id);
      }
      const hold = this.openHolds.get(ev.ref_seq);
      if (hold) {
        this.openHolds.delete(ev.ref_seq);
        if (ev.verdict === 'FRAUD') {
          this.balances.set(hold.accountId, this.balances.get(hold.accountId)! + hold.amount);
        } else if (hold.internalTarget) {
          this.balances.set(hold.internalTarget, this.balances.get(hold.internalTarget)! + hold.amount);
        }
      }
      this.history.push({ seq: ev.seq, tsMs, ev });
      this.bySeq.set(ev.seq, ev);
      return { status: 200, body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] } };
    }

    if (MONEY_IN.has(ev.type)) {
      const nb = this.balances.get(ev.account_id)! + ev.amount;
      this.balances.set(ev.account_id, nb);
      this.history.push({ seq: ev.seq, tsMs, ev });
      this.bySeq.set(ev.seq, ev);
      return {
        status: 200,
        body: { decision: 'APPROVE', reason_codes: ['NONE'], matched_rules: [], actions: [], balance_after: nb },
      };
    }

    if (MONEY_OUT.has(ev.type)) {
      const bal = this.balances.get(ev.account_id)!;
      if (this.frozen.get(ev.account_id)) {
        this.history.push({ seq: ev.seq, tsMs, ev });
        this.bySeq.set(ev.seq, ev);
        return {
          status: 200,
          body: { decision: 'DECLINE', reason_codes: ['ACCOUNT_FROZEN'], matched_rules: [], actions: [], balance_after: bal },
        };
      }
      if (bal < ev.amount) {
        this.history.push({ seq: ev.seq, tsMs, ev });
        this.bySeq.set(ev.seq, ev);
        return {
          status: 200,
          body: { decision: 'DECLINE', reason_codes: ['INSUFFICIENT_FUNDS'], matched_rules: [], actions: [], balance_after: bal },
        };
      }

      const enabled = this.ruleset.rules
        .filter((r) => r.enabled)
        .sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

      const factSet = new Set<string>();
      const walk = (c: RefCondition) => {
        if ('fact' in c) {
          if (KNOWN_BUILTINS.has(c.fact) || KNOWN_FEATURES.has(c.fact)) factSet.add(c.fact);
        } else if ('not' in c) walk(c.not);
        else if ('all' in c) c.all.forEach(walk);
        else c.any.forEach(walk);
      };
      enabled.forEach((r) => walk(r.when));

      const facts: Record<string, unknown> = {};
      for (const f of factSet) {
        const v = this.computeFact(f, ev, tsMs, bal);
        facts[f] = v === undefined ? null : v;
      }

      const matched: string[] = [];
      const reasons: RefReason[] = [];
      let dec: RefDecision | null = null;
      let freeze = false;
      const sev: Record<RefDecision, number> = { APPROVE: 0, HOLD: 1, DECLINE: 2 };

      for (const r of enabled) {
        if (this.evalCond(r.when, ev, tsMs, bal)) {
          matched.push(r.id);
          reasons.push(r.then.reason);
          if (dec === null || sev[r.then.decision] > sev[dec]) dec = r.then.decision;
          if (r.then.decision === 'DECLINE' && r.then.freeze) freeze = true;
          if (r.stop) break;
        }
      }

      let finalDec: RefDecision = dec ?? this.ruleset.default.decision;
      let finalReasons: string[] = [];
      if (matched.length === 0) {
        finalReasons = [this.ruleset.default.reason];
      } else {
        const nonNone = reasons.filter((x, i) => x !== 'NONE' && reasons.indexOf(x) === i);
        finalReasons = nonNone.length > 0 ? nonNone : ['NONE'];
      }

      if (finalDec === 'HOLD') {
        const hr = ev.ts.slice(0, 13);
        const used = this.holdsByHour.get(hr) ?? 0;
        if (used >= this.holdCap) {
          finalDec = 'APPROVE';
          finalReasons = ['HOLD_CAPACITY_EXCEEDED'];
        } else {
          this.holdsByHour.set(hr, used + 1);
        }
      }

      const actions: Array<{ type: string; account_id: string }> = [];
      if (finalDec === 'DECLINE' && freeze) {
        actions.push({ type: 'FREEZE', account_id: ev.account_id });
        this.frozen.set(ev.account_id, true);
      }

      if (finalDec === 'APPROVE') {
        this.balances.set(ev.account_id, this.balances.get(ev.account_id)! - ev.amount);
        if (ev.type === 'TRANSFER' && ev.rail === 'INTERNAL') {
          this.balances.set(ev.counterparty.account_id, this.balances.get(ev.counterparty.account_id)! + ev.amount);
        }
      } else if (finalDec === 'HOLD') {
        this.balances.set(ev.account_id, this.balances.get(ev.account_id)! - ev.amount);
        this.openHolds.set(ev.seq, {
          accountId: ev.account_id,
          amount: ev.amount,
          internalTarget: ev.type === 'TRANSFER' && ev.rail === 'INTERNAL' ? ev.counterparty.account_id : undefined,
        });
      }

      this.history.push({ seq: ev.seq, tsMs, ev });
      this.bySeq.set(ev.seq, ev);

      return {
        status: 200,
        body: {
          decision: finalDec,
          reason_codes: finalReasons,
          matched_rules: matched,
          actions,
          balance_after: this.balances.get(ev.account_id)!,
          facts,
        },
      };
    }

    this.history.push({ seq: ev.seq, tsMs, ev });
    this.bySeq.set(ev.seq, ev);
    return { status: 200, body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] } };
  }

  private evalCond(c: RefCondition, ev: Record<string, any>, tsMs: number, bal: number): boolean {
    if ('all' in c) return c.all.every((x) => this.evalCond(x, ev, tsMs, bal));
    if ('any' in c) return c.any.some((x) => this.evalCond(x, ev, tsMs, bal));
    if ('not' in c) return !this.evalCond(c.not, ev, tsMs, bal);

    const val =
      KNOWN_EVENTS.has(c.fact) || KNOWN_BUILTINS.has(c.fact) || KNOWN_FEATURES.has(c.fact)
        ? this.computeFact(c.fact, ev, tsMs, bal)
        : undefined;
    if (c.op === 'is_missing') return val === undefined || val === null;
    if (val === undefined || val === null) return false;

    const t = c.value;
    if (c.op === 'eq' || c.op === 'neq') {
      if (t === null || typeof val !== typeof t) return false;
      return c.op === 'eq' ? val === t : val !== t;
    }
    if (c.op === 'gt' || c.op === 'gte' || c.op === 'lt' || c.op === 'lte') {
      if (typeof val !== 'number' || typeof t !== 'number') return false;
      if (c.op === 'gt') return val > t;
      if (c.op === 'gte') return val >= t;
      if (c.op === 'lt') return val < t;
      return val <= t;
    }
    if (c.op === 'in' || c.op === 'not_in') {
      if (!Array.isArray(t)) return false;
      const found = t.some((x) => typeof x === typeof val && x === val);
      return c.op === 'in' ? found : !found;
    }
    if (c.op === 'contains_any') {
      if (typeof val !== 'string' || !Array.isArray(t)) return false;
      const s = val.normalize('NFC').toLowerCase();
      return t.some((x) => typeof x === 'string' && s.includes(x.normalize('NFC').toLowerCase()));
    }
    return false;
  }

  private computeFact(name: string, ev: Record<string, any>, tsMs: number, bal: number): unknown {
    if (name.startsWith('event.')) {
      let cur: any = ev;
      for (const p of name.slice(6).split('.')) {
        if (cur == null || typeof cur !== 'object') return undefined;
        cur = cur[p];
      }
      return cur === null ? undefined : cur;
    }
    switch (name) {
      case 'account.balance':
        return MONEY_OUT.has(ev.type) ? bal : undefined;
      case 'txn.hour':
        return MONEY_OUT.has(ev.type) ? Number(ev.ts.slice(11, 13)) : undefined;
      case 'txn.geo_is_home':
        return MONEY_OUT.has(ev.type) && ev.geo !== undefined ? ev.geo === ev.customer.home_geo : undefined;
      case 'txn.amount_pct_of_monthly_avg':
        return MONEY_OUT.has(ev.type) ? Math.floor((ev.amount * 100) / Math.max(1, ev.customer.avg_monthly_out)) : undefined;
      case 'counterparty.is_new':
        return ev.type === 'TRANSFER' ? ev.counterparty.first_seen === null : undefined;
      case 'counterparty.first_seen_days':
        return ev.type === 'TRANSFER' && ev.counterparty.first_seen !== null
          ? dayDiff(ev.ts.slice(0, 10), ev.counterparty.first_seen)
          : undefined;
      case 'counterparty.confirmed_fraud':
        return ev.type === 'TRANSFER' ? this.fraudPayees.has(ev.counterparty.account_id) : undefined;
      case 'counterparty.mins_since_beneficiary_add': {
        if (ev.type !== 'TRANSFER') return undefined;
        for (let i = this.history.length - 1; i >= 0; i -= 1) {
          const h = this.history[i]!;
          if (h.ev.type === 'BENEFICIARY_ADD' && h.ev.customer.id === ev.customer.id && h.ev.beneficiary.account_id === ev.counterparty.account_id) {
            return Math.floor((tsMs - h.tsMs) / 60000);
          }
        }
        return undefined;
      }
    }

    const winCount = (mins: number, keyFn: (x: any) => any, pred: (x: any) => boolean) => {
      const k = keyFn(ev);
      if (k === undefined) return undefined;
      return this.history.filter((h) => h.tsMs >= tsMs - mins * 60000 && h.tsMs <= tsMs && keyFn(h.ev) === k && pred(h.ev)).length;
    };
    const winSum = (mins: number, inc: boolean, keyFn: (x: any) => any, pred: (x: any) => boolean) => {
      const k = keyFn(ev);
      if (k === undefined) return undefined;
      let sum = 0;
      for (const h of this.history) {
        if (h.tsMs >= tsMs - mins * 60000 && h.tsMs <= tsMs && keyFn(h.ev) === k && pred(h.ev) && typeof h.ev.amount === 'number') {
          sum += h.ev.amount;
        }
      }
      if (inc && pred(ev) && typeof ev.amount === 'number') sum += ev.amount;
      return sum;
    };
    const winDistinct = (mins: number, inc: boolean, keyFn: (x: any) => any, pred: (x: any) => boolean, valFn: (x: any) => any) => {
      const k = keyFn(ev);
      if (k === undefined) return undefined;
      const set = new Set<string>();
      for (const h of this.history) {
        if (h.tsMs >= tsMs - mins * 60000 && h.tsMs <= tsMs && keyFn(h.ev) === k && pred(h.ev)) {
          set.add(String(valFn(h.ev)));
        }
      }
      if (inc && pred(ev)) set.add(String(valFn(ev)));
      return set.size;
    };

    const acc = (x: any) => x.account_id;
    const cust = (x: any) => x.customer?.id;
    const card = (x: any) => x.card_id;
    const cp = (x: any) => x.counterparty?.account_id;
    const out = (x: any) => MONEY_OUT.has(x.type);

    switch (name) {
      case 'f.out_count_10m': return winCount(10, acc, out);
      case 'f.out_count_15m': return winCount(15, acc, out);
      case 'f.out_count_20m': return winCount(20, acc, out);
      case 'f.out_count_25m': return winCount(25, acc, out);
      case 'f.out_count_30m': return winCount(30, acc, out);
      case 'f.out_cnt_60m': return winCount(60, acc, out);
      case 'f.out_sum_15m': return winSum(15, false, acc, out);
      case 'f.out_sum_30m': return winSum(30, false, acc, out);
      case 'f.out_sum_30m_inc': return winSum(30, true, acc, out);
      case 'f.out_sum_60m': return winSum(60, false, acc, out);
      case 'f.out_sum_90m': return winSum(90, false, acc, out);
      case 'f.failed_logins_45m': return winCount(45, cust, (x) => x.type === 'LOGIN' && x.success === false);
      case 'f.card_cnt_5m': return winCount(5, card, (x) => x.type === 'CARD_TXN');
      case 'f.senders_to_cp_60m': return winDistinct(60, true, cp, (x) => x.type === 'TRANSFER', acc);
      case 'f.payers_60m': return winDistinct(60, false, cp, (x) => x.type === 'TRANSFER', acc);
      case 'f.mins_since_sim_swap': {
        const k = cust(ev);
        if (!k) return undefined;
        for (let i = this.history.length - 1; i >= 0; i -= 1) {
          if (this.history[i]!.ev.type === 'SIM_SWAP' && cust(this.history[i]!.ev) === k) {
            return Math.floor((tsMs - this.history[i]!.tsMs) / 60000);
          }
        }
        return undefined;
      }
      default:
        return undefined;
    }
  }
}
