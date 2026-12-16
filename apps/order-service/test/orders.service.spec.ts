import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { InventoryClient, InventoryProductSnapshot } from '../src/orders/inventory-client';
import type { OrderActor } from '../src/orders/order-actor';
import type { Order, OrderModel, OrderStatus } from '../src/orders/order.schema';
import { OrdersService } from '../src/orders/orders.service';
import { OrderReservationSyncService } from '../src/orders/order-reservation-sync.service';
import type {
  InventoryReservationClient,
  ReservationOutcome,
  ReservationRecord,
} from '../src/orders/inventory-reservation-client';
import type { PaymentClient, PaymentSnapshot } from '../src/orders/payment-client';

const userA: OrderActor = { userId: 'customer-1', role: 'USER' };
const userB: OrderActor = { userId: 'customer-2', role: 'USER' };
const admin: OrderActor = { userId: 'admin-1', role: 'ADMIN' };

const AUTHORIZATION = 'Bearer test-token';

function fakePaymentClient(): PaymentClient & { getPayment: jest.Mock } {
  const client = { getPayment: jest.fn() };
  return client as unknown as PaymentClient & { getPayment: jest.Mock };
}

function reservationFor(order: {
  orderId: string;
  userId: string;
  reservationId?: string;
  items: Array<{ productId: string; quantity: number }>;
}): ReservationRecord {
  return {
    reservationId: order.reservationId ?? 'reservation-1',
    orderId: order.orderId,
    userId: order.userId,
    items: order.items,
    status: 'ACTIVE',
  };
}

function fakeReservationClient(
  overrides: Partial<{
    reserve: jest.Mock<Promise<ReservationOutcome>, [unknown]>;
    confirm: jest.Mock<Promise<ReservationOutcome>, [string]>;
    release: jest.Mock<Promise<ReservationOutcome>, [string, string | undefined]>;
  }> = {},
) {
  const reserve =
    overrides.reserve ??
    jest.fn(async (input: unknown) => ({
      state: 'OK' as const,
      reservation: reservationFor(
        input as {
          orderId: string;
          userId: string;
          items: Array<{ productId: string; quantity: number }>;
        },
      ),
    }));
  const confirm =
    overrides.confirm ??
    jest.fn(async (reservationId: string) => ({
      state: 'OK' as const,
      reservation: {
        reservationId,
        orderId: 'order-1',
        userId: 'customer-1',
        items: [{ productId: 'p-1', quantity: 1 }],
        status: 'CONFIRMED' as const,
      },
    }));
  const release =
    overrides.release ??
    jest.fn(async (reservationId: string) => ({
      state: 'OK' as const,
      reservation: {
        reservationId,
        orderId: 'order-1',
        userId: 'customer-1',
        items: [{ productId: 'p-1', quantity: 1 }],
        status: 'RELEASED' as const,
      },
    }));

  return {
    reserve,
    confirm,
    release,
    client: { reserve, confirm, release } as unknown as InventoryReservationClient,
  };
}

function paymentFor(order: Order, overrides: Partial<PaymentSnapshot> = {}): PaymentSnapshot {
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

function matches(record: object, filter: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([key, value]) => {
    const actual = (record as Record<string, unknown>)[key];
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const ops = value as Record<string, unknown>;
      if (Array.isArray(ops.$nin)) return !ops.$nin.includes(actual);
      if (Array.isArray(ops.$in)) return ops.$in.includes(actual);
      if (ops.$ne !== undefined) return actual !== ops.$ne;
    }
    return actual === value;
  });
}

function fakeInventory(overrides: Partial<InventoryProductSnapshot> = {}): InventoryClient {
  return {
    async getProduct(productId: string): Promise<InventoryProductSnapshot> {
      return {
        _id: productId,
        name: 'Test Product',
        sku: 'TEST-1',
        priceCents: 2500,
        active: true,
        availableQuantity: 10,
        ...overrides,
      };
    },
  };
}

