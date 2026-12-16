import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { createTestDatabase, type TestDatabase } from '@orderflow/testing';
import type { InventoryClient } from '../src/orders/inventory-client';
import type { PaymentClient } from '../src/orders/payment-client';
import { orderModelFactory, type Order, type OrderModel } from '../src/orders/order.schema';
import { PaymentAttemptAuthorizationService } from '../src/orders/payment-attempt-authorization.service';
import { PaymentAttemptLifecycleService } from '../src/orders/payment-attempt-lifecycle.service';
import { PaymentAttemptTokenSigner } from '../src/orders/payment-attempt-token';
import {
  paymentAttemptModelFactory,
  type PaymentAttempt,
  type PaymentAttemptModel,
} from '../src/orders/payment-attempt.schema';
import { PaymentAttemptsService } from '../src/orders/payment-attempts.service';
import type {
  PaymentAbandonOutcome,
  PaymentIntentLookup,
  PaymentIntentSnapshot,
  PaymentInternalClient,
} from '../src/orders/payment-internal-client';
import { OrdersService } from '../src/orders/orders.service';
import { OrderReservationSyncService } from '../src/orders/order-reservation-sync.service';
import type {
  InventoryReservationClient,
  ReservationOutcome,
} from '../src/orders/inventory-reservation-client';

const authorizerLike = { userId: 'customer-1', role: 'USER' } as const;

function configWith(values: Record<string, unknown> = {}): ConfigService {
  return {
    get: (key: string, defaultValue?: unknown) =>
      Object.prototype.hasOwnProperty.call(values, key) ? values[key] : defaultValue,
  } as unknown as ConfigService;
}

type PaymentsMock = PaymentInternalClient & {
  findAttempt: jest.Mock<Promise<PaymentIntentLookup>, [string]>;
  abandon: jest.Mock<Promise<PaymentAbandonOutcome>, [string, string, string?]>;
};

function paymentsMock(): PaymentsMock {
  return {
    findAttempt: jest.fn(async () => ({ state: 'NOT_FOUND' })),
    abandon: jest.fn(async () => ({ state: 'NOT_FOUND' })),
  } as unknown as PaymentsMock;
}

function reservationStub(model: OrderModel): OrderReservationSyncService {
  const client: InventoryReservationClient = {
    reserve: async (input: any) => ({
      state: 'OK',
      reservation: {
        reservationId: 'reservation-1',
        orderId: input.orderId,
        userId: input.userId,
        items: [...input.items],
        status: 'ACTIVE',
      },
    }),
    confirm: async (reservationId: string) => ({
      state: 'OK',
      reservation: {
        reservationId,
        orderId: 'x',
        userId: 'x',
        items: [{ productId: 'p-1', quantity: 1 }],
        status: 'CONFIRMED',
      },
    }),
    release: async (reservationId: string) => ({
      state: 'OK',
      reservation: {
        reservationId,
        orderId: 'x',
        userId: 'x',
        items: [{ productId: 'p-1', quantity: 1 }],
        status: 'RELEASED',
      },
    }),
  };
  return new OrderReservationSyncService(model, client as any);
}

function paymentFor(
  attempt: PaymentAttempt,
  overrides: Partial<PaymentIntentSnapshot> = {},
): PaymentIntentSnapshot {
  return {
    paymentId: 'payment-1',
    attemptId: attempt.attemptId,
    authorizationId: attempt.authorizationId,
    orderId: attempt.orderId,
    userId: attempt.userId,
    amountCents: attempt.amountCents,
    currency: attempt.currency,
    status: 'PENDING',
    idempotencyKey: attempt.idempotencyKey,
    ...overrides,
  };
}

