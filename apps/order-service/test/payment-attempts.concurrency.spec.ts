import { JwtService } from '@nestjs/jwt';
import type { ConfigService } from '@nestjs/config';
import { createTestDatabase, type TestDatabase } from '@orderflow/testing';
import type { OrderActor } from '../src/orders/order-actor';
import { orderModelFactory, type Order, type OrderModel } from '../src/orders/order.schema';
import {
  paymentAttemptModelFactory,
  terminalPaymentAttemptUpdate,
  type PaymentAttempt,
  type PaymentAttemptModel,
} from '../src/orders/payment-attempt.schema';
import { PaymentAttemptTokenSigner } from '../src/orders/payment-attempt-token';
import { PaymentAttemptsService } from '../src/orders/payment-attempts.service';

const user: OrderActor = { userId: 'customer-1', role: 'USER' };

function configWith(values: Record<string, unknown> = {}): ConfigService {
  return {
    get: (key: string, defaultValue?: unknown) =>
      Object.prototype.hasOwnProperty.call(values, key) ? values[key] : defaultValue,
  } as unknown as ConfigService;
}

describe('PaymentAttemptsService concurrency (MongoDB)', () => {
  let database: TestDatabase;
  let attempts: PaymentAttemptModel;
  let orders: OrderModel;
  let service: PaymentAttemptsService;
  let orderSequence = 0;

  beforeAll(async () => {
    database = await createTestDatabase('orderflow_payment_attempts_concurrency_test');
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
  });

  async function createOrder(): Promise<Order> {
    orderSequence += 1;
    const orderId = `order-${orderSequence}`;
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
    });
  }

  function attemptDoc(
    order: Order,
    attemptNumber: number,
    overrides: Partial<PaymentAttempt> = {},
  ): Partial<PaymentAttempt> {
    const id = `seed-${order.orderId}-${attemptNumber}`;
    return {
      _id: id,
      attemptId: id,
      orderId: order.orderId,
      userId: order.userId,
      attemptNumber,
      idempotencyKey: `payment-attempt:${order.orderId}:${attemptNumber}`,
      amountCents: order.totalAmount,
      currency: 'USD',
      authorizationId: `authorization-${order.orderId}-${attemptNumber}`,
      status: 'ABANDONED',
      deadlineAt: new Date(),
      issuedAt: new Date(),
      abandonedAt: new Date(),
      ...overrides,
    };
  }

  it('creates exactly one attempt for two concurrent requests', async () => {
    const order = await createOrder();

    const [first, second] = await Promise.all([
      service.issue(order.orderId, user),
      service.issue(order.orderId, user),
    ]);

    expect(first.attemptId).toBe(second.attemptId);
    expect([first.created, second.created].filter(Boolean)).toHaveLength(1);
    expect(await attempts.countDocuments({ orderId: order.orderId })).toBe(1);
    expect(await attempts.countDocuments({ orderId: order.orderId, attemptNumber: 1 })).toBe(1);
  });

  it('allocates exactly one new attempt after the previous one is terminal', async () => {
    const order = await createOrder();
    const first = await service.issue(order.orderId, user);
    await attempts.findOneAndUpdate(
      { _id: first.attemptId },
      terminalPaymentAttemptUpdate('ABANDONED', new Date()),
    );

    const [second, third] = await Promise.all([
      service.issue(order.orderId, user),
      service.issue(order.orderId, user),
    ]);

    expect(second.attemptId).toBe(third.attemptId);
    expect(second.attemptNumber).toBe(2);
    expect(third.attemptNumber).toBe(2);
    expect([second.created, third.created].filter(Boolean)).toHaveLength(1);
    expect(await attempts.countDocuments({ orderId: order.orderId })).toBe(2);
    expect(await attempts.countDocuments({ orderId: order.orderId, attemptNumber: 3 })).toBe(0);
  });

  it('never allocates past PAYMENT_MAX_ATTEMPTS under concurrency', async () => {
    const order = await createOrder();
    await attempts.create(attemptDoc(order, 1));
    await attempts.create(attemptDoc(order, 2));

    const [first, second] = await Promise.all([
      service.issue(order.orderId, user),
      service.issue(order.orderId, user),
    ]);

    expect(first.attemptId).toBe(second.attemptId);
    expect(first.attemptNumber).toBe(3);
    expect(second.attemptNumber).toBe(3);
    expect(await attempts.countDocuments({ orderId: order.orderId })).toBe(3);
    expect(await attempts.countDocuments({ orderId: order.orderId, attemptNumber: 4 })).toBe(0);
  });

  it('keeps one active attempt under a larger concurrent burst', async () => {
    const order = await createOrder();

    const results = await Promise.all(
      Array.from({ length: 5 }, () => service.issue(order.orderId, user)),
    );

    const attemptIds = new Set(results.map((result) => result.attemptId));
    expect(attemptIds.size).toBe(1);
    expect(results.filter((result) => result.created)).toHaveLength(1);
    expect(await attempts.countDocuments({ orderId: order.orderId })).toBe(1);
    expect(
      await attempts.countDocuments({
        orderId: order.orderId,
        status: { $in: ['PENDING', 'AUTHORIZED', 'FENCING'] },
      }),
    ).toBe(1);
  });
});
