import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { AllExceptionsFilter, ApiResponseInterceptor, AppLogger } from '@orderflow/common';
import { createTestDatabase, type TestDatabase } from '@orderflow/testing';
import request from 'supertest';
import type { CanonicalPaymentIntentDto } from '../src/orders/internal-payment-attempts.dto';
import { InternalPaymentAttemptsController } from '../src/orders/internal-payment-attempts.controller';
import {
  ORDER_MODEL,
  orderModelFactory,
  type Order,
  type OrderModel,
} from '../src/orders/order.schema';
import { PaymentAttemptAuthorizationService } from '../src/orders/payment-attempt-authorization.service';
import {
  PAYMENT_ATTEMPT_MODEL,
  paymentAttemptModelFactory,
  type PaymentAttempt,
  type PaymentAttemptModel,
} from '../src/orders/payment-attempt.schema';
import { ServiceTokenGuard } from '../src/orders/service-token.guard';

const jwt = new JwtService({ secret: 'test-secret' });

function serviceToken(
  overrides: Record<string, unknown> = {},
  expiresIn: string | number = '1m',
): string {
  return jwt.sign(
    {
      sub: 'payment-service',
      role: 'SERVICE',
      scope: 'orders:payment-attempts',
      ...overrides,
    },
    { expiresIn },
  );
}

