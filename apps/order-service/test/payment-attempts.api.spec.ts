import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { AllExceptionsFilter, ApiResponseInterceptor, AppLogger } from '@orderflow/common';
import { createTestDatabase, type TestDatabase } from '@orderflow/testing';
import request from 'supertest';
import { OrderActorGuard } from '../src/orders/order-actor';
import {
  ORDER_MODEL,
  orderModelFactory,
  type Order,
  type OrderModel,
} from '../src/orders/order.schema';
import {
  PAYMENT_ATTEMPT_MODEL,
  paymentAttemptModelFactory,
  type PaymentAttemptModel,
} from '../src/orders/payment-attempt.schema';
import { PaymentAttemptTokenSigner } from '../src/orders/payment-attempt-token';
import { PaymentAttemptsController } from '../src/orders/payment-attempts.controller';
import { PaymentAttemptsService } from '../src/orders/payment-attempts.service';

const jwt = new JwtService({ secret: 'test-secret' });

function configWith(values: Record<string, unknown> = {}): ConfigService {
  return {
    get: (key: string, defaultValue?: unknown) =>
      Object.prototype.hasOwnProperty.call(values, key) ? values[key] : defaultValue,
  } as unknown as ConfigService;
}

function token(userId: string, role: 'USER' | 'ADMIN' = 'USER'): string {
  return jwt.sign({ sub: userId, email: `${userId}@example.com`, role });
}

function authorized(
  req: request.Test,
  userId = 'customer-1',
  role: 'USER' | 'ADMIN' = 'USER',
): request.Test {
  return req.set('authorization', `Bearer ${token(userId, role)}`);
}

describe('Payment attempts API', () => {
  let database: TestDatabase;
  let app: INestApplication;
  let orders: OrderModel;
  let attempts: PaymentAttemptModel;
  let orderSequence = 0;

  beforeAll(async () => {
    database = await createTestDatabase('orderflow_payment_attempts_api_test');
    orders = orderModelFactory();
    attempts = paymentAttemptModelFactory();
    await attempts.createIndexes();

    const moduleRef = await Test.createTestingModule({
      controllers: [PaymentAttemptsController],
      providers: [
        PaymentAttemptsService,
        OrderActorGuard,
        { provide: JwtService, useValue: jwt },
        { provide: ORDER_MODEL, useValue: orders },
        { provide: PAYMENT_ATTEMPT_MODEL, useValue: attempts },
        {
          provide: PaymentAttemptTokenSigner,
          useFactory: () => new PaymentAttemptTokenSigner(jwt, configWith()),
        },
        { provide: ConfigService, useValue: configWith() },
        { provide: AppLogger, useFactory: () => new AppLogger('Test') },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.useGlobalFilters(
      new AllExceptionsFilter({ logger: new AppLogger('Test'), isProduction: false }),
    );
    app.useGlobalInterceptors(new ApiResponseInterceptor());
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    await database?.close();
  });

  beforeEach(async () => {
    await database.clear();
    orderSequence = 0;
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

  function issue(order: Order, userId = 'customer-1', role: 'USER' | 'ADMIN' = 'USER') {
    return authorized(
      request(app.getHttpServer()).post(`/orders/${order.orderId}/payment-attempts`),
      userId,
      role,
    );
  }

  it('requires a valid bearer token', async () => {
    const order = await createOrder();

    await request(app.getHttpServer())
      .post(`/orders/${order.orderId}/payment-attempts`)
      .expect(401);
  });

  it('is owner-only, with no admin bypass', async () => {
    const order = await createOrder();

    await issue(order, 'customer-2').expect(403);
    await issue(order, 'admin-1', 'ADMIN').expect(403);
    expect(await attempts.countDocuments()).toBe(0);
  });

  it('returns 404 for an unknown order', async () => {
    await authorized(request(app.getHttpServer()).post('/orders/missing/payment-attempts')).expect(
      404,
    );
  });

  it('rejects an order that is not payable', async () => {
    const order = await createOrder({ status: 'CANCELLED' });

    const response = await issue(order).expect(409);

    expect(response.body).toMatchObject({
      statusCode: 409,
      code: 'ORDER_NOT_PAYABLE',
    });
    expect(response.body.correlationId).toEqual(expect.any(String));
  });

  it('issues an attempt with the standard success envelope', async () => {
    const order = await createOrder();

    const response = await issue(order).expect(200);

    expect(response.body.correlationId).toEqual(expect.any(String));
    expect(response.body.data).toMatchObject({
      attemptNumber: 1,
      orderId: order.orderId,
      userId: 'customer-1',
      amountCents: 6000,
      currency: 'USD',
      idempotencyKey: `payment-attempt:${order.orderId}:1`,
      status: 'PENDING',
      created: true,
    });
    expect(response.body.data.attemptId).toEqual(expect.any(String));
    expect(response.body.data.authorizationId).toEqual(expect.any(String));
    expect(response.body.data.attemptAuthorization).toEqual(expect.any(String));
    expect(response.body.data.deadlineAt).toEqual(expect.any(String));

    const decoded = jwt.verify<{ scope: string; attemptId: string }>(
      response.body.data.attemptAuthorization,
    );
    expect(decoded.scope).toBe('payment:attempt');
    expect(decoded.attemptId).toBe(response.body.data.attemptId);
  });

  it('does not expose internal attempt state in the response', async () => {
    const order = await createOrder();

    const response = await issue(order).expect(200);

    for (const field of [
      '_id',
      'activeAttemptKey',
      'paymentIntentId',
      'fenceId',
      'recoveryOwner',
      'createdAt',
      'updatedAt',
    ]) {
      expect(response.body.data).not.toHaveProperty(field);
    }
  });

  it('reuses an active attempt and reports created=false', async () => {
    const order = await createOrder();

    const first = await issue(order).expect(200);
    const second = await issue(order).expect(200);

    expect(second.body.data.created).toBe(false);
    expect(second.body.data.attemptId).toBe(first.body.data.attemptId);
    expect(second.body.data.authorizationId).toBe(first.body.data.authorizationId);
    expect(await attempts.countDocuments({ orderId: order.orderId })).toBe(1);
  });

  it('returns an error envelope without leaking a token', async () => {
    const order = await createOrder({ paymentStatus: 'SUCCESS' });

    const response = await issue(order).expect(409);

    expect(response.body).toMatchObject({
      statusCode: 409,
      code: 'PAYMENT_ALREADY_SUCCEEDED',
    });
    expect(JSON.stringify(response.body)).not.toContain('attemptAuthorization');
    expect(response.body).not.toHaveProperty('data');
  });
});
