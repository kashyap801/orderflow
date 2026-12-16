import { ConflictException, ForbiddenException } from '@nestjs/common';
import { createTestDatabase, type TestDatabase } from '@orderflow/testing';
import type { InventoryClient, InventoryProductSnapshot } from '../src/orders/inventory-client';
import type { OrderActor } from '../src/orders/order-actor';
import type { PaymentClient, PaymentSnapshot } from '../src/orders/payment-client';
import { orderModelFactory, type OrderModel } from '../src/orders/order.schema';
import { OrdersService } from '../src/orders/orders.service';
import { OrderReservationSyncService } from '../src/orders/order-reservation-sync.service';
import type {
  InventoryReservationClient,
  ReservationOutcome,
} from '../src/orders/inventory-reservation-client';

const userA: OrderActor = { userId: 'customer-1', role: 'USER' };
const userB: OrderActor = { userId: 'customer-2', role: 'USER' };
const admin: OrderActor = { userId: 'admin-1', role: 'ADMIN' };
const AUTHORIZATION = 'Bearer test-token';

const payments = { getPayment: jest.fn() } as unknown as PaymentClient & {
  getPayment: jest.Mock;
};

function paymentFor(
  order: { orderId: string; userId: string; totalAmount: number },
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

const inventory: InventoryClient = {
  async getProduct(productId: string): Promise<InventoryProductSnapshot> {
    return {
      _id: productId,
      name: 'Persistent Product',
      sku: 'PERSIST-1',
      priceCents: 1250,
      active: true,
      availableQuantity: 100,
    };
  },
};

function reservationStub(model: any): OrderReservationSyncService {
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
        orderId: 'order-1',
        userId: 'customer-1',
        items: [{ productId: 'p-1', quantity: 1 }],
        status: 'CONFIRMED',
      },
    }),
    release: async (reservationId: string) => ({
      state: 'OK',
      reservation: {
        reservationId,
        orderId: 'order-1',
        userId: 'customer-1',
        items: [{ productId: 'p-1', quantity: 1 }],
        status: 'RELEASED',
      },
    }),
  };
  return new OrderReservationSyncService(model, client as any);
}

