import { EventType, FraudReason, RuleDecision } from '../rules/keyword-table';
import { RawRulesetInput } from '../rules/rule-ast.types';

export type CustomerSegment =
  | 'STUDENT'
  | 'SALARIED'
  | 'BUSINESS'
  | 'ELDERLY'
  | 'EXPAT_FAMILY'
  | 'GENERAL';

export type AgeBand = '18-25' | '26-35' | '36-45' | '46-59' | '60+';
export type TransferRail = 'NPSB' | 'BEFTN' | 'RTGS' | 'INTERNAL';
export type CardEntryMode = 'ONLINE' | 'POS';
export type AnalystVerdictValue = 'FRAUD' | 'LEGIT';

export interface CustomerBlock {
  id: string;
  segment: CustomerSegment;
  age_band: AgeBand;
  account_age_days: number;
  last_active_days: number;
  avg_monthly_out: number;
  home_geo: string;
}

export interface CounterpartyBlock {
  account_id: string;
  bank: string;
  name: string;
  first_seen: string | null;
}

export interface BeneficiaryBlock {
  account_id: string;
  bank: string;
  name: string;
}

export interface MerchantBlock {
  id: string;
  category: string;
  country: string;
}

export interface SessionAccountConfig {
  account_id: string;
  customer_id: string;
  balance: number;
}

export interface SessionConfig {
  night_start: string;
  night_end: string;
  hold_capacity_per_hour: number;
  gap_timeout_ms: number;
  accounts: SessionAccountConfig[];
  rules: RawRulesetInput;
}

export interface BaseEventEnvelope {
  session_id: string;
  seq: number;
  type: EventType;
  ts: string;
  received_at: string;
}

export interface SessionStartEvent extends BaseEventEnvelope {
  type: 'SESSION_START';
  config: SessionConfig;
}

export interface SessionEndEvent extends BaseEventEnvelope {
  type: 'SESSION_END';
}

export interface RulesUpdateEvent extends BaseEventEnvelope {
  type: 'RULES_UPDATE';
  rules: RawRulesetInput;
}

export interface AnalystVerdictEvent extends BaseEventEnvelope {
  type: 'ANALYST_VERDICT';
  ref_seq: number;
  verdict: AnalystVerdictValue;
}

export interface BeneficiaryAddEvent extends BaseEventEnvelope {
  type: 'BENEFICIARY_ADD';
  customer: CustomerBlock;
  beneficiary: BeneficiaryBlock;
}

export interface BillPayEvent extends BaseEventEnvelope {
  type: 'BILL_PAY';
  customer: CustomerBlock;
  account_id: string;
  amount: number;
  biller_category: string;
}

export interface CardTxnEvent extends BaseEventEnvelope {
  type: 'CARD_TXN';
  customer: CustomerBlock;
  account_id: string;
  amount: number;
  card_id: string;
  merchant: MerchantBlock;
  entry_mode: CardEntryMode;
}

export interface DeviceChangeEvent extends BaseEventEnvelope {
  type: 'DEVICE_CHANGE';
  customer: CustomerBlock;
  old_device_id: string;
  new_device_id: string;
}

export interface LoginEvent extends BaseEventEnvelope {
  type: 'LOGIN';
  customer: CustomerBlock;
  device_id: string;
  geo: string;
  success: boolean;
}

export interface MfsCashoutEvent extends BaseEventEnvelope {
  type: 'MFS_CASHOUT';
  customer: CustomerBlock;
  account_id: string;
  amount: number;
  agent_id: string;
  geo: string;
  memo?: string | null;
}

export interface PasswordResetEvent extends BaseEventEnvelope {
  type: 'PASSWORD_RESET';
  customer: CustomerBlock;
  device_id: string;
  method: string;
}

export interface RemittanceInEvent extends BaseEventEnvelope {
  type: 'REMITTANCE_IN';
  customer: CustomerBlock;
  account_id: string;
  amount: number;
  source_country: string;
}

export interface SalaryCreditEvent extends BaseEventEnvelope {
  type: 'SALARY_CREDIT';
  customer: CustomerBlock;
  account_id: string;
  amount: number;
  source: string;
}

export interface SimSwapEvent extends BaseEventEnvelope {
  type: 'SIM_SWAP';
  customer: CustomerBlock;
}

export interface TransferEvent extends BaseEventEnvelope {
  type: 'TRANSFER';
  customer: CustomerBlock;
  account_id: string;
  amount: number;
  rail: TransferRail;
  device_id: string;
  geo: string;
  counterparty: CounterpartyBlock;
  memo?: string | null;
}

export type NightWatchEvent =
  | SessionStartEvent
  | SessionEndEvent
  | RulesUpdateEvent
  | AnalystVerdictEvent
  | BeneficiaryAddEvent
  | BillPayEvent
  | CardTxnEvent
  | DeviceChangeEvent
  | LoginEvent
  | MfsCashoutEvent
  | PasswordResetEvent
  | RemittanceInEvent
  | SalaryCreditEvent
  | SimSwapEvent
  | TransferEvent;

export interface FreezeAction {
  type: 'FREEZE';
  account_id: string;
}

export type DecisionType = RuleDecision | 'ACK';

export type ResponseReasonCode =
  | FraudReason
  | 'ACCOUNT_FROZEN'
  | 'INSUFFICIENT_FUNDS'
  | 'HOLD_CAPACITY_EXCEEDED';

export interface DecideSuccessResponse {
  decision: DecisionType;
  reason_codes: ResponseReasonCode[];
  matched_rules: string[];
  actions: FreezeAction[];
  balance_after?: number;
  facts?: Record<string, string | number | boolean | null>;
  explanation?: string;
}

export interface ExecutionResult {
  status: number;
  body: Record<string, unknown>;
}