function fakeModel() {
  const state = { orders: [] as Order[], calls: 0 };
  const model = {
    create: jest.fn(async (input: Partial<Order> | Partial<Order>[]) => {
      const inputs = Array.isArray(input) ? input : [input];
      const created = inputs.map((entry) => {
        state.calls += 1;
        const order = {
          _id: `o-${state.calls}`,
          orderId: `o-${state.calls}`,
          history: [],
          paymentAudit: [],
          createdAt: new Date(),
          updatedAt: new Date(),
          ...entry,
        } as Order;
        state.orders.push(order);
        return order;
      });
      return Array.isArray(input) ? created : created[0];
    }),
    findById: jest.fn((id: string) => {
      const query = {
        lean: () => query,
        exec: async () => state.orders.find((order) => order._id === id) ?? null,
      };
      return query;
    }),
    find: jest.fn(() => {
      const query = {
        sort: () => query,
        skip: () => query,
        limit: () => query,
        exec: async () => state.orders,
      };
      return query;
    }),
    countDocuments: jest.fn(() => ({ exec: async () => state.orders.length })),
    updateOne: jest.fn((filter: Record<string, unknown>, update: Record<string, unknown>) => ({
      exec: async () => {
        const order = state.orders.find((candidate) => matches(candidate, filter));
        if (order === undefined) return { modifiedCount: 0 };
        applyUpdate(order, update);
        return { modifiedCount: 1 };
      },
    })),
    findOneAndUpdate: jest.fn(
      (filter: Record<string, unknown>, update: Record<string, unknown>) => ({
        exec: async () => {
          const order = state.orders.find((candidate) => matches(candidate, filter));
          if (order === undefined) return null;
          applyUpdate(order, update);
          return order;
        },
      }),
    ),
  };
  return { model: model as unknown as OrderModel, state };
}

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.');
  let cursor = target;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const key = parts[index] as string;
    const next = cursor[key];
    if (typeof next !== 'object' || next === null) cursor[key] = {};
    cursor = cursor[key] as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1] as string] = value;
}

function unsetPath(target: Record<string, unknown>, path: string): void {
  const parts = path.split('.');
  let cursor = target;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const next = cursor[parts[index] as string];
    if (typeof next !== 'object' || next === null) return;
    cursor = next as Record<string, unknown>;
  }
  delete cursor[parts[parts.length - 1] as string];
}

function getPath(target: Record<string, unknown>, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>(
      (value, key) =>
        typeof value === 'object' && value !== null
          ? (value as Record<string, unknown>)[key]
          : undefined,
      target,
    );
}

function applyUpdate(order: Order, update: Record<string, unknown>): void {
  const record = order as unknown as Record<string, unknown>;
  const set = update.$set as Record<string, unknown> | undefined;
  if (set !== undefined) {
    for (const [path, value] of Object.entries(set)) setPath(record, path, value);
  }
  const unset = update.$unset as Record<string, unknown> | undefined;
  if (unset !== undefined) {
    for (const path of Object.keys(unset)) unsetPath(record, path);
  }
  const inc = update.$inc as Record<string, unknown> | undefined;
  if (inc !== undefined) {
    for (const [path, delta] of Object.entries(inc)) {
      const current = getPath(record, path);
      setPath(record, path, (typeof current === 'number' ? current : 0) + (delta as number));
    }
  }
  const push = update.$push as
    | {
        history?: Order['history'][number];
        paymentAudit?: Order['paymentAudit'][number];
      }
    | undefined;
  if (push?.history !== undefined) order.history.push(push.history);
  if (push?.paymentAudit !== undefined) order.paymentAudit.push(push.paymentAudit);
}

function serviceWith(
  model: OrderModel,
  inventory = fakeInventory(),
  payments = fakePaymentClient(),
  reservationClient = fakeReservationClient().client,
) {
  const reservations = new OrderReservationSyncService(model, reservationClient);
  return { service: new OrdersService(model, inventory, payments, reservations), reservations };
}

