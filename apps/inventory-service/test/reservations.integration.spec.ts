import { ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AppLogger,
  DatabaseService,
  OutboxService,
  outboxModelFactory,
  type OutboxModel,
} from '@orderflow/common';
import { createReplicaSetTestDatabase, type TestDatabase } from '@orderflow/testing';
import { productModelFactory, type ProductModel } from '../src/products/product.schema';
import { ProductsService } from '../src/products/products.service';
import { ReservationEventPublisher } from '../src/reservations/reservation-event-publisher';
import {
  reservationModelFactory,
  type ReservationModel,
} from '../src/reservations/reservation.schema';
import { ReservationsService } from '../src/reservations/reservations.service';

const TTL_CONFIG = {
  RESERVATION_TTL_MINUTES: '15',
};

function fakeConfig(values: Record<string, string>): ConfigService {
  return {
    get(key: string, fallback?: unknown) {
      return values[key] ?? fallback;
    },
  } as unknown as ConfigService;
}

describe('ReservationsService (replica set transactions)', () => {
  let database: TestDatabase;
  let databaseService: DatabaseService;
  let products: ProductModel;
  let reservations: ReservationModel;
  let outbox: OutboxModel;
  let service: ReservationsService;

  beforeAll(async () => {
    database = await createReplicaSetTestDatabase('orderflow_inventory_reservations_test');
    databaseService = new DatabaseService(
      fakeConfig({ MONGODB_URI_INVENTORY: database.uri }),
      new AppLogger('Test'),
      'MONGODB_URI_INVENTORY',
    );

    products = productModelFactory();
    reservations = reservationModelFactory();
    outbox = outboxModelFactory();

    await Promise.all([products.init(), reservations.init(), outbox.init()]);

    const productsService = new ProductsService(products);
    const outboxService = new OutboxService(outbox, new AppLogger('Test'));
    service = new ReservationsService(
      reservations,
      products,
      databaseService,
      new ReservationEventPublisher(outboxService),
      productsService,
      fakeConfig(TTL_CONFIG),
      new AppLogger('Test'),
    );
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await database.clear();
  });

  async function seedProduct(availableQuantity: number, skuSuffix = Math.random().toString(36)) {
    const id = `p-${skuSuffix}`;
    await products.create({
      _id: id,
      name: `Product ${skuSuffix}`,
      sku: `SKU-${skuSuffix.toUpperCase()}`,
      priceCents: 1000,
      availableQuantity,
      reservedQuantity: 0,
      active: true,
    });
    return id;
  }

  async function stockOf(productId: string) {
    const product = await products.findById(productId).lean().exec();
    return {
      availableQuantity: product?.availableQuantity,
      reservedQuantity: product?.reservedQuantity,
    };
  }

  it('reserves every line atomically and rolls back all lines on failure', async () => {
    const plentiful = await seedProduct(5, 'plentiful');
    const scarce = await seedProduct(1, 'scarce');

    await expect(
      service.reserve({
        orderId: 'order-atomic',
        userId: 'user-1',
        items: [
          { productId: plentiful, quantity: 2 },
          { productId: scarce, quantity: 2 },
        ],
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(await stockOf(plentiful)).toEqual({ availableQuantity: 5, reservedQuantity: 0 });
    expect(await stockOf(scarce)).toEqual({ availableQuantity: 1, reservedQuantity: 0 });
    expect(await reservations.countDocuments({})).toBe(0);
    expect(await outbox.countDocuments({})).toBe(0);
  });

  it('prevents overselling under concurrent reservations', async () => {
    const productId = await seedProduct(3, 'concurrent');

    const attempts = Array.from({ length: 10 }, (_, index) =>
      service
        .reserve({
          orderId: `order-concurrent-${index}`,
          userId: 'user-1',
          items: [{ productId, quantity: 1 }],
        })
        .then(
          () => 'ok' as const,
          () => 'failed' as const,
        ),
    );

    const results = await Promise.all(attempts);
    expect(results.filter((result) => result === 'ok')).toHaveLength(3);
    expect(results.filter((result) => result === 'failed')).toHaveLength(7);

    expect(await stockOf(productId)).toEqual({ availableQuantity: 0, reservedQuantity: 3 });
    expect(await reservations.countDocuments({})).toBe(3);
  });

  it('treats a matching duplicate reserve as idempotent and rejects a conflicting payload', async () => {
    const productId = await seedProduct(5, 'idempotent');
    const input = {
      orderId: 'order-idempotent',
      userId: 'user-1',
      items: [{ productId, quantity: 2 }],
    };

    const first = await service.reserve(input);
    const second = await service.reserve(input);

    expect(second.reservationId).toBe(first.reservationId);
    expect(await stockOf(productId)).toEqual({ availableQuantity: 3, reservedQuantity: 2 });
    expect(await reservations.countDocuments({ orderId: input.orderId })).toBe(1);
    expect(await outbox.countDocuments({ eventType: 'inventory.reservation.requested' })).toBe(1);

    await expect(
      service.reserve({ ...input, items: [{ productId, quantity: 3 }] }),
    ).rejects.toMatchObject({ response: { code: 'RESERVATION_CONFLICT' } });
  });

  it('treats duplicate confirm and release as idempotent', async () => {
    const productId = await seedProduct(5, 'transitions');

    const confirmedReservation = await service.reserve({
      orderId: 'order-confirm',
      userId: 'user-1',
      items: [{ productId, quantity: 2 }],
    });
    const confirmed = await service.confirm(confirmedReservation.reservationId);
    const confirmedAgain = await service.confirm(confirmedReservation.reservationId);

    expect(confirmed.status).toBe('CONFIRMED');
    expect(confirmedAgain.status).toBe('CONFIRMED');
    expect(await stockOf(productId)).toEqual({ availableQuantity: 3, reservedQuantity: 0 });

    const releasedReservation = await service.reserve({
      orderId: 'order-release',
      userId: 'user-1',
      items: [{ productId, quantity: 1 }],
    });
    const released = await service.release(releasedReservation.reservationId, 'CUSTOMER');
    const releasedAgain = await service.release(releasedReservation.reservationId, 'CUSTOMER');

    expect(released.status).toBe('RELEASED');
    expect(releasedAgain.status).toBe('RELEASED');
    expect(await stockOf(productId)).toEqual({ availableQuantity: 3, reservedQuantity: 0 });
    expect(await outbox.countDocuments({ eventType: 'inventory.reservation.confirmed' })).toBe(1);
    expect(await outbox.countDocuments({ eventType: 'inventory.released' })).toBe(1);
  });

  it('rejects releasing a confirmed reservation', async () => {
    const productId = await seedProduct(5, 'release-confirmed');
    const reservation = await service.reserve({
      orderId: 'order-release-confirmed',
      userId: 'user-1',
      items: [{ productId, quantity: 1 }],
    });
    await service.confirm(reservation.reservationId);

    await expect(service.release(reservation.reservationId, 'CUSTOMER')).rejects.toMatchObject({
      response: { code: 'RESERVATION_CONFIRMED' },
    });
    expect(await stockOf(productId)).toEqual({ availableQuantity: 4, reservedQuantity: 0 });
  });

  it('expires a past-deadline reservation exactly once across concurrent workers', async () => {
    const productId = await seedProduct(5, 'expiry');
    const reservation = await service.reserve({
      orderId: 'order-expiry',
      userId: 'user-1',
      items: [{ productId, quantity: 2 }],
    });

    await reservations.updateOne(
      { reservationId: reservation.reservationId },
      { $set: { expiresAt: new Date(Date.now() - 1_000) } },
    );

    const [first, second] = await Promise.all([
      service.expireBatch({ limit: 10, leaseMs: 60_000, owner: 'worker-a' }),
      service.expireBatch({ limit: 10, leaseMs: 60_000, owner: 'worker-b' }),
    ]);

    expect(first.expired + second.expired).toBe(1);
    expect(await stockOf(productId)).toEqual({ availableQuantity: 5, reservedQuantity: 0 });

    const stored = await reservations.findOne({ reservationId: reservation.reservationId }).lean();
    expect(stored?.status).toBe('EXPIRED');
    expect(await outbox.countDocuments({ eventType: 'inventory.reservation.expired' })).toBe(1);
  });

  it('recovers an abandoned expiry claim after its lease expires', async () => {
    const productId = await seedProduct(5, 'recovery');
    const reservation = await service.reserve({
      orderId: 'order-recovery',
      userId: 'user-1',
      items: [{ productId, quantity: 2 }],
    });

    await reservations.updateOne(
      { reservationId: reservation.reservationId },
      {
        $set: {
          status: 'EXPIRING',
          expiryOwner: 'crashed-worker',
          expiryLeaseUntil: new Date(Date.now() - 1_000),
          expiryAttempts: 1,
        },
      },
    );

    const result = await service.expireBatch({
      limit: 10,
      leaseMs: 60_000,
      owner: 'healthy-worker',
    });

    expect(result.expired).toBe(1);
    expect(await stockOf(productId)).toEqual({ availableQuantity: 5, reservedQuantity: 0 });
    const stored = await reservations.findOne({ reservationId: reservation.reservationId }).lean();
    expect(stored?.status).toBe('EXPIRED');
    expect(stored?.expiryOwner).toBeUndefined();
  });

  it('rejects confirming an expired ACTIVE reservation without changing state or stock', async () => {
    const productId = await seedProduct(5, 'confirm-expired');
    const reservation = await service.reserve({
      orderId: 'order-confirm-expired',
      userId: 'user-1',
      items: [{ productId, quantity: 2 }],
    });

    await reservations.updateOne(
      { reservationId: reservation.reservationId },
      { $set: { expiresAt: new Date(Date.now() - 1_000) } },
    );

    await expect(service.confirm(reservation.reservationId)).rejects.toMatchObject({
      response: { code: 'RESERVATION_EXPIRED' },
    });

    const stored = await reservations.findOne({ reservationId: reservation.reservationId }).lean();
    expect(stored?.status).toBe('ACTIVE');
    expect(stored?.confirmedAt).toBeUndefined();
    expect(await stockOf(productId)).toEqual({ availableQuantity: 3, reservedQuantity: 2 });
    expect(await outbox.countDocuments({ eventType: 'inventory.reservation.confirmed' })).toBe(0);
  });

  it('refuses to reuse an expired ACTIVE reservation on a duplicate reserve', async () => {
    const productId = await seedProduct(5, 'duplicate-expired');
    const input = {
      orderId: 'order-duplicate-expired',
      userId: 'user-1',
      items: [{ productId, quantity: 2 }],
    };

    const first = await service.reserve(input);
    await reservations.updateOne(
      { reservationId: first.reservationId },
      { $set: { expiresAt: new Date(Date.now() - 1_000) } },
    );

    await expect(service.reserve(input)).rejects.toMatchObject({
      response: { code: 'RESERVATION_EXPIRED' },
    });

    const stored = await reservations.findOne({ reservationId: first.reservationId }).lean();
    expect(stored?.status).toBe('ACTIVE');
    expect(await stockOf(productId)).toEqual({ availableQuantity: 3, reservedQuantity: 2 });
    expect(await outbox.countDocuments({ eventType: 'inventory.reservation.requested' })).toBe(1);
  });

  it('allows exactly one terminal transition when confirm and release race', async () => {
    const productId = await seedProduct(5, 'confirm-release-race');
    const reservation = await service.reserve({
      orderId: 'order-confirm-release-race',
      userId: 'user-1',
      items: [{ productId, quantity: 2 }],
    });

    const outcomes = await Promise.allSettled([
      service.confirm(reservation.reservationId),
      service.release(reservation.reservationId, 'CUSTOMER'),
    ]);

    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toHaveLength(1);

    const stored = await reservations.findOne({ reservationId: reservation.reservationId }).lean();
    expect(['CONFIRMED', 'RELEASED']).toContain(stored?.status);

    const stock = await stockOf(productId);
    expect(stock.reservedQuantity).toBe(0);
    expect(stock.availableQuantity).toBe(stored?.status === 'CONFIRMED' ? 3 : 5);

    const confirmed = await outbox.countDocuments({ eventType: 'inventory.reservation.confirmed' });
    const released = await outbox.countDocuments({ eventType: 'inventory.released' });
    expect(confirmed + released).toBe(1);
  });

  it('has exactly one winner when confirm races the expiry claim', async () => {
    const productId = await seedProduct(5, 'confirm-expiry-race');
    const reservation = await service.reserve({
      orderId: 'order-confirm-expiry-race',
      userId: 'user-1',
      items: [{ productId, quantity: 2 }],
    });

    await reservations.updateOne(
      { reservationId: reservation.reservationId },
      { $set: { expiresAt: new Date(Date.now() - 1_000) } },
    );

    await Promise.allSettled([
      service.confirm(reservation.reservationId),
      service.expireBatch({ limit: 10, leaseMs: 60_000, owner: 'race-worker' }),
    ]);

    const stored = await reservations.findOne({ reservationId: reservation.reservationId }).lean();
    expect(['CONFIRMED', 'EXPIRED']).toContain(stored?.status);

    const stock = await stockOf(productId);
    expect(stock.reservedQuantity).toBe(0);
    expect(stock.availableQuantity).toBe(stored?.status === 'CONFIRMED' ? 3 : 5);

    const confirmed = await outbox.countDocuments({ eventType: 'inventory.reservation.confirmed' });
    const expired = await outbox.countDocuments({ eventType: 'inventory.reservation.expired' });
    expect(confirmed + expired).toBe(1);
  });

  it('does not duplicate stock or outbox facts when confirm is retried concurrently', async () => {
    const productId = await seedProduct(5, 'confirm-retry');
    const reservation = await service.reserve({
      orderId: 'order-confirm-retry',
      userId: 'user-1',
      items: [{ productId, quantity: 2 }],
    });

    const outcomes = await Promise.all([
      service.confirm(reservation.reservationId),
      service.confirm(reservation.reservationId),
    ]);

    expect(
      outcomes.every((reservationDocument) => reservationDocument.status === 'CONFIRMED'),
    ).toBe(true);
    expect(await stockOf(productId)).toEqual({ availableQuantity: 3, reservedQuantity: 0 });
    expect(await outbox.countDocuments({ eventType: 'inventory.reservation.confirmed' })).toBe(1);
  });
});
