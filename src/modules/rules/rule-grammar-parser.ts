import { FraudReason, RuleDecision } from './keyword-table';
import { AiCompiledRuleBody } from './rule-ast.schema';
import {
  ConditionNode,
  LeafCondition,
  PrimitiveValue,
  RuleOperator,
} from './rule-ast.types';

const REASON_PHRASES: Array<[RegExp, FraudReason]> = [
  [/^as\s+(?:an?\s+)?account\s+takeover$/i, 'ACCOUNT_TAKEOVER'],
  [/^as\s+(?:a\s+)?mule\s+activity$/i, 'MULE_ACTIVITY'],
  [/^as\s+(?:a\s+)?social\s+engineering\s+scam$/i, 'SOCIAL_ENGINEERING_SCAM'],
  [/^as\s+(?:a\s+)?card\s+testing$/i, 'CARD_TESTING'],
  [/^as\s+(?:a\s+)?dormant\s+reactivation$/i, 'DORMANT_REACTIVATION'],
  [/^with\s+no\s+fraud\s+reason$/i, 'NONE'],
];

const ENUM_WORDS: Record<string, string> = {
  npsb: 'NPSB',
  beftn: 'BEFTN',
  rtgs: 'RTGS',
  internal: 'INTERNAL',
  online: 'ONLINE',
  pos: 'POS',
  fraud: 'FRAUD',
  legit: 'LEGIT',
  student: 'STUDENT',
  salaried: 'SALARIED',
  business: 'BUSINESS',
  elderly: 'ELDERLY',
  'expat family': 'EXPAT_FAMILY',
  expat_family: 'EXPAT_FAMILY',
  general: 'GENERAL',
  login: 'LOGIN',
  'device change': 'DEVICE_CHANGE',
  'sim swap': 'SIM_SWAP',
  'password reset': 'PASSWORD_RESET',
  'beneficiary add': 'BENEFICIARY_ADD',
  transfer: 'TRANSFER',
  'mfs cash-out': 'MFS_CASHOUT',
  'card payment': 'CARD_TXN',
  'bill payment': 'BILL_PAY',
  'salary credit': 'SALARY_CREDIT',
  'incoming remittance': 'REMITTANCE_IN',
  'analyst verdict': 'ANALYST_VERDICT',
};

const SPOKEN_COUNTS: Record<string, number> = {
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  '2': 2,
  '3': 3,
  '4': 4,
  '5': 5,
  '6': 6,
};

const INVISIBLE_CHARS_RE = /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF\u00AD]/g;

/**
 * Normalize NFKC, invisible characters, typographic apostrophes/quotes, and whitespace
 * STRICTLY outside double-quoted string literals so exact `eq`/`contains_any` strings
 * (double spaces, Unicode ligatures, scripts) remain verbatim.
 */
function normalizeOutsideQuotes(raw: string): string {
  const parts: string[] = [];
  let i = 0;
  let unquotedStart = 0;

  while (i < raw.length) {
    if (raw[i] === '"' && raw[i - 1] !== '\\') {
      if (i > unquotedStart) {
        parts.push(normalizeUnquotedSegment(raw.slice(unquotedStart, i)));
      }
      let j = i + 1;
      while (j < raw.length) {
        if (raw[j] === '"' && raw[j - 1] !== '\\') {
          j += 1;
          break;
        }
        j += 1;
      }
      parts.push(raw.slice(i, j));
      i = j;
      unquotedStart = j;
      continue;
    }
    i += 1;
  }

  if (unquotedStart < raw.length) {
    parts.push(normalizeUnquotedSegment(raw.slice(unquotedStart)));
  }

  return parts.join('').trim();
}

function normalizeUnquotedSegment(seg: string): string {
  return seg
    .normalize('NFKC')
    .replace(INVISIBLE_CHARS_RE, '')
    .replace(/[\u2019\u2018]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, ' ');
}

/**
 * Find index of regex match outside double-quoted literals and parentheses.
 */