describe('OrdersService unit rules', () => {
  it('calculates totals from server-resolved prices, ignoring client price fields', async () => {
    const { model } = fakeModel();
    const { service } = serviceWith(model);
    const order = await service.create(
      {
        userId: 'customer-1',
        items: [
          { productId: 'p-1', quantity: 2 },
          { productId: 'p-2', quantity: 1 },
        ],
      },
      userA,
    );

    expect(order.totalAmount).toBe(7500);
    expect(order.items[0]).toMatchObject({ unitPriceCents: 2500, lineTotalCents: 5000 });
    expect(order.status).toBe('PENDING');
    expect(order.paymentStatus).toBe('PENDING');
    expect(order.history).toHaveLength(1);
  });

  it('rejects insufficient stock reported by inventory', async () => {
    const { model, state } = fakeModel();
    const { service } = serviceWith(model, fakeInventory({ availableQuantity: 1 }));
    await expect(
      service.create({ userId: 'customer-1', items: [{ productId: 'p-1', quantity: 2 }] }, userA),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(state.orders).toHaveLength(0);
  });

  it('rejects inactive products', async () => {
    const { model } = fakeModel();
    const { service } = serviceWith(model, fakeInventory({ active: false }));
    await expect(
      service.create({ userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] }, userA),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('records status transitions in history', async () => {
    const { model } = fakeModel();
    const { service } = serviceWith(model);
    const order = await service.create(
      { userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] },
      userA,
    );

    await service.updateStatus(
      order._id,
      { status: 'CONFIRMED', note: 'Payment authorised' },
      userA,
    );
    await service.updateStatus(order._id, { status: 'PROCESSING' }, userA);

    const history = await service.history(order._id, userA);
    expect(history.map((entry) => entry.status)).toEqual<OrderStatus[]>([
      'PENDING',
      'CONFIRMED',
      'PROCESSING',
    ]);
    expect(history[1]?.note).toBe('Payment authorised');
  });

  it('rejects invalid status transitions', async () => {
    const { model } = fakeModel();
    const { service } = serviceWith(model);
    const order = await service.create(
      { userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] },
      userA,
    );

    await expect(
      service.updateStatus(order._id, { status: 'DELIVERED' }, userA),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('cancels a pending order and refuses to cancel a shipped order', async () => {
    const { model } = fakeModel();
    const { service } = serviceWith(model);
    const order = await service.create(
      { userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] },
      userA,
    );

    const cancelled = await service.cancel(order._id, userA, 'Customer changed mind');
    expect(cancelled.status).toBe('CANCELLED');
    expect(cancelled.history.at(-1)?.note).toBe('Customer changed mind');
    await expect(service.cancel(order._id, userA)).rejects.toBeInstanceOf(ConflictException);
  });

  it('returns not found for an unknown order', async () => {
    const { model } = fakeModel();
    const { service } = serviceWith(model);
    await expect(service.findById('missing', userA)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('prevents a USER from reading or changing another USER order', async () => {
    const { model } = fakeModel();
    const { service } = serviceWith(model);
    const order = await service.create(
      { userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] },
      userA,
    );

    await expect(service.findById(order._id, userB)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.history(order._id, userB)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.updateStatus(order._id, { status: 'CONFIRMED' }, userB),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.updatePaymentStatus(order._id, 'payment-1', userB, AUTHORIZATION),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.cancel(order._id, userB)).rejects.toBeInstanceOf(ForbiddenException);
    expect(order.status).toBe('PENDING');
    expect(order.paymentStatus).toBe('PENDING');
  });

  it('prevents a USER from creating or listing orders for another user', async () => {
    const { model, state } = fakeModel();
    const { service } = serviceWith(model);

    await expect(
      service.create({ userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] }, userB),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(state.orders).toHaveLength(0);

    await service.create(
      { userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] },
      userA,
    );
    await expect(service.findByCustomer('customer-1', userB)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('scopes USER order lists to their own userId and lets ADMIN filter', async () => {
    const { model } = fakeModel();
    const { service } = serviceWith(model);

    await service.list({ page: 1, limit: 20 }, userA);
    const userFilter = (model.find as jest.Mock).mock.calls[0]?.[0];
    expect(userFilter).toEqual({ userId: 'customer-1' });

    await service.list({ page: 1, limit: 20, userId: 'customer-2' }, admin);
    const adminFilter = (model.find as jest.Mock).mock.calls[1]?.[0];
    expect(adminFilter).toEqual({ userId: 'customer-2' });
  });

  it('lets an ADMIN read and update any order', async () => {
    const { model } = fakeModel();
    const { service } = serviceWith(model);
    const order = await service.create(
      { userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] },
      userA,
    );

    await expect(service.findById(order._id, admin)).resolves.toMatchObject({
      userId: 'customer-1',
    });
    await service.updateStatus(order._id, { status: 'CONFIRMED' }, admin);
    const history = await service.history(order._id, admin);
    expect(history.map((entry) => entry.status)).toEqual<OrderStatus[]>(['PENDING', 'CONFIRMED']);
  });

  it('derives SUCCESS from a verified payment and records an audit entry', async () => {
    const { model } = fakeModel();
    const payments = fakePaymentClient();
    const { service } = serviceWith(model, fakeInventory(), payments);
    const order = await service.create(
      { userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] },
      userA,
    );
    payments.getPayment.mockResolvedValue(paymentFor(order));

    const updated = await service.updatePaymentStatus(order._id, 'payment-1', userA, AUTHORIZATION);

    expect(updated.paymentStatus).toBe('SUCCESS');
    expect(updated.paymentAudit).toEqual([
      expect.objectContaining({
        paymentId: 'payment-1',
        status: 'SUCCESS',
        source: 'PAYMENT_SERVICE',
      }),
    ]);
    expect(payments.getPayment).toHaveBeenCalledWith('payment-1', AUTHORIZATION);
  });

  it('derives FAILED from a verified failed payment', async () => {
    const { model } = fakeModel();
    const payments = fakePaymentClient();
    const { service } = serviceWith(model, fakeInventory(), payments);
    const order = await service.create(
      { userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] },
      userA,
    );
    payments.getPayment.mockResolvedValue(paymentFor(order, { status: 'FAILED' }));

    const updated = await service.updatePaymentStatus(order._id, 'payment-1', userA, AUTHORIZATION);

    expect(updated.paymentStatus).toBe('FAILED');
    expect(updated.paymentAudit[0]?.status).toBe('FAILED');
  });

  it('rejects a payment from another order, another user, or with a mismatched amount/currency', async () => {
    const { model } = fakeModel();
    const payments = fakePaymentClient();
    const { service } = serviceWith(model, fakeInventory(), payments);
    const order = await service.create(
      { userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] },
      userA,
    );

    payments.getPayment.mockResolvedValueOnce(paymentFor(order, { orderId: 'other-order' }));
    await expect(
      service.updatePaymentStatus(order._id, 'payment-1', userA, AUTHORIZATION),
    ).rejects.toBeInstanceOf(ConflictException);

    payments.getPayment.mockResolvedValueOnce(paymentFor(order, { userId: 'customer-2' }));
    await expect(
      service.updatePaymentStatus(order._id, 'payment-1', userA, AUTHORIZATION),
    ).rejects.toBeInstanceOf(ForbiddenException);

    payments.getPayment.mockResolvedValueOnce(paymentFor(order, { amountCents: 1 }));
    await expect(
      service.updatePaymentStatus(order._id, 'payment-1', userA, AUTHORIZATION),
    ).rejects.toBeInstanceOf(ConflictException);

    payments.getPayment.mockResolvedValueOnce(paymentFor(order, { currency: 'EUR' }));
    await expect(
      service.updatePaymentStatus(order._id, 'payment-1', userA, AUTHORIZATION),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(order.paymentStatus).toBe('PENDING');
  });

  it('rejects invalid status regressions and treats identical state as idempotent', async () => {
    const { model } = fakeModel();
    const payments = fakePaymentClient();
    const { service } = serviceWith(model, fakeInventory(), payments);
    const order = await service.create(
      { userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] },
      userA,
    );

    payments.getPayment.mockResolvedValue(paymentFor(order));
    await service.updatePaymentStatus(order._id, 'payment-1', userA, AUTHORIZATION);
    const again = await service.updatePaymentStatus(order._id, 'payment-1', userA, AUTHORIZATION);
    expect(again.paymentStatus).toBe('SUCCESS');
    expect(again.paymentAudit).toHaveLength(1);

    payments.getPayment.mockResolvedValue(paymentFor(order, { status: 'FAILED' }));
    await expect(
      service.updatePaymentStatus(order._id, 'payment-1', userA, AUTHORIZATION),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('requires a new payment record to replace FAILED with SUCCESS', async () => {
    const { model } = fakeModel();
    const payments = fakePaymentClient();
    const { service } = serviceWith(model, fakeInventory(), payments);
    const order = await service.create(
      { userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] },
      userA,
    );

    payments.getPayment.mockResolvedValue(paymentFor(order, { status: 'FAILED' }));
    await service.updatePaymentStatus(order._id, 'payment-1', userA, AUTHORIZATION);

    payments.getPayment.mockResolvedValue(paymentFor(order));
    await expect(
      service.updatePaymentStatus(order._id, 'payment-1', userA, AUTHORIZATION),
    ).rejects.toBeInstanceOf(ConflictException);

    payments.getPayment.mockResolvedValue(paymentFor(order, { paymentId: 'payment-2' }));
    const retried = await service.updatePaymentStatus(order._id, 'payment-2', userA, AUTHORIZATION);
    expect(retried.paymentStatus).toBe('SUCCESS');
    expect(retried.paymentAudit.map((entry) => entry.paymentId)).toEqual([
      'payment-1',
      'payment-2',
    ]);
  });

  it('does not mutate the order when the payment service is unavailable', async () => {
    const { model } = fakeModel();
    const payments = fakePaymentClient();
    const { service } = serviceWith(model, fakeInventory(), payments);
    const order = await service.create(
      { userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] },
      userA,
    );
    payments.getPayment.mockRejectedValue(new ServiceUnavailableException('Payment down'));

    await expect(
      service.updatePaymentStatus(order._id, 'payment-1', userA, AUTHORIZATION),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(order.paymentStatus).toBe('PENDING');
    expect(order.paymentAudit).toHaveLength(0);
  });

  it('handles concurrent identical synchronization safely', async () => {
    const { model } = fakeModel();
    const payments = fakePaymentClient();
    const { service } = serviceWith(model, fakeInventory(), payments);
    const order = await service.create(
      { userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] },
      userA,
    );
    payments.getPayment.mockImplementation(async () => paymentFor(order));

    const results = await Promise.all([
      service.updatePaymentStatus(order._id, 'payment-1', userA, AUTHORIZATION),
      service.updatePaymentStatus(order._id, 'payment-1', userA, AUTHORIZATION),
    ]);

    expect(results.map((result) => result.paymentStatus)).toEqual(['SUCCESS', 'SUCCESS']);
    expect(order.paymentAudit).toHaveLength(1);
  });
});

describe('OrdersService reservation integration (unit)', () => {
  it('reserves every order item once before persisting the order', async () => {
    const { model, state } = fakeModel();
    const reservation = fakeReservationClient();
    const { service } = serviceWith(
      model,
      fakeInventory(),
      fakePaymentClient(),
      reservation.client,
    );

    const order = await service.create(
      {
        userId: 'customer-1',
        items: [
          { productId: 'p-2', quantity: 1 },
          { productId: 'p-1', quantity: 2 },
        ],
      },
      userA,
    );

    expect(reservation.reserve).toHaveBeenCalledTimes(1);
    expect(reservation.reserve).toHaveBeenCalledWith({
      orderId: order.orderId,
      userId: 'customer-1',
      items: [
        { productId: 'p-1', quantity: 2 },
        { productId: 'p-2', quantity: 1 },
      ],
    });
    expect(state.orders).toHaveLength(1);
    expect(order).toMatchObject({
      reservationId: 'reservation-1',
      reservationStatus: 'ACTIVE',
    });
  });

  it('blocks order creation when the reservation is rejected for insufficient stock', async () => {
    const { model, state } = fakeModel();
    const reservation = fakeReservationClient({
      reserve: jest.fn(async (_input: unknown) => ({
        state: 'REJECTED' as const,
        status: 409,
        code: 'INSUFFICIENT_STOCK',
        message: 'Insufficient available stock for: p-1',
      })),
    });
    const { service } = serviceWith(
      model,
      fakeInventory(),
      fakePaymentClient(),
      reservation.client,
    );

    await expect(
      service.create({ userId: 'customer-1', items: [{ productId: 'p-1', quantity: 2 }] }, userA),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(state.orders).toHaveLength(0);
    expect(model.create).not.toHaveBeenCalled();
  });

  it('does not persist an order when the inventory reservation service is unavailable', async () => {
    const { model, state } = fakeModel();
    const reservation = fakeReservationClient({
      reserve: jest.fn(async (_input: unknown) => ({
        state: 'UNAVAILABLE' as const,
        reason: 'timeout',
      })),
    });
    const { service } = serviceWith(
      model,
      fakeInventory(),
      fakePaymentClient(),
      reservation.client,
    );

    await expect(
      service.create({ userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] }, userA),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(state.orders).toHaveLength(0);
    expect(model.create).not.toHaveBeenCalled();
  });

  it('releases the reservation when the order cannot be persisted', async () => {
    const { model } = fakeModel();
    (model.create as jest.Mock).mockRejectedValueOnce(new Error('database down'));
    const reservation = fakeReservationClient();
    const { service } = serviceWith(
      model,
      fakeInventory(),
      fakePaymentClient(),
      reservation.client,
    );

    await expect(
      service.create({ userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] }, userA),
    ).rejects.toThrow('database down');
    expect(reservation.release).toHaveBeenCalledWith('reservation-1', 'ORDER_PERSIST_FAILED');
  });

  it('confirms the reservation after a verified payment success', async () => {
    const { model } = fakeModel();
    const payments = fakePaymentClient();
    const reservation = fakeReservationClient();
    const { service } = serviceWith(model, fakeInventory(), payments, reservation.client);
    const order = await service.create(
      { userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] },
      userA,
    );
    payments.getPayment.mockResolvedValue(paymentFor(order));

    const updated = await service.updatePaymentStatus(order._id, 'payment-1', userA, AUTHORIZATION);

    expect(reservation.confirm).toHaveBeenCalledWith('reservation-1');
    expect(updated.paymentStatus).toBe('SUCCESS');
    expect(updated.reservationStatus).toBe('CONFIRMED');
  });

  it('preserves the successful payment and leaves a durable retry marker when confirmation is unavailable', async () => {
    const { model } = fakeModel();
    const payments = fakePaymentClient();
    const reservation = fakeReservationClient({
      confirm: jest.fn(async (_reservationId: string) => ({
        state: 'UNAVAILABLE' as const,
        reason: 'inventory down',
      })),
    });
    const { service } = serviceWith(model, fakeInventory(), payments, reservation.client);
    const order = await service.create(
      { userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] },
      userA,
    );
    payments.getPayment.mockResolvedValue(paymentFor(order));

    const updated = await service.updatePaymentStatus(order._id, 'payment-1', userA, AUTHORIZATION);

    expect(updated.paymentStatus).toBe('SUCCESS');
    expect(updated.reservationStatus).toBe('ACTIVE');
    expect(updated.reservationSync).toMatchObject({ operation: 'CONFIRM' });
  });

  it('does not let a paid order become fulfilment-ready until the reservation is confirmed', async () => {
    const { model } = fakeModel();
    const payments = fakePaymentClient();
    const reservation = fakeReservationClient({
      confirm: jest.fn(async (_reservationId: string) => ({
        state: 'UNAVAILABLE' as const,
        reason: 'inventory down',
      })),
    });
    const { service } = serviceWith(model, fakeInventory(), payments, reservation.client);
    const order = await service.create(
      { userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] },
      userA,
    );
    payments.getPayment.mockResolvedValue(paymentFor(order));
    await service.updatePaymentStatus(order._id, 'payment-1', userA, AUTHORIZATION);

    await expect(
      service.updateStatus(order._id, { status: 'CONFIRMED' }, userA),
    ).rejects.toBeInstanceOf(ConflictException);

    reservation.confirm.mockImplementation(async (reservationId: string) => ({
      state: 'OK' as const,
      reservation: {
        reservationId,
        orderId: order.orderId,
        userId: order.userId,
        items: order.items,
        status: 'CONFIRMED' as const,
      },
    }));
    const confirmed = await service.updateStatus(order._id, { status: 'CONFIRMED' }, userA);
    expect(confirmed.status).toBe('CONFIRMED');
  });

  it('keeps a deferred-confirmation order out of PROCESSING and SHIPPED after payment settles', async () => {
    const { model, state } = fakeModel();
    const payments = fakePaymentClient();
    const reservation = fakeReservationClient({
      confirm: jest.fn(async (_reservationId: string) => ({
        state: 'UNAVAILABLE' as const,
        reason: 'inventory down',
      })),
    });
    const { service } = serviceWith(model, fakeInventory(), payments, reservation.client);
    const order = await service.create(
      { userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] },
      userA,
    );

    // Audit scenario: an unpaid order is manually confirmed before payment.
    const confirmed = await service.updateStatus(order._id, { status: 'CONFIRMED' }, userA);
    expect(confirmed.status).toBe('CONFIRMED');

    // The verified payment succeeds while Inventory confirmation is deferred.
    payments.getPayment.mockResolvedValue(paymentFor(order));
    const paid = await service.updatePaymentStatus(order._id, 'payment-1', userA, AUTHORIZATION);
    expect(paid.paymentStatus).toBe('SUCCESS');
    expect(paid.reservationStatus).toBe('ACTIVE');
    expect(paid.reservationSync).toMatchObject({ operation: 'CONFIRM' });

    await expect(
      service.updateStatus(order._id, { status: 'PROCESSING' }, userA),
    ).rejects.toMatchObject({ response: { code: 'RESERVATION_NOT_CONFIRMED' } });
    expect(state.orders[0]?.status).toBe('CONFIRMED');

    // Also cover SHIPPED from a stuck PROCESSING order: the gate must hold.
    state.orders[0]!.status = 'PROCESSING';
    await expect(
      service.updateStatus(order._id, { status: 'SHIPPED' }, userA),
    ).rejects.toMatchObject({ response: { code: 'RESERVATION_NOT_CONFIRMED' } });
    expect(state.orders[0]?.status).toBe('PROCESSING');

    // Once Inventory confirms, the order may progress normally.
    reservation.confirm.mockImplementation(async (reservationId: string) => ({
      state: 'OK' as const,
      reservation: {
        reservationId,
        orderId: order.orderId,
        userId: order.userId,
        items: order.items,
        status: 'CONFIRMED' as const,
      },
    }));
    const shipped = await service.updateStatus(order._id, { status: 'SHIPPED' }, userA);
    expect(shipped.status).toBe('SHIPPED');
    expect(shipped.reservationStatus).toBe('CONFIRMED');
  });

  it('releases the reservation when a verified payment fails', async () => {
    const { model } = fakeModel();
    const payments = fakePaymentClient();
    const reservation = fakeReservationClient();
    const { service } = serviceWith(model, fakeInventory(), payments, reservation.client);
    const order = await service.create(
      { userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] },
      userA,
    );
    payments.getPayment.mockResolvedValue(paymentFor(order, { status: 'FAILED' }));

    const updated = await service.updatePaymentStatus(order._id, 'payment-1', userA, AUTHORIZATION);

    expect(reservation.release).toHaveBeenCalledWith('reservation-1', 'PAYMENT_FAILED');
    expect(updated.paymentStatus).toBe('FAILED');
    expect(updated.reservationStatus).toBe('RELEASED');
  });

  it('releases the reservation on cancellation and never double-releases on retries', async () => {
    const { model } = fakeModel();
    const payments = fakePaymentClient();
    const reservation = fakeReservationClient();
    const { service } = serviceWith(model, fakeInventory(), payments, reservation.client);
    const order = await service.create(
      { userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] },
      userA,
    );

    const cancelled = await service.cancel(order._id, userA);
    expect(reservation.release).toHaveBeenCalledWith('reservation-1', 'ORDER_CANCELLED');
    expect(cancelled.status).toBe('CANCELLED');
    expect(cancelled.reservationStatus).toBe('RELEASED');

    // A repeat cancellation is rejected before any further release call.
    await expect(service.cancel(order._id, userA)).rejects.toBeInstanceOf(ConflictException);
    expect(reservation.release).toHaveBeenCalledTimes(1);
  });
});
