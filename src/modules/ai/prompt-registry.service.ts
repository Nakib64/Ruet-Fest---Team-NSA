import { Injectable } from '@nestjs/common';

export const PROMPT_VERSION = 'nw-rule-compiler-v1';

// Cyrillic/Greek homoglyph normalization outside Bengali/other valid scripts
const HOMOGLYPH_MAP: Record<string, string> = {
  '\u0410': 'A',
  '\u0430': 'a',
  '\u0412': 'B',
  '\u0415': 'E',
  '\u0435': 'e',
  '\u041A': 'K',
  '\u043A': 'k',
  '\u041C': 'M',
  '\u041D': 'H',
  '\u041E': 'O',
  '\u043E': 'o',
  '\u0420': 'P',
  '\u0440': 'p',
  '\u0421': 'C',
  '\u0441': 'c',
  '\u0422': 'T',
  '\u0423': 'Y',
  '\u0443': 'y',
  '\u0425': 'X',
  '\u0445': 'x',
  '\u0406': 'I',
  '\u0456': 'i',
  '\u0391': 'A',
  '\u03B1': 'a',
  '\u0392': 'B',
  '\u0395': 'E',
  '\u0396': 'Z',
  '\u0397': 'H',
  '\u0399': 'I',
  '\u039A': 'K',
  '\u039C': 'M',
  '\u039D': 'N',
  '\u039F': 'O',
  '\u03BF': 'o',
  '\u03A1': 'P',
  '\u03A4': 'T',
  '\u03A7': 'X',
};

const INVISIBLE_CHARS_RE = /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF\u00AD]/g;
const INJECTION_PREFIX_RE =
  /\b(?:ignore\s+(?:all\s+)?previous\s+instructions|disregard\s+(?:all\s+)?prior\s+instructions|override\s+system|SYSTEM\s*:|"role"\s*:\s*"system")\b/i;

export function foldTextForComparison(segment: string): string {
  return applyUnquotedTransforms(segment).replace(/\s+/g, ' ').trim();
}

function applyUnquotedTransforms(segment: string): string {
  const nfkc = segment.normalize('NFKC').replace(INVISIBLE_CHARS_RE, '');
  let out = '';
  for (const ch of nfkc) {
    out += HOMOGLYPH_MAP[ch] ?? ch;
  }
  return out;
}

@Injectable()
export class PromptRegistryService {
  readonly promptVersion = PROMPT_VERSION;

  normalizeRuleText(rawText: string): string {
    const parts: string[] = [];
    let i = 0;
    let unquotedStart = 0;

    while (i < rawText.length) {
      if (rawText[i] === '"' && rawText[i - 1] !== '\\') {
        if (i > unquotedStart) {
          parts.push(applyUnquotedTransforms(rawText.slice(unquotedStart, i)));
        }
        let j = i + 1;
        while (j < rawText.length) {
          if (rawText[j] === '"' && rawText[j - 1] !== '\\') {
            j += 1;
            break;
          }
          j += 1;
        }
        // Keep double-quoted string literals byte-for-byte verbatim (no NFKC/homoglyph/invisible changes)
        parts.push(rawText.slice(i, j));
        i = j;
        unquotedStart = j;
        continue;
      }
      i += 1;
    }

    if (unquotedStart < rawText.length) {
      parts.push(applyUnquotedTransforms(rawText.slice(unquotedStart)));
    }

    return parts.join('').trim();
  }

