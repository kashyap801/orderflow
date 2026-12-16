import type { AppLogger } from '@orderflow/common';
import type {
  InventoryReservationClient,
  ReservationOutcome,
} from '../src/orders/inventory-reservation-client';
import { OrderReservationSyncService } from '../src/orders/order-reservation-sync.service';
import type { OrderModel } from '../src/orders/order.schema';

function fakeLogger() {
  const error = jest.fn();
  const warn = jest.fn();
  const logger = {
    withContext: jest.fn(() => ({ error, warn })),
  } as unknown as AppLogger;
  return { logger, error, warn };
}

function syncWithRelease(
  release: jest.Mock<Promise<ReservationOutcome>, [string, string | undefined]>,
) {
  const model = { updateOne: jest.fn() } as unknown as OrderModel;
  const client = {
    reserve: jest.fn(),
    confirm: jest.fn(),
    release,
  } as unknown as InventoryReservationClient;
  const { logger, error, warn } = fakeLogger();
  const sync = new OrderReservationSyncService(model, client, logger);
  return { sync, model, logger, error, warn };
}

describe('OrderReservationSyncService detached release', () => {
  it('logs an unavailable detached release instead of treating it as recovered', async () => {
    const release = jest.fn(
      async (_reservationId: string, _reason: string | undefined): Promise<ReservationOutcome> => ({
        state: 'UNAVAILABLE' as const,
        reason: 'inventory down',
      }),
    );
    const { sync, model, error } = syncWithRelease(release);

    await expect(sync.releaseDetached('order-1', 'reservation-1')).resolves.toBeUndefined();

    expect(release).toHaveBeenCalledWith('reservation-1', 'ORDER_PERSIST_FAILED');
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]?.[0]).toContain('reservation-1');
    expect(error.mock.calls[0]?.[0]).toContain('order-1');
    expect(error.mock.calls[0]?.[0]).toContain('inventory down');
    // There is no persisted order row, so the failure must not be recorded as
    // a recovered/settled reservation state.
    expect(model.updateOne).not.toHaveBeenCalled();
  });

  it('does not log when the detached release succeeds', async () => {
    const release = jest.fn(
      async (reservationId: string, _reason: string | undefined): Promise<ReservationOutcome> => ({
        state: 'OK' as const,
        reservation: {
          reservationId,
          orderId: 'order-1',
          userId: 'customer-1',
          items: [{ productId: 'p-1', quantity: 1 }],
          status: 'RELEASED' as const,
        },
      }),
    );
    const { sync, error, warn } = syncWithRelease(release);

    await expect(sync.releaseDetached('order-1', 'reservation-1')).resolves.toBeUndefined();

    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('treats a terminal reservation as already settled without logging', async () => {
    const release = jest.fn(
      async (_reservationId: string, _reason: string | undefined): Promise<ReservationOutcome> => ({
        state: 'REJECTED' as const,
        status: 409,
        code: 'RESERVATION_TERMINAL',
        message: 'Reservation is already terminal',
      }),
    );
    const { sync, error } = syncWithRelease(release);

    await expect(sync.releaseDetached('order-1', 'reservation-1')).resolves.toBeUndefined();

    expect(error).not.toHaveBeenCalled();
  });
});

type StoredOrder = Record<string, any>;

