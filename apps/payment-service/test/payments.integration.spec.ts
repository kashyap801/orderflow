import { ConflictException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createTestDatabase, type TestDatabase } from '@orderflow/testing';
import { AttemptAuthorizationVerifier } from '../src/payments/attempt-authorization';
import type { PaymentOrderAuthorizer } from '../src/payments/payment-order-authorizer';
import {
  paymentModelFactory,
  type Payment,
  type PaymentModel,
} from '../src/payments/payment.schema';
import { PaymentsService } from '../src/payments/payments.service';

const userA = { userId: 'customer-1', role: 'USER' } as const;
const admin = { userId: 'admin-1', role: 'ADMIN' } as const;

const jwt = new JwtService({ secret: 'test-secret' });
const verifier = new AttemptAuthorizationVerifier(jwt);

function attemptToken(expiresIn = '5m'): string {
  return jwt.sign(
    {
      scope: 'payment:attempt',
      attemptId: 'attempt-1',
      authorizationId: 'auth-1',
      orderId: 'order-1',
      userId: 'customer-1',
      amountCents: 4000,
      currency: 'USD',
      idempotencyKey: 'idem-1',
    },
    { expiresIn },
  );
}

function fakeAuthorizer(overrides: Partial<PaymentOrderAuthorizer> = {}): PaymentOrderAuthorizer {
  return {
    authorize: jest.fn(async () => ({ outcome: 'GRANTED' as const })),
    reconcile: jest.fn(async () => ({ outcome: 'GRANTED' as const })),
    verifyFence: jest.fn(async () => ({ verified: true as const })),
    ...overrides,
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/**
 * Wraps the real model so the processor's SUCCESS write and the worker's
 * abandoned FAILED write can be ordered deterministically while still using
 * real MongoDB conditional updates.
 */
function gatedModel(
  base: PaymentModel,
  gate: { processorWritten: { promise: Promise<void>; resolve: () => void } },
): PaymentModel {
  return new Proxy(base, {
    get(target, property, receiver) {
      if (property === 'findOneAndUpdate') {
        return (
          filter: Record<string, unknown>,
          update: Record<string, unknown>,
          options: Record<string, unknown>,
        ) => {
          const set = (update.$set ?? {}) as Record<string, unknown>;
          const isProcessorSuccess = set.status === 'SUCCESS';
          const isAbandon = set.status === 'FAILED' && set.failureReason === 'ABANDONED';

          if (isAbandon) {
            return {
              exec: async () => {
                // The worker has already fenced Order at this point. Delay the
                // database write until the processor's SUCCESS update lands.
                await gate.processorWritten.promise;
                return target.findOneAndUpdate(filter, update, options).exec();
              },
            };
          }

          const query = target.findOneAndUpdate(filter, update, options);
          if (isProcessorSuccess) {
            return {
              exec: async () => {
                const result = await query.exec();
                gate.processorWritten.resolve();
                return result;
              },
            };
          }
          return query;
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('PaymentsService integration (MongoDB)', () => {
  let database: TestDatabase;
  let model: PaymentModel;
  let service: PaymentsService;

  beforeAll(async () => {
    database = await createTestDatabase('orderflow_payment_test');
    model = paymentModelFactory();
    await model.init();
    service = new PaymentsService(model, fakeAuthorizer(), verifier);
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await database.clear();
  });

  const input = {
    orderId: 'order-1',
    userId: 'customer-1',
    amountCents: 4000,
    idempotencyKey: 'idem-1',
  };

  async function seedPending(overrides: Partial<Payment> = {}): Promise<Payment> {
    const id = `payment-${Math.random().toString(36).slice(2, 12)}`;
    return model.create({
      _id: id,
      paymentId: id,
      orderId: 'order-1',
      userId: 'customer-1',
      amountCents: 4000,
      currency: 'USD',
      status: 'PENDING',
      idempotencyKey: 'idem-1',
      attemptId: 'attempt-1',
      authorizationId: 'auth-1',
      requestedOutcome: 'SUCCESS',
      refunds: [],
      history: [{ status: 'PENDING', at: new Date() }],
      ...overrides,
    });
  }

  it('persists a processed payment and its history', async () => {
    const payment = await service.process(input, userA);
    const stored = await service.findById(payment._id, userA);
    expect(stored.status).toBe('SUCCESS');
    expect(stored.history.map((entry) => entry.status)).toEqual(['PENDING', 'SUCCESS']);
    expect(await service.history(payment._id, userA)).toHaveLength(2);
  });

  it('processes duplicate idempotency keys exactly once under concurrency', async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () => service.process(input, userA)),
    );

    const ids = new Set(results.map((payment) => payment._id));
    expect(ids.size).toBe(1);
    expect(await model.countDocuments({ idempotencyKey: 'idem-1' })).toBe(1);
  });

  it('rejects conflicting idempotency reuse without creating a second payment', async () => {
    await service.process(input, userA);

    await expect(service.process({ ...input, amountCents: 4001 }, userA)).rejects.toBeInstanceOf(
      ConflictException,
    );
    await expect(service.process({ ...input, orderId: 'order-2' }, userA)).rejects.toBeInstanceOf(
      ConflictException,
    );
    await expect(service.process({ ...input, userId: 'customer-2' }, admin)).rejects.toBeInstanceOf(
      ConflictException,
    );

    expect(await model.countDocuments({ idempotencyKey: 'idem-1' })).toBe(1);
  });

  it('keeps simulated failures distinct from retries with new keys', async () => {
    const failed = await service.process(
      {
        ...input,
        idempotencyKey: 'fail-1',
        simulate: 'FAILURE',
      },
      userA,
    );
    const succeeded = await service.process({ ...input, idempotencyKey: 'ok-1' }, userA);
    expect(failed.status).toBe('FAILED');
    expect(succeeded.status).toBe('SUCCESS');
    expect(await service.findByCustomer('customer-1', userA)).toHaveLength(2);
    expect(await service.findByOrderId('order-1', userA)).toHaveLength(2);
  });

  it('persists partial and full refunds for an ADMIN', async () => {
    const payment = await service.process(input, userA);
    await service.refund(payment._id, { amountCents: 1500 }, admin);
    const fullyRefunded = await service.refund(payment._id, { amountCents: 2500 }, admin);

    expect(fullyRefunded.status).toBe('REFUNDED');
    expect(fullyRefunded.refunds).toHaveLength(2);
    expect(fullyRefunded.history.map((entry) => entry.status)).toEqual([
      'PENDING',
      'SUCCESS',
      'PARTIALLY_REFUNDED',
      'REFUNDED',
    ]);
  });

  it('lists and filters payments for ADMIN, and scopes USER lists to their identity', async () => {
    await service.process(input, userA);
    await service.process({ ...input, idempotencyKey: 'idem-2', userId: 'customer-2' }, admin);

    const adminResult = await service.list({ page: 1, limit: 1, status: 'SUCCESS' }, admin);
    expect(adminResult.total).toBe(2);
    expect(adminResult.totalPages).toBe(2);
    expect(adminResult.items).toHaveLength(1);

    const userResult = await service.list({ page: 1, limit: 20, userId: 'customer-2' }, userA);
    expect(userResult.total).toBe(1);
    expect(userResult.items[0]?.userId).toBe('customer-1');
  });

  it('creates a sparse unique attemptId index and keeps legacy records valid', async () => {
    const indexes = await model.collection.indexes();
    const attemptIndex = indexes.find(
      (index) => (index.key as Record<string, unknown>).attemptId === 1,
    );
    expect(attemptIndex).toMatchObject({ unique: true, sparse: true });

    await service.process(input, userA);
    await service.process({ ...input, idempotencyKey: 'idem-2' }, userA);

    expect(await model.countDocuments({ attemptId: { $exists: false } })).toBe(2);
  });

  it('persists a durable PENDING intent before Order authorization', async () => {
    let observedStatus: string | undefined;
    let observedAttemptId: string | undefined;
    const authorizer = fakeAuthorizer({
      authorize: jest.fn(async () => {
        const stored = await model.findOne({ attemptId: 'attempt-1' }).exec();
        observedStatus = stored?.status;
        observedAttemptId = stored?.attemptId;
        return { outcome: 'GRANTED' as const };
      }),
    });
    const attemptService = new PaymentsService(model, authorizer, verifier);

    const payment = await attemptService.process(
      {
        ...input,
        attemptId: 'attempt-1',
        attemptAuthorization: attemptToken(),
      },
      userA,
    );

    expect(observedStatus).toBe('PENDING');
    expect(observedAttemptId).toBe('attempt-1');
    expect(payment.status).toBe('SUCCESS');
    expect(await model.countDocuments({ attemptId: 'attempt-1' })).toBe(1);
  });

  it('creates exactly one intent for concurrent identical attempt requests', async () => {
    const attemptService = new PaymentsService(model, fakeAuthorizer(), verifier);
    const request = {
      ...input,
      attemptId: 'attempt-1',
      attemptAuthorization: attemptToken(),
    };

    const results = await Promise.all(
      Array.from({ length: 10 }, () => attemptService.process(request, userA)),
    );

    expect(new Set(results.map((payment) => payment._id)).size).toBe(1);
    expect(await model.countDocuments({ attemptId: 'attempt-1' })).toBe(1);
  });

  it('resumes an existing PENDING intent through reconciliation', async () => {
    await seedPending();
    const authorizer = fakeAuthorizer({
      reconcile: jest.fn(async () => ({ outcome: 'GRANTED' as const })),
    });
    const attemptService = new PaymentsService(model, authorizer, verifier);

    const payment = await attemptService.process(
      {
        ...input,
        attemptId: 'attempt-1',
        attemptAuthorization: attemptToken('-1s'),
      },
      userA,
    );

    expect(payment.status).toBe('SUCCESS');
    expect(await model.countDocuments({ attemptId: 'attempt-1' })).toBe(1);
    expect(authorizer.authorize).not.toHaveBeenCalled();
  });

  it('abandon wins the race while Order authorization is still in flight', async () => {
    await seedPending();
    const authorizationGate = deferred();
    const authorizer = fakeAuthorizer({
      reconcile: jest.fn(async () => {
        await authorizationGate.promise;
        return { outcome: 'GRANTED' as const };
      }),
      verifyFence: jest.fn(async () => ({ verified: true as const })),
    });
    const attemptService = new PaymentsService(model, authorizer, verifier);

    const processing = attemptService.process(
      {
        ...input,
        attemptId: 'attempt-1',
        attemptAuthorization: attemptToken('-1s'),
      },
      userA,
    );
    const abandoned = await attemptService.abandon('attempt-1', 'fence-1');
    authorizationGate.resolve();

    const processed = await processing;
    expect(abandoned.transitioned).toBe(true);
    expect(abandoned.payment.status).toBe('FAILED');
    expect(processed.status).toBe('FAILED');

    const stored = await model.findOne({ attemptId: 'attempt-1' }).exec();
    expect(stored?.status).toBe('FAILED');
  });

  it('processor SUCCESS stays authoritative when the worker fenced Order before the capture write', async () => {
    await seedPending();
    const fenceVerified = deferred();
    const processorWritten = deferred();
    const authorizer = fakeAuthorizer({
      reconcile: jest.fn(async () => {
        // Do not grant until the worker has fenced Order.
        await fenceVerified.promise;
        return { outcome: 'GRANTED' as const };
      }),
      verifyFence: jest.fn(async () => {
        fenceVerified.resolve();
        return { verified: true as const };
      }),
    });
    const attemptService = new PaymentsService(
      gatedModel(model, { processorWritten }),
      authorizer,
      verifier,
    );

    const processing = attemptService.process(
      {
        ...input,
        attemptId: 'attempt-1',
        attemptAuthorization: attemptToken('-1s'),
      },
      userA,
    );
    const abandoned = attemptService.abandon('attempt-1', 'fence-1');

    const processed = await processing;
    const abandonedResult = await abandoned;

    expect(processed.status).toBe('SUCCESS');
    expect(abandonedResult.transitioned).toBe(false);
    expect(abandonedResult.payment.status).toBe('SUCCESS');

    const stored = await model.findOne({ attemptId: 'attempt-1' }).exec();
    expect(stored?.status).toBe('SUCCESS');
  });

  it('never transitions FAILED to SUCCESS on a later replay', async () => {
    await seedPending({ status: 'FAILED', failureReason: 'ABANDONED' });
    const authorizer = fakeAuthorizer();
    const attemptService = new PaymentsService(model, authorizer, verifier);

    const payment = await attemptService.process(
      {
        ...input,
        attemptId: 'attempt-1',
        attemptAuthorization: attemptToken(),
      },
      userA,
    );

    expect(payment.status).toBe('FAILED');
    expect(authorizer.authorize).not.toHaveBeenCalled();
    expect(authorizer.reconcile).not.toHaveBeenCalled();
  });

  it('rejects abandonment without a verified fence and leaves the intent PENDING', async () => {
    await seedPending();
    const authorizer = fakeAuthorizer({
      verifyFence: jest.fn(async () => ({ verified: false as const, retryable: false })),
    });
    const attemptService = new PaymentsService(model, authorizer, verifier);

    await expect(attemptService.abandon('attempt-1', 'stale')).rejects.toBeInstanceOf(
      ConflictException,
    );
    const stored = await model.findOne({ attemptId: 'attempt-1' }).exec();
    expect(stored?.status).toBe('PENDING');
  });
});
