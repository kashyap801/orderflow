import type { CatalogProduct } from './types';

export const ASSISTANT_MAX_RESULTS = 3;

export interface PriceBound {
  cents: number;
  inclusive: boolean;
}

export interface PriceConstraints {
  min?: PriceBound;
  max?: PriceBound;
  ambiguous: boolean;
  active: boolean;
}

type Currency = 'INR' | 'USD';
type Direction = 'min' | 'max';

const STOP_WORDS = new Set([
  'a',
  'about',
  'an',
  'and',
  'any',
  'around',
  'can',
  'cheap',
  'for',
  'good',
  'have',
  'hello',
  'hey',
  'i',
  'in',
  'is',
  'it',
  'less',
  'like',
  'looking',
  'me',
  'more',
  'my',
  'need',
  'of',
  'only',
  'or',
  'please',
  'recommend',
  'something',
  'that',
  'the',
  'this',
  'to',
  'under',
  'want',
  'with',
  'you',
]);

const AMOUNT = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?`;

const MAX_PREFIX =
  /(?:\b(?:under|below|less\s+than|cheaper\s+than|at\s+most|up\s+to|no\s+more\s+than|not\s+over|max(?:imum)?)\b|<=|<)\s*$/i;
const MIN_PREFIX =
  /(?:\b(?:over|above|more\s+than|at\s+least|no\s+less\s+than|min(?:imum)?)\b|>=|>)\s*$/i;
const MAX_SUFFIX = /^\s*(?:\b(?:or\s+less|or\s+below|or\s+cheaper|at\s+most|max(?:imum)?)\b)/i;
const MIN_SUFFIX = /^\s*(?:\b(?:or\s+more|or\s+above|at\s+least|min(?:imum)?)\b)/i;
const BARE_CONSTRAINT = new RegExp(
  `(?:\\b(?:under|below|less\\s+than|cheaper\\s+than|at\\s+most|up\\s+to|no\\s+more\\s+than|not\\s+over|max(?:imum)?|over|above|more\\s+than|at\\s+least|no\\s+less\\s+than|min(?:imum)?)\\b|<=|<|>=|>)\\s*(${AMOUNT})\\b`,
  'i',
);
const PRICE_EXPRESSION = new RegExp(
  `(₹|\\$|\\binr\\b|\\busd\\b)\\s*(${AMOUNT})\\b|\\b(${AMOUNT})\\s*(₹|\\binr\\b|\\busd\\b)\\b`,
  'gi',
);

export function tokenize(message: string): string[] {
  return (
    stripPriceExpressions(message)
      .toLowerCase()
      .match(/[a-z0-9._-]+/g) ?? []
  ).filter((token) => token.length > 2 && !STOP_WORDS.has(token));
}

export function deriveSearchTerm(message: string): string | undefined {
  return [...tokenize(message)].sort((a, b) => b.length - a.length)[0]?.slice(0, 120);
}

export function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;

  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

/** Removes explicit currency amounts so numeric prices never drive catalogue search or ranking. */
export function stripPriceExpressions(message: string): string {
  return oneLine(oneLine(message).replace(PRICE_EXPRESSION, ' '));
}

/**
 * Extracts explicit price bounds. `priceCents` is 100 minor units per major unit, so
 * ₹3,000 -> 300000 and $30 -> 3000. No FX conversion is attempted.
 */
export function parsePriceConstraints(message: string): PriceConstraints {
  const text = oneLine(message);
  const currencies = new Set<Currency>();
  let min: PriceBound | undefined;
  let max: PriceBound | undefined;
  let ambiguous = BARE_CONSTRAINT.test(stripPriceExpressions(text));

  for (const match of text.matchAll(PRICE_EXPRESSION)) {
    const currencyToken = match[1] ?? match[4];
    const amount = match[2] ?? match[3];
    if (currencyToken === undefined || amount === undefined) continue;

    currencies.add(currencyOf(currencyToken));
    const cents = toMinorUnits(amount);
    if (cents === undefined) {
      ambiguous = true;
      continue;
    }

    const before = text.slice(0, match.index);
    const after = text.slice(match.index + match[0].length);
    const beforeDirection = directionFromPrefix(before);
    const afterDirection = directionFromSuffix(after);
    if (
      beforeDirection !== undefined &&
      afterDirection !== undefined &&
      beforeDirection !== afterDirection
    ) {
      ambiguous = true;
      continue;
    }

    const direction = beforeDirection ?? afterDirection;
    if (direction === undefined) continue;

    const bound: PriceBound = {
      cents,
      inclusive:
        beforeDirection !== undefined
          ? inclusiveFromPrefix(before, beforeDirection)
          : inclusiveFromSuffix(after, afterDirection as Direction),
    };

    if (direction === 'max') max = stricterMax(max, bound);
    else min = stricterMin(min, bound);
  }

  // Mixed currencies or a currency-less constraint must not be guessed at.
  if (currencies.size > 1 || ambiguous) return { ambiguous: true, active: false };

  return {
    ...(min === undefined ? {} : { min }),
    ...(max === undefined ? {} : { max }),
    ambiguous: false,
    active: min !== undefined || max !== undefined,
  };
}

export function matchesPriceConstraints(
  priceCents: number,
  constraints: PriceConstraints,
): boolean {
  if (!constraints.active) return true;

  const { max, min } = constraints;
  if (max !== undefined && (max.inclusive ? priceCents > max.cents : priceCents >= max.cents)) {
    return false;
  }
  if (min !== undefined && (min.inclusive ? priceCents < min.cents : priceCents <= min.cents)) {
    return false;
  }
  return true;
}

export function filterByPriceConstraints<T extends CatalogProduct>(
  products: T[],
  constraints: PriceConstraints,
): T[] {
  if (!constraints.active) return products;
  return products.filter((product) => matchesPriceConstraints(product.priceCents, constraints));
}

function currencyOf(token: string): Currency {
  const normalized = token.toLowerCase();
  return normalized === '₹' || normalized === 'inr' ? 'INR' : 'USD';
}

function toMinorUnits(amount: string): number | undefined {
  const normalized = amount.replace(/,/g, '');
  const [major, fraction = ''] = normalized.split('.');
  if (major === undefined || !/^\d+$/.test(major) || fraction.length > 2) return undefined;

  const cents = Number(major) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(cents) ? cents : undefined;
}

function directionFromPrefix(before: string): Direction | undefined {
  if (MAX_PREFIX.test(before)) return 'max';
  if (MIN_PREFIX.test(before)) return 'min';
  return undefined;
}

function directionFromSuffix(after: string): Direction | undefined {
  if (MAX_SUFFIX.test(after)) return 'max';
  if (MIN_SUFFIX.test(after)) return 'min';
  return undefined;
}

function inclusiveFromPrefix(before: string, direction: Direction): boolean {
  if (direction === 'max') {
    if (/<=\s*$/.test(before)) return true;
    if (/<\s*$/.test(before)) return false;
    return /\b(?:at\s+most|up\s+to|no\s+more\s+than|not\s+over|max(?:imum)?)\b\s*$/i.test(before);
  }
  if (/>=\s*$/.test(before)) return true;
  if (/>\s*$/.test(before)) return false;
  return /\b(?:at\s+least|no\s+less\s+than|min(?:imum)?)\b\s*$/i.test(before);
}

function inclusiveFromSuffix(after: string, direction: Direction): boolean {
  if (direction === 'max') {
    return /^\s*(?:\b(?:or\s+(?:less|below|cheaper)|at\s+most|max(?:imum)?)\b)/i.test(after);
  }
  return /^\s*(?:\b(?:or\s+(?:more|above)|at\s+least|min(?:imum)?)\b)/i.test(after);
}

function stricterMax(current: PriceBound | undefined, candidate: PriceBound): PriceBound {
  if (current === undefined) return candidate;
  if (candidate.cents !== current.cents)
    return candidate.cents < current.cents ? candidate : current;
  return !candidate.inclusive ? candidate : current;
}

function stricterMin(current: PriceBound | undefined, candidate: PriceBound): PriceBound {
  if (current === undefined) return candidate;
  if (candidate.cents !== current.cents)
    return candidate.cents > current.cents ? candidate : current;
  return !candidate.inclusive ? candidate : current;
}
