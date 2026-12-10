import { Injectable } from '@nestjs/common';
import { DomainHttpException } from '../../common/errors/domain.exception';
import { assertSafeJsonStructure } from '../../common/utils/json-safety.util';
import {
  EVENT_TYPES,
  EventType,
  FRAUD_REASONS,
  FraudReason,
  RULE_DECISIONS,
  RuleDecision,
} from '../rules/keyword-table';
import { RawRuleInput, RawRulesetInput } from '../rules/rule-ast.types';
import {
  AgeBand,
  AnalystVerdictValue,
  BeneficiaryBlock,
  CardEntryMode,
  CounterpartyBlock,
  CustomerBlock,
  CustomerSegment,
  MerchantBlock,
  NightWatchEvent,
  SessionAccountConfig,
  SessionConfig,
  TransferRail,
} from './night-watch.types';

const EVENT_TYPE_SET = new Set<string>(EVENT_TYPES);
const SEGMENT_SET = new Set<CustomerSegment>([
  'STUDENT',
  'SALARIED',
  'BUSINESS',
  'ELDERLY',
  'EXPAT_FAMILY',
  'GENERAL',
]);
const AGE_BAND_SET = new Set<AgeBand>(['18-25', '26-35', '36-45', '46-59', '60+']);
const RAIL_SET = new Set<TransferRail>(['NPSB', 'BEFTN', 'RTGS', 'INTERNAL']);
const ENTRY_MODE_SET = new Set<CardEntryMode>(['ONLINE', 'POS']);
const VERDICT_SET = new Set<AnalystVerdictValue>(['FRAUD', 'LEGIT']);
const DECISION_SET = new Set<string>(RULE_DECISIONS);
const REASON_SET = new Set<string>(FRAUD_REASONS);

// YYYY-MM-DDTHH:MM:SS+06:00
const DHAKA_TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/;
const DATE_YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
// Disallow dangerous ASCII control chars (except \n, \r, \t on free text if ever used)
const STRICT_CONTROL_RE = /[\u0000-\u001F\u007F]/;
const TEXT_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

export function parseDhakaTimestampMs(ts: string): number | null {
  const m = DHAKA_TS_RE.exec(ts);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const min = Number(m[5]);
  const sec = Number(m[6]);

  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || min > 59 || sec > 59) return null;

  const utcCheck = new Date(Date.UTC(year, month - 1, day, hour, min, sec));
  if (
    utcCheck.getUTCFullYear() !== year ||
    utcCheck.getUTCMonth() !== month - 1 ||
    utcCheck.getUTCDate() !== day
  ) {
    return null;
  }

  // Convert Dhaka (+06:00) wall time to UTC epoch ms
  return utcCheck.getTime() - 6 * 3600 * 1000;
}

export function isValidYmdDate(ymd: string): boolean {
  const m = DATE_YMD_RE.exec(ymd);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function requireKey(obj: Record<string, unknown>, key: string): unknown {
  if (!Object.hasOwn(obj, key) || obj[key] === undefined || obj[key] === null) {
    throw new DomainHttpException(400, 'MISSING_FIELD');
  }
  return obj[key];
}

function requireNonEmptyString(
  obj: Record<string, unknown>,
  key: string,
  allowTextNewlines = false,
): string {
  const raw = requireKey(obj, key);
  if (typeof raw !== 'string') {
    throw new DomainHttpException(400, 'INVALID_FIELD');
  }
  const ctrlRe = allowTextNewlines ? TEXT_CONTROL_RE : STRICT_CONTROL_RE;
  if (ctrlRe.test(raw) || raw.trim().length === 0) {
    throw new DomainHttpException(400, 'INVALID_FIELD');
  }
  return raw;
}

function optionalNullableString(obj: Record<string, unknown>, key: string): string | null | undefined {
  if (!Object.hasOwn(obj, key) || obj[key] === undefined) {
    return undefined;
  }
  const raw = obj[key];
  if (raw === null) return null;
  if (typeof raw !== 'string' || TEXT_CONTROL_RE.test(raw)) {
    throw new DomainHttpException(400, 'INVALID_FIELD');
  }
  return raw;
}

function requireSafeInt(
  obj: Record<string, unknown>,
  key: string,
  minValue: number,
): number {
  const raw = requireKey(obj, key);
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isSafeInteger(raw) || raw < minValue) {
    throw new DomainHttpException(400, 'INVALID_FIELD');
  }
  return Object.is(raw, -0) ? 0 : raw;
}