function findTopLevelMatch(
  text: string,
  pattern: RegExp,
  ignoreParens = true,
): { index: number; match: RegExpExecArray } | null {
  let inQuotes = false;
  let parenDepth = 0;
  const globalRe = new RegExp(
    pattern.source,
    pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`,
  );

  // Build top-level mask
  const topLevel = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '"' && text[i - 1] !== '\\') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes) {
      if (ch === '(') parenDepth += 1;
      else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
      else if (!ignoreParens || parenDepth === 0) {
        topLevel[i] = 1;
      }
    }
  }

  let m: RegExpExecArray | null;
  while ((m = globalRe.exec(text)) !== null) {
    if (m.index < topLevel.length && topLevel[m.index] === 1) {
      return { index: m.index, match: m };
    }
    if (m[0].length === 0) globalRe.lastIndex += 1;
  }
  return null;
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let inQuotes = false;
  let parenDepth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '"' && text[i - 1] !== '\\') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes) {
      if (ch === '(') parenDepth += 1;
      else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
      else if (ch === ',' && parenDepth === 0) {
        parts.push(text.slice(start, i).trim());
        start = i + 1;
      }
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter((p) => p.length > 0);
}

interface ParsedOutcome {
  decision: RuleDecision;
  reason: FraudReason;
  freeze: boolean;
  stop: boolean;
}

function parseOutcomeClause(raw: string, stopRequired: boolean): ParsedOutcome | null {
  let s = raw.trim().replace(/\.$/, '').trim();

  let stop: boolean | null = null;
  const stopMatch = /,?\s*(?:and\s+)?(don't check any further rules|do not check any further rules|keep checking the rest)$/i.exec(
    s,
  );
  if (stopMatch) {
    stop = !stopMatch[1]!.toLowerCase().includes('keep checking');
    s = s.slice(0, stopMatch.index).trim();
  } else if (stopRequired) {
    return null;
  }

  let freeze = false;
  const freezeMatch = /,?\s*(?:and\s+)?freeze the account$/i.exec(s);
  if (freezeMatch) {
    freeze = true;
    s = s.slice(0, freezeMatch.index).trim();
  }

  const decMatch = /^(approve|hold|decline)\s+it(?:\s+for\s+the\s+analysts)?\s+(.+)$/i.exec(s);
  if (!decMatch) return null;

  const decision = decMatch[1]!.toUpperCase() as RuleDecision;
  if (freeze && decision !== 'DECLINE') return null;

  const reasonStr = decMatch[2]!.trim();
  let reason: FraudReason | null = null;
  for (const [re, code] of REASON_PHRASES) {
    if (re.test(reasonStr)) {
      reason = code;
      break;
    }
  }
  if (!reason) return null;

  return {
    decision,
    reason,
    freeze,
    stop: stop ?? false,
  };
}

function splitRuleConditionAndOutcome(
  normalized: string,
): { condText: string; outcome: ParsedOutcome } | null {
  // Check optional second sentence for stop ("Once that matches, don't check any further rules.")
  let body = normalized;
  let trailingStop: boolean | null = null;
  const secondSentence = /\.\s*(?:Once that matches,\s*)?(don't check any further rules|do not check any further rules|keep checking the rest)\.?$/i.exec(
    body,
  );
  if (secondSentence) {
    trailingStop = !secondSentence[1]!.toLowerCase().includes('keep checking');
    body = body.slice(0, secondSentence.index).trim();
  }
  body = body.replace(/\.$/, '').trim();

  // Pattern A: Condition-first: "If <cond>, then <outcome>" / "If <cond>, <outcome>"
  if (/^(?:if|when)\s+/i.test(body)) {
    const stripped = body.replace(/^(?:if|when)\s+/i, '');
    const thenMatch = findTopLevelMatch(
      stripped,
      /,\s*then\s+|,\s+(?=(?:approve|hold|decline)\s+it\b)/i,
    );
    if (thenMatch) {
      const condText = stripped.slice(0, thenMatch.index).trim();
      const outText = stripped.slice(thenMatch.index + thenMatch.match[0].length).trim();
      const outcome = parseOutcomeClause(outText, trailingStop === null);
      if (outcome) {
        if (trailingStop !== null) outcome.stop = trailingStop;
        return { condText, outcome };
      }
    }
  }

  // Pattern B: Outcome-first: "<outcome> when/if <cond>"
  if (/^(?:approve|hold|decline)\s+it\b/i.test(body)) {
    const whenMatch = findTopLevelMatch(body, /\s+(?:when|if)\s+/i);
    if (whenMatch) {
      const outText = body.slice(0, whenMatch.index).trim();
      const condText = body.slice(whenMatch.index + whenMatch.match[0].length).trim();
      const outcome = parseOutcomeClause(outText, trailingStop === null);
      if (outcome) {
        if (trailingStop !== null) outcome.stop = trailingStop;
        return { condText, outcome };
      }
    }
  }

  return null;
}

function parseConditionExpr(raw: string, depth = 0): ConditionNode | null {
  if (depth > 8) return null;
  let s = raw.trim();
  // Strip outer trailing punctuation or non-meaningful wrapper
  s = s.replace(/^[,\s]+|[,\s.]+$/g, '');
  if (!s) return null;

  // Empty all / any
  if (/^all of an empty list of conditions are met(?:,\s*which is always true)?$/i.test(s)) {
    return { all: [] };
  }
  if (/^any one of an empty list of conditions is met(?:,\s*which is never true)?$/i.test(s)) {
    return { any: [] };
  }

  // Negation wrapper: "it is not the case that ..." (must cover entire expression)
  if (/^it is not the case that\s+/i.test(s)) {
    const inner = parseConditionExpr(s.replace(/^it is not the case that\s+/i, ''), depth + 1);
    return inner ? { not: inner } : null;
  }

  // Block prefix: "all of these: ...", "any one of these: ...", "when three things come together: ...", "three things: ..."
  const blockMatch =
    /^(?:(all of these|both of these)|(any one of these|either of these)|(?:(?:when\s+)?(two|three|four|five|six|\d+)\s+things\s+(?:come together|hold|are true|apply)))\s*:\s*(.+)$/i.exec(
      s,
    );
  if (blockMatch) {
    const isAny = Boolean(blockMatch[2]);
    const rest = blockMatch[4]!.trim();
    const conjWord = isAny ? 'or' : 'and';
    const children = parseConjunctiveList(rest, conjWord, depth);
    if (children && children.length > 0) {
      return isAny ? { any: children } : { all: children };
    }
  }

  // Binary "either A or B" (backtrack across candidate "or" separators until both sides parse)
  if (/^either\s+/i.test(s)) {
    const inner = s.replace(/^either\s+/i, '');
    const parsedPair = parsePairedExpr(inner, 'or', depth);
    if (parsedPair) {
      return { any: parsedPair };
    }
  }

  // Binary "both A and B" (backtrack across candidate "and" separators until both sides parse)
  if (/^both\s+/i.test(s)) {
    const inner = s.replace(/^both\s+/i, '');
    const parsedPair = parsePairedExpr(inner, 'and', depth);
    if (parsedPair) {
      return { all: parsedPair };
    }
  }

  // Top-level ", and on top of both of those ..." / ", and ..." / ", or ..."
  // Only split top-level conjunctions that clearly separate clauses (when not starting with both/either)
  const topAndOr = splitUnwrappedConjunction(s);
  if (topAndOr) {
    const children: ConditionNode[] = [];
    let allParsed = true;
    for (const part of topAndOr.parts) {
      const parsed = parseConditionExpr(part, depth + 1);
      if (!parsed) {
        allParsed = false;
        break;
      }
      children.push(parsed);
    }
    if (allParsed) {
      return topAndOr.kind === 'any' ? { any: children } : { all: children };
    }
  }

  // Otherwise parse single leaf condition
  return parseLeafCondition(s);
}

/**
 * Splits "A, and on top of both of those B" or "A, and B" / "A, or B" ONLY when each side looks like a full clause.
 */
function splitUnwrappedConjunction(
  text: string,
): { kind: 'all' | 'any'; parts: string[] } | null {
  // First check explicit "and on top of both of those"
  const onTop = findTopLevelMatch(text, /,?\s*and\s+on\s+top\s+of\s+both\s+of\s+those\s+/i);
  if (onTop) {
    const left = text.slice(0, onTop.index).trim();
    const right = text.slice(onTop.index + onTop.match[0].length).trim();
    if (left && right) return { kind: 'all', parts: [left, right] };
  }

  // Check ", and <clause>" or ", or <clause>" ONLY if not inside "both...and" / "either...or" / "one of..." / "contains any..."
  // Specifically, count top-level ", and " / ", or " separators when there are no mixed "and"/"or" at top level
  const andMatches = findAllTopLevel(text, /,\s+and\s+/i);
  const orMatches = findAllTopLevel(text, /,\s+or\s+/i);

  if (andMatches.length > 0 && orMatches.length === 0) {
    const parts = sliceByMatches(text, andMatches);
    // Avoid splitting inside ", and ignoring case" etc.
    if (parts.length > 1 && parts.every((p) => !/^ignoring case\b/i.test(p))) {
      return { kind: 'all', parts };
    }
  }
  if (orMatches.length > 0 && andMatches.length === 0) {
    const parts = sliceByMatches(text, orMatches);
    if (parts.length > 1) {
      return { kind: 'any', parts };
    }
  }

  return null;
}

function findAllTopLevel(text: string, pattern: RegExp): Array<{ index: number; length: number }> {
  let inQuotes = false;
  let parenDepth = 0;
  const topLevel = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '"' && text[i - 1] !== '\\') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes) {
      if (ch === '(') parenDepth += 1;
      else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
      else if (parenDepth === 0) topLevel[i] = 1;
    }
  }

  const re = new RegExp(
    pattern.source,
    pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`,
  );
  const res: Array<{ index: number; length: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (topLevel[m.index] === 1) {
      res.push({ index: m.index, length: m[0].length });
    }
    if (m[0].length === 0) re.lastIndex += 1;
  }
  return res;
}