function fakeOrdersModel(initial: StoredOrder[]) {
  const orders = initial.map((o) => JSON.parse(JSON.stringify(o)));
  const normalize = (value: any): any => {
    if (value instanceof Date) return value.getTime();
    if (Array.isArray(value)) return value.map(normalize);
    if (value && typeof value === 'object') {
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(value)) out[k] = normalize(v);
      return out;
    }
    return value;
  };
  const getPath = (obj: any, path: string): any =>
    path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), obj);
  const setPath = (obj: any, path: string, value: any): void => {
    const parts = path.split('.');
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const key = parts[i] as string;
      if (cur[key] == null || typeof cur[key] !== 'object') cur[key] = {};
      cur = cur[key];
    }
    cur[parts[parts.length - 1] as string] = value;
  };
  const unsetPath = (obj: any, path: string): void => {
    const parts = path.split('.');
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const key = parts[i] as string;
      if (cur[key] == null || typeof cur[key] !== 'object') return;
      cur = cur[key];
    }
    delete cur[parts[parts.length - 1] as string];
  };
  const matches = (order: StoredOrder, filter: Record<string, any>): boolean => {
    for (const [key, expected] of Object.entries(filter)) {
      if (key === '$or' && Array.isArray(expected)) {
        if (!expected.some((f) => matches(order, f))) return false;
        continue;
      }
      const actual = getPath(order, key);
      if (
        expected &&
        typeof expected === 'object' &&
        !Array.isArray(expected) &&
        !(expected instanceof Date)
      ) {
        if ('$exists' in expected) {
          const exists = actual !== undefined;
          if (exists !== expected.$exists) return false;
          continue;
        }
        if ('$lte' in expected) {
          if (actual === undefined || normalize(actual) > normalize(expected.$lte)) return false;
          continue;
        }
        if ('$gt' in expected) {
          if (actual === undefined || normalize(actual) <= normalize(expected.$gt)) return false;
          continue;
        }
      }
      if (normalize(actual) !== normalize(expected)) return false;
    }
    return true;
  };
  const applyUpdate = (order: StoredOrder, update: Record<string, any>): void => {
    for (const [path, value] of Object.entries(update.$set ?? {})) setPath(order, path, value);
    for (const path of Object.keys(update.$unset ?? {})) unsetPath(order, path);
    for (const [path, inc] of Object.entries(update.$inc ?? {})) {
      const current = getPath(order, path);
      setPath(order, path, (typeof current === 'number' ? current : 0) + (inc as number));
    }
  };
  const clone = (v: any) => JSON.parse(JSON.stringify(v));
  const model = {
    orders,
    find: jest.fn((filter: Record<string, any>) => {
      const query: any = {};
      query._filter = filter;
      query.sort = jest.fn(() => query);
      query.limit = jest.fn(() => query);
      query.exec = async () => clone(orders.filter((o) => matches(o, filter)));
      return query;
    }),
    findOneAndUpdate: jest.fn((filter: Record<string, any>, update: Record<string, any>) => ({
      exec: async () => {
        const order = orders.find((o) => matches(o, filter));
        if (!order) return null;
        applyUpdate(order, update);
        return clone(order);
      },
    })),
    updateOne: jest.fn((filter: Record<string, any>, update: Record<string, any>) => ({
      exec: async () => {
        const order = orders.find((o) => matches(o, filter));
        if (!order) return { modifiedCount: 0 };
        applyUpdate(order, update);
        return { modifiedCount: 1 };
      },
    })),
  };
  return model as unknown as OrderModel & { orders: StoredOrder[] };
}

