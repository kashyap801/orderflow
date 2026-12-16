import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { AllExceptionsFilter, ApiResponseInterceptor, AppLogger } from '@orderflow/common';
import { createTestDatabase, type TestDatabase } from '@orderflow/testing';
import request from 'supertest';
import { AttemptAuthorizationVerifier } from '../src/payments/attempt-authorization';
import { InternalPaymentsController } from '../src/payments/internal-payments.controller';
import { PaymentActorGuard } from '../src/payments/payment-actor';
import {
  PAYMENT_ORDER_AUTHORIZER,
  type AuthorizeOutcome,
  type PaymentOrderAuthorizer,
} from '../src/payments/payment-order-authorizer';
import { PAYMENT_MODEL, paymentModelFactory } from '../src/payments/payment.schema';
import { PaymentsController } from '../src/payments/payments.controller';
import { PaymentsService } from '../src/payments/payments.service';
import { ServiceTokenGuard } from '../src/payments/service-token.guard';

const jwt = new JwtService({ secret: 'test-secret' });

function token(userId: string, role: 'USER' | 'ADMIN' = 'USER'): string {
  return jwt.sign({ sub: userId, email: `${userId}@example.com`, role });
}

function serviceToken(scope = 'payments:internal'): string {
  return jwt.sign({ sub: 'order-service', role: 'SERVICE', scope });
}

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
      idempotencyKey: 'attempt-key-api',
      ...overrides,
    },
    { expiresIn },
  );
}

function authorized(
  req: request.Test,
  userId = 'customer-1',
  role: 'USER' | 'ADMIN' = 'USER',
): request.Test {
  return req.set('authorization', `Bearer ${token(userId, role)}`);
}

