import { type INestApplication, ServiceUnavailableException, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { AllExceptionsFilter, ApiResponseInterceptor, AppLogger } from '@orderflow/common';
import { createTestDatabase, type TestDatabase } from '@orderflow/testing';
import request from 'supertest';
import { INVENTORY_CLIENT, type InventoryClient } from '../src/orders/inventory-client';
import {
  INVENTORY_RESERVATION_CLIENT,
  type InventoryReservationClient,
} from '../src/orders/inventory-reservation-client';
import { OrderActorGuard } from '../src/orders/order-actor';
import { OrderReservationSyncService } from '../src/orders/order-reservation-sync.service';
import { ORDER_MODEL, orderModelFactory } from '../src/orders/order.schema';
import { OrdersController } from '../src/orders/orders.controller';
import { OrdersService } from '../src/orders/orders.service';
import {
  PAYMENT_CLIENT,
  type PaymentClient,
  type PaymentSnapshot,
} from '../src/orders/payment-client';

const inventory: InventoryClient = {
  async getProduct(productId: string) {
    return {
      _id: productId,
      name: 'API Product',
      sku: 'API-1',
      priceCents: 3000,
      active: true,
      availableQuantity: 4,
    };
  },
};

const payments = { getPayment: jest.fn() } as unknown as PaymentClient & {
  getPayment: jest.Mock;
};

const reservations: InventoryReservationClient = {
  async reserve(input) {
    return {
      state: 'OK',
      reservation: {
        reservationId: `reservation-${input.orderId}`,
        orderId: input.orderId,
        userId: input.userId,
        items: [...input.items],
        status: 'ACTIVE',
      },
    };
  },
  async confirm(reservationId: string) {
    return {
      state: 'OK',
      reservation: {
        reservationId,
        orderId: 'order-1',
        userId: 'customer-1',
        items: [{ productId: 'p-1', quantity: 1 }],
        status: 'CONFIRMED',
      },
    };
  },
  async release(reservationId: string) {
    return {
      state: 'OK',
      reservation: {
        reservationId,
        orderId: 'order-1',
        userId: 'customer-1',
        items: [{ productId: 'p-1', quantity: 1 }],
        status: 'RELEASED',
      },
    };
  },
};

interface ApiOrder {
  _id: string;
  orderId: string;
  totalAmount: number;
  userId: string;
  paymentAudit?: { paymentId: string; status: string; source: string }[];
}

function paymentFor(
  order: Pick<ApiOrder, 'orderId' | 'userId' | 'totalAmount'>,
  overrides: Partial<PaymentSnapshot> = {},
): PaymentSnapshot {
  return {
    paymentId: 'payment-1',
    orderId: order.orderId,
    userId: order.userId,
    amountCents: order.totalAmount,
    currency: 'USD',
    status: 'SUCCESS',
    ...overrides,
  };
}

const jwt = new JwtService({ secret: 'test-secret' });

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

describe('Orders API', () => {
  let database: TestDatabase;
  let app: INestApplication;

  beforeAll(async () => {
    database = await createTestDatabase('orderflow_order_api_test');
    const moduleRef = await Test.createTestingModule({
      controllers: [OrdersController],
      providers: [
        OrdersService,
        OrderReservationSyncService,
        OrderActorGuard,
        { provide: JwtService, useValue: jwt },
        { provide: ORDER_MODEL, useFactory: orderModelFactory },
        { provide: INVENTORY_CLIENT, useValue: inventory },
        { provide: INVENTORY_RESERVATION_CLIENT, useValue: reservations },
        { provide: PAYMENT_CLIENT, useValue: payments },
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
    payments.getPayment.mockReset();
  });

  async function createOrder(userId = 'customer-1', role: 'USER' | 'ADMIN' = 'USER') {
    const response = await authorized(request(app.getHttpServer()).post('/orders'), userId, role)
      .send({ userId, items: [{ productId: 'p-1', quantity: 2 }] })
      .expect(201);
    return response.body.data as ApiOrder;
  }

  it('creates an order with server-computed total', async () => {
    const order = await createOrder();
    expect(order.totalAmount).toBe(6000);
    expect(order.userId).toBe('customer-1');
  });

  it('rejects client-supplied prices and totals', async () => {
    await authorized(request(app.getHttpServer()).post('/orders'))
      .send({
        userId: 'customer-1',
        items: [{ productId: 'p-1', quantity: 1, unitPriceCents: 1 }],
        totalAmount: 1,
      })
      .expect(400);
  });

  it('returns 400 when requested quantity exceeds stock', async () => {
    await authorized(request(app.getHttpServer()).post('/orders'))
      .send({ userId: 'customer-1', items: [{ productId: 'p-1', quantity: 5 }] })
      .expect(400);
  });

  it('retrieves an order, customer orders, history and paginated list', async () => {
    const order = await createOrder();

    await authorized(request(app.getHttpServer()).get(`/orders/${order._id}`)).expect(200);
    const customer = await authorized(
      request(app.getHttpServer()).get('/orders/customer/customer-1'),
    ).expect(200);
    expect(customer.body.data).toHaveLength(1);

    const history = await authorized(
      request(app.getHttpServer()).get(`/orders/${order._id}/history`),
    ).expect(200);
    expect(history.body.data[0].status).toBe('PENDING');

    const list = await authorized(
      request(app.getHttpServer()).get('/orders').query({ page: 1, limit: 10, status: 'PENDING' }),
    ).expect(200);
    expect(list.body.data.total).toBe(1);
  });

  it('updates status through the API and refuses cancellation after verified payment success', async () => {
    const order = await createOrder();
    payments.getPayment.mockResolvedValue(paymentFor(order));
    await authorized(request(app.getHttpServer()).patch(`/orders/${order._id}/status`))
      .send({ status: 'CONFIRMED' })
      .expect(200);
    const synced = await authorized(
      request(app.getHttpServer()).patch(`/orders/${order._id}/payment-status`),
    )
      .send({ paymentId: 'payment-1' })
      .expect(200);
    expect(synced.body.data.paymentStatus).toBe('SUCCESS');

    // A verified capture is authoritative: the order must not be cancelled.
    const cancelled = await authorized(
      request(app.getHttpServer()).post(`/orders/${order._id}/cancel`),
    ).expect(409);
    expect(cancelled.body.code).toBe('PAYMENT_ALREADY_SUCCEEDED');
  });

  it('rejects an invalid status transition', async () => {
    const order = await createOrder();
    await authorized(request(app.getHttpServer()).patch(`/orders/${order._id}/status`))
      .send({ status: 'DELIVERED' })
      .expect(409);
  });

  it('requires a valid bearer token for order routes', async () => {
    await request(app.getHttpServer()).get('/orders').expect(401);
    await request(app.getHttpServer())
      .post('/orders')
      .send({ userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] })
      .expect(401);

    await request(app.getHttpServer())
      .get('/orders')
      .set('authorization', `Bearer ${jwt.sign({ sub: 'user-1', role: 'SUPER' })}`)
      .expect(401);
  });

  it('prevents a USER from reading or changing another USER order', async () => {
    const order = await createOrder('customer-1');

    await authorized(request(app.getHttpServer()).get(`/orders/${order._id}`), 'customer-2').expect(
      403,
    );
    await authorized(
      request(app.getHttpServer()).get(`/orders/${order._id}/history`),
      'customer-2',
    ).expect(403);
    await authorized(
      request(app.getHttpServer()).patch(`/orders/${order._id}/status`),
      'customer-2',
    )
      .send({ status: 'CONFIRMED' })
      .expect(403);
    await authorized(
      request(app.getHttpServer()).patch(`/orders/${order._id}/payment-status`),
      'customer-2',
    )
      .send({ paymentId: 'payment-1' })
      .expect(403);
    await authorized(
      request(app.getHttpServer()).post(`/orders/${order._id}/cancel`),
      'customer-2',
    ).expect(403);
    await authorized(
      request(app.getHttpServer()).get('/orders/customer/customer-1'),
      'customer-2',
    ).expect(403);

    // A USER's list is always scoped to their own userId.
    const otherList = await authorized(
      request(app.getHttpServer()).get('/orders'),
      'customer-2',
    ).expect(200);
    expect(otherList.body.data.total).toBe(0);

    await authorized(request(app.getHttpServer()).get(`/orders/${order._id}`), 'customer-1').expect(
      200,
    );
  });

  it('prevents a USER from creating an order for another userId', async () => {
    await authorized(request(app.getHttpServer()).post('/orders'), 'customer-2')
      .send({ userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] })
      .expect(403);

    const list = await authorized(request(app.getHttpServer()).get('/orders'), 'customer-2').expect(
      200,
    );
    expect(list.body.data.total).toBe(0);
  });

  it('requires paymentId and rejects client-supplied paymentStatus', async () => {
    const order = await createOrder();

    await authorized(request(app.getHttpServer()).patch(`/orders/${order._id}/payment-status`))
      .send({})
      .expect(400);

    await authorized(request(app.getHttpServer()).patch(`/orders/${order._id}/payment-status`))
      .send({ paymentStatus: 'SUCCESS' })
      .expect(400);

    await authorized(request(app.getHttpServer()).patch(`/orders/${order._id}/payment-status`))
      .send({ paymentId: '' })
      .expect(400);

    expect(payments.getPayment).not.toHaveBeenCalled();
  });

  it('records SUCCESS from a verified matching payment with an audit entry', async () => {
    const order = await createOrder();
    payments.getPayment.mockResolvedValue(paymentFor(order));

    const response = await authorized(
      request(app.getHttpServer()).patch(`/orders/${order._id}/payment-status`),
    )
      .send({ paymentId: 'payment-1' })
      .expect(200);

    expect(response.body.data.paymentStatus).toBe('SUCCESS');
    expect(response.body.data.paymentAudit).toEqual([
      expect.objectContaining({
        paymentId: 'payment-1',
        status: 'SUCCESS',
        source: 'PAYMENT_SERVICE',
      }),
    ]);
    expect(payments.getPayment).toHaveBeenCalledWith(
      'payment-1',
      expect.stringMatching(/^Bearer /),
    );
  });

  it('records FAILED from a verified failed payment', async () => {
    const order = await createOrder();
    payments.getPayment.mockResolvedValue(paymentFor(order, { status: 'FAILED' }));

    const response = await authorized(
      request(app.getHttpServer()).patch(`/orders/${order._id}/payment-status`),
    )
      .send({ paymentId: 'payment-1' })
      .expect(200);

    expect(response.body.data.paymentStatus).toBe('FAILED');
    expect(response.body.data.paymentAudit[0].status).toBe('FAILED');
  });

  it('rejects payments for another order or another user', async () => {
    const order = await createOrder();

    payments.getPayment.mockResolvedValue(paymentFor(order, { orderId: 'order-other' }));
    await authorized(request(app.getHttpServer()).patch(`/orders/${order._id}/payment-status`))
      .send({ paymentId: 'payment-1' })
      .expect(409);

    payments.getPayment.mockResolvedValue(paymentFor(order, { userId: 'customer-2' }));
    await authorized(request(app.getHttpServer()).patch(`/orders/${order._id}/payment-status`))
      .send({ paymentId: 'payment-1' })
      .expect(403);

    const stored = await authorized(request(app.getHttpServer()).get(`/orders/${order._id}`));
    expect(stored.body.data.paymentStatus).toBe('PENDING');
  });

  it('rejects amount and currency mismatches', async () => {
    const order = await createOrder();

    payments.getPayment.mockResolvedValue(paymentFor(order, { amountCents: 1 }));
    await authorized(request(app.getHttpServer()).patch(`/orders/${order._id}/payment-status`))
      .send({ paymentId: 'payment-1' })
      .expect(409);

    payments.getPayment.mockResolvedValue(paymentFor(order, { currency: 'EUR' }));
    await authorized(request(app.getHttpServer()).patch(`/orders/${order._id}/payment-status`))
      .send({ paymentId: 'payment-1' })
      .expect(409);

    const stored = await authorized(request(app.getHttpServer()).get(`/orders/${order._id}`));
    expect(stored.body.data.paymentStatus).toBe('PENDING');
  });

  it('rejects an invalid payment-status transition', async () => {
    const order = await createOrder();

    payments.getPayment.mockResolvedValue(paymentFor(order));
    await authorized(request(app.getHttpServer()).patch(`/orders/${order._id}/payment-status`))
      .send({ paymentId: 'payment-1' })
      .expect(200);

    payments.getPayment.mockResolvedValue(paymentFor(order, { status: 'FAILED' }));
    await authorized(request(app.getHttpServer()).patch(`/orders/${order._id}/payment-status`))
      .send({ paymentId: 'payment-1' })
      .expect(409);
  });

  it('treats an identical verified synchronization as idempotent', async () => {
    const order = await createOrder();
    payments.getPayment.mockResolvedValue(paymentFor(order));

    await authorized(request(app.getHttpServer()).patch(`/orders/${order._id}/payment-status`))
      .send({ paymentId: 'payment-1' })
      .expect(200);
    const again = await authorized(
      request(app.getHttpServer()).patch(`/orders/${order._id}/payment-status`),
    )
      .send({ paymentId: 'payment-1' })
      .expect(200);

    expect(again.body.data.paymentStatus).toBe('SUCCESS');
    expect(again.body.data.paymentAudit).toHaveLength(1);
  });

  it('returns 503 and leaves the order untouched when the payment service is unavailable', async () => {
    const order = await createOrder();
    payments.getPayment.mockRejectedValue(new ServiceUnavailableException('Payment down'));

    await authorized(request(app.getHttpServer()).patch(`/orders/${order._id}/payment-status`))
      .send({ paymentId: 'payment-1' })
      .expect(503);

    const stored = await authorized(request(app.getHttpServer()).get(`/orders/${order._id}`));
    expect(stored.body.data.paymentStatus).toBe('PENDING');
    expect(stored.body.data.paymentAudit ?? []).toHaveLength(0);
  });

  it('handles concurrent identical synchronization safely', async () => {
    const order = await createOrder();
    payments.getPayment.mockImplementation(async () => paymentFor(order));

    const [first, second] = await Promise.all([
      authorized(request(app.getHttpServer()).patch(`/orders/${order._id}/payment-status`))
        .send({ paymentId: 'payment-1' })
        .expect(200),
      authorized(request(app.getHttpServer()).patch(`/orders/${order._id}/payment-status`))
        .send({ paymentId: 'payment-1' })
        .expect(200),
    ]);

    expect(first.body.data.paymentStatus).toBe('SUCCESS');
    expect(second.body.data.paymentStatus).toBe('SUCCESS');

    const stored = await authorized(request(app.getHttpServer()).get(`/orders/${order._id}`));
    expect(stored.body.data.paymentAudit).toHaveLength(1);
  });

  it('lets an ADMIN read and update any order', async () => {
    const order = await createOrder('customer-1');

    const read = await authorized(
      request(app.getHttpServer()).get(`/orders/${order._id}`),
      'admin-1',
      'ADMIN',
    ).expect(200);
    expect(read.body.data.orderId).toBe(order.orderId);

    await authorized(
      request(app.getHttpServer()).get('/orders/customer/customer-1'),
      'admin-1',
      'ADMIN',
    ).expect(200);

    const updated = await authorized(
      request(app.getHttpServer()).patch(`/orders/${order._id}/status`),
      'admin-1',
      'ADMIN',
    )
      .send({ status: 'CONFIRMED' })
      .expect(200);
    expect(updated.body.data.status).toBe('CONFIRMED');

    await authorized(
      request(app.getHttpServer()).patch(`/orders/${order._id}/payment-status`),
      'admin-1',
      'ADMIN',
    )
      .send({ paymentStatus: 'SUCCESS' })
      .expect(400);

    payments.getPayment.mockResolvedValue(paymentFor(order));
    const synced = await authorized(
      request(app.getHttpServer()).patch(`/orders/${order._id}/payment-status`),
      'admin-1',
      'ADMIN',
    )
      .send({ paymentId: 'payment-1' })
      .expect(200);
    expect(synced.body.data.paymentStatus).toBe('SUCCESS');

    const list = await authorized(
      request(app.getHttpServer()).get('/orders'),
      'admin-1',
      'ADMIN',
    ).expect(200);
    expect(list.body.data.total).toBe(1);
  });
});