function sliceByMatches(
  text: string,
  matches: Array<{ index: number; length: number }>,
): string[] {
  const out: string[] = [];
  let start = 0;
  for (const m of matches) {
    out.push(text.slice(start, m.index).trim());
    start = m.index + m.length;
  }
  out.push(text.slice(start).trim());
  return out;
}

function parsePairedExpr(
  text: string,
  word: 'and' | 'or',
  depth: number,
): [ConditionNode, ConditionNode] | null {
  const sepRe = new RegExp(`(?:,\\s+|\\s+)${word}\\s+`, 'gi');
  const candidates = findAllTopLevel(text, sepRe);

  for (const cand of candidates) {
    const left = text.slice(0, cand.index).trim();
    const right = text.slice(cand.index + cand.length).trim();
    if (!left || !right || !isBalancedPrefix(left)) continue;
    const leftNode = parseConditionExpr(left, depth + 1);
    if (!leftNode) continue;
    const rightNode = parseConditionExpr(right, depth + 1);
    if (rightNode) return [leftNode, rightNode];
  }
  return null;
}

function isBalancedPrefix(text: string): boolean {
  // Simple balance check for nested both/either prefixes outside quotes
  const outside = text.replace(/"(?:[^"\\]|\\.)*"/g, '""').toLowerCase();
  const bothCount = (outside.match(/\bboth\b/g) ?? []).length;
  const andCount = (outside.match(/\band\b/g) ?? []).length;
  const eitherCount = (outside.match(/\beither\b/g) ?? []).length;
  const orCount = (outside.match(/\bor\b/g) ?? []).length;
  return bothCount <= andCount && eitherCount <= orCount;
}