describe('Payments API', () => {
  let database: TestDatabase;
  let app: INestApplication;
  let authorizeOutcome: AuthorizeOutcome;
  let fenceVerified: boolean;
  let fenceRetryable: boolean;

  const authorizer: PaymentOrderAuthorizer = {
    authorize: jest.fn(async () => authorizeOutcome),
    reconcile: jest.fn(async () => ({ outcome: 'GRANTED' as const })),
    verifyFence: jest.fn(async () =>
      fenceVerified
        ? { verified: true as const }
        : { verified: false as const, retryable: fenceRetryable },
    ),
  };

  beforeAll(async () => {
    database = await createTestDatabase('orderflow_payment_api_test');
    const moduleRef = await Test.createTestingModule({
      controllers: [PaymentsController, InternalPaymentsController],
      providers: [
        PaymentsService,
        PaymentActorGuard,
        ServiceTokenGuard,
        AttemptAuthorizationVerifier,
        { provide: JwtService, useValue: jwt },
        { provide: PAYMENT_ORDER_AUTHORIZER, useValue: authorizer },
        { provide: PAYMENT_MODEL, useFactory: paymentModelFactory },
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
    authorizeOutcome = { outcome: 'GRANTED' };
    fenceVerified = true;
    fenceRetryable = false;
    jest.clearAllMocks();
  });

  function sendPayment(
    overrides: Record<string, unknown> = {},
    userId = 'customer-1',
    role: 'USER' | 'ADMIN' = 'USER',
  ) {
    return authorized(request(app.getHttpServer()).post('/payments/process'), userId, role).send({
      orderId: 'order-1',
      userId,
      amountCents: 5000,
      idempotencyKey: `api-${Math.random().toString(36).slice(2, 10)}`,
      ...overrides,
    });
  }

  function sendAttempt(
    overrides: Record<string, unknown> = {},
    tokenOverrides: Record<string, unknown> = {},
    role: 'USER' | 'ADMIN' = 'USER',
    expiresIn = '5m',
  ) {
    const authorization = attemptToken(
      { idempotencyKey: 'attempt-key-api', amountCents: 5000, ...tokenOverrides },
      expiresIn,
    );
    return authorized(
      request(app.getHttpServer()).post('/payments/process'),
      'customer-1',
      role,
    ).send({
      orderId: 'order-1',
      userId: 'customer-1',
      amountCents: 5000,
      idempotencyKey: 'attempt-key-api',
      attemptId: 'attempt-1',
      attemptAuthorization: authorization,
      ...overrides,
    });
  }

  it('rejects requests without a bearer token', async () => {
    await request(app.getHttpServer()).get('/payments').expect(401);
    await request(app.getHttpServer()).get('/payments/payment-1').expect(401);
    await request(app.getHttpServer())
      .post('/payments/process')
      .send({
        orderId: 'order-1',
        userId: 'customer-1',
        amountCents: 5000,
        idempotencyKey: 'no-token',
      })
      .expect(401);
    await request(app.getHttpServer())
      .post('/payments/payment-1/refunds')
      .send({ amountCents: 100 })
      .expect(401);
  });

  it('processes, retrieves and lists a payment for its owner', async () => {
    const created = await sendPayment().expect(201);
    const id = created.body.data._id as string;
    expect(created.body.data.status).toBe('SUCCESS');

    await authorized(request(app.getHttpServer()).get(`/payments/${id}`)).expect(200);
    await authorized(request(app.getHttpServer()).get(`/payments/order/order-1`)).expect(200);
    await authorized(request(app.getHttpServer()).get(`/payments/customer/customer-1`)).expect(200);
    const list = await authorized(
      request(app.getHttpServer())
        .get('/payments')
        .query({ page: 1, limit: 10, status: 'SUCCESS' }),
    ).expect(200);
    expect(list.body.data.total).toBe(1);
  });

  it('returns the same payment for an identical idempotency replay', async () => {
    const first = await sendPayment({ idempotencyKey: 'duplicate-api' }).expect(201);
    const second = await sendPayment({ idempotencyKey: 'duplicate-api' }).expect(201);

    expect(second.body.data._id).toBe(first.body.data._id);
    expect(second.body.data.amountCents).toBe(5000);
  });

  it('rejects idempotency reuse with a different user, order or amount', async () => {
    await sendPayment({ idempotencyKey: 'conflict-api' }).expect(201);

    await sendPayment({ idempotencyKey: 'conflict-api', amountCents: 999 }).expect(409);
    await sendPayment({ idempotencyKey: 'conflict-api', orderId: 'order-2' }).expect(409);
    await sendPayment({ idempotencyKey: 'conflict-api' }, 'customer-2').expect(409);
  });

  it('prevents a USER from processing a payment for another user', async () => {
    await sendPayment({ userId: 'customer-2' }, 'customer-1').expect(403);
  });

  it('prevents a USER from reading or listing another customer payments', async () => {
    const other = await sendPayment({ userId: 'customer-2' }, 'admin-1', 'ADMIN').expect(201);
    const otherId = other.body.data._id as string;

    await authorized(request(app.getHttpServer()).get(`/payments/${otherId}`)).expect(403);
    await authorized(request(app.getHttpServer()).get(`/payments/${otherId}/history`)).expect(403);
    await authorized(request(app.getHttpServer()).get('/payments/customer/customer-2')).expect(403);

    const list = await authorized(
      request(app.getHttpServer()).get('/payments').query({ userId: 'customer-2' }),
    ).expect(200);
    expect(list.body.data.total).toBe(0);

    const byOrder = await authorized(
      request(app.getHttpServer()).get('/payments/order/order-1'),
    ).expect(200);
    expect(byOrder.body.data).toHaveLength(0);
  });

  it('prevents a USER from issuing refunds', async () => {
    const created = await sendPayment().expect(201);
    await authorized(
      request(app.getHttpServer())
        .post(`/payments/${created.body.data._id}/refunds`)
        .send({ amountCents: 100 }),
    ).expect(403);
  });

  it('lets ADMIN read any payment and filter lists by customer', async () => {
    const other = await sendPayment({ userId: 'customer-2' }, 'admin-1', 'ADMIN').expect(201);
    const otherId = other.body.data._id as string;

    const read = await authorized(
      request(app.getHttpServer()).get(`/payments/${otherId}`),
      'admin-1',
      'ADMIN',
    ).expect(200);
    expect(read.body.data.userId).toBe('customer-2');

    await authorized(
      request(app.getHttpServer()).get('/payments/customer/customer-2'),
      'admin-1',
      'ADMIN',
    ).expect(200);

    const list = await authorized(
      request(app.getHttpServer()).get('/payments').query({ userId: 'customer-2' }),
      'admin-1',
      'ADMIN',
    ).expect(200);
    expect(list.body.data.total).toBe(1);
  });

  it('simulates failure and rejects refunds on failed payments even for ADMIN', async () => {
    const created = await sendPayment({ idempotencyKey: 'failed-api', simulate: 'FAILURE' }).expect(
      201,
    );
    expect(created.body.data.status).toBe('FAILED');
    await authorized(
      request(app.getHttpServer())
        .post(`/payments/${created.body.data._id}/refunds`)
        .send({ amountCents: 100 }),
      'admin-1',
      'ADMIN',
    ).expect(400);
  });

  it('rejects invalid amounts and missing idempotency keys', async () => {
    await sendPayment({ amountCents: -1 }).expect(400);
    await sendPayment({ idempotencyKey: undefined }).expect(400);
  });

  it('lets ADMIN refund partially then fully', async () => {
    const created = await sendPayment().expect(201);
    const id = created.body.data._id as string;
    const partial = await authorized(
      request(app.getHttpServer()).post(`/payments/${id}/refunds`).send({ amountCents: 2000 }),
      'admin-1',
      'ADMIN',
    ).expect(200);
    expect(partial.body.data.status).toBe('PARTIALLY_REFUNDED');

    const full = await authorized(
      request(app.getHttpServer()).post(`/payments/${id}/refunds`).send({ amountCents: 3000 }),
      'admin-1',
      'ADMIN',
    ).expect(200);
    expect(full.body.data.status).toBe('REFUNDED');
  });

  it('requires attemptId and attemptAuthorization together', async () => {
    await sendPayment({ attemptId: 'attempt-1' }).expect(400);
    await sendPayment({ attemptAuthorization: attemptToken() }).expect(400);
  });

  it('processes a new-mode attempt for its owner', async () => {
    const created = await sendAttempt().expect(201);
    expect(created.body.data.status).toBe('SUCCESS');
    expect(created.body.data.attemptId).toBe('attempt-1');
    expect(created.body.data.requestedOutcome).toBe('SUCCESS');
  });

  it('forbids ADMIN from submitting a new-mode attempt', async () => {
    await sendAttempt({}, {}, 'ADMIN').expect(403);
  });

  it('opens a durable PENDING intent and returns retryable when Order is unavailable', async () => {
    authorizeOutcome = { outcome: 'RETRYABLE' };
    await sendAttempt().expect(503);

    const read = await request(app.getHttpServer())
      .get('/internal/payments/attempts/attempt-1')
      .set('authorization', `Bearer ${serviceToken()}`)
      .expect(200);
    expect(read.body.data.status).toBe('PENDING');
  });

  it('rejects expired tokens for a brand-new attempt without creating an intent', async () => {
    await sendAttempt({}, {}, 'USER', '-1s').expect(410);
    await request(app.getHttpServer())
      .get('/internal/payments/attempts/attempt-1')
      .set('authorization', `Bearer ${serviceToken()}`)
      .expect(404);
  });

  it('guards internal routes against user and admin tokens', async () => {
    await sendAttempt().expect(201);

    await authorized(
      request(app.getHttpServer()).get('/internal/payments/attempts/attempt-1'),
    ).expect(401);
    await authorized(
      request(app.getHttpServer())
        .post('/internal/payments/attempts/attempt-1/abandon')
        .send({ fenceId: 'fence-1' }),
      'admin-1',
      'ADMIN',
    ).expect(401);
  });

  it('rejects a service token without the payments:internal scope', async () => {
    await sendAttempt().expect(201);

    await request(app.getHttpServer())
      .get('/internal/payments/attempts/attempt-1')
      .set('authorization', `Bearer ${serviceToken('orders:payment-attempts')}`)
      .expect(401);
  });

  it('abandons a PENDING intent only with a service token and a verified fence', async () => {
    authorizeOutcome = { outcome: 'RETRYABLE' };
    await sendAttempt().expect(503);

    const abandoned = await request(app.getHttpServer())
      .post('/internal/payments/attempts/attempt-1/abandon')
      .set('authorization', `Bearer ${serviceToken()}`)
      .send({ fenceId: 'fence-1' })
      .expect(200);
    expect(abandoned.body.data.transitioned).toBe(true);
    expect(abandoned.body.data.payment.status).toBe('FAILED');
  });

  it('rejects abandonment with an unverifiable fence', async () => {
    authorizeOutcome = { outcome: 'RETRYABLE' };
    await sendAttempt().expect(503);
    fenceVerified = false;
    fenceRetryable = false;

    await request(app.getHttpServer())
      .post('/internal/payments/attempts/attempt-1/abandon')
      .set('authorization', `Bearer ${serviceToken()}`)
      .send({ fenceId: 'stale-fence' })
      .expect(409);
  });

  it('returns SUCCESS unchanged when abandonment races a completed capture', async () => {
    await sendAttempt().expect(201);

    const abandoned = await request(app.getHttpServer())
      .post('/internal/payments/attempts/attempt-1/abandon')
      .set('authorization', `Bearer ${serviceToken()}`)
      .send({ fenceId: 'fence-1' })
      .expect(200);
    expect(abandoned.body.data.transitioned).toBe(false);
    expect(abandoned.body.data.payment.status).toBe('SUCCESS');
  });
});
