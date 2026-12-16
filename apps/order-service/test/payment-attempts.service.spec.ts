import { HttpException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { ConfigService } from '@nestjs/config';
import { Types } from 'mongoose';
import { createTestDatabase, type TestDatabase } from '@orderflow/testing';
import type { OrderActor } from '../src/orders/order-actor';
import { orderModelFactory, type Order, type OrderModel } from '../src/orders/order.schema';
import {
  paymentAttemptModelFactory,
  type PaymentAttempt,
  type PaymentAttemptModel,
} from '../src/orders/payment-attempt.schema';
import { PaymentAttemptTokenSigner } from '../src/orders/payment-attempt-token';
import { PaymentAttemptsService } from '../src/orders/payment-attempts.service';

const user: OrderActor = { userId: 'customer-1', role: 'USER' };
const otherUser: OrderActor = { userId: 'customer-2', role: 'USER' };
const admin: OrderActor = { userId: 'admin-1', role: 'ADMIN' };

function configWith(values: Record<string, unknown> = {}): ConfigService {
  return {
    get: (key: string, defaultValue?: unknown) =>
      Object.prototype.hasOwnProperty.call(values, key) ? values[key] : defaultValue,
  } as unknown as ConfigService;
}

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

describe('PaymentAttemptsService (MongoDB)', () => {
  let database: TestDatabase;
  let attempts: PaymentAttemptModel;
  let orders: OrderModel;
  let service: PaymentAttemptsService;
  let orderSequence = 0;
  let attemptSequence = 0;

  beforeAll(async () => {
    database = await createTestDatabase('orderflow_payment_attempts_service_test');
    attempts = paymentAttemptModelFactory();
    orders = orderModelFactory();
    await attempts.createIndexes();

    const jwt = new JwtService({ secret: 'test-secret' });
    service = new PaymentAttemptsService(
      attempts,
      orders,
      new PaymentAttemptTokenSigner(jwt, configWith()),
      configWith(),
    );
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await database.clear();
    orderSequence = 0;
    attemptSequence = 0;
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
          unitPriceCents: 1234,
          lineTotalCents: 1234,
        },
      ],
      totalAmount: 1234,
      status: 'PENDING',
      paymentStatus: 'PENDING',
      history: [{ status: 'PENDING', at: new Date() }],
      ...overrides,
    });
  }

  function attemptDoc(overrides: Partial<PaymentAttempt> = {}): Partial<PaymentAttempt> {
    attemptSequence += 1;
    const id = `attempt-seed-${attemptSequence}`;
    return {
      _id: id,
      attemptId: id,
      orderId: 'order-1',
      userId: 'customer-1',
      attemptNumber: 1,
      idempotencyKey: `payment-attempt:seed:${attemptSequence}`,
      amountCents: 1234,
      currency: 'USD',
      authorizationId: `authorization-seed-${attemptSequence}`,
      status: 'PENDING',
      deadlineAt: new Date(Date.now() + 60_000),
      issuedAt: new Date(),
      activeAttemptKey: 'order-1',
      ...overrides,
    };
  }

  it('creates a PENDING attempt with the exact amount and deterministic binding', async () => {
    const order = await createOrder({ totalAmount: 1234 });
    const startedAt = Date.now();

    const result = await service.issue(order.orderId, user);

    expect(result.created).toBe(true);
    expect(result.attemptId).toBe(result.attemptId.trim());
    expect(result.attemptNumber).toBe(1);
    expect(result.amountCents).toBe(1234);
    expect(result.currency).toBe('USD');
    expect(result.idempotencyKey).toBe(`payment-attempt:${order.orderId}:1`);
    expect(result.status).toBe('PENDING');
    expect(result.orderId).toBe(order.orderId);
    expect(result.userId).toBe('customer-1');

    const stored = await attempts.findById(result.attemptId).lean().exec();
    expect(stored).not.toBeNull();
    expect(stored?._id).toBe(stored?.attemptId);
    expect(stored?.activeAttemptKey).toBe(order.orderId);
    expect(stored?.paymentIntentId).toBeUndefined();
    expect(stored?.fenceId).toBeUndefined();
    expect(stored?.abandonedAt).toBeUndefined();
    expect(stored?.expiredAt).toBeUndefined();
    expect(stored?.paidAt).toBeUndefined();

    const deadline = stored?.deadlineAt.getTime() ?? 0;
    expect(deadline).toBeGreaterThanOrEqual(startedAt + 15 * 60_000 - 2_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 15 * 60_000 + 2_000);
  });

  it('reuses an active PENDING attempt and re-signs without consuming a number', async () => {
    const order = await createOrder();

    const first = await service.issue(order.orderId, user);
    const second = await service.issue(order.orderId, user);

    expect(second.created).toBe(false);
    expect(second.attemptId).toBe(first.attemptId);
    expect(second.authorizationId).toBe(first.authorizationId);
    expect(second.attemptNumber).toBe(first.attemptNumber);
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(await attempts.countDocuments({ orderId: order.orderId })).toBe(1);
  });

  it('reuses an active AUTHORIZED attempt', async () => {
    const order = await createOrder();
    const first = await service.issue(order.orderId, user);
    await attempts.updateOne({ _id: first.attemptId }, { $set: { status: 'AUTHORIZED' } });

    const second = await service.issue(order.orderId, user);

    expect(second.created).toBe(false);
    expect(second.attemptId).toBe(first.attemptId);
    expect(second.status).toBe('AUTHORIZED');
  });

  it('reuses an active attempt even when its deadline has passed', async () => {
    const order = await createOrder();
    const past = new Date(Date.now() - 60_000);
    const seeded = await attempts.create(
      attemptDoc({
        orderId: order.orderId,
        userId: order.userId,
        deadlineAt: past,
      }),
    );

    const result = await service.issue(order.orderId, user);

    expect(result.created).toBe(false);
    expect(result.attemptId).toBe(seeded.attemptId);
    expect(result.deadlineAt.getTime()).toBe(past.getTime());
  });

  it('refuses to issue while the active attempt is FENCING', async () => {
    const order = await createOrder();
    await attempts.create(attemptDoc({ orderId: order.orderId, status: 'FENCING' }));

    await expectHttpError(service.issue(order.orderId, user), 409, 'PAYMENT_ATTEMPT_FENCING');
  });

  it('refuses to issue when the order already has a PAID attempt', async () => {
    const order = await createOrder();
    await attempts.create(
      attemptDoc({
        orderId: order.orderId,
        status: 'PAID',
        activeAttemptKey: undefined,
        paidAt: new Date(),
      }),
    );

    await expectHttpError(service.issue(order.orderId, user), 409, 'PAYMENT_ALREADY_SUCCEEDED');
  });

  it('enforces owner-only issuance, including for admins', async () => {
    const order = await createOrder();

    await expectHttpError(service.issue(order.orderId, otherUser), 403);
    await expectHttpError(service.issue(order.orderId, admin), 403);
    expect(await attempts.countDocuments()).toBe(0);
  });

  it('returns 404 for an unknown order', async () => {
    await expectHttpError(service.issue('missing-order', user), 404);
  });

  it('refuses cancelled, failed-payment and already-succeeded orders', async () => {
    const cancelled = await createOrder({ status: 'CANCELLED' });
    const failed = await createOrder({ paymentStatus: 'FAILED' });
    const succeeded = await createOrder({ paymentStatus: 'SUCCESS' });

    await expectHttpError(service.issue(cancelled.orderId, user), 409, 'ORDER_NOT_PAYABLE');
    await expectHttpError(service.issue(failed.orderId, user), 409, 'ORDER_NOT_PAYABLE');
    await expectHttpError(service.issue(succeeded.orderId, user), 409, 'PAYMENT_ALREADY_SUCCEEDED');
  });

  it('refuses allocation at PAYMENT_MAX_ATTEMPTS', async () => {
    const order = await createOrder();
    await attempts.create(
      attemptDoc({
        orderId: order.orderId,
        attemptNumber: 1,
        status: 'ABANDONED',
        activeAttemptKey: undefined,
        abandonedAt: new Date(),
      }),
    );
    await attempts.create(
      attemptDoc({
        orderId: order.orderId,
        attemptNumber: 2,
        status: 'EXPIRED',
        activeAttemptKey: undefined,
        expiredAt: new Date(),
      }),
    );
    await attempts.create(
      attemptDoc({
        orderId: order.orderId,
        attemptNumber: 3,
        status: 'ABANDONED',
        activeAttemptKey: undefined,
        abandonedAt: new Date(),
      }),
    );

    await expectHttpError(service.issue(order.orderId, user), 409, 'PAYMENT_ATTEMPTS_EXHAUSTED');
    expect(await attempts.countDocuments({ orderId: order.orderId })).toBe(3);
  });

  it('refuses to skip an unresolved non-terminal attempt without an active key', async () => {
    const order = await createOrder();
    await attempts.create(
      attemptDoc({
        orderId: order.orderId,
        status: 'PENDING',
        activeAttemptKey: undefined,
      }),
    );

    await expectHttpError(service.issue(order.orderId, user), 503, 'PAYMENT_ATTEMPT_STATE_INVALID');
  });

  it('refuses to skip an active attempt whose guard key is null', async () => {
    const order = await createOrder();
    const document = attemptDoc({ orderId: order.orderId, status: 'PENDING' });

    // Raw insert bypasses schema validation to model a corrupted legacy row.
    await attempts.collection.insertOne({
      ...document,
      _id: new Types.ObjectId(),
      activeAttemptKey: null as unknown as string,
    });

    await expectHttpError(service.issue(order.orderId, user), 503, 'PAYMENT_ATTEMPT_STATE_INVALID');
  });

  it('keeps the row durable when token signing fails and reuses it on retry', async () => {
    const order = await createOrder();
    const signer = {
      sign: jest
        .fn()
        .mockImplementationOnce(() => {
          throw new Error('signing failed');
        })
        .mockReturnValue('signed-token'),
    } as unknown as PaymentAttemptTokenSigner;
    const faultService = new PaymentAttemptsService(attempts, orders, signer, configWith());

    await expect(faultService.issue(order.orderId, user)).rejects.toThrow('signing failed');
    expect(await attempts.countDocuments({ orderId: order.orderId })).toBe(1);

    const retry = await faultService.issue(order.orderId, user);
    expect(retry.created).toBe(false);
    expect(retry.attemptAuthorization).toBe('signed-token');
    expect(await attempts.countDocuments({ orderId: order.orderId })).toBe(1);
  });

  it('re-reads and returns the winner after a duplicate-key race', async () => {
    const order = await createOrder();
    const originalCreate = attempts.create.bind(attempts);
    (jest.spyOn(attempts, 'create') as jest.Mock).mockImplementationOnce(
      async (document: unknown) => {
        const pending = document as PaymentAttempt;
        await originalCreate({
          ...pending,
          _id: 'race-winner',
          attemptId: 'race-winner',
          authorizationId: 'race-winner-authorization',
          orderId: order.orderId,
          userId: order.userId,
          attemptNumber: 1,
          activeAttemptKey: order.orderId,
        });
        throw Object.assign(new Error('duplicate key'), { code: 11000 });
      },
    );

    const result = await service.issue(order.orderId, user);

    expect(result.created).toBe(false);
    expect(result.attemptId).toBe('race-winner');
    expect(await attempts.countDocuments({ orderId: order.orderId })).toBe(1);
  });

  it('retries a transient write conflict within the bounded loop', async () => {
    const order = await createOrder();
    (jest.spyOn(attempts, 'create') as jest.Mock).mockImplementationOnce(async () => {
      throw Object.assign(new Error('write conflict'), { code: 112 });
    });

    const result = await service.issue(order.orderId, user);

    expect(result.created).toBe(true);
    expect(result.attemptNumber).toBe(1);
    expect(await attempts.countDocuments({ orderId: order.orderId })).toBe(1);
  });

  it('returns 503 after exhausting allocation retries without creating a row', async () => {
    const order = await createOrder();
    (jest.spyOn(attempts, 'create') as jest.Mock).mockImplementation(async () => {
      throw Object.assign(new Error('write conflict'), { code: 112 });
    });

    await expectHttpError(
      service.issue(order.orderId, user),
      503,
      'PAYMENT_ATTEMPT_ALLOCATION_FAILED',
    );
    expect(await attempts.countDocuments({ orderId: order.orderId })).toBe(0);
  });

  it('rejects an order total that is not a safe integer of minor units', async () => {
    const order = await createOrder();

    // Bypass schema validation on purpose: this simulates a malformed legacy
    // document that issuance must refuse instead of rounding.
    await orders.collection.updateOne({ orderId: order.orderId }, { $set: { totalAmount: 12.34 } });

    await expectHttpError(service.issue(order.orderId, user), 409, 'ORDER_TOTAL_INVALID');
  });
});