describe('OrdersService integration (MongoDB)', () => {
  let database: TestDatabase;
  let service: OrdersService;
  let orderModel: OrderModel;

  beforeAll(async () => {
    database = await createTestDatabase('orderflow_order_test');
    orderModel = orderModelFactory();
    service = new OrdersService(orderModel, inventory, payments, reservationStub(orderModel));
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await database.clear();
    payments.getPayment.mockReset();
  });

  async function createOrder(
    userId = 'customer-1',
    quantity = 1,
    actor: OrderActor = { userId, role: 'USER' },
  ) {
    return service.create({ userId, items: [{ productId: 'p-1', quantity }] }, actor);
  }

  it('persists orders with server-calculated totals', async () => {
    const order = await createOrder('customer-1', 3);
    const stored = await service.findById(order._id, userA);
    expect(stored.totalAmount).toBe(3750);
    expect(stored.orderId).toBe(order.orderId);
    expect(stored.history).toHaveLength(1);
  });

  it('retrieves all orders for a customer', async () => {
    await createOrder('customer-1');
    await createOrder('customer-1');
    await createOrder('customer-2');
    expect(await service.findByCustomer('customer-1', userA)).toHaveLength(2);
  });

  it('lists and filters orders with pagination', async () => {
    await createOrder('customer-1');
    await createOrder('customer-2');
    const result = await service.list({ page: 1, limit: 1, status: 'PENDING' }, admin);
    expect(result.total).toBe(2);
    expect(result.totalPages).toBe(2);
    expect(result.items).toHaveLength(1);
  });

  it('cancels an order and persists status history', async () => {
    const order = await createOrder();
    await service.cancel(order._id, userA, 'No longer needed');

    const stored = await service.findById(order._id, userA);
    expect(stored.status).toBe('CANCELLED');
    expect(stored.history.map((entry) => entry.status)).toEqual(['PENDING', 'CANCELLED']);
    expect(stored.history[1]?.note).toBe('No longer needed');
  });

  it('prevents concurrent conflicting status updates', async () => {
    const order = await createOrder();
    const results = await Promise.all([
      service.updateStatus(order._id, { status: 'CONFIRMED' }, userA).then(
        () => 'ok' as const,
        () => 'failed' as const,
      ),
      service.updateStatus(order._id, { status: 'FAILED' }, userA).then(
        () => 'ok' as const,
        () => 'failed' as const,
      ),
    ]);

    expect(results.filter((result) => result === 'ok')).toHaveLength(1);
    expect(results.filter((result) => result === 'failed')).toHaveLength(1);
  });

  it('refuses cancellation after shipment', async () => {
    const order = await createOrder();
    await service.updateStatus(order._id, { status: 'CONFIRMED' }, userA);
    await service.updateStatus(order._id, { status: 'PROCESSING' }, userA);
    await service.updateStatus(order._id, { status: 'SHIPPED' }, userA);
    await expect(service.cancel(order._id, userA)).rejects.toBeInstanceOf(ConflictException);
  });

  it('persists a verified payment status and its audit entry', async () => {
    const order = await createOrder();
    payments.getPayment.mockResolvedValue(paymentFor(order));
    const updated = await service.updatePaymentStatus(order._id, 'payment-1', userA, AUTHORIZATION);
    expect(updated.paymentStatus).toBe('SUCCESS');

    const stored = await service.findById(order._id, userA);
    expect(stored.paymentStatus).toBe('SUCCESS');
    expect(stored.paymentAudit).toEqual([
      expect.objectContaining({
        paymentId: 'payment-1',
        status: 'SUCCESS',
        source: 'PAYMENT_SERVICE',
      }),
    ]);
  });

  it('applies concurrent identical payment synchronization exactly once', async () => {
    const order = await createOrder();
    payments.getPayment.mockImplementation(async () => paymentFor(order));

    const results = await Promise.all([
      service.updatePaymentStatus(order._id, 'payment-1', userA, AUTHORIZATION),
      service.updatePaymentStatus(order._id, 'payment-1', userA, AUTHORIZATION),
    ]);

    expect(results.every((result) => result.paymentStatus === 'SUCCESS')).toBe(true);
    const stored = await service.findById(order._id, userA);
    expect(stored.paymentAudit).toHaveLength(1);
  });

  it('enforces ownership across reads, lists and writes', async () => {
    const mine = await createOrder('customer-1');
    await createOrder('customer-2');

    await expect(service.findById(mine._id, userB)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.history(mine._id, userB)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.updateStatus(mine._id, { status: 'CONFIRMED' }, userB),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.updatePaymentStatus(mine._id, 'payment-1', userB, AUTHORIZATION),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.cancel(mine._id, userB)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.findByCustomer('customer-1', userB)).rejects.toBeInstanceOf(
      ForbiddenException,
    );

    const userBList = await service.list({ page: 1, limit: 10 }, userB);
    expect(userBList.total).toBe(1);
    expect(userBList.items.every((order) => order.userId === 'customer-2')).toBe(true);

    const adminList = await service.list({ page: 1, limit: 10 }, admin);
    expect(adminList.total).toBe(2);
    await expect(service.findById(mine._id, admin)).resolves.toMatchObject({
      userId: 'customer-1',
    });
  });

  it('recovers a deferred reservation confirmation once Inventory returns', async () => {
    const order = await createOrder('customer-1');
    const confirm: jest.Mock<Promise<ReservationOutcome>, [string]> = jest.fn(
      async (_reservationId: string) => ({
        state: 'UNAVAILABLE' as const,
        reason: 'inventory down',
      }),
    );
    const release = jest.fn();
    const sync = new OrderReservationSyncService(orderModel, {
      reserve: jest.fn(),
      confirm,
      release,
    } as unknown as InventoryReservationClient);

    const deferred = await sync.confirm(order);
    expect(deferred).toEqual({ state: 'DEFERRED', reason: 'INVENTORY_UNAVAILABLE' });
    const marked = await orderModel.findById(order._id).lean().exec();
    expect(marked?.reservationSync?.operation).toBe('CONFIRM');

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

    const result = await sync.recoverBatch({
      limit: 10,
      leaseMs: 30_000,
      backoffMaxMs: 300_000,
      owner: 'recovery-worker',
    });
    expect(result).toMatchObject({ examined: 1, claimed: 1, resolved: 1, deferred: 0 });

    const settled = await orderModel.findById(order._id).lean().exec();
    expect(settled?.reservationStatus).toBe('CONFIRMED');
    expect(settled?.reservationSync).toBeUndefined();
  });

  it('recovers a deferred reservation release once Inventory returns', async () => {
    const order = await createOrder('customer-1');
    const release: jest.Mock<Promise<ReservationOutcome>, [string, string | undefined]> = jest.fn(
      async (_reservationId: string, _reason: string | undefined) => ({
        state: 'UNAVAILABLE' as const,
        reason: 'inventory down',
      }),
    );
    const sync = new OrderReservationSyncService(orderModel, {
      reserve: jest.fn(),
      confirm: jest.fn(),
      release,
    } as unknown as InventoryReservationClient);

    const deferred = await sync.release(order, 'ORDER_CANCELLED');
    expect(deferred).toEqual({ state: 'DEFERRED', reason: 'INVENTORY_UNAVAILABLE' });

    release.mockImplementation(async (reservationId: string) => ({
      state: 'OK' as const,
      reservation: {
        reservationId,
        orderId: order.orderId,
        userId: order.userId,
        items: order.items,
        status: 'RELEASED' as const,
      },
    }));

    const result = await sync.recoverBatch({
      limit: 10,
      leaseMs: 30_000,
      backoffMaxMs: 300_000,
      owner: 'recovery-worker',
    });
    expect(result).toMatchObject({ examined: 1, claimed: 1, resolved: 1, deferred: 0 });

    const settled = await orderModel.findById(order._id).lean().exec();
    expect(settled?.reservationStatus).toBe('RELEASED');
    expect(settled?.reservationSync).toBeUndefined();
  });

  it('never releases a confirmed reservation through normal cancellation', async () => {
    const order = await createOrder('customer-1');
    await orderModel
      .updateOne({ _id: order._id }, { $set: { reservationStatus: 'CONFIRMED' } })
      .exec();
    const release = jest.fn();
    const sync = new OrderReservationSyncService(orderModel, {
      reserve: jest.fn(),
      confirm: jest.fn(),
      release,
    } as unknown as InventoryReservationClient);

    const current = await orderModel.findById(order._id).exec();
    if (current === null) throw new Error('order missing');
    const outcome = await sync.release(current, 'ORDER_CANCELLED');

    expect(outcome).toEqual({ state: 'CONFIRMED' });
    expect(release).not.toHaveBeenCalled();
  });

  it('lets only one recovery worker claim each pending reservation operation', async () => {
    const first = await createOrder('customer-1');
    const second = await createOrder('customer-2');
    const firstReservationId = `reservation-${first._id}`;
    const secondReservationId = `reservation-${second._id}`;

    for (const [order, reservationId] of [
      [first, firstReservationId],
      [second, secondReservationId],
    ] as const) {
      await orderModel
        .updateOne(
          { _id: order._id },
          {
            $set: {
              reservationId,
              'reservationSync.operation': 'CONFIRM',
              'reservationSync.attempts': 1,
            },
          },
        )
        .exec();
    }

    let unblock: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const confirm: jest.Mock<Promise<ReservationOutcome>, [string]> = jest.fn(
      async (reservationId: string) => {
        await gate;
        const order = reservationId === firstReservationId ? first : second;
        return {
          state: 'OK' as const,
          reservation: {
            reservationId,
            orderId: order.orderId,
            userId: order.userId,
            items: order.items,
            status: 'CONFIRMED' as const,
          },
        };
      },
    );
    const client = {
      reserve: jest.fn(),
      confirm,
      release: jest.fn(),
    } as unknown as InventoryReservationClient;

    const workerA = new OrderReservationSyncService(orderModel, client);
    const workerB = new OrderReservationSyncService(orderModel, client);
    const options = { limit: 10, leaseMs: 30_000, backoffMaxMs: 300_000 };

    const runA = workerA.recoverBatch({ ...options, owner: 'worker-a' });
    const runB = workerB.recoverBatch({ ...options, owner: 'worker-b' });
    // Give both workers time to read candidates and race for the leases before
    // any confirmation is allowed to finish.
    await new Promise((resolve) => setTimeout(resolve, 50));
    unblock();
    const [resultA, resultB] = await Promise.all([runA, runB]);

    // Each order is claimed and confirmed exactly once across both workers.
    expect(resultA.claimed + resultB.claimed).toBe(2);
    expect(resultA.resolved + resultB.resolved).toBe(2);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(confirm.mock.calls.map(([reservationId]) => reservationId).sort()).toEqual(
      [firstReservationId, secondReservationId].sort(),
    );

    const stored = await orderModel
      .find({ _id: { $in: [first._id, second._id] } })
      .lean()
      .exec();
    expect(stored).toHaveLength(2);
    expect(stored.every((order) => order.reservationStatus === 'CONFIRMED')).toBe(true);
    expect(stored.every((order) => order.reservationSync === undefined)).toBe(true);
  });
});
