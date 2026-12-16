import { createTestDatabase, type TestDatabase } from '@orderflow/testing';
import {
  paymentAttemptModelFactory,
  terminalPaymentAttemptUpdate,
  type PaymentAttempt,
  type PaymentAttemptModel,
} from '../src/orders/payment-attempt.schema';

let sequence = 0;

function attempt(overrides: Partial<PaymentAttempt> = {}): Partial<PaymentAttempt> {
  sequence += 1;
  const id = `attempt-${sequence}`;
  return {
    _id: id,
    attemptId: id,
    orderId: 'order-1',
    userId: 'customer-1',
    attemptNumber: 1,
    idempotencyKey: `payment-attempt:test:${sequence}`,
    amountCents: 1000,
    currency: 'USD',
    authorizationId: `authorization-${sequence}`,
    status: 'PENDING',
    deadlineAt: new Date('2026-12-08T10:15:00.000Z'),
    issuedAt: new Date('2026-12-08T10:00:00.000Z'),
    activeAttemptKey: 'order-1',
    ...overrides,
  };
}

describe('payment attempt indexes (MongoDB)', () => {
  let database: TestDatabase;
  let model: PaymentAttemptModel;

  beforeAll(async () => {
    database = await createTestDatabase('orderflow_payment_attempt_index_test');
    model = paymentAttemptModelFactory();
    await model.createIndexes();
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await database.clear();
  });

  it('persists _id and attemptId as the same string value', async () => {
    await model.create(attempt({ _id: 'fixed-attempt', attemptId: 'fixed-attempt' }));

    const stored = await model.findById('fixed-attempt').lean().exec();
    expect(stored?._id).toBe('fixed-attempt');
    expect(stored?.attemptId).toBe('fixed-attempt');
  });

  it('rejects two active attempts for the same order', async () => {
    await model.create(attempt({ orderId: 'order-1', attemptNumber: 1 }));

    await expect(
      model.create(attempt({ orderId: 'order-1', attemptNumber: 2, activeAttemptKey: 'order-1' })),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('allows multiple terminal attempts for the same order', async () => {
    await model.create(
      attempt({
        orderId: 'order-1',
        attemptNumber: 1,
        status: 'ABANDONED',
        activeAttemptKey: undefined,
      }),
    );
    await model.create(
      attempt({
        orderId: 'order-1',
        attemptNumber: 2,
        status: 'EXPIRED',
        activeAttemptKey: undefined,
      }),
    );

    expect(await model.countDocuments({ orderId: 'order-1' })).toBe(2);
  });

  it('rejects duplicate attemptId, authorizationId and idempotencyKey values', async () => {
    await model.create(
      attempt({
        _id: 'first',
        attemptId: 'first',
        orderId: 'order-a',
        status: 'ABANDONED',
        activeAttemptKey: undefined,
      }),
    );

    await expect(
      model.create(
        attempt({
          _id: 'second',
          attemptId: 'first',
          orderId: 'order-b',
          status: 'ABANDONED',
          activeAttemptKey: undefined,
        }),
      ),
    ).rejects.toMatchObject({ code: 11000 });

    const sharedAuthorization = 'authorization-shared';
    await expect(
      model.create(
        attempt({
          orderId: 'order-c',
          authorizationId: sharedAuthorization,
          status: 'ABANDONED',
          activeAttemptKey: undefined,
        }),
      ),
    ).resolves.toBeDefined();
    await expect(
      model.create(
        attempt({
          orderId: 'order-d',
          authorizationId: sharedAuthorization,
          status: 'ABANDONED',
          activeAttemptKey: undefined,
        }),
      ),
    ).rejects.toMatchObject({ code: 11000 });

    const sharedKey = 'payment-attempt:shared';
    await model.create(
      attempt({
        orderId: 'order-e',
        idempotencyKey: sharedKey,
        status: 'ABANDONED',
        activeAttemptKey: undefined,
      }),
    );
    await expect(
      model.create(
        attempt({
          orderId: 'order-f',
          idempotencyKey: sharedKey,
          status: 'ABANDONED',
          activeAttemptKey: undefined,
        }),
      ),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('rejects duplicate (orderId, attemptNumber) pairs', async () => {
    await model.create(attempt({ orderId: 'order-1', attemptNumber: 1 }));

    await expect(
      model.create(attempt({ orderId: 'order-1', attemptNumber: 1, activeAttemptKey: undefined })),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('enforces sparse uniqueness for paymentIntentId and fenceId', async () => {
    await model.create(
      attempt({
        orderId: 'order-1',
        status: 'ABANDONED',
        activeAttemptKey: undefined,
        paymentIntentId: 'intent-1',
        fenceId: 'fence-1',
      }),
    );

    await expect(
      model.create(
        attempt({
          orderId: 'order-2',
          status: 'ABANDONED',
          activeAttemptKey: undefined,
          paymentIntentId: 'intent-1',
        }),
      ),
    ).rejects.toMatchObject({ code: 11000 });

    await expect(
      model.create(
        attempt({
          orderId: 'order-3',
          status: 'ABANDONED',
          activeAttemptKey: undefined,
          fenceId: 'fence-1',
        }),
      ),
    ).rejects.toMatchObject({ code: 11000 });

    // Without the optional fields, multiple terminal attempts remain valid.
    await expect(
      model.create(
        attempt({ orderId: 'order-4', status: 'ABANDONED', activeAttemptKey: undefined }),
      ),
    ).resolves.toBeDefined();
    await expect(
      model.create(
        attempt({ orderId: 'order-5', status: 'ABANDONED', activeAttemptKey: undefined }),
      ),
    ).resolves.toBeDefined();
  });

  it('rejects explicit null sparse values at the schema layer', async () => {
    await expect(
      model.create(attempt({ paymentIntentId: null as unknown as string })),
    ).rejects.toThrow(/omitted/);
    await expect(model.create(attempt({ fenceId: null as unknown as string }))).rejects.toThrow(
      /omitted/,
    );
    await expect(
      model.create(attempt({ activeAttemptKey: null as unknown as string })),
    ).rejects.toThrow(/omitted/);
  });

  it('shows why null must never be written: the sparse index still indexes null', async () => {
    await model.collection.insertOne({
      ...(attempt({ orderId: 'order-1', activeAttemptKey: undefined }) as Record<string, unknown>),
      paymentIntentId: null,
    });

    await expect(
      model.collection.insertOne({
        ...(attempt({ orderId: 'order-2', activeAttemptKey: undefined }) as Record<
          string,
          unknown
        >),
        paymentIntentId: null,
      }),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('clears activeAttemptKey atomically on a terminal transition and permits a new active attempt', async () => {
    const first = await model.create(attempt({ orderId: 'order-1', attemptNumber: 1 }));

    const updated = await model
      .findOneAndUpdate({ _id: first._id }, terminalPaymentAttemptUpdate('ABANDONED', new Date()), {
        new: true,
      })
      .exec();

    expect(updated?.status).toBe('ABANDONED');
    expect(updated?.abandonedAt).toBeInstanceOf(Date);
    expect(updated?.activeAttemptKey).toBeUndefined();

    await expect(
      model.create(attempt({ orderId: 'order-1', attemptNumber: 2 })),
    ).resolves.toBeDefined();
  });
});