function parseConjunctiveList(
  text: string,
  word: 'and' | 'or',
  depth: number,
): ConditionNode[] | null {
  const commaParts = splitTopLevelCommas(text);
  if (commaParts.length === 1) {
    const pair = parsePairedExpr(commaParts[0]!, word, depth);
    return pair ? [pair[0], pair[1]] : null;
  }

  // Merge adjacent comma chunks when needed (e.g., commas inside `contains any of these, ignoring case: "a", "b"`)
  const leadRe = new RegExp(`^${word}\\s+`, 'i');
  const memo = new Map<number, ConditionNode[] | null>();

  const solve = (idx: number): ConditionNode[] | null => {
    if (idx >= commaParts.length) return [];
    if (memo.has(idx)) return memo.get(idx)!;

    for (let end = idx; end < commaParts.length; end += 1) {
      let chunk = commaParts.slice(idx, end + 1).join(', ').trim();
      const isLast = end === commaParts.length - 1;

      if (isLast && idx > 0 && leadRe.test(chunk)) {
        chunk = chunk.replace(leadRe, '').trim();
      }

      if (isLast && idx > 0) {
        const pair = parsePairedExpr(chunk, word, depth);
        if (pair) {
          memo.set(idx, [pair[0], pair[1]]);
          return [pair[0], pair[1]];
        }
      }

      const node = parseConditionExpr(chunk, depth + 1);
      if (node) {
        if (isLast) {
          memo.set(idx, [node]);
          return [node];
        }
        const rest = solve(end + 1);
        if (rest) {
          const combined = [node, ...rest];
          memo.set(idx, combined);
          return combined;
        }
      }
    }

    memo.set(idx, null);
    return null;
  };

  return solve(0);
}

function parseWholeInteger(digits: string): number | bigint | undefined {
  try {
    const bi = BigInt(digits);
    if (bi >= BigInt(Number.MIN_SAFE_INTEGER) && bi <= BigInt(Number.MAX_SAFE_INTEGER)) {
      return Number(digits);
    }
    return bi;
  } catch {
    return undefined;
  }
}

function parseTypedValue(raw: string): PrimitiveValue | null | undefined {
  const s = raw.trim();
  if (!s) return undefined;

  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null') return null;

  // Explicit typed: "the number 1"
  const numTyped = /^the\s+number\s+(-?\d+)$/i.exec(s);
  if (numTyped) {
    return parseWholeInteger(numTyped[1]!);
  }

  // Explicit typed: "the string \"7000\""
  const strTyped = /^the\s+string\s+"((?:[^"\\]|\\.)*)"$/i.exec(s);
  if (strTyped) {
    return unescapeQuoted(strTyped[1]!);
  }

  // Quoted string "..."
  const quoted = /^"((?:[^"\\]|\\.)*)"$/.exec(s);
  if (quoted) {
    return unescapeQuoted(quoted[1]!);
  }

  // Integer optionally followed by Taka / minutes / days
  const intMatch = /^(-?\d+)(?:\s+(?:Taka|minutes?|days?))?$/i.exec(s);
  if (intMatch) {
    return parseWholeInteger(intMatch[1]!);
  }

  // Published enum tokens
  const enumHit = ENUM_WORDS[s.toLowerCase()];
  if (enumHit !== undefined) return enumHit;

  // Bare uppercase enum codes like NPSB, RTGS, BEFTN, INTERNAL, ONLINE, POS
  if (/^[A-Z][A-Z0-9_+-]*$/.test(s)) {
    return s;
  }

  return undefined;
}

function unescapeQuoted(inner: string): string {
  return inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
}

function parseValueList(raw: string): PrimitiveValue[] | null {
  const s = raw.trim();
  if (!s) return null;
  const parts = splitTopLevelCommas(s);
  const out: PrimitiveValue[] = [];
  for (const part of parts) {
    const val = parseTypedValue(part);
    if (val === undefined || val === null) return null;
    out.push(val);
  }
  return out;
}

