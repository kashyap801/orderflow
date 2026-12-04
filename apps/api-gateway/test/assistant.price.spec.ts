import {
  deriveSearchTerm,
  filterByPriceConstraints,
  matchesPriceConstraints,
  parsePriceConstraints,
  stripPriceExpressions,
} from '../src/assistant/assistant.utils';
import type { CatalogProduct } from '../src/assistant/types';

function product(priceCents: number): CatalogProduct {
  return {
    _id: `p-${priceCents}`,
    name: 'Test Product',
    sku: 'TEST-1',
    priceCents,
    availableQuantity: 5,
    reservedQuantity: 0,
    active: true,
  };
}

describe('assistant price constraints', () => {
  it('converts INR budgets to minor units', () => {
    expect(parsePriceConstraints('wireless mouse under ₹3,000')).toMatchObject({
      active: true,
      ambiguous: false,
      max: { cents: 300000, inclusive: false },
    });
    expect(parsePriceConstraints('keyboard below ₹3,000.50').max).toEqual({
      cents: 300050,
      inclusive: false,
    });
  });

  it('converts USD budgets to minor units', () => {
    expect(parsePriceConstraints('wireless mouse below $30')).toMatchObject({
      active: true,
      ambiguous: false,
      max: { cents: 3000, inclusive: false },
    });
    expect(parsePriceConstraints('mouse under $29.99').max).toEqual({
      cents: 2999,
      inclusive: false,
    });
    expect(parsePriceConstraints('mouse 30 USD or less').max).toEqual({
      cents: 3000,
      inclusive: true,
    });
  });

  it('treats inclusive phrasings as inclusive bounds', () => {
    for (const message of [
      'mouse $30 or less',
      'mouse $30 or below',
      'mouse $30 or cheaper',
      'mouse not over $30',
      'mouse at most $30',
      'mouse up to $30',
      'mouse no more than $30',
    ]) {
      expect(parsePriceConstraints(message).max).toEqual({ cents: 3000, inclusive: true });
      expect(matchesPriceConstraints(3000, parsePriceConstraints(message))).toBe(true);
      expect(matchesPriceConstraints(3001, parsePriceConstraints(message))).toBe(false);
    }

    for (const message of ['mouse $30 or more', 'mouse $30 or above', 'mouse at least $30']) {
      expect(parsePriceConstraints(message).min).toEqual({ cents: 3000, inclusive: true });
      expect(matchesPriceConstraints(3000, parsePriceConstraints(message))).toBe(true);
      expect(matchesPriceConstraints(2999, parsePriceConstraints(message))).toBe(false);
    }
  });

  it('honours exclusive and inclusive boundaries for both currencies', () => {
    const underInr = parsePriceConstraints('mouse under ₹3,000');
    expect(matchesPriceConstraints(299999, underInr)).toBe(true);
    expect(matchesPriceConstraints(300000, underInr)).toBe(false);

    const upToInr = parsePriceConstraints('mouse up to ₹3,000');
    expect(matchesPriceConstraints(300000, upToInr)).toBe(true);
    expect(matchesPriceConstraints(300001, upToInr)).toBe(false);

    const belowUsd = parsePriceConstraints('mouse below $30');
    expect(matchesPriceConstraints(2999, belowUsd)).toBe(true);
    expect(matchesPriceConstraints(3000, belowUsd)).toBe(false);

    const atMostUsd = parsePriceConstraints('mouse at most $30');
    expect(matchesPriceConstraints(3000, atMostUsd)).toBe(true);
    expect(matchesPriceConstraints(3001, atMostUsd)).toBe(false);
  });

  it('extracts explicit minimum prices', () => {
    expect(parsePriceConstraints('mouse over $30').min).toEqual({ cents: 3000, inclusive: false });
    expect(parsePriceConstraints('mouse at least ₹3,000').min).toEqual({
      cents: 300000,
      inclusive: true,
    });
    expect(matchesPriceConstraints(3000, parsePriceConstraints('mouse over $30'))).toBe(false);
    expect(matchesPriceConstraints(3001, parsePriceConstraints('mouse over $30'))).toBe(true);
    expect(matchesPriceConstraints(300000, parsePriceConstraints('mouse at least ₹3,000'))).toBe(
      true,
    );
  });

  it('does not guess a currency for bare or mixed-currency constraints', () => {
    expect(parsePriceConstraints('mouse under 3000')).toMatchObject({
      active: false,
      ambiguous: true,
    });
    expect(parsePriceConstraints('mouse under $30 and ₹3000')).toMatchObject({
      active: false,
      ambiguous: true,
    });
    expect(parsePriceConstraints('mouse $30')).toMatchObject({ active: false, ambiguous: false });
  });

  it('filters only real products that satisfy the constraint', () => {
    const products = [product(2499), product(3000), product(4999)];
    const constraints = parsePriceConstraints('mouse below $30');

    expect(filterByPriceConstraints(products, constraints).map((item) => item.priceCents)).toEqual([
      2499,
    ]);
    expect(filterByPriceConstraints(products, parsePriceConstraints('mouse at most $30'))).toEqual([
      products[0],
      products[1],
    ]);
  });

  it('keeps currency amounts out of catalogue search terms', () => {
    expect(stripPriceExpressions('wireless mouse under ₹3,000')).toBe('wireless mouse under');
    expect(deriveSearchTerm('wireless mouse under ₹3,000')).toBe('wireless');
    expect(deriveSearchTerm('keyboard below $30')).toBe('keyboard');
  });
});