describe('Internal payment attempts API', () => {
  let database: TestDatabase;
  let app: INestApplication;
  let orders: OrderModel;
  let attempts: PaymentAttemptModel;
  let orderSequence = 0;
  let attemptSequence = 0;

  beforeAll(async () => {
    database = await createTestDatabase('orderflow_internal_payment_attempts_api_test');
    orders = orderModelFactory();
    attempts = paymentAttemptModelFactory();
    await attempts.createIndexes();

    const moduleRef = await Test.createTestingModule({
      controllers: [InternalPaymentAttemptsController],
      providers: [
        PaymentAttemptAuthorizationService,
        ServiceTokenGuard,
        { provide: JwtService, useValue: jwt },
        { provide: ORDER_MODEL, useValue: orders },
        { provide: PAYMENT_ATTEMPT_MODEL, useValue: attempts },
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

  function post(path: string, token?: string): request.Test {
    const req = request(app.getHttpServer()).post(path);
    return token === undefined ? req : req.set('authorization', `Bearer ${token}`);
  }

  it('rejects a missing service token', async () => {
    const order = await createOrder();
    const attempt = await createAttempt(order);

    await post(`/internal/payment-attempts/${attempt.attemptId}/authorize`)
      .send(intent(attempt))
      .expect(401);
  });

  it('rejects a user bearer token', async () => {
    const order = await createOrder();
    const attempt = await createAttempt(order);
    const userToken = jwt.sign({ sub: 'customer-1', role: 'USER' });

    await post(`/internal/payment-attempts/${attempt.attemptId}/authorize`, userToken)
      .send(intent(attempt))
      .expect(401);
  });

  it('rejects the wrong service subject or scope', async () => {
    const order = await createOrder();
    const attempt = await createAttempt(order);

    await post(
      `/internal/payment-attempts/${attempt.attemptId}/authorize`,
      serviceToken({ sub: 'inventory-service' }),
    )
      .send(intent(attempt))
      .expect(401);

    await post(
      `/internal/payment-attempts/${attempt.attemptId}/authorize`,
      serviceToken({ scope: 'payments:internal' }),
    )
      .send(intent(attempt))
      .expect(401);
  });

  it('rejects an expired service token', async () => {
    const order = await createOrder();
    const attempt = await createAttempt(order);

    await post(`/internal/payment-attempts/${attempt.attemptId}/authorize`, serviceToken({}, -10))
      .send(intent(attempt))
      .expect(401);
  });

  it('authorizes a pending attempt with the standard success envelope', async () => {
    const order = await createOrder();
    const attempt = await createAttempt(order);

    const response = await post(
      `/internal/payment-attempts/${attempt.attemptId}/authorize`,
      serviceToken(),
    )
      .send(intent(attempt, { paymentIntentId: 'payment-1' }))
      .expect(200);

    expect(response.body.correlationId).toEqual(expect.any(String));
    expect(response.body.data).toEqual({ decision: 'GRANTED' });

    const stored = await attempts.findById(attempt._id).lean().exec();
    expect(stored?.status).toBe('AUTHORIZED');
    expect(stored?.paymentIntentId).toBe('payment-1');
  });

  it('rejects a path/body attempt id mismatch', async () => {
    const order = await createOrder();
    const attempt = await createAttempt(order);

    const response = await post(
      `/internal/payment-attempts/${attempt.attemptId}/authorize`,
      serviceToken(),
    )
      .send(intent(attempt, { attemptId: 'other-attempt' }))
      .expect(400);

    expect(response.body).toMatchObject({ code: 'ATTEMPT_ID_MISMATCH' });
  });

  it('rejects a mismatched binding', async () => {
    const order = await createOrder();
    const attempt = await createAttempt(order);

    const response = await post(
      `/internal/payment-attempts/${attempt.attemptId}/authorize`,
      serviceToken(),
    )
      .send(intent(attempt, { amountCents: 1 }))
      .expect(422);

    expect(response.body).toMatchObject({ code: 'PAYMENT_ATTEMPT_BINDING_MISMATCH' });
  });

  it('rejects unknown attempts', async () => {
    const order = await createOrder();
    const attempt = await createAttempt(order);
    const body = intent(attempt, { attemptId: 'missing' });

    await post('/internal/payment-attempts/missing/authorize', serviceToken())
      .send(body)
      .expect(404);
  });

  it('reconciles a pending attempt without granting it', async () => {
    const order = await createOrder();
    const attempt = await createAttempt(order);

    const response = await post(
      `/internal/payment-attempts/${attempt.attemptId}/reconcile`,
      serviceToken(),
    )
      .send(intent(attempt))
      .expect(200);

    expect(response.body.data).toEqual({ decision: 'PENDING' });

    const stored = await attempts.findById(attempt._id).lean().exec();
    expect(stored?.status).toBe('PENDING');
    expect(stored?.paymentIntentId).toBeUndefined();
  });

  it('verifies an exact durable fence and echoes the identity', async () => {
    const order = await createOrder();
    const attempt = await createAttempt(order, {
      status: 'FENCING',
      paymentIntentId: 'payment-1',
      fenceId: 'fence-1',
      fencedAt: new Date(),
    });

    const response = await post(
      `/internal/payment-attempts/${attempt.attemptId}/fence/verify`,
      serviceToken(),
    )
      .send({ paymentIntentId: 'payment-1', fenceId: 'fence-1' })
      .expect(200);

    expect(response.body.data).toEqual({
      verified: true,
      retryable: false,
      attemptId: attempt.attemptId,
      paymentIntentId: 'payment-1',
      fenceId: 'fence-1',
    });
  });

  it('reports a PAID attempt as a negative fence verification', async () => {
    const order = await createOrder();
    const attempt = await createAttempt(order, {
      status: 'PAID',
      paymentIntentId: 'payment-1',
      fenceId: 'fence-1',
      paidAt: new Date(),
    });

    const response = await post(
      `/internal/payment-attempts/${attempt.attemptId}/fence/verify`,
      serviceToken(),
    )
      .send({ paymentIntentId: 'payment-1', fenceId: 'fence-1' })
      .expect(200);

    expect(response.body.data).toMatchObject({
      verified: false,
      retryable: false,
      reason: 'PAYMENT_ALREADY_SUCCEEDED',
    });
  });

  it('rejects unexpected body fields', async () => {
    const order = await createOrder();
    const attempt = await createAttempt(order);

    await post(`/internal/payment-attempts/${attempt.attemptId}/authorize`, serviceToken())
      .send({ ...intent(attempt), role: 'ADMIN' })
      .expect(400);
  });
});