function requireBoolean(obj: Record<string, unknown>, key: string): boolean {
  const raw = requireKey(obj, key);
  if (typeof raw !== 'boolean') {
    throw new DomainHttpException(400, 'INVALID_FIELD');
  }
  return raw;
}

function requireTimestamp(obj: Record<string, unknown>, key: string): string {
  const raw = requireNonEmptyString(obj, key);
  if (parseDhakaTimestampMs(raw) === null) {
    throw new DomainHttpException(400, 'INVALID_FIELD');
  }
  return raw;
}

function requireEnum<T extends string>(
  obj: Record<string, unknown>,
  key: string,
  allowed: Set<T>,
): T {
  const raw = requireNonEmptyString(obj, key);
  if (!allowed.has(raw as T)) {
    throw new DomainHttpException(400, 'INVALID_FIELD');
  }
  return raw as T;
}

function validateCustomer(obj: Record<string, unknown>): CustomerBlock {
  const raw = requireKey(obj, 'customer');
  if (!isPlainRecord(raw)) {
    throw new DomainHttpException(400, 'INVALID_FIELD');
  }
  return {
    id: requireNonEmptyString(raw, 'id'),
    segment: requireEnum(raw, 'segment', SEGMENT_SET),
    age_band: requireEnum(raw, 'age_band', AGE_BAND_SET),
    account_age_days: requireSafeInt(raw, 'account_age_days', 0),
    last_active_days: requireSafeInt(raw, 'last_active_days', 0),
    avg_monthly_out: requireSafeInt(raw, 'avg_monthly_out', 0),
    home_geo: requireNonEmptyString(raw, 'home_geo'),
  };
}

function validateCounterparty(obj: Record<string, unknown>): CounterpartyBlock {
  const raw = requireKey(obj, 'counterparty');
  if (!isPlainRecord(raw)) {
    throw new DomainHttpException(400, 'INVALID_FIELD');
  }
  const account_id = requireNonEmptyString(raw, 'account_id');
  const bank = requireNonEmptyString(raw, 'bank');
  const name = requireNonEmptyString(raw, 'name', true);

  // first_seen: key itself is required; value may be YYYY-MM-DD or null
  if (!Object.hasOwn(raw, 'first_seen') || raw.first_seen === undefined) {
    throw new DomainHttpException(400, 'MISSING_FIELD');
  }
  let first_seen: string | null;
  if (raw.first_seen === null) {
    first_seen = null;
  } else if (typeof raw.first_seen === 'string' && isValidYmdDate(raw.first_seen)) {
    first_seen = raw.first_seen;
  } else {
    throw new DomainHttpException(400, 'INVALID_FIELD');
  }

  return { account_id, bank, name, first_seen };
}

function validateBeneficiary(obj: Record<string, unknown>): BeneficiaryBlock {
  const raw = requireKey(obj, 'beneficiary');
  if (!isPlainRecord(raw)) {
    throw new DomainHttpException(400, 'INVALID_FIELD');
  }
  return {
    account_id: requireNonEmptyString(raw, 'account_id'),
    bank: requireNonEmptyString(raw, 'bank'),
    name: requireNonEmptyString(raw, 'name', true),
  };
}

function validateMerchant(obj: Record<string, unknown>): MerchantBlock {
  const raw = requireKey(obj, 'merchant');
  if (!isPlainRecord(raw)) {
    throw new DomainHttpException(400, 'INVALID_FIELD');
  }
  return {
    id: requireNonEmptyString(raw, 'id'),
    category: requireNonEmptyString(raw, 'category'),
    country: requireNonEmptyString(raw, 'country'),
  };
}