describe('PaymentAttemptLifecycleService (MongoDB)', () => {
  let database: TestDatabase;
  let attempts: PaymentAttemptModel;
  let orders: OrderModel;
  let payments: PaymentsMock;
  let lifecycle: PaymentAttemptLifecycleService;
  let authorization: PaymentAttemptAuthorizationService;
  let orderSequence = 0;
  let attemptSequence = 0;

  beforeAll(async () => {
    database = await createTestDatabase('orderflow_payment_attempt_lifecycle_test');
    attempts = paymentAttemptModelFactory();
    orders = orderModelFactory();
    await attempts.createIndexes();
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await database.clear();
    orderSequence = 0;
    attemptSequence = 0;
    payments = paymentsMock();
    lifecycle = new PaymentAttemptLifecycleService(attempts, orders, payments);
    authorization = new PaymentAttemptAuthorizationService(attempts, orders);
  });

  afterEach(() => {
    jest.restoreAllMocks();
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
          quantity: 1,
          unitPriceCents: 1500,
          lineTotalCents: 1500,
        },
      ],
      totalAmount: 1500,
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
    const active = ['PENDING', 'AUTHORIZED', 'FENCING'].includes(status);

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

  function intentFor(attempt: PaymentAttempt) {
    return {
      attemptId: attempt.attemptId,
      paymentIntentId: attempt.paymentIntentId ?? 'payment-1',
      authorizationId: attempt.authorizationId,
      orderId: attempt.orderId,
      userId: attempt.userId,
      amountCents: attempt.amountCents,
      currency: attempt.currency,
      idempotencyKey: attempt.idempotencyKey,
    };
  }

  describe('cancellation fencing', () => {
    it('durably fences PENDING and denies a concurrent authorization', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order);

      await expect(lifecycle.fenceForCancellation(order.orderId)).resolves.toEqual({
        state: 'FENCED',
      });

      const fenced = await attempts.findById(attempt._id).lean().exec();
      expect(fenced?.status).toBe('FENCING');
      expect(fenced?.fenceReason).toBe('ORDER_CANCELLED');
      expect(fenced?.fenceId).toBeDefined();
      expect(fenced?.fencedAt).toBeInstanceOf(Date);
      expect(fenced?.activeAttemptKey).toBe(order.orderId);

      // The authorization conditional write only accepts PENDING. Even with a
      // stale pre-fence read, it can no longer grant.
      await expect(authorization.authorize(attempt.attemptId, intentFor(attempt))).resolves.toEqual(
        { decision: 'FENCED', reason: 'PAYMENT_ATTEMPT_FENCING' },
      );
    });

    it('is idempotent and never removes or replaces an existing fence', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order);

      await lifecycle.fenceForCancellation(order.orderId);
      const first = await attempts.findById(attempt._id).lean().exec();

      await expect(lifecycle.fenceForCancellation(order.orderId)).resolves.toEqual({
        state: 'FENCED',
      });
      const second = await attempts.findById(attempt._id).lean().exec();

      expect(second?.fenceId).toBe(first?.fenceId);
      expect(second?.fencedAt?.getTime()).toBe(first?.fencedAt?.getTime());
    });

    it('fences an active attempt that lost its active key', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order);
      await attempts.updateOne({ _id: attempt._id }, { $unset: { activeAttemptKey: '' } }).exec();

      await expect(lifecycle.fenceForCancellation(order.orderId)).resolves.toEqual({
        state: 'FENCED',
      });

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('FENCING');
      expect(stored?.fenceReason).toBe('ORDER_CANCELLED');
      expect(stored?.activeAttemptKey).toBe(order.orderId);
    });

    it('reconciles an AUTHORIZED attempt that lost its active key', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        status: 'AUTHORIZED',
        paymentIntentId: 'payment-1',
        authorizedAt: new Date(),
      });
      await attempts.updateOne({ _id: attempt._id }, { $unset: { activeAttemptKey: '' } }).exec();
      const payment = paymentFor(attempt, { status: 'PENDING' });
      payments.findAttempt.mockResolvedValue({ state: 'FOUND', payment });
      payments.abandon.mockResolvedValue({
        state: 'TRANSITIONED',
        payment: { ...payment, status: 'FAILED' },
      });

      await expect(lifecycle.fenceForCancellation(order.orderId)).resolves.toEqual({
        state: 'FENCED',
      });

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('ABANDONED');
      expect(stored?.activeAttemptKey).toBeUndefined();
    });

    it('fails closed when multiple active attempts are ambiguous', async () => {
      const order = await createOrder();
      const first = await createAttempt(order);
      await createAttempt(order, {
        attemptNumber: 2,
        idempotencyKey: `payment-attempt:${order.orderId}:2`,
        status: 'AUTHORIZED',
        authorizedAt: new Date(),
        activeAttemptKey: undefined,
      });
      await attempts
        .updateMany({ orderId: order.orderId }, { $unset: { activeAttemptKey: '' } })
        .exec();

      await expect(lifecycle.fenceForCancellation(order.orderId)).resolves.toEqual({
        state: 'DEFERRED',
        reason: 'PAYMENT_ATTEMPT_STATE_INVALID',
      });

      const stored = await attempts.findById(first._id).lean().exec();
      expect(stored?.status).toBe('PENDING');
    });

    it('fails closed when the remaining active key belongs to another order', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, { activeAttemptKey: 'other-order' });

      await expect(lifecycle.fenceForCancellation(order.orderId)).resolves.toEqual({
        state: 'DEFERRED',
        reason: 'PAYMENT_ATTEMPT_STATE_INVALID',
      });

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('PENDING');
      expect(stored?.activeAttemptKey).toBe('other-order');
    });

    it('OrdersService.cancel refuses to cancel when the active attempt is unresolved', async () => {
      const order = await createOrder();
      await createAttempt(order, { activeAttemptKey: 'other-order' });

      const service = new OrdersService(
        orders,
        {} as InventoryClient,
        {} as PaymentClient,
        reservationStub(orders),
        undefined,
        undefined,
        lifecycle,
      );

      await expect(service.cancel(order.orderId, authorizerLike)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      const storedOrder = await orders.findById(order._id).lean().exec();
      expect(storedOrder?.status).toBe('PENDING');
    });

    it('does not cancel an AUTHORIZED attempt whose payment is verified SUCCESS', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        status: 'AUTHORIZED',
        paymentIntentId: 'payment-1',
        authorizedAt: new Date(),
      });
      const payment = paymentFor(attempt, { status: 'SUCCESS' });
      payments.findAttempt.mockResolvedValue({ state: 'FOUND', payment });

      await expect(lifecycle.fenceForCancellation(order.orderId)).resolves.toEqual({
        state: 'PAID',
      });

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('PAID');
      expect(stored?.activeAttemptKey).toBeUndefined();
      expect(payments.abandon).not.toHaveBeenCalled();

      const storedOrder = await orders.findById(order._id).lean().exec();
      expect(storedOrder?.paymentStatus).toBe('SUCCESS');
      expect(storedOrder?.status).toBe('PENDING');
      expect(storedOrder?.paymentAudit).toHaveLength(1);
      expect(storedOrder?.paymentAudit[0]).toMatchObject({
        paymentId: 'payment-1',
        status: 'SUCCESS',
      });
      expect(storedOrder?.paymentAudit[0]?.note).toMatch(/manual reconciliation/i);
    });

    it('refuses cancellation of an already-fenced attempt whose payment is verified SUCCESS', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        status: 'FENCING',
        paymentIntentId: 'payment-1',
        fenceId: 'fence-1',
        fencedAt: new Date(),
        fenceReason: 'WINDOW_EXPIRED',
        deadlineAt: new Date(Date.now() - 60_000),
      });
      payments.findAttempt.mockResolvedValue({
        state: 'FOUND',
        payment: paymentFor(attempt, { status: 'SUCCESS' }),
      });

      await expect(lifecycle.fenceForCancellation(order.orderId)).resolves.toEqual({
        state: 'PAID',
      });

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('PAID');
      expect(stored?.activeAttemptKey).toBeUndefined();
      expect(payments.abandon).not.toHaveBeenCalled();
    });

    it('fences, abandons, then terminalizes an AUTHORIZED intent that is still PENDING', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        status: 'AUTHORIZED',
        paymentIntentId: 'payment-1',
        authorizedAt: new Date(),
      });
      const payment = paymentFor(attempt, { status: 'PENDING' });
      payments.findAttempt.mockResolvedValue({ state: 'FOUND', payment });
      payments.abandon.mockResolvedValue({
        state: 'TRANSITIONED',
        payment: { ...payment, status: 'FAILED' },
      });

      await expect(lifecycle.fenceForCancellation(order.orderId)).resolves.toEqual({
        state: 'FENCED',
      });

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('ABANDONED');
      expect(stored?.fenceReason).toBe('ORDER_CANCELLED');
      expect(stored?.activeAttemptKey).toBeUndefined();
      expect(payments.abandon).toHaveBeenCalledTimes(1);
      const [abandonAttemptId, fenceId] = payments.abandon.mock.calls[0] ?? [];
      expect(abandonAttemptId).toBe(attempt.attemptId);
      expect(fenceId).toBe(stored?.fenceId);
    });

    it('blocks cancellation while Payment is unavailable', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        status: 'AUTHORIZED',
        paymentIntentId: 'payment-1',
        authorizedAt: new Date(),
      });
      payments.findAttempt.mockResolvedValue({
        state: 'UNAVAILABLE',
        reason: 'timeout',
      });

      const outcome = await lifecycle.fenceForCancellation(order.orderId);
      expect(outcome).toEqual({ state: 'DEFERRED', reason: 'timeout' });

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('AUTHORIZED');
      expect(stored?.activeAttemptKey).toBe(order.orderId);
      expect(payments.abandon).not.toHaveBeenCalled();
    });

    it('OrdersService.cancel refuses a verified capture and leaves the order open', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        status: 'AUTHORIZED',
        paymentIntentId: 'payment-1',
        authorizedAt: new Date(),
      });
      payments.findAttempt.mockResolvedValue({
        state: 'FOUND',
        payment: paymentFor(attempt, { status: 'SUCCESS' }),
      });

      const service = new OrdersService(
        orders,
        {} as InventoryClient,
        {} as PaymentClient,
        reservationStub(orders),
        undefined,
        undefined,
        lifecycle,
      );

      await expect(service.cancel(order.orderId, authorizerLike)).rejects.toBeInstanceOf(
        ConflictException,
      );

      const storedOrder = await orders.findById(order._id).lean().exec();
      expect(storedOrder?.status).toBe('PENDING');
      const storedAttempt = await attempts.findById(attempt._id).lean().exec();
      expect(storedAttempt?.status).toBe('PAID');
    });

    it('OrdersService.cancel fences PENDING before applying the cancellation', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order);

      const service = new OrdersService(
        orders,
        {} as InventoryClient,
        {} as PaymentClient,
        reservationStub(orders),
        undefined,
        undefined,
        lifecycle,
      );

      const cancelled = await service.cancel(order.orderId, authorizerLike);
      expect(cancelled.status).toBe('CANCELLED');

      const storedAttempt = await attempts.findById(attempt._id).lean().exec();
      expect(storedAttempt?.status).toBe('FENCING');
      expect(storedAttempt?.fenceReason).toBe('ORDER_CANCELLED');
    });
  });

  describe('durable expiry', () => {
    it('expires a past-deadline PENDING attempt with no Payment intent and clears the active key', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        deadlineAt: new Date(Date.now() - 60_000),
      });
      payments.findAttempt.mockResolvedValue({ state: 'NOT_FOUND' });

      await expect(lifecycle.settleAttempt(attempt.attemptId)).resolves.toEqual({
        state: 'TERMINAL',
        status: 'EXPIRED',
      });

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('EXPIRED');
      expect(stored?.activeAttemptKey).toBeUndefined();
      expect(stored?.expiredAt).toBeInstanceOf(Date);
      expect(stored?.fenceReason).toBe('WINDOW_EXPIRED');
    });

    it('never expires an attempt before its deadline', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order);

      await expect(lifecycle.settleAttempt(attempt.attemptId)).resolves.toEqual({
        state: 'UNCHANGED',
      });
      expect(payments.findAttempt).not.toHaveBeenCalled();

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('PENDING');
      expect(stored?.activeAttemptKey).toBe(order.orderId);
    });

    it('binds an unbound Payment intent, fences, abandons, then expires', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        deadlineAt: new Date(Date.now() - 60_000),
      });
      const payment = paymentFor(attempt, {
        paymentId: 'payment-discovered',
        status: 'PENDING',
      });
      payments.findAttempt.mockResolvedValue({ state: 'FOUND', payment });
      payments.abandon.mockResolvedValue({
        state: 'TRANSITIONED',
        payment: { ...payment, status: 'FAILED' },
      });

      await expect(lifecycle.settleAttempt(attempt.attemptId)).resolves.toEqual({
        state: 'TERMINAL',
        status: 'EXPIRED',
      });

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('EXPIRED');
      expect(stored?.paymentIntentId).toBe('payment-discovered');
      expect(stored?.activeAttemptKey).toBeUndefined();
      expect(payments.abandon).toHaveBeenCalledWith(
        attempt.attemptId,
        stored?.fenceId,
        expect.any(String),
      );
    });

    it('preserves one fence identity when two settlements race', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        deadlineAt: new Date(Date.now() - 60_000),
      });
      const payment = paymentFor(attempt, { status: 'PENDING' });

      let arrivals = 0;
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      payments.findAttempt.mockImplementation(async () => {
        arrivals += 1;
        if (arrivals === 2) release();
        await barrier;
        return { state: 'FOUND', payment };
      });
      payments.abandon.mockResolvedValue({
        state: 'TRANSITIONED',
        payment: { ...payment, status: 'PENDING' },
      });

      await Promise.all([
        lifecycle.settleAttempt(attempt.attemptId),
        lifecycle.settleAttempt(attempt.attemptId),
      ]);

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('FENCING');
      expect(stored?.fenceId).toBeDefined();

      const fenceIds = payments.abandon.mock.calls.map(([, fenceId]) => fenceId);
      expect(fenceIds).toHaveLength(2);
      expect(new Set(fenceIds)).toEqual(new Set([stored?.fenceId]));
    });

    it('leaves an attempt recoverable when Payment is unavailable', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        deadlineAt: new Date(Date.now() - 60_000),
      });
      payments.findAttempt.mockResolvedValue({
        state: 'UNAVAILABLE',
        reason: '503',
      });

      const outcome = await lifecycle.settleAttempt(attempt.attemptId);
      expect(outcome).toEqual({ state: 'DEFERRED', reason: '503' });

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('PENDING');
      expect(stored?.activeAttemptKey).toBe(order.orderId);
    });

    it('never touches a different payment intent', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        status: 'FENCING',
        paymentIntentId: 'payment-bound',
        fenceId: 'fence-1',
        fencedAt: new Date(),
        fenceReason: 'ORDER_CANCELLED',
        deadlineAt: new Date(Date.now() - 60_000),
      });
      payments.findAttempt.mockResolvedValue({
        state: 'FOUND',
        payment: paymentFor(attempt, { paymentId: 'payment-other', status: 'FAILED' }),
      });

      const outcome = await lifecycle.settleAttempt(attempt.attemptId);
      expect(outcome).toEqual({ state: 'DEFERRED', reason: 'PAYMENT_INTENT_MISMATCH' });
      expect(payments.abandon).not.toHaveBeenCalled();

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('FENCING');
      expect(stored?.paymentIntentId).toBe('payment-bound');
    });
  });

  describe('durable PAID synchronization', () => {
    function fencedAttempt(order: Order): Promise<PaymentAttempt> {
      return createAttempt(order, {
        status: 'FENCING',
        paymentIntentId: 'payment-1',
        fenceId: `fence-${order.orderId}`,
        fencedAt: new Date(),
        fenceReason: 'ORDER_CANCELLED',
        deadlineAt: new Date(Date.now() - 60_000),
      });
    }

    it('keeps the attempt recoverable when the order is missing', async () => {
      const order = await createOrder();
      const attempt = await fencedAttempt(order);
      await orders.deleteOne({ _id: order._id }).exec();
      payments.findAttempt.mockResolvedValue({
        state: 'FOUND',
        payment: paymentFor(attempt, { status: 'SUCCESS' }),
      });

      await expect(lifecycle.settleAttempt(attempt.attemptId)).resolves.toEqual({
        state: 'DEFERRED',
        reason: 'PAYMENT_CAPTURE_NOT_RECORDED',
      });

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('FENCING');
      expect(stored?.activeAttemptKey).toBe(order.orderId);
    });

    it('keeps the attempt recoverable when the order binding does not match', async () => {
      const order = await createOrder();
      const attempt = await fencedAttempt(order);
      await orders.updateOne({ _id: order._id }, { $set: { totalAmount: 1 } }).exec();
      payments.findAttempt.mockResolvedValue({
        state: 'FOUND',
        payment: paymentFor(attempt, { status: 'SUCCESS' }),
      });

      await expect(lifecycle.settleAttempt(attempt.attemptId)).resolves.toEqual({
        state: 'DEFERRED',
        reason: 'PAYMENT_CAPTURE_NOT_RECORDED',
      });

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('FENCING');
      const storedOrder = await orders.findById(order._id).lean().exec();
      expect(storedOrder?.paymentStatus).toBe('PENDING');
      expect(storedOrder?.paymentAudit).toHaveLength(0);
    });

    it('records the audit for an already-settled order that is missing the audit row', async () => {
      const order = await createOrder({ paymentStatus: 'SUCCESS' });
      const attempt = await fencedAttempt(order);
      payments.findAttempt.mockResolvedValue({
        state: 'FOUND',
        payment: paymentFor(attempt, { status: 'SUCCESS' }),
      });

      await expect(lifecycle.settleAttempt(attempt.attemptId)).resolves.toEqual({
        state: 'PAID',
      });

      const storedOrder = await orders.findById(order._id).lean().exec();
      expect(storedOrder?.paymentStatus).toBe('SUCCESS');
      expect(storedOrder?.paymentAudit).toHaveLength(1);
      expect(storedOrder?.paymentAudit[0]?.paymentId).toBe('payment-1');
    });

    it('does not duplicate the order audit when a retry follows a failed attempt write', async () => {
      const order = await createOrder();
      const attempt = await fencedAttempt(order);
      payments.findAttempt.mockResolvedValue({
        state: 'FOUND',
        payment: paymentFor(attempt, { status: 'SUCCESS' }),
      });

      jest
        .spyOn(attempts, 'findOneAndUpdate')
        .mockReturnValueOnce({ exec: async () => null } as never);

      await expect(lifecycle.settleAttempt(attempt.attemptId)).resolves.toEqual({
        state: 'DEFERRED',
        reason: 'PAYMENT_CAPTURE_NOT_RECORDED',
      });

      const afterCrash = await attempts.findById(attempt._id).lean().exec();
      expect(afterCrash?.status).toBe('FENCING');
      const orderAfterCrash = await orders.findById(order._id).lean().exec();
      expect(orderAfterCrash?.paymentStatus).toBe('SUCCESS');
      expect(orderAfterCrash?.paymentAudit).toHaveLength(1);

      await expect(lifecycle.settleAttempt(attempt.attemptId)).resolves.toEqual({
        state: 'PAID',
      });

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('PAID');
      expect(stored?.activeAttemptKey).toBeUndefined();
      const storedOrder = await orders.findById(order._id).lean().exec();
      expect(storedOrder?.paymentAudit).toHaveLength(1);
    });
  });

  describe('recovery', () => {
    const options = { limit: 10, leaseMs: 30_000, backoffMaxMs: 300_000 };

    it('records PAID and order payment success for a verified SUCCESS, idempotently', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        status: 'FENCING',
        paymentIntentId: 'payment-1',
        fenceId: 'fence-1',
        fencedAt: new Date(),
        fenceReason: 'ORDER_CANCELLED',
        deadlineAt: new Date(Date.now() - 60_000),
      });
      payments.findAttempt.mockResolvedValue({
        state: 'FOUND',
        payment: paymentFor(attempt, { status: 'SUCCESS' }),
      });

      const first = await lifecycle.recoverBatch({ ...options, owner: 'worker-a' });
      expect(first).toMatchObject({ claimed: 1, paid: 1, terminal: 0, deferred: 0 });

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('PAID');
      expect(stored?.activeAttemptKey).toBeUndefined();

      const storedOrder = await orders.findById(order._id).lean().exec();
      expect(storedOrder?.paymentStatus).toBe('SUCCESS');
      expect(storedOrder?.paymentAudit).toHaveLength(1);
      expect(storedOrder?.paymentAudit[0]?.note).toMatch(/manual reconciliation/i);

      const second = await lifecycle.recoverBatch({ ...options, owner: 'worker-b' });
      expect(second.examined).toBe(0);

      const again = await attempts.findById(attempt._id).lean().exec();
      expect(again?.status).toBe('PAID');
      const orderAgain = await orders.findById(order._id).lean().exec();
      expect(orderAgain?.paymentAudit).toHaveLength(1);
    });

    it('confirms the reservation when recovery records a verified SUCCESS', async () => {
      const confirm = jest.fn(async (reservationId: string) => ({
        state: 'OK' as const,
        reservation: {
          reservationId,
          orderId: 'order-1',
          userId: 'customer-1',
          items: [{ productId: 'p-1', quantity: 1 }],
          status: 'CONFIRMED' as const,
        },
      }));
      const order = await createOrder({
        reservationId: 'reservation-1',
        reservationStatus: 'ACTIVE',
      });
      const attempt = await createAttempt(order, {
        status: 'FENCING',
        paymentIntentId: 'payment-1',
        fenceId: 'fence-1',
        fencedAt: new Date(),
        fenceReason: 'ORDER_CANCELLED',
        deadlineAt: new Date(Date.now() - 60_000),
      });
      payments.findAttempt.mockResolvedValue({
        state: 'FOUND',
        payment: paymentFor(attempt, { status: 'SUCCESS' }),
      });
      const reservations = new OrderReservationSyncService(orders, {
        reserve: jest.fn(),
        confirm,
        release: jest.fn(),
      } as unknown as InventoryReservationClient);
      const service = new PaymentAttemptLifecycleService(attempts, orders, payments, reservations);

      const result = await service.recoverBatch({ ...options, owner: 'worker-a' });
      expect(result).toMatchObject({ claimed: 1, paid: 1, deferred: 0 });
      expect(confirm).toHaveBeenCalledWith('reservation-1');

      const storedOrder = await orders.findById(order._id).lean().exec();
      expect(storedOrder?.paymentStatus).toBe('SUCCESS');
      expect(storedOrder?.reservationStatus).toBe('CONFIRMED');
      expect(storedOrder?.paymentAudit[0]?.note).toMatch(/reservation confirmed/i);
    });

    it('records the verified payment and stays recoverable while reservation confirmation is unavailable', async () => {
      const confirm: jest.Mock<Promise<ReservationOutcome>, [string]> = jest.fn(
        async (_reservationId: string) => ({
          state: 'UNAVAILABLE' as const,
          reason: 'inventory down',
        }),
      );
      const order = await createOrder({
        reservationId: 'reservation-1',
        reservationStatus: 'ACTIVE',
      });
      const attempt = await createAttempt(order, {
        status: 'FENCING',
        paymentIntentId: 'payment-1',
        fenceId: 'fence-1',
        fencedAt: new Date(),
        fenceReason: 'ORDER_CANCELLED',
        deadlineAt: new Date(Date.now() - 60_000),
      });
      payments.findAttempt.mockResolvedValue({
        state: 'FOUND',
        payment: paymentFor(attempt, { status: 'SUCCESS' }),
      });
      const reservations = new OrderReservationSyncService(orders, {
        reserve: jest.fn(),
        confirm,
        release: jest.fn(),
      } as unknown as InventoryReservationClient);
      const service = new PaymentAttemptLifecycleService(attempts, orders, payments, reservations);

      const first = await service.recoverBatch({ ...options, owner: 'worker-a' });
      expect(first).toMatchObject({ claimed: 1, paid: 0, deferred: 1 });

      const storedOrder = await orders.findById(order._id).lean().exec();
      expect(storedOrder?.paymentStatus).toBe('SUCCESS');
      expect(storedOrder?.paymentAudit).toHaveLength(1);
      expect(storedOrder?.reservationStatus).toBe('ACTIVE');
      expect(storedOrder?.reservationSync?.operation).toBe('CONFIRM');

      const deferredAttempt = await attempts.findById(attempt._id).lean().exec();
      expect(deferredAttempt?.status).toBe('FENCING');
      expect(deferredAttempt?.activeAttemptKey).toBe(order.orderId);

      // Inventory recovers. Expire the retry lease and run again: the payment is
      // not re-recorded, the reservation confirms, and only then does it go PAID.
      await attempts
        .updateOne({ _id: attempt._id }, { $set: { recoveryLeaseUntil: new Date(0) } })
        .exec();
      confirm.mockImplementation(async (reservationId: string) => ({
        state: 'OK' as const,
        reservation: {
          reservationId,
          orderId: order.orderId,
          userId: order.userId,
          items: order.items,
          status: 'CONFIRMED' as const,
        },
      }));

      const second = await service.recoverBatch({ ...options, owner: 'worker-b' });
      expect(second).toMatchObject({ claimed: 1, paid: 1, deferred: 0 });

      const confirmedOrder = await orders.findById(order._id).lean().exec();
      expect(confirmedOrder?.reservationStatus).toBe('CONFIRMED');
      expect(confirmedOrder?.paymentAudit).toHaveLength(1);

      const paidAttempt = await attempts.findById(attempt._id).lean().exec();
      expect(paidAttempt?.status).toBe('PAID');
    });

    it('marks a verified FAILED intent ABANDONED and clears the active key', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        status: 'FENCING',
        paymentIntentId: 'payment-1',
        fenceId: 'fence-1',
        fencedAt: new Date(),
        fenceReason: 'ORDER_CANCELLED',
        deadlineAt: new Date(Date.now() - 60_000),
      });
      payments.findAttempt.mockResolvedValue({
        state: 'FOUND',
        payment: paymentFor(attempt, { status: 'FAILED' }),
      });

      const result = await lifecycle.recoverBatch({ ...options, owner: 'worker-a' });
      expect(result).toMatchObject({ claimed: 1, paid: 0, terminal: 1, deferred: 0 });

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('ABANDONED');
      expect(stored?.activeAttemptKey).toBeUndefined();
    });

    it('keeps a PENDING intent recoverable with a bounded lease/backoff', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        status: 'FENCING',
        paymentIntentId: 'payment-1',
        fenceId: 'fence-1',
        fencedAt: new Date(),
        fenceReason: 'ORDER_CANCELLED',
        deadlineAt: new Date(Date.now() - 60_000),
      });
      const payment = paymentFor(attempt, { status: 'PENDING' });
      payments.findAttempt.mockResolvedValue({ state: 'FOUND', payment });
      payments.abandon.mockResolvedValue({
        state: 'UNAVAILABLE',
        reason: 'order-service-timeout',
      });

      const result = await lifecycle.recoverBatch({ ...options, owner: 'worker-a' });
      expect(result).toMatchObject({ claimed: 1, paid: 0, terminal: 0, deferred: 1 });

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('FENCING');
      expect(stored?.activeAttemptKey).toBe(order.orderId);
      expect(stored?.recoveryAttempts).toBe(1);
      expect(stored?.recoveryLeaseUntil).toBeInstanceOf(Date);
      expect(stored?.recoveryLeaseUntil?.getTime()).toBeGreaterThan(Date.now());
    });

    it('lets exactly one of two workers process a contended attempt', async () => {
      const order = await createOrder();
      const attempt = await createAttempt(order, {
        status: 'FENCING',
        paymentIntentId: 'payment-1',
        fenceId: 'fence-1',
        fencedAt: new Date(),
        fenceReason: 'ORDER_CANCELLED',
        deadlineAt: new Date(Date.now() - 60_000),
      });

      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      payments.findAttempt.mockImplementation(async () => {
        await gate;
        return { state: 'FOUND', payment: paymentFor(attempt, { status: 'FAILED' }) };
      });

      const first = lifecycle.recoverBatch({ ...options, owner: 'worker-a' });
      // Let worker-a claim and enter the gated Payment lookup.
      await new Promise((resolve) => setImmediate(resolve));

      const second = await lifecycle.recoverBatch({ ...options, owner: 'worker-b' });
      expect(second.claimed).toBe(0);
      expect(second.examined).toBeLessThanOrEqual(1);

      release();
      const firstResult = await first;
      expect(firstResult.claimed).toBe(1);
      expect(firstResult.terminal).toBe(1);

      const stored = await attempts.findById(attempt._id).lean().exec();
      expect(stored?.status).toBe('ABANDONED');
    });
  });

  describe('issuance after expiry', () => {
    it('expires the past-deadline attempt and allocates the next number', async () => {
      const order = await createOrder();
      const expired = await createAttempt(order, {
        attemptNumber: 1,
        deadlineAt: new Date(Date.now() - 60_000),
      });
      payments.findAttempt.mockResolvedValue({ state: 'NOT_FOUND' });

      const config = configWith();
      const service = new PaymentAttemptsService(
        attempts,
        orders,
        new PaymentAttemptTokenSigner(new JwtService({ secret: 'test-secret' }), config),
        config,
        lifecycle,
      );

      const issued = await service.issue(order.orderId, authorizerLike);
      expect(issued.attemptNumber).toBe(2);
      expect(issued.created).toBe(true);
      expect(issued.attemptId).not.toBe(expired.attemptId);

      const storedExpired = await attempts.findById(expired._id).lean().exec();
      expect(storedExpired?.status).toBe('EXPIRED');
      expect(storedExpired?.activeAttemptKey).toBeUndefined();
      expect(await attempts.countDocuments({ orderId: order.orderId })).toBe(2);
    });

    it('refuses to issue while the expired attempt cannot be reconciled', async () => {
      const order = await createOrder();
      await createAttempt(order, {
        attemptNumber: 1,
        deadlineAt: new Date(Date.now() - 60_000),
      });
      payments.findAttempt.mockResolvedValue({
        state: 'UNAVAILABLE',
        reason: 'payment-service-down',
      });

      const config = configWith();
      const service = new PaymentAttemptsService(
        attempts,
        orders,
        new PaymentAttemptTokenSigner(new JwtService({ secret: 'test-secret' }), config),
        config,
        lifecycle,
      );

      await expect(service.issue(order.orderId, authorizerLike)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(await attempts.countDocuments({ orderId: order.orderId })).toBe(1);
    });
  });
});