function parseLeafCondition(raw: string): LeafCondition | null {
  const s = raw.trim();

  // Check shorthand special-form predicates from Rule Language §1.7
  // 1) "(the customer's|their) ((latest )?SIM swap was|SIM was swapped) N minutes ago or less"
  const simAgo = /^(?:(?:the\s+)?customer's|their)\s+(?:(?:latest\s+)?SIM\s+swap\s+was|SIM\s+was\s+swapped)\s+(\d+)\s+minutes\s+ago\s+or\s+less$/i.exec(
    s,
  );
  if (simAgo) {
    return { fact: 'f.mins_since_sim_swap', op: 'lte', value: Number(simAgo[1]) };
  }

  // 2) "it's a transfer to a payee they/this customer have/has never paid before"
  if (
    /^(?:it's|it\s+is)\s+a\s+transfer\s+to\s+a\s+payee\s+(?:they|this\s+customer|the\s+customer)\s+(?:have|has)\s+never\s+paid\s+before$/i.test(
      s,
    )
  ) {
    return { fact: 'counterparty.is_new', op: 'eq', value: true };
  }

  // 3) "(this|the) account (has already sent|already made) (at least N|N or more) outgoing payments ... in the W minutes before this one"
  const outAlready =
    /^(?:the|this)\s+account\s+(?:has\s+already\s+sent|already\s+made)\s+(?:at\s+least\s+(\d+)|(\d+)\s+or\s+more)\s+outgoing\s+payments?\s*\([^)]+\)\s*in\s+the\s+(\d+)\s+minutes\s+before\s+this\s+one$/i.exec(
      s,
    );
  if (outAlready) {
    const n = Number(outAlready[1] ?? outAlready[2]);
    const w = Number(outAlready[3]);
    return { fact: `f.out_count_${w}m`, op: 'gte', value: n };
  }

  // 4) "the customer has failed to log in N or more / at least N times in the W minutes before this event"
  const failLogin =
    /^(?:the\s+)?customer\s+has\s+failed\s+to\s+log\s+in\s+(?:at\s+least\s+(\d+)|(\d+)\s+or\s+more)\s+times\s+in\s+the\s+(\d+)\s+minutes\s+before\s+this\s+event$/i.exec(
      s,
    );
  if (failLogin) {
    const n = Number(failLogin[1] ?? failLogin[2]);
    const w = Number(failLogin[3]);
    const factName = w === 25 ? 'f.failed_25m' : `f.failed_logins_${w}m`;
    return { fact: factName, op: 'gte', value: n };
  }

  // 5) Concise enum/boolean shorthands from §1.7 & §2
  if (/^(?:the\s+event|it|it's|it\s+is)\s+(?:is\s+)?a\s+card\s+payment$/i.test(s)) {
    return { fact: 'event.type', op: 'eq', value: 'CARD_TXN' };
  }
  if (/^(?:the\s+event|it|it's|it\s+is)\s+(?:is\s+)?a\s+transfer$/i.test(s)) {
    return { fact: 'event.type', op: 'eq', value: 'TRANSFER' };
  }
  if (/^(?:the\s+event|it|it's|it\s+is)\s+(?:is\s+)?an?\s+MFS\s+cash-out$/i.test(s)) {
    return { fact: 'event.type', op: 'eq', value: 'MFS_CASHOUT' };
  }
  if (/^(?:the\s+event|it|it's|it\s+is)\s+(?:is\s+)?a\s+bill\s+payment$/i.test(s)) {
    return { fact: 'event.type', op: 'eq', value: 'BILL_PAY' };
  }
  if (/^(?:the\s+)?card\s+was\s+used\s+(online|at\s+a\s+point\s+of\s+sale|POS)$/i.test(s)) {
    const isOnline = /\bonline\b/i.test(s);
    return { fact: 'event.entry_mode', op: 'eq', value: isOnline ? 'ONLINE' : 'POS' };
  }
  if (/^(?:the\s+)?customer\s+is\s+aged\s+60\s+or\s+more$/i.test(s)) {
    return { fact: 'event.customer.age_band', op: 'eq', value: '60+' };
  }
  if (/^(?:the\s+)?customer\s+is\s+(student|salaried|business|elderly|expat\s+family|general)$/i.test(s)) {
    const m = /is\s+(.+)$/i.exec(s)!;
    return {
      fact: 'event.customer.segment',
      op: 'eq',
      value: ENUM_WORDS[m[1]!.toLowerCase()] ?? m[1]!.toUpperCase(),
    };
  }
  if (/^(?:it\s+was\s+)?sent\s+by\s+(NPSB|BEFTN|RTGS|INTERNAL)$/i.test(s)) {
    const m = /by\s+(NPSB|BEFTN|RTGS|INTERNAL)$/i.exec(s)!;
    return { fact: 'event.rail', op: 'eq', value: m[1]!.toUpperCase() };
  }

  // Standard <subject> <operator> <value> forms
  // A. is_missing
  const missMatch = /^(.+?)\s+is\s+missing\s+or\s+null$/i.exec(s);
  if (missMatch) {
    const fact = resolveSubjectToKeyword(missMatch[1]!);
    return fact ? { fact, op: 'is_missing' } : null;
  }

  // B. Empty contains_any
  const emptyContains =
    /^(.+?)\s+contains\s+any\s+of\s+an\s+empty\s+list\s+of\s+strings(?:,\s*ignoring\s+case)?(?:,\s*which\s+is\s+never\s+true)?$/i.exec(
      s,
    );
  if (emptyContains) {
    const fact = resolveSubjectToKeyword(emptyContains[1]!);
    return fact ? { fact, op: 'contains_any', value: [] } : null;
  }

  // C. contains_any
  const containsMatch =
    /^(.+?)\s+contains\s+any\s+of\s+(?:these,\s*)?ignoring\s+case\s*:\s*(.+)$/i.exec(s);
  if (containsMatch) {
    const fact = resolveSubjectToKeyword(containsMatch[1]!);
    const list = parseValueList(containsMatch[2]!);
    if (!fact || !list || !list.every((v) => typeof v === 'string')) return null;
    return { fact, op: 'contains_any', value: list as string[] };
  }

  // D. Empty in / not_in
  const emptyIn =
    /^(.+?)\s+is\s+(one|none)\s+of\s+an\s+empty\s+list\s+of\s+values(?:,\s*which\s+is\s+(?:never|always)\s+true(?:\s+for\s+a\s+present\s+fact)?)?$/i.exec(
      s,
    );
  if (emptyIn) {
    const fact = resolveSubjectToKeyword(emptyIn[1]!);
    const op: RuleOperator = emptyIn[2]!.toLowerCase() === 'one' ? 'in' : 'not_in';
    return fact ? { fact, op, value: [] } : null;
  }

  // E. in / not_in
  const inMatch = /^(.+?)\s+is\s+(one|none)\s+of(?:\s+these\s*:|\s*:)?\s*(.+)$/i.exec(s);
  if (inMatch) {
    const fact = resolveSubjectToKeyword(inMatch[1]!);
    const op: RuleOperator = inMatch[2]!.toLowerCase() === 'one' ? 'in' : 'not_in';
    const list = parseValueList(inMatch[3]!);
    if (!fact || !list) return null;
    return { fact, op, value: list };
  }

  // F. Numeric boundaries: gte, lte, gt, lt
  const opPatterns: Array<[RegExp, RuleOperator]> = [
    [/^(.+?)\s+is\s+(?:at\s+least)\s+(.+)$/i, 'gte'],
    [/^(.+?)\s+is\s+(.+?)\s+or\s+more$/i, 'gte'],
    [/^(.+?)\s+is\s+(?:no\s+more\s+than)\s+(.+)$/i, 'lte'],
    [/^(.+?)\s+is\s+(.+?)\s+or\s+less$/i, 'lte'],
    [/^(.+?)\s+is\s+more\s+than\s+(.+)$/i, 'gt'],
    [/^(.+?)\s+is\s+less\s+than\s+(.+)$/i, 'lt'],
    [/^(.+?)\s+(?:is\s+not\s+equal\s+to|is\s+something\s+other\s+than)\s+(.+)$/i, 'neq'],
    [/^(.+?)\s+(?:is\s+equal\s+to|equals)\s+(.+)$/i, 'eq'],
    [/^(.+?)\s+is\s+(true|false|null|the\s+number\s+-?\d+|the\s+string\s+"(?:[^"\\]|\\.)*"|"(?:[^"\\]|\\.)*"|-?\d+)$/i, 'eq'],
    [/^(.+?)\s+is\s+([A-Z][A-Z0-9_+-]+)$/, 'eq'],
  ];

  for (const [re, op] of opPatterns) {
    const m = re.exec(s);
    if (!m) continue;
    const fact = resolveSubjectToKeyword(m[1]!);
    if (!fact) continue;
    const val = parseTypedValue(m[2]!);
    if (val === undefined) continue;
    if ((op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') && typeof val !== 'number' && typeof val !== 'bigint') {
      continue;
    }
    return { fact, op, value: val };
  }

  // G. "<age/days> was opened at least N days ago" / "last activity before tonight was more than N days ago"
  const openedDays = /^(?:the\s+)?account\s+was\s+opened\s+(?:at\s+least|more\s+than|less\s+than|no\s+more\s+than)\s+(\d+)\s+days\s+ago$/i.exec(
    s,
  );
  if (openedDays) {
    const op: RuleOperator = /at least/i.test(s)
      ? 'gte'
      : /more than/i.test(s)
        ? 'gt'
        : /less than/i.test(s)
          ? 'lt'
          : 'lte';
    return { fact: 'event.customer.account_age_days', op, value: Number(openedDays[1]) };
  }

  const lastActiveDays = /^(?:the\s+)?customer's\s+last\s+activity\s+before\s+tonight\s+was\s+(at\s+least|more\s+than|less\s+than|no\s+more\s+than)\s+(\d+)\s+days\s+ago$/i.exec(
    s,
  );
  if (lastActiveDays) {
    const phrase = lastActiveDays[1]!.toLowerCase();
    const op: RuleOperator =
      phrase === 'at least'
        ? 'gte'
        : phrase === 'more than'
          ? 'gt'
          : phrase === 'less than'
            ? 'lt'
            : 'lte';
    return { fact: 'event.customer.last_active_days', op, value: Number(lastActiveDays[2]) };
  }

  return null;
}

function resolveSubjectToKeyword(rawSubject: string): string | null {
  let s = rawSubject
    .trim()
    .toLowerCase()
    .replace(/^whether\s+/i, '')
    .replace(/^the\s+/i, '')
    .replace(/[,\s]+$/g, '');

  // Built-in facts (§2)
  if (/^available balance of (?:the )?account(?: just before this event)?$/.test(s)) {
    return 'account.balance';
  }
  if (/^(?:dhaka clock )?hour(?: a clock in dhaka showed)? when this event happened$/.test(s)) {
    return 'txn.hour';
  }
  if (/^(?:the )?event location is (?:the )?customer's usual city or district$/.test(s)) {
    return 'txn.geo_is_home';
  }
  if (
    /^amount as a whole-number percentage of (?:the )?customer's average monthly outgoing amount(?:, using 1 if the average is 0)?$/.test(
      s,
    )
  ) {
    return 'txn.amount_pct_of_monthly_avg';
  }
  if (
    /^(?:the )?(?:transfer is to a )?payee(?: this| the)? customer has never paid before$/.test(s) ||
    s === 'payee is new' ||
    s === 'transfer is to a payee the customer has never paid before'
  ) {
    return 'counterparty.is_new';
  }
  if (/^number of dhaka calendar days since (?:the )?customer first paid this payee$/.test(s)) {
    return 'counterparty.first_seen_days';
  }
  if (
    /^(?:the )?(?:bank's )?analysts have confirmed this payee as a fraudster$/.test(s) ||
    s === 'payee is confirmed fraud'
  ) {
    return 'counterparty.confirmed_fraud';
  }
  if (
    /^whole minutes since (?:this|the) customer last added this payee as a beneficiary$/.test(s)
  ) {
    return 'counterparty.mins_since_beneficiary_add';
  }

  // Event fields (§2)
  const eventMap: Array<[RegExp, string]> = [
    [/^(?:event\s+type|event)$/, 'event.type'],
    [/^amount(?:\s+in\s+(?:whole\s+)?taka)?$/, 'event.amount'],
    [/^(?:customer's\s+(?:own\s+)?)?account$/, 'event.account_id'],
    [/^customer(?:\s+id)?$/, 'event.customer.id'],
    [/^customer(?:'s)?\s+segment$/, 'event.customer.segment'],
    [/^customer(?:'s)?\s+age\s+band$/, 'event.customer.age_band'],
    [/^(?:days\s+since\s+(?:the\s+)?customer's\s+account\s+was\s+opened|customer(?:'s)?\s+account\s+age(?:\s+days)?)$/, 'event.customer.account_age_days'],
    [/^(?:days\s+since\s+(?:the\s+)?customer\s+was\s+last\s+active(?:\s+before\s+tonight)?|customer(?:'s)?\s+last\s+active\s+days)$/, 'event.customer.last_active_days'],
    [/^customer(?:'s)?\s+average\s+monthly\s+outgoing\s+amount(?:\s+in\s+taka)?$/, 'event.customer.avg_monthly_out'],
    [/^customer(?:'s)?\s+usual\s+city\s+or\s+district$/, 'event.customer.home_geo'],
    [/^(?:event\s+)?(?:location|city\s+or\s+district)$/, 'event.geo'],
    [/^device\s+used$/, 'event.device_id'],
    [/^transfer\s+rail$/, 'event.rail'],
    [/^memo$/, 'event.memo'],
    [/^payee's\s+account$/, 'event.counterparty.account_id'],
    [/^payee's\s+bank$/, 'event.counterparty.bank'],
    [/^payee's\s+name$/, 'event.counterparty.name'],
    [/^date\s+(?:this|the)\s+customer\s+first\s+paid\s+this\s+payee$/, 'event.counterparty.first_seen'],
    [/^mfs\s+agent$/, 'event.agent_id'],
    [/^card\s+used$/, 'event.card_id'],
    [/^merchant(?:\s+id)?$/, 'event.merchant.id'],
    [/^merchant's\s+category$/, 'event.merchant.category'],
    [/^merchant's\s+country$/, 'event.merchant.country'],
    [/^(?:how\s+(?:the\s+)?card\s+was\s+used|(?:card\s+)?entry\s+mode)$/, 'event.entry_mode'],
    [/^biller\s+category$/, 'event.biller_category'],
    [/^salary\s+source$/, 'event.source'],
    [/^remittance\s+source\s+country$/, 'event.source_country'],
    [/^(?:login\s+worked|login\s+succeeded)$/, 'event.success'],
    [/^(?:old\s+device|device\s+before\s+(?:the\s+)?change)$/, 'event.old_device_id'],
    [/^(?:new\s+device|device\s+after\s+(?:the\s+)?change)$/, 'event.new_device_id'],
    [/^password\s+reset\s+method$/, 'event.method'],
    [/^(?:account\s+saved\s+as\s+a\s+payee|(?:saved\s+)?payee's?\s+beneficiary\s+account|beneficiary(?:'s)?\s+account)$/, 'event.beneficiary.account_id'],
    [/^(?:saved\s+payee's\s+bank|beneficiary(?:'s)?\s+bank)$/, 'event.beneficiary.bank'],
    [/^(?:saved\s+payee's\s+name|beneficiary(?:'s)?\s+name)$/, 'event.beneficiary.name'],
    [/^(?:seq\s+of\s+(?:the\s+)?earlier\s+event(?:\s+the\s+verdict\s+is\s+about)?|referenced\s+seq)$/, 'event.ref_seq'],
    [/^(?:analyst\s+)?verdict$/, 'event.verdict'],
  ];
  for (const [re, kw] of eventMap) {
    if (re.test(s)) return kw;
  }

  // Latest-earlier field features
  if (s === 'memo of the latest earlier transfer of the same account') return 'f.last_memo';
  if (s === 'memo of the latest earlier transfer or mfs cash-out of the same account')
    return 'f.last_out_memo';
  if (s === 'method of the latest earlier password reset of the same customer')
    return 'f.last_reset_method';
  if (s === 'new device of the latest earlier device change of the same customer')
    return 'f.new_device';

  // Whole minutes since features
  const minsMatch =
    /^whole minutes since (?:the )?latest earlier (.+?) of the same (account|customer)$/.exec(s);
  if (minsMatch) {
    const kind = minsMatch[1]!.trim();
    if (kind === 'device change') return 'f.mins_since_device_change';
    if (kind === 'failed login') return 'f.mins_since_fail';
    if (kind === 'successful login') return 'f.mins_since_login';
    if (kind.startsWith('outgoing payments')) return 'f.mins_since_out';
    if (kind === 'password reset') return 'f.mins_since_reset';
    if (kind === 'sim swap') return 'f.mins_since_sim_swap';
  }

  // Windowed aggregation features (§2)
  const winMatch =
    /^(number of (?:distinct|different(?:\s+values\s+of)?) (\S+(?:\s+\S+)*?) among|number of|sum of amounts among|largest amount among)\s+(earlier\s+)?(.+?)\s+of the same\s+(account|customer|device|card|payee account)\s+in the\s+(\d+)\s+minutes before this event(?:\s*\([^)]+\))?(,\s*including this event if it qualifies)?$/.exec(
      s,
    );
  if (winMatch) {
    const aggPhrase = winMatch[1]!;
    const rawTarget = (winMatch[2] ?? '').replace(/\s*\([^)]+\)\s*/g, '').trim();
    const isEarlier = Boolean(winMatch[3]);
    const what = winMatch[4]!.trim();
    const key = winMatch[5]!.trim();
    const w = Number(winMatch[6]);
    const inc = Boolean(winMatch[7]);

    if (aggPhrase.startsWith('number of')) {
      const isDistinct = /^number of (?:distinct|different)/.test(aggPhrase);
      if (isDistinct) {
        if ((rawTarget === 'agents' || rawTarget === 'event.agent_id') && what === 'mfs cash-outs' && key === 'account' && inc && w === 90)
          return 'f.agents_90m';
        if ((rawTarget === 'sending accounts' || rawTarget === 'event.account_id') && what === 'transfers' && key === 'payee account') {
          if (!isEarlier && inc && w === 30) return 'f.cp_senders_30m';
          if (isEarlier && !inc && w === 60) return 'f.payers_60m';
          if (!isEarlier && inc && w === 15) return 'f.senders_15m';
          if (!isEarlier && inc && w === 60) return 'f.senders_to_cp_60m';
        }
        if ((rawTarget === 'customers' || rawTarget === 'event.customer.id') && what === 'logins or transfers' && key === 'device' && isEarlier && !inc && w === 60)
          return 'f.dev_people_60m';
        if ((rawTarget === 'devices' || rawTarget === 'event.device_id') && what === 'logins' && key === 'customer' && isEarlier && !inc && w === 60)
          return 'f.devices_60m';
        return `unknown.distinct_${w}m`;
      }
    }

    if (aggPhrase === 'number of') {
      if (!isEarlier || inc) return `unknown.count_${w}m`;
      if (what === 'bill payments' && key === 'account' && w === 20) return 'f.bills_20m';
      if (what === 'card payments' && key === 'card') {
        if (w === 30) return 'f.card_30m';
        if (w === 5) return 'f.card_cnt_5m';
        if (w === 10) return 'f.card_count_10m';
        if (w === 15) return 'f.card_txn_15m';
      }
      if (what === 'card payments of 100 taka or less' && key === 'card' && w === 10)
        return 'f.small_card_10m';
      if (what === 'mfs cash-outs' && key === 'customer' && w === 60) return 'f.cash_count_60m';
      if (what === 'mfs cash-outs' && key === 'account' && w === 10) return 'f.cashouts_10m';
      if (what === 'transfers or mfs cash-outs of 10000 taka or more' && key === 'device' && w === 60)
        return 'f.dev_big_60m';
      if (what === 'failed logins' && key === 'device' && w === 30) return 'f.dev_fail_30m';
      if (what === 'failed logins' && key === 'customer') {
        if (w === 25) return 'f.failed_25m';
        if (w === 20 || w === 30 || w === 45 || w === 60) return `f.failed_logins_${w}m`;
        return `unknown.failed_logins_${w}m`;
      }
      if (
        what === 'outgoing payments (transfers, mfs cash-outs, card payments or bill payments)' &&
        key === 'account'
      ) {
        if (w === 60) return 'f.out_cnt_60m';
        if (w === 10 || w === 15 || w === 20 || w === 25 || w === 30) return `f.out_count_${w}m`;
        return `unknown.out_count_${w}m`;
      }
      return `unknown.count_${w}m`;
    }

    if (aggPhrase === 'sum of amounts among') {
      if (what.startsWith('transfers or logins') && key === 'customer' && isEarlier && !inc && w === 60)
        return 'f.cust_amt_60m';
      if (what === 'transfers to payees never paid before' && key === 'account' && isEarlier && !inc && w === 90)
        return 'f.out_new_sum_90m';
      if (
        what === 'outgoing payments (transfers, mfs cash-outs, card payments or bill payments)' &&
        key === 'account'
      ) {
        if (!isEarlier && inc && w === 30) return 'f.out_sum_30m_inc';
        if (isEarlier && !inc && (w === 15 || w === 30 || w === 60 || w === 90))
          return `f.out_sum_${w}m`;
        return `unknown.out_sum_${w}m`;
      }
      return `unknown.sum_${w}m`;
    }

    if (aggPhrase === 'largest amount among') {
      if (what === 'card payments' && key === 'card') {
        if (!isEarlier && inc && w === 120) return 'f.card_max_120m';
        if (isEarlier && !inc && w === 30) return 'f.card_max_30m';
      }
      if (what === 'mfs cash-outs' && key === 'account' && isEarlier && !inc && w === 45)
        return 'f.cash_max_45m';
      if (what === 'transfers' && key === 'account' && isEarlier && !inc && w === 60)
        return 'f.tr_max_60m';
      return `unknown.max_${w}m`;
    }
  }

  // Explicit unknown risk/score concepts in §1.6.5 ("customer's risk score", etc.)
  if (/risk\s*score/.test(s)) {
    return 'unknown.risk_score';
  }

  return null;
}

export function tryParseRuleGrammar(rawText: string): AiCompiledRuleBody | null {
  const normalized = normalizeOutsideQuotes(rawText);
  if (!normalized) return null;

  const split = splitRuleConditionAndOutcome(normalized);
  if (!split) return null;

  const when = parseConditionExpr(split.condText, 0);
  if (!when) return null;

  // Validate SPOKEN_COUNTS sanity if needed (unused var guard)
  void SPOKEN_COUNTS;

  return {
    when,
    then: {
      decision: split.outcome.decision,
      reason: split.outcome.reason,
      freeze: split.outcome.freeze,
    },
    stop: split.outcome.stop,
  };
}