function makeOrder(overrides: Partial<StoredOrder> = {}): StoredOrder {
  return {
    _id: 'order-1',
    reservationId: 'reservation-1',
    reservationStatus: 'ACTIVE',
    reservationSync: {
      operation: 'RELEASE',
      reason: 'PAYMENT_FAILED',
      attempts: 1,
      lastAttemptAt: new Date('2026-01-01T00:00:00Z'),
      leaseUntil: new Date('2099-01-01T00:00:00Z'),
      owner: 'worker-a',
    },
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

function releaseOutcome(status: 'RELEASED' | 'CONFIRMED' = 'RELEASED'): ReservationOutcome {
  return {
    state: 'OK' as const,
    reservation: {
      reservationId: 'reservation-1',
      orderId: 'order-1',
      userId: 'customer-1',
      items: [{ productId: 'p-1', quantity: 1 }],
      status,
    },
  };
}

function confirmOutcome(status: 'CONFIRMED' | 'ACTIVE' = 'CONFIRMED'): ReservationOutcome {
  return {
    state: 'OK' as const,
    reservation: {
      reservationId: 'reservation-1',
      orderId: 'order-1',
      userId: 'customer-1',
      items: [{ productId: 'p-1', quantity: 1 }],
      status,
    },
  };
}

describe('OrderReservationSyncService lease fencing', () => {
  it('current lease owner can settle a RELEASE recovery result', async () => {
    const model = fakeOrdersModel([makeOrder()]);
    const client = {
      reserve: jest.fn(),
      confirm: jest.fn(),
      release: jest.fn().mockResolvedValue(releaseOutcome('RELEASED')),
    } as unknown as InventoryReservationClient;
    const sync = new OrderReservationSyncService(model, client, fakeLogger().logger);

    const result = await sync.recoverBatch({
      limit: 10,
      leaseMs: 60000,
      backoffMaxMs: 300000,
      owner: 'worker-a',
    });

    expect(result).toEqual({ examined: 1, claimed: 1, resolved: 1, deferred: 0 });
    expect((model as any).orders[0].reservationStatus).toBe('RELEASED');
    expect((model as any).orders[0].reservationSync).toBeUndefined();
    const settleUpdate = (model.updateOne as jest.Mock).mock.calls.find(
      (c: any[]) =>
        c[1]?.$unset?.reservationSync === '' && c[1]?.$set?.reservationStatus === 'RELEASED',
    );
    expect(settleUpdate[0]).toMatchObject({
      _id: 'order-1',
      reservationId: 'reservation-1',
      'reservationSync.operation': 'RELEASE',
      'reservationSync.owner': 'worker-a',
    });
    expect(settleUpdate[0]['reservationSync.leaseUntil'].$gt).toBeInstanceOf(Date);
  });

  it('wrong owner cannot settle or record sync (stale worker after replacement)', async () => {
    const model = fakeOrdersModel([
      makeOrder({
        reservationSync: {
          operation: 'RELEASE',
          reason: 'PAYMENT_FAILED',
          attempts: 2,
          lastAttemptAt: new Date('2026-01-01T00:00:00Z'),
          leaseUntil: new Date('2099-01-01T00:00:00Z'),
          owner: 'worker-b',
        },
      }),
    ]);
    const client = {
      reserve: jest.fn(),
      confirm: jest.fn(),
      release: jest.fn().mockImplementation(async () => {
        // Simulate lease replacement while the inventory call is in flight.
        (model as any).orders[0].reservationSync.owner = 'worker-b';
        (model as any).orders[0].reservationSync.attempts = 2;
        (model as any).orders[0].reservationSync.leaseUntil = new Date('2099-01-01T00:00:00Z');
        return { state: 'UNAVAILABLE' as const, reason: 'inventory down' };
      }),
    } as unknown as InventoryReservationClient;
    const sync = new OrderReservationSyncService(model, client, fakeLogger().logger);

    const result = await sync.recoverBatch({
      limit: 10,
      leaseMs: 60000,
      backoffMaxMs: 300000,
      owner: 'worker-a',
    });

    expect(result.deferred).toBe(1);
    // worker-a must not overwrite worker-b's lease/marker.
    expect((model as any).orders[0].reservationSync.owner).toBe('worker-b');
    expect((model as any).orders[0].reservationSync.attempts).toBe(2);
    expect((model as any).orders[0].reservationStatus).toBe('ACTIVE');
    const fencedWrites = (model.updateOne as jest.Mock).mock.calls.filter(
      (c: any[]) =>
        c[0]?.['reservationSync.owner'] === 'worker-a' &&
        (c[1]?.$set?.['reservationSync.reason'] || c[1]?.$unset?.reservationSync === ''),
    );
    for (const call of fencedWrites) {
      expect(call[0]['reservationSync.leaseUntil'].$gt).toBeInstanceOf(Date);
    }
  });

  it('stale worker cannot record synchronization success after lease replacement', async () => {
    const model = fakeOrdersModel([
      makeOrder({
        reservationSync: {
          operation: 'CONFIRM',
          reason: 'INVENTORY_UNAVAILABLE',
          attempts: 2,
          lastAttemptAt: new Date('2026-01-01T00:00:00Z'),
          leaseUntil: new Date('2099-01-01T00:00:00Z'),
          owner: 'worker-b',
        },
      }),
    ]);
    const client = {
      reserve: jest.fn(),
      confirm: jest.fn().mockImplementation(async () => {
        (model as any).orders[0].reservationSync.owner = 'worker-b';
        (model as any).orders[0].reservationSync.attempts = 2;
        (model as any).orders[0].reservationSync.leaseUntil = new Date('2099-01-01T00:00:00Z');
        return confirmOutcome('CONFIRMED');
      }),
      release: jest.fn(),
    } as unknown as InventoryReservationClient;
    const sync = new OrderReservationSyncService(model, client, fakeLogger().logger);

    const result = await sync.recoverBatch({
      limit: 10,
      leaseMs: 60000,
      backoffMaxMs: 300000,
      owner: 'worker-a',
    });

    expect(result.resolved).toBe(1);
    expect((model as any).orders[0].reservationStatus).toBe('ACTIVE');
    expect((model as any).orders[0].reservationSync.owner).toBe('worker-b');
    expect((model as any).orders[0].reservationSync.attempts).toBe(2);
  });

  it('expired lease cannot settle or record sync (stale worker local fence is still DB-fenced)', async () => {
    const model = fakeOrdersModel([makeOrder()]);
    const client = {
      reserve: jest.fn(),
      confirm: jest.fn(),
      release: jest.fn().mockImplementation(async () => {
        // Lease expired while inventory call was in flight.
        (model as any).orders[0].reservationSync.leaseUntil = new Date('2000-01-01T00:00:00Z');
        return releaseOutcome('RELEASED');
      }),
    } as unknown as InventoryReservationClient;
    const sync = new OrderReservationSyncService(model, client, fakeLogger().logger);

    await sync.recoverBatch({ limit: 10, leaseMs: 60000, backoffMaxMs: 300000, owner: 'worker-a' });

    // Stale owner must not clear the sync or settle reservation status.
    expect((model as any).orders[0].reservationSync).toBeDefined();
    expect((model as any).orders[0].reservationStatus).toBe('ACTIVE');
  });

  it('concurrent workers cannot overwrite each other (only one claims; fenced settle)', async () => {
    const model = fakeOrdersModel([makeOrder()]);
    // Simulate another worker winning the claim between find and findOneAndUpdate by making first claim return null once.
    const original = (model.findOneAndUpdate as jest.Mock).getMockImplementation();
    let claimCount = 0;
    (model.findOneAndUpdate as jest.Mock).mockImplementation(
      (filter: any, update: any, opts: any) => {
        // claim call sets leaseUntil/owner; settle/recordSync use updateOne.
        claimCount += 1;
        if (claimCount === 1) return { exec: async () => null };
        return (original as any)(filter, update, opts);
      },
    );
    const client = {
      reserve: jest.fn(),
      confirm: jest.fn(),
      release: jest.fn().mockResolvedValue(releaseOutcome('RELEASED')),
    } as unknown as InventoryReservationClient;
    const sync = new OrderReservationSyncService(model, client, fakeLogger().logger);

    const result = await sync.recoverBatch({
      limit: 10,
      leaseMs: 60000,
      backoffMaxMs: 300000,
      owner: 'worker-a',
    });
    expect(result).toEqual({ examined: 1, claimed: 0, resolved: 0, deferred: 0 });
    expect(client.release).not.toHaveBeenCalled();
    expect((model as any).orders[0].reservationStatus).toBe('ACTIVE');
  });

  it('stale worker cannot record CONFIRM synchronization failure after lease replacement', async () => {
    const model = fakeOrdersModel([
      makeOrder({
        reservationSync: {
          operation: 'CONFIRM',
          reason: 'INVENTORY_UNAVAILABLE',
          attempts: 1,
          lastAttemptAt: new Date('2026-01-01T00:00:00Z'),
          leaseUntil: new Date('2099-01-01T00:00:00Z'),
          owner: 'worker-a',
        },
      }),
    ]);
    const client = {
      reserve: jest.fn(),
      confirm: jest.fn().mockImplementation(async () => {
        // Another worker took over and is mid-flight with a newer attempt count.
        (model as any).orders[0].reservationSync.owner = 'worker-b';
        (model as any).orders[0].reservationSync.attempts = 5;
        (model as any).orders[0].reservationSync.leaseUntil = new Date('2099-01-01T00:00:00Z');
        return { state: 'UNAVAILABLE' as const, reason: 'inventory down' };
      }),
      release: jest.fn(),
    } as unknown as InventoryReservationClient;
    const sync = new OrderReservationSyncService(model, client, fakeLogger().logger);

    await sync.recoverBatch({ limit: 10, leaseMs: 60000, backoffMaxMs: 300000, owner: 'worker-a' });

    expect((model as any).orders[0].reservationSync.owner).toBe('worker-b');
    expect((model as any).orders[0].reservationSync.attempts).toBe(5);
    expect((model as any).orders[0].reservationStatus).toBe('ACTIVE');
  });

  it('idempotent recovery remains correct when reservation is already confirmed', async () => {
    const model = fakeOrdersModel([
      makeOrder({
        reservationStatus: 'CONFIRMED',
        reservationSync: {
          operation: 'CONFIRM',
          attempts: 1,
          leaseUntil: new Date('2099-01-01T00:00:00Z'),
          owner: 'worker-a',
        },
      }),
    ]);
    const client = {
      reserve: jest.fn(),
      confirm: jest.fn(),
      release: jest.fn(),
    } as unknown as InventoryReservationClient;
    const sync = new OrderReservationSyncService(model, client, fakeLogger().logger);

    const result = await sync.recoverBatch({
      limit: 10,
      leaseMs: 60000,
      backoffMaxMs: 300000,
      owner: 'worker-a',
    });

    expect(result.resolved).toBe(1);
    expect(client.confirm).not.toHaveBeenCalled();
    expect((model as any).orders[0].reservationStatus).toBe('CONFIRMED');
    expect((model as any).orders[0].reservationSync).toBeUndefined();
  });

  it('does not release a reservation when status is already CONFIRMED (Payment SUCCESS stays authoritative)', async () => {
    const model = fakeOrdersModel([
      makeOrder({
        reservationStatus: 'CONFIRMED',
        reservationSync: {
          operation: 'RELEASE',
          attempts: 1,
          leaseUntil: new Date('2099-01-01T00:00:00Z'),
          owner: 'worker-a',
          reason: 'PAYMENT_FAILED',
        },
      }),
    ]);
    const client = {
      reserve: jest.fn(),
      confirm: jest.fn(),
      release: jest.fn(),
    } as unknown as InventoryReservationClient;
    const sync = new OrderReservationSyncService(model, client, fakeLogger().logger);

    const result = await sync.recoverBatch({
      limit: 10,
      leaseMs: 60000,
      backoffMaxMs: 300000,
      owner: 'worker-a',
    });

    expect(result.resolved).toBe(1);
    expect(client.release).not.toHaveBeenCalled();
    expect((model as any).orders[0].reservationStatus).toBe('CONFIRMED');
    expect((model as any).orders[0].reservationSync).toBeUndefined();
  });
});