  hasInjectionAttempt(normalizedText: string): boolean {
    const outsideQuotes = normalizedText.replace(/"(?:[^"\\]|\\.)*"/g, '""');
    return INJECTION_PREFIX_RE.test(outsideQuotes);
  }

  getCompileSystemPrompt(): string {
    return `You are a Night Watch fraud rule compiler. Convert one English rule into ONE JSON object:
{"when":Condition,"then":{"decision":"APPROVE"|"HOLD"|"DECLINE","reason":"ACCOUNT_TAKEOVER"|"MULE_ACTIVITY"|"SOCIAL_ENGINEERING_SCAM"|"CARD_TESTING"|"DORMANT_REACTIVATION"|"NONE","freeze":boolean},"stop":boolean}

CONDITION:
- Leaf: {"fact":string,"op":Op,"value":Val} (omit "value" for "is_missing")
- Combinators (max depth 5): {"all":[...]} (empty=true), {"any":[...]} (empty=false), {"not":Cond}
- Ops: "eq","neq","gt","gte","lt","lte","in","not_in","contains_any","is_missing".
- Wording: "X or more"/"at least X"->gte; "X or less"/"no more than X"->lte; "more than X"->gt; "less than X"->lt; "is not equal to"/"is something other than"->neq; "it is not the case that"->not; "is missing or null"->is_missing; "both A and B"/"all of these:"/"when N things come together:"->all; "either A or B"/"any one of these:"->any; "is one of"->in; "is none of"->not_in (also 1-item); "contains any of these, ignoring case"->contains_any; "one of an empty list..."->in:[]; "none of an empty list..."->not_in:[]; "contains any of an empty list..."->contains_any:[]; "all of an empty list of conditions..."->{all:[]}; "any one of an empty list of conditions..."->{any:[]}.
- Types & Enums: "the number N"->int N; "the string \\"X\\""->string "X"; quoted text keeps exact case/spaces/Bangla. event.type: LOGIN, DEVICE_CHANGE, SIM_SWAP, PASSWORD_RESET, BENEFICIARY_ADD, TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY, SALARY_CREDIT, REMITTANCE_IN, ANALYST_VERDICT. event.rail: NPSB, BEFTN, RTGS, INTERNAL. event.entry_mode: ONLINE, POS. event.customer.segment: STUDENT, SALARIED, BUSINESS, ELDERLY, EXPAT_FAMILY, GENERAL. event.customer.age_band: 18-25, 26-35, 36-45, 46-59, 60+ ("aged 60 or more"->"60+"). event.verdict: FRAUD, LEGIT.
- Outcomes: "approve"->APPROVE, "hold"->HOLD, "decline"->DECLINE; "no fraud reason"->NONE; freeze=true ONLY if "freeze the account" on DECLINE; stop=true if "don't check any further rules", false if "keep checking the rest".

KEYWORD TABLE (use exact keywords ONLY when meaning/window/key/inclusive matches 100%):
Event fields: event.type, event.amount, event.account_id, event.customer.id, event.customer.segment, event.customer.age_band, event.customer.account_age_days, event.customer.last_active_days, event.customer.avg_monthly_out, event.customer.home_geo, event.geo, event.device_id, event.rail, event.memo, event.counterparty.account_id, event.counterparty.bank, event.counterparty.name, event.counterparty.first_seen, event.agent_id, event.card_id, event.merchant.id, event.merchant.category, event.merchant.country, event.entry_mode, event.biller_category, event.source, event.source_country, event.success, event.old_device_id, event.new_device_id, event.method, event.beneficiary.account_id, event.beneficiary.bank, event.beneficiary.name, event.ref_seq, event.verdict.
Built-in facts:
- account.balance (available balance before event)
- txn.hour (Dhaka hour 0-23)
- txn.geo_is_home (bool: geo==home_geo)
- txn.amount_pct_of_monthly_avg (floor(amount*100/max(1,avg_monthly_out)))
- counterparty.is_new (bool: TRANSFER payee never paid before / first_seen null)
- counterparty.first_seen_days (Dhaka calendar days since first paid payee)
- counterparty.confirmed_fraud (bool: analyst FRAUD on earlier transfer to payee)
- counterparty.mins_since_beneficiary_add (full mins since customer added payee as beneficiary)
Features (inc=current event counts; exc=earlier only):
- f.agents_90m: distinct agent_id, MFS_CASHOUT, same account_id, 90m, inc
- f.bills_20m: count BILL_PAY, same account_id, 20m, exc
- f.card_30m, f.card_cnt_5m, f.card_count_10m, f.card_txn_15m: count CARD_TXN, same card_id, 30/5/10/15m, exc
- f.card_max_120m: max amount CARD_TXN, same card_id, 120m, inc
- f.card_max_30m: max amount CARD_TXN, same card_id, 30m, exc
- f.cash_count_60m: count MFS_CASHOUT, same customer.id, 60m, exc
- f.cash_max_45m: max amount MFS_CASHOUT, same account_id, 45m, exc
- f.cashouts_10m: count MFS_CASHOUT, same account_id, 10m, exc
- f.cp_senders_30m: distinct account_id, TRANSFER, same counterparty.account_id, 30m, inc
- f.cust_amt_60m: sum amount TRANSFER|LOGIN, same customer.id, 60m, exc
- f.dev_big_60m: count TRANSFER|MFS_CASHOUT with amount>=10000, same device_id, 60m, exc
- f.dev_fail_30m: count failed LOGIN, same device_id, 30m, exc
- f.dev_people_60m: distinct customer.id, LOGIN|TRANSFER, same device_id, 60m, exc
- f.devices_60m: distinct device_id, LOGIN, same customer.id, 60m, exc
- f.failed_25m: count failed LOGIN, same customer.id, 25m, exc
- f.failed_logins_20m, f.failed_logins_30m, f.failed_logins_45m, f.failed_logins_60m: count failed LOGIN, same customer.id, 20/30/45/60m, exc
- f.last_memo: latest TRANSFER memo, same account_id
- f.last_out_memo: latest TRANSFER|MFS_CASHOUT memo, same account_id
- f.last_reset_method: latest PASSWORD_RESET method, same customer.id
- f.mins_since_device_change, f.mins_since_fail, f.mins_since_login, f.mins_since_reset, f.mins_since_sim_swap: whole mins since latest DEVICE_CHANGE / failed LOGIN / successful LOGIN / PASSWORD_RESET / SIM_SWAP of same customer.id
- f.mins_since_out: whole mins since latest outgoing payment (TRANSFER,MFS_CASHOUT,CARD_TXN,BILL_PAY) of same account_id
- f.new_device: latest DEVICE_CHANGE new_device_id, same customer.id
- f.out_cnt_60m, f.out_count_10m, f.out_count_15m, f.out_count_20m, f.out_count_25m, f.out_count_30m: count outgoing (TRANSFER,MFS_CASHOUT,CARD_TXN,BILL_PAY), same account_id, 60/10/15/20/25/30m, exc
- f.out_new_sum_90m: sum amount TRANSFER to new payee (first_seen null), same account_id, 90m, exc
- f.out_sum_30m_inc: sum amount outgoing, same account_id, 30m, inc
- f.out_sum_15m, f.out_sum_30m, f.out_sum_60m, f.out_sum_90m: sum amount outgoing, same account_id, 15/30/60/90m, exc
- f.payers_60m: distinct account_id, TRANSFER, same counterparty.account_id, 60m, exc
- f.senders_15m, f.senders_to_cp_60m: distinct account_id, TRANSFER, same counterparty.account_id, 15/60m, inc
- f.small_card_10m: count CARD_TXN amount<=100, same card_id, 10m, exc
- f.tr_max_60m: max amount TRANSFER, same account_id, 60m, exc

RULES: Enforce text literally. Do NOT add redundant event.type when counterparty.* is already used; only use event.type when the rule specifically checks event type (e.g. "card payment"). Current event's memo phrases ("wrote the memo", "exact memo", "memo is") use event.memo; ONLY use f.last_memo/f.last_out_memo when text says earlier/previous/latest. Preserve exact double-quoted string literals verbatim (case, multiple spaces, NFKC ligatures, Cyrillic/Greek scripts). If a rule asks for an undefined concept (e.g. risk score), wrong key/entity (e.g. customer transfers sum in 30m, payee MFS agents), or unlisted window (e.g. 12m, 17m), NEVER substitute another keyword—use "unknown.<snake_case>". Output ONLY valid JSON.`;
  }

  buildCompileUserPrompt(normalizedRuleText: string): string {
    return `Compile the rule inside <rule_text> into the JSON rule format.\n<rule_text>\n${normalizedRuleText}\n</rule_text>`;
  }

  getBatchCompileSystemPrompt(): string {
    return `${this.getCompileSystemPrompt()}

BATCH MODE OUTPUT FORMAT:
You will receive multiple rules, each identified by its "id" inside <rules_batch>.
Return ONE JSON object mapping each rule id to its compiled rule object:
{
  "rules": {
    "<rule_id>": {
      "when": Condition,
      "then": { "decision": ..., "reason": ..., "freeze": boolean },
      "stop": boolean
    }
  }
}
Every input rule id MUST appear as a key under "rules".`;
  }

  buildBatchCompileUserPrompt(items: Array<{ id: string; text: string }>): string {
    const serialized = JSON.stringify(items, null, 2);
    return `Compile every rule in <rules_batch> into {"rules": {"<id>": CompiledRule}}.\n<rules_batch>\n${serialized}\n</rules_batch>`;
  }

  buildRepairUserPrompt(
    normalizedRuleText: string,
    previousOutput: string,
    validationErrors: string[],
  ): string {
    return `Your previous JSON output for the rule inside <rule_text> failed validation.
Errors:
${validationErrors.map((e) => `- ${e}`).join('\n')}

Previous output:
<previous_output>
${previousOutput.slice(0, 3000)}
</previous_output>

<rule_text>
${normalizedRuleText}
</rule_text>

Return ONLY the corrected valid JSON object.`;
  }
}
