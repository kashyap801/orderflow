import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { AttemptAuthorizationVerifier } from '../src/payments/attempt-authorization';
import type { PaymentOrderAuthorizer } from '../src/payments/payment-order-authorizer';
import type { Payment, PaymentModel } from '../src/payments/payment.schema';
import { PaymentsService } from '../src/payments/payments.service';

const userA = { userId: 'customer-1', role: 'USER' } as const;
const admin = { userId: 'admin-1', role: 'ADMIN' } as const;

const processInput = {
  orderId: 'order-1',
  userId: 'customer-1',
  amountCents: 5000,
  idempotencyKey: 'key-1',
};

const attemptInput = {
  ...processInput,
  idempotencyKey: 'attempt-key-1',
  attemptId: 'attempt-1',
  attemptAuthorization: '',
};

const jwt = new JwtService({ secret: 'test-secret' });
const verifier = new AttemptAuthorizationVerifier(jwt);

function attemptToken(overrides: Record<string, unknown> = {}, expiresIn = '5m'): string {
  return jwt.sign(
    {
      scope: 'payment:attempt',
      attemptId: 'attempt-1',
      authorizationId: 'auth-1',
      orderId: 'order-1',
      userId: 'customer-1',
      amountCents: 5000,
      currency: 'USD',
      idempotencyKey: 'attempt-key-1',
      ...overrides,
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

function matches(payment: Payment, filter: Record<string, unknown>): boolean {
  return Object.entries(filter).every(
    ([key, value]) => (payment as unknown as Record<string, unknown>)[key] === value,
  );
}

function seedPayment(state: { payments: Payment[] }, overrides: Partial<Payment> = {}): Payment {
  const payment = {
    _id: 'payment-1',
    paymentId: 'payment-1',
    orderId: 'order-1',
    userId: 'customer-1',
    amountCents: 5000,
    currency: 'USD',
    status: 'PENDING',
    idempotencyKey: 'attempt-key-1',
    attemptId: 'attempt-1',
    authorizationId: 'auth-1',
    requestedOutcome: 'SUCCESS',
    refunds: [],
    history: [{ status: 'PENDING', at: new Date() }],
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as Payment;
  state.payments.push(payment);
  return payment;
}

function fakeModel() {
  const state = { payments: [] as Payment[], calls: 0, forceDuplicate: false };
  const model = {
    findOne: jest.fn((filter: Record<string, unknown>) => ({
      exec: async () => state.payments.find((payment) => matches(payment, filter)) ?? null,
    })),
    findById: jest.fn((id: string) => ({
      exec: async () => state.payments.find((payment) => payment._id === id) ?? null,
    })),
    find: jest.fn((filter: Record<string, unknown> = {}) => {
      let offset = 0;
      let take = Number.POSITIVE_INFINITY;
      const query = {
        sort: () => query,
        skip: (value: number) => {
          offset = value;
          return query;
        },
        limit: (value: number) => {
          take = value;
          return query;
        },
        exec: async () =>
          state.payments.filter((payment) => matches(payment, filter)).slice(offset, offset + take),
      };
      return query;
    }),
    countDocuments: jest.fn((filter: Record<string, unknown> = {}) => ({
      exec: async () => state.payments.filter((payment) => matches(payment, filter)).length,
    })),
    create: jest.fn(async (input: Partial<Payment>) => {
      state.calls += 1;
      if (state.forceDuplicate) throw { code: 11000 };
      const payment = {
        _id: `p-${state.calls}`,
        paymentId: `p-${state.calls}`,
        refunds: [],
        history: [],
        createdAt: new Date(),
        updatedAt: new Date(),
        ...input,
      } as Payment;
      state.payments.push(payment);
      return payment;
    }),
    findOneAndUpdate: jest.fn(
      (filter: Record<string, unknown>, update: Record<string, unknown>) => ({
        exec: async () => {
          const payment = state.payments.find((candidate) => candidate._id === filter._id);
          if (payment === undefined) return null;
          if (filter.status !== undefined && payment.status !== filter.status) return null;
          if (filter.attemptId !== undefined && payment.attemptId !== filter.attemptId) return null;
          const set = update.$set as Partial<Payment> | undefined;
          if (set !== undefined) Object.assign(payment, set);
          const push = update.$push as {
            refunds?: Payment['refunds'][number];
            history?: Payment['history'][number];
          };
          if (push?.refunds !== undefined) payment.refunds.push(push.refunds);
          if (push?.history !== undefined) payment.history.push(push.history);
          return payment;
        },
      }),
    ),
  };
  return { model: model as unknown as PaymentModel, state };
}

function makeService(
  model: PaymentModel,
  authorizer: PaymentOrderAuthorizer = fakeAuthorizer(),
): PaymentsService {
  return new PaymentsService(model, authorizer, verifier);
}

describe('PaymentsService unit rules', () => {
  it('processes a simulated successful payment with PENDING then SUCCESS history', async () => {
    const { model } = fakeModel();
    const service = makeService(model);
    const payment = await service.process(processInput, userA);

    expect(payment.status).toBe('SUCCESS');
    expect(payment.history.map((entry) => entry.status)).toEqual(['PENDING', 'SUCCESS']);
  });

  it('records a simulated failure with a reason', async () => {
    const { model } = fakeModel();
    const service = makeService(model);
    const payment = await service.process(
      {
        ...processInput,
        simulate: 'FAILURE',
        failureReason: 'Card declined',
      },
      userA,
    );

    expect(payment.status).toBe('FAILED');
    expect(payment.failureReason).toBe('Card declined');
  });

  it('returns the existing payment for an identical idempotency replay', async () => {
    const { model, state } = fakeModel();
    const service = makeService(model);
    const first = await service.process(processInput, userA);
    const second = await service.process(processInput, userA);

    expect(second._id).toBe(first._id);
    expect(state.calls).toBe(1);
  });

  it('rejects idempotency reuse with a different amount, user or order', async () => {
    const { model } = fakeModel();
    const service = makeService(model);
    await service.process(processInput, userA);

    await expect(
      service.process({ ...processInput, amountCents: 999 }, userA),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      service.process({ ...processInput, orderId: 'order-2' }, userA),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      service.process({ ...processInput, userId: 'customer-2' }, admin),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('recovers from a duplicate-key race only when the intent matches', async () => {
    const { model, state } = fakeModel();
    const service = makeService(model);
    const first = await service.process(processInput, userA);
    state.forceDuplicate = true;

    const result = await service.process(processInput, userA);
    expect(result._id).toBe(first._id);

    await expect(
      service.process({ ...processInput, amountCents: 1 }, userA),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('refuses a USER processing a payment for another user', async () => {
    const { model } = fakeModel();
    const service = makeService(model);
    await expect(
      service.process({ ...processInput, userId: 'customer-2' }, userA),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses a USER reading another user payment or customer history', async () => {
    const { model } = fakeModel();
    const service = makeService(model);
    const payment = await service.process({ ...processInput, userId: 'customer-2' }, admin);

    await expect(service.findById(payment._id, userA)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.history(payment._id, userA)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.findByCustomer('customer-2', userA)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('scopes USER lists to their own identity and lets ADMIN filter freely', async () => {
    const { model } = fakeModel();
    const service = makeService(model);
    await service.process(processInput, userA);
    await service.process(
      { ...processInput, userId: 'customer-2', orderId: 'order-2', idempotencyKey: 'key-2' },
      admin,
    );

    const own = await service.list({ page: 1, limit: 20, userId: 'customer-2' }, userA);
    expect(own.items).toHaveLength(1);
    expect(own.items[0]?.userId).toBe('customer-1');

    const all = await service.list({ page: 1, limit: 20 }, admin);
    expect(all.total).toBe(2);

    const byCustomer = await service.list({ page: 1, limit: 20, userId: 'customer-2' }, admin);
    expect(byCustomer.total).toBe(1);
    expect(byCustomer.items[0]?.userId).toBe('customer-2');
  });

  it('processes a full refund as ADMIN and refuses a second refund', async () => {
    const { model } = fakeModel();
    const service = makeService(model);
    const payment = await service.process(processInput, userA);
    const refunded = await service.refund(
      payment._id,
      { amountCents: 5000, reason: 'Cancelled' },
      admin,
    );

    expect(refunded.status).toBe('REFUNDED');
    expect(refunded.refunds).toHaveLength(1);
    await expect(service.refund(payment._id, { amountCents: 1 }, admin)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('refuses a USER refund and allows a partial ADMIN refund', async () => {
    const { model } = fakeModel();
    const service = makeService(model);
    const payment = await service.process(processInput, userA);

    await expect(service.refund(payment._id, { amountCents: 2000 }, userA)).rejects.toBeInstanceOf(
      ForbiddenException,
    );

    const refunded = await service.refund(payment._id, { amountCents: 2000 }, admin);
    expect(refunded.status).toBe('PARTIALLY_REFUNDED');
    expect(refunded.refunds[0]?.amountCents).toBe(2000);
  });

  it('refuses refunds above the payment amount and refunds of failed payments', async () => {
    const { model } = fakeModel();
    const service = makeService(model);
    const payment = await service.process(processInput, userA);
    await expect(service.refund(payment._id, { amountCents: 5001 }, admin)).rejects.toBeInstanceOf(
      BadRequestException,
    );

    const failed = await service.process(
      {
        ...processInput,
        idempotencyKey: 'key-2',
        simulate: 'FAILURE',
      },
      userA,
    );
    await expect(service.refund(failed._id, { amountCents: 1 }, admin)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('returns not found for an unknown payment', async () => {
    const { model } = fakeModel();
    const service = makeService(model);
    await expect(service.findById('missing', admin)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('PaymentsService new-mode intents', () => {
  it('persists a PENDING intent before calling Order authorization', async () => {
    const { model, state } = fakeModel();
    let statusDuringAuthorization: string | undefined;
    const authorizer = fakeAuthorizer({
      authorize: jest.fn(async () => {
        statusDuringAuthorization = state.payments[0]?.status;
        return { outcome: 'GRANTED' as const };
      }),
    });
    const service = makeService(model, authorizer);

    const payment = await service.process(
      { ...attemptInput, attemptAuthorization: attemptToken() },
      userA,
    );

    expect(statusDuringAuthorization).toBe('PENDING');
    expect(payment.status).toBe('SUCCESS');
    expect(payment.attemptId).toBe('attempt-1');
    expect(payment.requestedOutcome).toBe('SUCCESS');
    expect(payment.history.map((entry) => entry.status)).toEqual(['PENDING', 'SUCCESS']);
  });

  it('requires attemptId and attemptAuthorization together', async () => {
    const { model } = fakeModel();
    const service = makeService(model);

    await expect(
      service.process({ ...processInput, attemptId: 'attempt-1' }, userA),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.process({ ...processInput, attemptAuthorization: attemptToken() }, userA),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('records a simulated decline after a granted authorization', async () => {
    const { model } = fakeModel();
    const service = makeService(model);

    const payment = await service.process(
      {
        ...attemptInput,
        attemptAuthorization: attemptToken(),
        simulate: 'FAILURE',
        failureReason: 'Card declined',
      },
      userA,
    );

    expect(payment.status).toBe('FAILED');
    expect(payment.failureReason).toBe('Card declined');
  });

  it('fails the intent on a definitive Order rejection', async () => {
    const { model } = fakeModel();
    const authorizer = fakeAuthorizer({
      authorize: jest.fn(async () => ({ outcome: 'REJECTED' as const, reason: 'ATTEMPT_FENCED' })),
    });
    const service = makeService(model, authorizer);

    const payment = await service.process(
      { ...attemptInput, attemptAuthorization: attemptToken() },
      userA,
    );

    expect(payment.status).toBe('FAILED');
    expect(payment.failureReason).toBe('ATTEMPT_FENCED');
  });

  it('keeps the intent PENDING on a transient Order failure', async () => {
    const { model, state } = fakeModel();
    const authorizer = fakeAuthorizer({
      authorize: jest.fn(async () => ({ outcome: 'RETRYABLE' as const })),
    });
    const service = makeService(model, authorizer);

    await expect(
      service.process({ ...attemptInput, attemptAuthorization: attemptToken() }, userA),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(state.payments).toHaveLength(1);
    expect(state.payments[0]?.status).toBe('PENDING');
  });

  it('resumes a PENDING intent after a lost response using an expired token to reconcile', async () => {
    const { model, state } = fakeModel();
    seedPayment(state);
    const authorizer = fakeAuthorizer({
      reconcile: jest.fn(async () => ({ outcome: 'GRANTED' as const })),
    });
    const service = makeService(model, authorizer);

    const payment = await service.process(
      {
        ...attemptInput,
        attemptAuthorization: attemptToken({}, '-1s'),
      },
      userA,
    );

    expect(payment.status).toBe('SUCCESS');
    expect(authorizer.reconcile).toHaveBeenCalledTimes(1);
    expect(authorizer.authorize).not.toHaveBeenCalled();
  });

  it('rejects a new request with an expired token without creating an intent', async () => {
    const { model, state } = fakeModel();
    const service = makeService(model);

    await expect(
      service.process({ ...attemptInput, attemptAuthorization: attemptToken({}, '-1s') }, userA),
    ).rejects.toBeInstanceOf(GoneException);
    expect(state.payments).toHaveLength(0);
  });

  it('keeps PENDING when Order reconciliation is uncertain', async () => {
    const { model, state } = fakeModel();
    seedPayment(state);
    const authorizer = fakeAuthorizer({
      reconcile: jest.fn(async () => ({ outcome: 'UNKNOWN' as const })),
    });
    const service = makeService(model, authorizer);

    await expect(
      service.process({ ...attemptInput, attemptAuthorization: attemptToken({}, '-1s') }, userA),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(state.payments[0]?.status).toBe('PENDING');
  });

  it('fails PENDING only on a verified FENCED reconciliation', async () => {
    const { model, state } = fakeModel();
    seedPayment(state);
    const authorizer = fakeAuthorizer({
      reconcile: jest.fn(async () => ({ outcome: 'FENCED' as const, reason: 'FENCED_BY_ORDER' })),
    });
    const service = makeService(model, authorizer);

    const payment = await service.process(
      { ...attemptInput, attemptAuthorization: attemptToken({}, '-1s') },
      userA,
    );

    expect(payment.status).toBe('FAILED');
    expect(payment.failureReason).toBe('FENCED_BY_ORDER');
  });

  it('does not terminalize an inconsistent SUCCEEDED/CONFLICT reconciliation', async () => {
    const { model, state } = fakeModel();
    seedPayment(state);
    const authorizer = fakeAuthorizer({
      reconcile: jest.fn(async () => ({ outcome: 'SUCCEEDED' as const })),
    });
    const service = makeService(model, authorizer);

    await expect(
      service.process({ ...attemptInput, attemptAuthorization: attemptToken({}, '-1s') }, userA),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(state.payments[0]?.status).toBe('PENDING');
  });

  it('is owner-only for new-mode attempts', async () => {
    const { model } = fakeModel();
    const service = makeService(model);

    await expect(
      service.process({ ...attemptInput, attemptAuthorization: attemptToken() }, admin),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.process(
        { ...attemptInput, userId: 'customer-2', attemptAuthorization: attemptToken() },
        userA,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('rejects a token whose canonical intent does not match the request', async () => {
    const { model } = fakeModel();
    const service = makeService(model);

    await expect(
      service.process(
        { ...attemptInput, amountCents: 999, attemptAuthorization: attemptToken() },
        userA,
      ),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('never changes a terminal intent on replay', async () => {
    const { model, state } = fakeModel();
    seedPayment(state, { status: 'FAILED', failureReason: 'ABANDONED' });
    const authorizer = fakeAuthorizer();
    const service = makeService(model, authorizer);

    const payment = await service.process(
      { ...attemptInput, attemptAuthorization: attemptToken() },
      userA,
    );

    expect(payment.status).toBe('FAILED');
    expect(authorizer.authorize).not.toHaveBeenCalled();
    expect(authorizer.reconcile).not.toHaveBeenCalled();
  });

  it('refuses a retry that changes the persisted simulated outcome', async () => {
    const { model, state } = fakeModel();
    seedPayment(state);
    const authorizer = fakeAuthorizer();
    const service = makeService(model, authorizer);

    await expect(
      service.process(
        {
          ...attemptInput,
          attemptAuthorization: attemptToken(),
          simulate: 'FAILURE',
        },
        userA,
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(authorizer.authorize).not.toHaveBeenCalled();
    expect(state.payments[0]?.status).toBe('PENDING');
  });

  it('refuses a retry that changes the persisted simulated failure reason', async () => {
    const { model, state } = fakeModel();
    seedPayment(state, { requestedOutcome: 'FAILED', requestedFailureReason: 'Card declined' });
    const authorizer = fakeAuthorizer();
    const service = makeService(model, authorizer);

    await expect(
      service.process(
        {
          ...attemptInput,
          attemptAuthorization: attemptToken(),
          simulate: 'FAILURE',
          failureReason: 'Different reason',
        },
        userA,
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(authorizer.authorize).not.toHaveBeenCalled();
    expect(state.payments[0]?.status).toBe('PENDING');
  });
});

describe('PaymentsService abandonment', () => {
  it('abandons PENDING only after a verified Order fence', async () => {
    const { model, state } = fakeModel();
    seedPayment(state);
    const authorizer = fakeAuthorizer({
      verifyFence: jest.fn(async () => ({ verified: true as const })),
    });
    const service = makeService(model, authorizer);

    const result = await service.abandon('attempt-1', 'fence-1');

    expect(result.transitioned).toBe(true);
    expect(result.payment.status).toBe('FAILED');
    expect(result.payment.failureReason).toBe('ABANDONED');
    expect(authorizer.verifyFence).toHaveBeenCalledWith({
      attemptId: 'attempt-1',
      paymentIntentId: 'payment-1',
      fenceId: 'fence-1',
    });
  });

  it('rejects abandonment when the fence is missing, stale or mismatched', async () => {
    const { model, state } = fakeModel();
    seedPayment(state);
    const authorizer = fakeAuthorizer({
      verifyFence: jest.fn(async () => ({ verified: false as const, retryable: false })),
    });
    const service = makeService(model, authorizer);

    await expect(service.abandon('attempt-1', 'stale-fence')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(state.payments[0]?.status).toBe('PENDING');
  });

  it('keeps PENDING when the Order fence cannot be verified due to unavailability', async () => {
    const { model, state } = fakeModel();
    seedPayment(state);
    const authorizer = fakeAuthorizer({
      verifyFence: jest.fn(async () => ({ verified: false as const, retryable: true })),
    });
    const service = makeService(model, authorizer);

    await expect(service.abandon('attempt-1', 'fence-1')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(state.payments[0]?.status).toBe('PENDING');
  });

  it('returns an existing SUCCESS and never rewrites it to FAILED', async () => {
    const { model, state } = fakeModel();
    seedPayment(state, { status: 'SUCCESS', resolvedAt: new Date() });
    const authorizer = fakeAuthorizer();
    const service = makeService(model, authorizer);

    const result = await service.abandon('attempt-1', 'fence-1');

    expect(result.transitioned).toBe(false);
    expect(result.payment.status).toBe('SUCCESS');
    expect(authorizer.verifyFence).not.toHaveBeenCalled();
  });

  it('is idempotent once FAILED', async () => {
    const { model, state } = fakeModel();
    seedPayment(state, { status: 'FAILED', failureReason: 'ABANDONED' });
    const service = makeService(model);

    const result = await service.abandon('attempt-1', 'fence-1');
    expect(result.transitioned).toBe(false);
    expect(result.payment.status).toBe('FAILED');
  });

  it('returns not found for an unknown attempt', async () => {
    const { model } = fakeModel();
    const service = makeService(model);
    await expect(service.abandon('missing', 'fence-1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.findAttempt('missing')).rejects.toBeInstanceOf(NotFoundException);
  });
});
