import { HttpException } from '@nestjs/common';
import { createTestDatabase, type TestDatabase } from '@orderflow/testing';
import type { CanonicalPaymentIntentDto } from '../src/orders/internal-payment-attempts.dto';
import { orderModelFactory, type Order, type OrderModel } from '../src/orders/order.schema';
import {
  paymentAttemptModelFactory,
  type PaymentAttempt,
  type PaymentAttemptModel,
} from '../src/orders/payment-attempt.schema';
import { PaymentAttemptAuthorizationService } from '../src/orders/payment-attempt-authorization.service';

const ACTIVE_STATUSES = ['PENDING', 'AUTHORIZED', 'FENCING'] as const;

async function expectHttpError(
  promise: Promise<unknown>,
  status: number,
  code?: string,
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(HttpException);
  const exception = caught as HttpException;
  expect(exception.getStatus()).toBe(status);
  if (code !== undefined) {
    expect(exception.getResponse()).toMatchObject({ code });
  }
}

describe('PaymentAttemptAuthorizationService (MongoDB)', () => {
  let database: TestDatabase;
  let attempts: PaymentAttemptModel;
  let orders: OrderModel;
  let service: PaymentAttemptAuthorizationService;
  let orderSequence = 0;
  let attemptSequence = 0;

  beforeAll(async () => {
    database = await createTestDatabase('orderflow_payment_attempt_authorization_test');
    attempts = paymentAttemptModelFactory();
    orders = orderModelFactory();
    await attempts.createIndexes();
    service = new PaymentAttemptAuthorizationService(attempts, orders);
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await database.clear();
    orderSequence = 0;
    attemptSequence = 0;
  });

  async function createOrder(overrides: Partial<Order> = {}): Promise<Order> {
    orderSequence += 1;
    const orderId = overrides.orderId ?? `order-${orderSequence}`;
    return orders.create({
      _id: orderId,
      orderId,
      userId: 'customer-1',
      items: [
        {
          productId: 'p-1',
          sku: 'SKU-1',
          name: 'Product',
          quantity: 2,
          unitPriceCents: 3000,
          lineTotalCents: 6000,
        },
      ],
      totalAmount: 6000,
      status: 'PENDING',
      paymentStatus: 'PENDING',
      history: [{ status: 'PENDING', at: new Date() }],
      ...overrides,
    });
  }

  async function createAttempt(
    order: Order,
    overrides: Partial<PaymentAttempt> = {},
  ): Promise<PaymentAttempt> {
    attemptSequence += 1;
    const attemptId = overrides.attemptId ?? `attempt-${attemptSequence}`;
    const status = overrides.status ?? 'PENDING';
    const active = (ACTIVE_STATUSES as readonly string[]).includes(status);

    return attempts.create({
      _id: attemptId,
      attemptId,
      orderId: order.orderId,
      userId: order.userId,
      attemptNumber: 1,
      idempotencyKey: `payment-attempt:${order.orderId}:1`,
      amountCents: order.totalAmount,
      currency: 'USD',
      authorizationId: `authorization-${attemptSequence}`,
      status,
      deadlineAt: new Date(Date.now() + 5 * 60_000),
      issuedAt: new Date(),
      ...(active ? { activeAttemptKey: order.orderId } : {}),
      ...overrides,
    });
  }

  function intent(
    attempt: PaymentAttempt,
    overrides: Partial<CanonicalPaymentIntentDto> = {},
  ): CanonicalPaymentIntentDto {
    return {
      attemptId: attempt.attemptId,
      paymentIntentId: 'payment-1',
      authorizationId: attempt.authorizationId,
      orderId: attempt.orderId,
      userId: attempt.userId,
      amountCents: attempt.amountCents,
      currency: attempt.currency,
      idempotencyKey: attempt.idempotencyKey,
      ...overrides,
    };
  }

  describe('authorize', () => {
    it('grants a PENDING attempt and atomically binds the payment intent', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order);

      await expect(
        service.authorize(attempt.attemptId, intent(attempt, { paymentIntentId: 'payment-1' })),
      ).resolves.toEqual({ decision: 'GRANTED' });

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('AUTHORIZED');
      expect(stored?.paymentIntentId).toBe('payment-1');
      expect(stored?.authorizedAt).toBeInstanceOf(Date);
      expect(stored?.activeAttemptKey).toBe(order.orderId);
    });

    it('replays the same request idempotently', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order);
      const canonical = intent(attempt, { paymentIntentId: 'payment-1' });

      await expect(service.authorize(attempt.attemptId, canonical)).resolves.toEqual({
        decision: 'GRANTED',
      });
      const first = await attempts.findById(attempt._id).lean().exec();

      await expect(service.authorize(attempt.attemptId, canonical)).resolves.toEqual({
        decision: 'GRANTED',
      });
      const second = await attempts.findById(attempt._id).lean().exec();

      expect(second?.status).toBe('AUTHORIZED');
      expect(second?.paymentIntentId).toBe('payment-1');
      expect(second?.authorizedAt?.getTime()).toBe(first?.authorizedAt?.getTime());
    });

    it('never grants a different payment intent for the same attempt', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order);

      await service.authorize(attempt.attemptId, intent(attempt, { paymentIntentId: 'payment-1' }));

      await expectHttpError(
        service.authorize(attempt.attemptId, intent(attempt, { paymentIntentId: 'payment-2' })),
        422,
        'PAYMENT_ATTEMPT_BINDING_MISMATCH',
      );

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.paymentIntentId).toBe('payment-1');
    });

    it.each([
      ['orderId', { orderId: 'other-order' }],
      ['userId', { userId: 'other-user' }],
      ['amountCents', { amountCents: 1 }],
      ['currency', { currency: 'EUR' }],
      ['idempotencyKey', { idempotencyKey: 'other-key' }],
      ['authorizationId', { authorizationId: 'other-authorization' }],
    ])('rejects a mismatched %s binding without changing state', async (_name, overrides) => {
      const order = await createOrder();
      const attempt = await createAttempt(order);

      await expectHttpError(
        service.authorize(attempt.attemptId, intent(attempt, overrides)),
        422,
        'PAYMENT_ATTEMPT_BINDING_MISMATCH',
      );

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('PENDING');
      expect(stored?.paymentIntentId).toBeUndefined();
    });

    it('rejects a path/body attempt id mismatch', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order);

      await expectHttpError(
        service.authorize(attempt.attemptId, intent(attempt, { attemptId: 'other-attempt' })),
        400,
        'ATTEMPT_ID_MISMATCH',
      );
    });

    it('does not grant an expired PENDING attempt', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        deadlineAt: new Date(Date.now() - 1_000),
      });

      await expect(service.authorize(attempt.attemptId, intent(attempt))).resolves.toEqual({
        decision: 'FENCED',
        reason: 'WINDOW_EXPIRED',
      });

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('PENDING');
      expect(stored?.paymentIntentId).toBeUndefined();
    });

    it('does not grant a cancelled order', async () => {
      const order = await createOrder({ status: 'CANCELLED' });
      const attempt = await createAttempt(order);

      await expect(service.authorize(attempt.attemptId, intent(attempt))).resolves.toEqual({
        decision: 'FENCED',
        reason: 'ORDER_CANCELLED',
      });

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('PENDING');
    });

    it('does not grant a paid order', async () => {
      const order = await createOrder({ paymentStatus: 'SUCCESS' });
      const attempt = await createAttempt(order);

      await expect(service.authorize(attempt.attemptId, intent(attempt))).resolves.toEqual({
        decision: 'FENCED',
        reason: 'PAYMENT_ALREADY_SUCCEEDED',
      });
    });

    it('does not grant when another attempt for the order is already PAID', async () => {
      const order = await createOrder();
      await createAttempt(order, {
        attemptNumber: 1,
        idempotencyKey: `payment-attempt:${order.orderId}:1`,
        status: 'PAID',
        paidAt: new Date(),
      });
      const active = await createAttempt(order, {
        attemptNumber: 2,
        idempotencyKey: `payment-attempt:${order.orderId}:2`,
      });

      await expect(service.authorize(active.attemptId, intent(active))).resolves.toEqual({
        decision: 'FENCED',
        reason: 'PAYMENT_ALREADY_SUCCEEDED',
      });
    });

    it.each([
      ['FENCING', { fencedAt: new Date(), fenceId: 'fence-1', fenceReason: 'ORDER_CANCELLED' }],
      ['ABANDONED', { abandonedAt: new Date() }],
      ['EXPIRED', { expiredAt: new Date() }],
      ['PAID', { paidAt: new Date() }],
    ] as const)('never moves a %s attempt back to AUTHORIZED', async (status, extra) => {
      const order = await createOrder();
      const attempt = await createAttempt(order, { status, ...extra });

      const result = await service.authorize(attempt.attemptId, intent(attempt));
      expect(result.decision).toBe('FENCED');

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe(status);
      expect(stored?.paymentIntentId).toBeUndefined();
    });

    it('does not grant an inconsistent PENDING attempt that already has a bound intent', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        status: 'PENDING',
        paymentIntentId: 'payment-1',
      });

      await expect(service.authorize(attempt.attemptId, intent(attempt))).resolves.toEqual({
        decision: 'FENCED',
        reason: 'PAYMENT_ATTEMPT_STATE_INVALID',
      });

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('PENDING');
      expect(stored?.paymentIntentId).toBe('payment-1');
    });

    it('grants exactly one of two concurrent requests for the same intent', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order);
      const canonical = intent(attempt, { paymentIntentId: 'payment-1' });

      const results = await Promise.all([
        service.authorize(attempt.attemptId, canonical),
        service.authorize(attempt.attemptId, canonical),
      ]);

      expect(results).toEqual([{ decision: 'GRANTED' }, { decision: 'GRANTED' }]);
      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('AUTHORIZED');
      expect(stored?.paymentIntentId).toBe('payment-1');
    });

    it('cannot produce two bound intents under concurrent authorization', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order);

      const results = await Promise.allSettled([
        service.authorize(attempt.attemptId, intent(attempt, { paymentIntentId: 'payment-a' })),
        service.authorize(attempt.attemptId, intent(attempt, { paymentIntentId: 'payment-b' })),
      ]);

      const fulfilled: Array<{ decision: string }> = [];
      const rejected: unknown[] = [];
      for (const result of results) {
        if (result.status === 'fulfilled') fulfilled.push(result.value);
        else rejected.push(result.reason);
      }

      expect(fulfilled).toHaveLength(1);
      expect(fulfilled[0]).toEqual({ decision: 'GRANTED' });
      expect(rejected).toHaveLength(1);
      expect(rejected[0]).toBeInstanceOf(HttpException);
      expect((rejected[0] as HttpException).getStatus()).toBe(422);

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(['payment-a', 'payment-b']).toContain(stored?.paymentIntentId);
      expect(stored?.status).toBe('AUTHORIZED');
    });

    it('refuses a conditional grant after the attempt has moved to FENCING', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, { status: 'FENCING', fencedAt: new Date() });

      await expect(service.authorize(attempt.attemptId, intent(attempt))).resolves.toEqual({
        decision: 'FENCED',
        reason: 'PAYMENT_ATTEMPT_FENCING',
      });
    });
  });

  describe('reconcile', () => {
    it('reports PENDING before the deadline without changing state', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order);

      await expect(service.reconcile(attempt.attemptId, intent(attempt))).resolves.toEqual({
        decision: 'PENDING',
      });

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('PENDING');
      expect(stored?.paymentIntentId).toBeUndefined();
      expect(stored?.lastReconciledAt).toBeUndefined();
    });

    it('reports FENCED for a PENDING attempt past its deadline', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        deadlineAt: new Date(Date.now() - 1_000),
      });

      await expect(service.reconcile(attempt.attemptId, intent(attempt))).resolves.toEqual({
        decision: 'FENCED',
        reason: 'WINDOW_EXPIRED',
      });
    });

    it('reports GRANTED for an AUTHORIZED attempt with the matching intent', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        status: 'AUTHORIZED',
        paymentIntentId: 'payment-1',
        authorizedAt: new Date(),
      });

      await expect(
        service.reconcile(attempt.attemptId, intent(attempt, { paymentIntentId: 'payment-1' })),
      ).resolves.toEqual({ decision: 'GRANTED' });
    });

    it('rejects an AUTHORIZED attempt bound to a different intent', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        status: 'AUTHORIZED',
        paymentIntentId: 'payment-1',
        authorizedAt: new Date(),
      });

      await expectHttpError(
        service.reconcile(attempt.attemptId, intent(attempt, { paymentIntentId: 'payment-2' })),
        422,
        'PAYMENT_ATTEMPT_BINDING_MISMATCH',
      );
    });

    it.each([
      ['FENCING', { fencedAt: new Date() }],
      ['ABANDONED', { abandonedAt: new Date() }],
      ['EXPIRED', { expiredAt: new Date() }],
    ] as const)('reports FENCED for a %s attempt', async (status, extra) => {
      const order = await createOrder();
      const attempt = await createAttempt(order, { status, ...extra });

      const result = await service.reconcile(attempt.attemptId, intent(attempt));
      expect(result.decision).toBe('FENCED');
    });

    it('reports SUCCEEDED for a PAID attempt', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, { status: 'PAID', paidAt: new Date() });

      await expect(service.reconcile(attempt.attemptId, intent(attempt))).resolves.toEqual({
        decision: 'SUCCEEDED',
      });
    });

    it('returns 404 for an unknown attempt', async () => {
      const input: CanonicalPaymentIntentDto = {
        attemptId: 'missing',
        paymentIntentId: 'payment-1',
        authorizationId: 'authorization-1',
        orderId: 'order-1',
        userId: 'customer-1',
        amountCents: 6000,
        currency: 'USD',
        idempotencyKey: 'payment-attempt:order-1:1',
      };
      await expectHttpError(service.reconcile('missing', input), 404);
    });

    it('rejects mismatched bindings', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order);

      await expectHttpError(
        service.reconcile(attempt.attemptId, intent(attempt, { userId: 'other-user' })),
        422,
        'PAYMENT_ATTEMPT_BINDING_MISMATCH',
      );
    });

    it('is idempotent and never mutates on repeated calls', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order);

      const first = await service.reconcile(attempt.attemptId, intent(attempt));
      const second = await service.reconcile(attempt.attemptId, intent(attempt));

      expect(first).toEqual({ decision: 'PENDING' });
      expect(second).toEqual({ decision: 'PENDING' });

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('PENDING');
      expect(stored?.paymentIntentId).toBeUndefined();
      expect(stored?.lastReconciledAt).toBeUndefined();
    });

    it('never creates a grant from a PENDING attempt', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order);

      const result = await service.reconcile(attempt.attemptId, intent(attempt));
      expect(result.decision).not.toBe('GRANTED');

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('PENDING');
      expect(stored?.paymentIntentId).toBeUndefined();
    });

    it('reports FENCED for an inconsistent PENDING attempt with a bound intent', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        status: 'PENDING',
        paymentIntentId: 'payment-1',
      });

      await expect(service.reconcile(attempt.attemptId, intent(attempt))).resolves.toEqual({
        decision: 'FENCED',
        reason: 'PAYMENT_ATTEMPT_STATE_INVALID',
      });
    });
  });

  describe('fence verification', () => {
    it('verifies an exact durable fence and echoes the identity', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        status: 'FENCING',
        paymentIntentId: 'payment-1',
        fenceId: 'fence-1',
        fencedAt: new Date(),
      });

      await expect(
        service.verifyFence(attempt.attemptId, {
          paymentIntentId: 'payment-1',
          fenceId: 'fence-1',
        }),
      ).resolves.toEqual({
        verified: true,
        retryable: false,
        attemptId: attempt.attemptId,
        paymentIntentId: 'payment-1',
        fenceId: 'fence-1',
      });
    });

    it('rejects a wrong payment intent', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        status: 'FENCING',
        paymentIntentId: 'payment-1',
        fenceId: 'fence-1',
        fencedAt: new Date(),
      });

      const result = await service.verifyFence(attempt.attemptId, {
        paymentIntentId: 'payment-2',
        fenceId: 'fence-1',
      });
      expect(result.verified).toBe(false);
      expect(result.retryable).toBe(false);
    });

    it('rejects a wrong fence id', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        status: 'FENCING',
        paymentIntentId: 'payment-1',
        fenceId: 'fence-1',
        fencedAt: new Date(),
      });

      const result = await service.verifyFence(attempt.attemptId, {
        paymentIntentId: 'payment-1',
        fenceId: 'fence-2',
      });
      expect(result.verified).toBe(false);
      expect(result.retryable).toBe(false);
    });

    it('rejects a missing fence', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        status: 'FENCING',
        paymentIntentId: 'payment-1',
        fencedAt: new Date(),
      });

      const result = await service.verifyFence(attempt.attemptId, {
        paymentIntentId: 'payment-1',
        fenceId: 'fence-1',
      });
      expect(result.verified).toBe(false);
      expect(result.reason).toBe('FENCE_NOT_FOUND');
    });

    it('returns a negative verification for a PAID attempt', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        status: 'PAID',
        paymentIntentId: 'payment-1',
        fenceId: 'fence-1',
        paidAt: new Date(),
      });

      const result = await service.verifyFence(attempt.attemptId, {
        paymentIntentId: 'payment-1',
        fenceId: 'fence-1',
      });
      expect(result.verified).toBe(false);
      expect(result.retryable).toBe(false);
      expect(result.reason).toBe('PAYMENT_ALREADY_SUCCEEDED');
    });

    it('rejects a corrupt attempt whose stored attemptId differs from the path', async () => {
      const order = await createOrder();
      await createAttempt(order, {
        _id: 'attempt-path',
        attemptId: 'attempt-stored',
        status: 'FENCING',
        paymentIntentId: 'payment-1',
        fenceId: 'fence-1',
        fencedAt: new Date(),
      });

      const result = await service.verifyFence('attempt-path', {
        paymentIntentId: 'payment-1',
        fenceId: 'fence-1',
      });
      expect(result.verified).toBe(false);
      expect(result.reason).toBe('ATTEMPT_ID_MISMATCH');
    });

    it('is read-only', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        status: 'FENCING',
        paymentIntentId: 'payment-1',
        fenceId: 'fence-1',
        fencedAt: new Date(),
      });
      const before = await attempts.findById(attempt._id).lean().exec();

      await service.verifyFence(attempt.attemptId, {
        paymentIntentId: 'payment-1',
        fenceId: 'fence-1',
      });

      const after = await attempts.findById(attempt._id).lean().exec();
      expect(after?.status).toBe('FENCING');
      expect(after?.fenceId).toBe('fence-1');
      expect(after?.updatedAt?.getTime()).toBe(before?.updatedAt?.getTime());
    });
  });
});
