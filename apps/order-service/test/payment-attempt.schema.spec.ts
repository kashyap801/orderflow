import {
  PAYMENT_ATTEMPT_INDEXES,
  paymentAttemptModelFactory,
  terminalPaymentAttemptUpdate,
  type PaymentAttempt,
} from '../src/orders/payment-attempt.schema';

const model = paymentAttemptModelFactory();

function attempt(overrides: Partial<PaymentAttempt> = {}) {
  return new model({
    _id: 'attempt-1',
    attemptId: 'attempt-1',
    orderId: 'order-1',
    userId: 'customer-1',
    attemptNumber: 1,
    idempotencyKey: 'payment-attempt:order-1:1',
    amountCents: 1234,
    currency: 'USD',
    authorizationId: 'authorization-1',
    status: 'PENDING',
    deadlineAt: new Date('2026-12-08T10:15:00.000Z'),
    issuedAt: new Date('2026-12-08T10:00:00.000Z'),
    activeAttemptKey: 'order-1',
    ...overrides,
  });
}

describe('PaymentAttempt schema', () => {
  it('uses string ids and keeps attemptId equal to _id when supplied together', () => {
    const document = attempt();

    expect(typeof document._id).toBe('string');
    expect(document._id).toBe('attempt-1');
    expect(document.attemptId).toBe(document._id);
  });

  it('defaults the status to PENDING and enables timestamps', () => {
    const document = attempt({ status: undefined });

    expect(document.status).toBe('PENDING');
    // Mongoose applies timestamps on insert, not on an unsaved instance; the
    // schema option is what guarantees createdAt/updatedAt in MongoDB.
    expect(model.schema.get('timestamps')).toBeTruthy();
  });

  it('requires all immutable binding fields', async () => {
    for (const field of [
      'attemptId',
      'orderId',
      'userId',
      'attemptNumber',
      'idempotencyKey',
      'amountCents',
      'currency',
      'authorizationId',
      'deadlineAt',
      'issuedAt',
    ] as const) {
      const document = attempt({ [field]: undefined } as Partial<PaymentAttempt>);
      await expect(document.validate()).rejects.toThrow();
    }
  });

  it('rejects non-integer or negative amounts and attempt numbers', async () => {
    await expect(attempt({ amountCents: 1.5 }).validate()).rejects.toThrow();
    await expect(attempt({ amountCents: -1 }).validate()).rejects.toThrow();
    await expect(attempt({ attemptNumber: 1.5 }).validate()).rejects.toThrow();
    await expect(attempt({ attemptNumber: 0 }).validate()).rejects.toThrow();
  });

  it('rejects unsupported currency formats', async () => {
    await expect(attempt({ currency: 'usd' }).validate()).rejects.toThrow();
    await expect(attempt({ currency: 'US' }).validate()).rejects.toThrow();
    await expect(attempt({ currency: 'USDX' }).validate()).rejects.toThrow();
  });

  it('rejects over-long authorization and idempotency identifiers', async () => {
    await expect(attempt({ authorizationId: 'a'.repeat(201) }).validate()).rejects.toThrow();
    await expect(attempt({ idempotencyKey: 'k'.repeat(201) }).validate()).rejects.toThrow();
  });

  it('rejects explicit null or empty sparse fields instead of storing them', async () => {
    await expect(
      attempt({ paymentIntentId: null as unknown as string }).validate(),
    ).rejects.toThrow();
    await expect(attempt({ paymentIntentId: '' }).validate()).rejects.toThrow();
    await expect(attempt({ fenceId: null as unknown as string }).validate()).rejects.toThrow();
    await expect(attempt({ fenceId: '' }).validate()).rejects.toThrow();
    await expect(
      attempt({ activeAttemptKey: null as unknown as string }).validate(),
    ).rejects.toThrow();
    await expect(attempt({ activeAttemptKey: '' }).validate()).rejects.toThrow();
  });

  it('accepts terminal documents without activeAttemptKey', async () => {
    const document = attempt({ activeAttemptKey: undefined, status: 'ABANDONED' });
    await expect(document.validate()).resolves.toBeUndefined();
    expect(document.activeAttemptKey).toBeUndefined();
  });

  it('builds terminal updates that always unset activeAttemptKey', () => {
    const at = new Date('2026-12-08T11:00:00.000Z');

    expect(terminalPaymentAttemptUpdate('ABANDONED', at)).toEqual({
      $set: { status: 'ABANDONED', abandonedAt: at },
      $unset: { activeAttemptKey: '' },
    });
    expect(terminalPaymentAttemptUpdate('EXPIRED', at)).toEqual({
      $set: { status: 'EXPIRED', expiredAt: at },
      $unset: { activeAttemptKey: '' },
    });
    expect(terminalPaymentAttemptUpdate('PAID', at)).toEqual({
      $set: { status: 'PAID', paidAt: at },
      $unset: { activeAttemptKey: '' },
    });
  });

  it('declares exactly the shared index definitions', () => {
    const declared = model.schema
      .indexes()
      .map(([keys, options]) => ({ keys, options }))
      .sort((left, right) => (left.options.name ?? '').localeCompare(right.options.name ?? ''));

    const expected = [...PAYMENT_ATTEMPT_INDEXES].sort((left, right) =>
      left.options.name.localeCompare(right.options.name),
    );

    expect(declared).toEqual(expected);
  });
});
