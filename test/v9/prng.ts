export interface Prng {
  next(): number;
  int(min: number, max: number): number;
  bool(prob?: number): boolean;
  pick<T>(arr: readonly T[]): T;
  shuffle<T>(arr: readonly T[]): T[];
}

export function createPrng(seed: number): Prng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number): number =>
    min + Math.floor(next() * (max - min + 1));
  const bool = (prob = 0.5): boolean => next() < prob;
  const pick = <T>(arr: readonly T[]): T => arr[int(0, arr.length - 1)]!;
  const shuffle = <T>(arr: readonly T[]): T[] => {
    const copy = [...arr];
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = int(0, i);
      [copy[i], copy[j]] = [copy[j]!, copy[i]!];
    }
    return copy;
  };
  return { next, int, bool, pick, shuffle };
}

export interface ShrunkWitness<T> {
  seed: number;
  strategy: string;
  target: string;
  expected: unknown;
  actual: unknown;
  originalInput: T[];
  minimizedInput: T[];
  stackTrace: string;
}

/**
 * Delta-debugging (ddmin) over sequence inputs to minimize failing witness traces.
 */
export function deltaDebugShrink<T>(
  items: T[],
  failsPredicate: (candidate: T[]) => boolean,
): T[] {
  let current = [...items];
  let n = 2;
  while (current.length >= 2) {
    const chunkSize = Math.ceil(current.length / n);
    let reduced = false;

    for (let i = 0; i < current.length; i += chunkSize) {
      const complement = current.slice(0, i).concat(current.slice(i + chunkSize));
      if (complement.length > 0 && failsPredicate(complement)) {
        current = complement;
        n = Math.max(2, n - 1);
        reduced = true;
        break;
      }
    }

    if (!reduced) {
      if (n >= current.length) break;
      n = Math.min(current.length, n * 2);
    }
  }
  return current;
}