function validateRuleset(raw: unknown): RawRulesetInput {
  if (!isPlainRecord(raw)) {
    throw new DomainHttpException(400, 'INVALID_FIELD');
  }
  const version = requireNonEmptyString(raw, 'version');
  const defRaw = requireKey(raw, 'default');
  if (!isPlainRecord(defRaw)) {
    throw new DomainHttpException(400, 'INVALID_FIELD');
  }
  const decision = requireEnum(defRaw, 'decision', DECISION_SET) as RuleDecision;
  const reason = requireEnum(defRaw, 'reason', REASON_SET) as FraudReason;

  const rulesRaw = requireKey(raw, 'rules');
  if (!Array.isArray(rulesRaw)) {
    throw new DomainHttpException(400, 'INVALID_FIELD');
  }

  const seenIds = new Set<string>();
  const rules: RawRuleInput[] = rulesRaw.map((item) => {
    if (!isPlainRecord(item)) {
      throw new DomainHttpException(400, 'INVALID_FIELD');
    }
    const id = requireNonEmptyString(item, 'id');
    if (seenIds.has(id)) {
      throw new DomainHttpException(400, 'INVALID_FIELD');
    }
    seenIds.add(id);

    const priorityRaw = requireKey(item, 'priority');
    if (
      typeof priorityRaw !== 'number' ||
      !Number.isFinite(priorityRaw) ||
      !Number.isSafeInteger(priorityRaw)
    ) {
      throw new DomainHttpException(400, 'INVALID_FIELD');
    }
    const enabled = requireBoolean(item, 'enabled');
    const text = requireNonEmptyString(item, 'text', true);

    return {
      id,
      priority: Object.is(priorityRaw, -0) ? 0 : priorityRaw,
      enabled,
      text,
    };
  });

  return {
    version,
    default: { decision, reason },
    rules,
  };
}

function validateConfig(obj: Record<string, unknown>): SessionConfig {
  const raw = requireKey(obj, 'config');
  if (!isPlainRecord(raw)) {
    throw new DomainHttpException(400, 'INVALID_FIELD');
  }
  const night_start = requireTimestamp(raw, 'night_start');
  const night_end = requireTimestamp(raw, 'night_end');
  const startMs = parseDhakaTimestampMs(night_start)!;
  const endMs = parseDhakaTimestampMs(night_end)!;
  if (startMs > endMs) {
    throw new DomainHttpException(400, 'INVALID_FIELD');
  }

  const hold_capacity_per_hour = requireSafeInt(raw, 'hold_capacity_per_hour', 0);
  const gap_timeout_ms = requireSafeInt(raw, 'gap_timeout_ms', 0);

  const accountsRaw = requireKey(raw, 'accounts');
  if (!Array.isArray(accountsRaw)) {
    throw new DomainHttpException(400, 'INVALID_FIELD');
  }
  const seenAccounts = new Set<string>();
  const accounts: SessionAccountConfig[] = accountsRaw.map((acc) => {
    if (!isPlainRecord(acc)) {
      throw new DomainHttpException(400, 'INVALID_FIELD');
    }
    const account_id = requireNonEmptyString(acc, 'account_id');
    if (seenAccounts.has(account_id)) {
      throw new DomainHttpException(400, 'INVALID_FIELD');
    }
    seenAccounts.add(account_id);
    return {
      account_id,
      customer_id: requireNonEmptyString(acc, 'customer_id'),
      balance: requireSafeInt(acc, 'balance', 0),
    };
  });

  const rulesRaw = requireKey(raw, 'rules');
  const rules = validateRuleset(rulesRaw);

  return {
    night_start,
    night_end,
    hold_capacity_per_hour,
    gap_timeout_ms,
    accounts,
    rules,
  };
}

