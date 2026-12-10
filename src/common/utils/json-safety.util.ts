import { DomainHttpException } from '../errors/domain.exception';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function assertSafeJsonStructure(root: unknown, maxDepth = 32): void {
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    const { value, depth } = current;

    if (depth > maxDepth) {
      throw new DomainHttpException(400, 'MALFORMED_JSON');
    }

    if (value === null || typeof value !== 'object') {
      continue;
    }

    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i -= 1) {
        stack.push({ value: value[i], depth: depth + 1 });
      }
      continue;
    }

    const keys = Object.getOwnPropertyNames(value);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (key === undefined) continue;
      if (FORBIDDEN_KEYS.has(key)) {
        throw new DomainHttpException(400, 'MALFORMED_JSON');
      }
      const child = (value as Record<string, unknown>)[key];
      if (child !== null && typeof child === 'object') {
        stack.push({ value: child, depth: depth + 1 });
      }
    }
  }
}

export function normalizeNegativeZero(val: number): number {
  return Object.is(val, -0) ? 0 : val;
}

export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? JSON.stringify(normalizeNegativeZero(value)) : 'null';
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts: string[] = [];
    for (const k of keys) {
      const v = obj[k];
      if (v !== undefined) {
        parts.push(`${JSON.stringify(k)}:${canonicalJson(v)}`);
      }
    }
    return '{' + parts.join(',') + '}';
  }
  return 'null';
}