@Injectable()
export class EventValidator {
  validateAndParse(body: unknown): NightWatchEvent {
    if (!isPlainRecord(body)) {
      throw new DomainHttpException(400, 'MALFORMED_JSON');
    }

    // Iterative deep-nesting and prototype-key guard
    assertSafeJsonStructure(body, 32);

    const session_id = requireNonEmptyString(body, 'session_id');
    const seq = requireSafeInt(body, 'seq', 1);

    const typeRaw = requireKey(body, 'type');
    if (typeof typeRaw !== 'string') {
      throw new DomainHttpException(400, 'INVALID_FIELD');
    }
    if (!EVENT_TYPE_SET.has(typeRaw)) {
      throw new DomainHttpException(400, 'UNKNOWN_TYPE');
    }
    const type = typeRaw as EventType;

    const ts = requireTimestamp(body, 'ts');
    const received_at = requireTimestamp(body, 'received_at');

    const base = { session_id, seq, type, ts, received_at };

    switch (type) {
      case 'SESSION_START': {
        if (seq !== 1) {
          throw new DomainHttpException(400, 'INVALID_FIELD');
        }
        return {
          ...base,
          type: 'SESSION_START',
          config: validateConfig(body),
        };
      }

      case 'SESSION_END':
        return { ...base, type: 'SESSION_END' };

      case 'RULES_UPDATE': {
        const rulesRaw = requireKey(body, 'rules');
        return {
          ...base,
          type: 'RULES_UPDATE',
          rules: validateRuleset(rulesRaw),
        };
      }

      case 'ANALYST_VERDICT':
        return {
          ...base,
          type: 'ANALYST_VERDICT',
          ref_seq: requireSafeInt(body, 'ref_seq', 1),
          verdict: requireEnum(body, 'verdict', VERDICT_SET),
        };

      case 'BENEFICIARY_ADD':
        return {
          ...base,
          type: 'BENEFICIARY_ADD',
          customer: validateCustomer(body),
          beneficiary: validateBeneficiary(body),
        };

      case 'BILL_PAY':
        return {
          ...base,
          type: 'BILL_PAY',
          customer: validateCustomer(body),
          account_id: requireNonEmptyString(body, 'account_id'),
          amount: requireSafeInt(body, 'amount', 1),
          biller_category: requireNonEmptyString(body, 'biller_category'),
        };

      case 'CARD_TXN':
        return {
          ...base,
          type: 'CARD_TXN',
          customer: validateCustomer(body),
          account_id: requireNonEmptyString(body, 'account_id'),
          amount: requireSafeInt(body, 'amount', 1),
          card_id: requireNonEmptyString(body, 'card_id'),
          merchant: validateMerchant(body),
          entry_mode: requireEnum(body, 'entry_mode', ENTRY_MODE_SET),
        };

      case 'DEVICE_CHANGE':
        return {
          ...base,
          type: 'DEVICE_CHANGE',
          customer: validateCustomer(body),
          old_device_id: requireNonEmptyString(body, 'old_device_id'),
          new_device_id: requireNonEmptyString(body, 'new_device_id'),
        };

      case 'LOGIN':
        return {
          ...base,
          type: 'LOGIN',
          customer: validateCustomer(body),
          device_id: requireNonEmptyString(body, 'device_id'),
          geo: requireNonEmptyString(body, 'geo'),
          success: requireBoolean(body, 'success'),
        };

      case 'MFS_CASHOUT':
        return {
          ...base,
          type: 'MFS_CASHOUT',
          customer: validateCustomer(body),
          account_id: requireNonEmptyString(body, 'account_id'),
          amount: requireSafeInt(body, 'amount', 1),
          agent_id: requireNonEmptyString(body, 'agent_id'),
          geo: requireNonEmptyString(body, 'geo'),
          memo: optionalNullableString(body, 'memo'),
        };

      case 'PASSWORD_RESET':
        return {
          ...base,
          type: 'PASSWORD_RESET',
          customer: validateCustomer(body),
          device_id: requireNonEmptyString(body, 'device_id'),
          method: requireNonEmptyString(body, 'method'),
        };

      case 'REMITTANCE_IN':
        return {
          ...base,
          type: 'REMITTANCE_IN',
          customer: validateCustomer(body),
          account_id: requireNonEmptyString(body, 'account_id'),
          amount: requireSafeInt(body, 'amount', 1),
          source_country: requireNonEmptyString(body, 'source_country'),
        };

      case 'SALARY_CREDIT':
        return {
          ...base,
          type: 'SALARY_CREDIT',
          customer: validateCustomer(body),
          account_id: requireNonEmptyString(body, 'account_id'),
          amount: requireSafeInt(body, 'amount', 1),
          source: requireNonEmptyString(body, 'source'),
        };

      case 'SIM_SWAP':
        return {
          ...base,
          type: 'SIM_SWAP',
          customer: validateCustomer(body),
        };

      case 'TRANSFER':
        return {
          ...base,
          type: 'TRANSFER',
          customer: validateCustomer(body),
          account_id: requireNonEmptyString(body, 'account_id'),
          amount: requireSafeInt(body, 'amount', 1),
          rail: requireEnum(body, 'rail', RAIL_SET),
          device_id: requireNonEmptyString(body, 'device_id'),
          geo: requireNonEmptyString(body, 'geo'),
          counterparty: validateCounterparty(body),
          memo: optionalNullableString(body, 'memo'),
        };
    }
  }
}
