import type { ConfigService } from '@nestjs/config';
import {
  AppLogger,
  DatabaseService,
  OutboxRelay,
  OutboxService,
  outboxModelFactory,
  type KafkaService,
  type OutboxModel,
} from '@orderflow/common';
import { ORDER_CREATED_TOPIC, type OrderCreatedEvent } from '@orderflow/contracts';
import { createReplicaSetTestDatabase, type TestDatabase } from '@orderflow/testing';
import { OrderEventPublisher } from '../src/events/order-event-publisher';
import type { InventoryClient } from '../src/orders/inventory-client';
import type { OrderActor } from '../src/orders/order-actor';
import { orderModelFactory, type OrderModel } from '../src/orders/order.schema';
import { OrdersService } from '../src/orders/orders.service';
import { OrderReservationSyncService } from '../src/orders/order-reservation-sync.service';
import type { InventoryReservationClient } from '../src/orders/inventory-reservation-client';
import type { PaymentClient } from '../src/orders/payment-client';

jest.setTimeout(180000);

const userA: OrderActor = { userId: 'customer-1', role: 'USER' };

const inventory: InventoryClient = {
  async getProduct(productId: string) {
    return {
      _id: productId,
      name: 'Outbox Product',
      sku: 'OUT-1',
      priceCents: 1000,
      active: true,
      availableQuantity: 100,
    };
  },
};

const payments = { getPayment: jest.fn() } as unknown as PaymentClient;

function fakeConfig(overrides: Record<string, unknown> = {}): ConfigService {
  return {
    get: (key: string, defaultValue?: unknown) =>
      Object.prototype.hasOwnProperty.call(overrides, key) ? overrides[key] : defaultValue,
  } as unknown as ConfigService;
}

function fakeKafka(publish: jest.Mock = jest.fn(async () => undefined)) {
  return { enabled: true, publish } as unknown as KafkaService & { publish: jest.Mock };
}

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
        orderId: 'x',
        userId: 'x',
        items: [{ productId: 'p-1', quantity: 2 }],
        status: 'CONFIRMED',
      },
    }),
    release: async (reservationId: string) => ({
      state: 'OK',
      reservation: {
        reservationId,
        orderId: 'x',
        userId: 'x',
        items: [{ productId: 'p-1', quantity: 2 }],
        status: 'RELEASED',
      },
    }),
  };
  return new OrderReservationSyncService(model, client as any);
}

describe('Transactional outbox (replica set)', () => {
  let database: TestDatabase;
  let orderModel: OrderModel;
  let outboxModel: OutboxModel;
  let databaseService: DatabaseService;
  let outboxService: OutboxService;
  let publisher: OrderEventPublisher;
  let service: OrdersService;

  beforeAll(async () => {
    database = await createReplicaSetTestDatabase('orderflow_outbox_test');
    orderModel = orderModelFactory();
    outboxModel = outboxModelFactory();
    databaseService = new DatabaseService(
      fakeConfig({ MONGODB_URI_ORDER: database.uri }),
      new AppLogger('Test'),
      'MONGODB_URI_ORDER',
    );
    outboxService = new OutboxService(outboxModel, new AppLogger('Test'));
    publisher = new OrderEventPublisher(outboxService, new AppLogger('Test'));
    service = new OrdersService(
      orderModel,
      inventory,
      payments,
      reservationStub(orderModel),
      databaseService,
      publisher,
    );
  });

  afterAll(async () => {
    if (database !== undefined) await database.close();
  });

  beforeEach(async () => {
    await database.clear();
  });

  function createOrder() {
    return service.create(
      { userId: 'customer-1', items: [{ productId: 'p-1', quantity: 2 }] },
      userA,
    );
  }

  function relay(kafka: KafkaService) {
    return new OutboxRelay(
      outboxService,
      kafka,
      fakeConfig({ OUTBOX_ENABLED: 'true' }),
      new AppLogger('Test'),
    );
  }

  it('commits the order and its outbox event atomically', async () => {
    const order = await createOrder();

    expect(await orderModel.findById(order._id).exec()).not.toBeNull();
    const events = await outboxModel.find().exec();
    expect(events).toHaveLength(1);

    const event = events[0];
    expect(event?.eventType).toBe('ORDER_CREATED');
    expect(event?.topic).toBe(ORDER_CREATED_TOPIC);
    expect(event?.aggregateId).toBe(order.orderId);
    expect(event?.partitionKey).toBe(order.orderId);
    expect(event?.status).toBe('PENDING');
    expect(event?.attempts).toBe(0);
    expect(event?.envelope).toMatchObject({
      eventType: 'ORDER_CREATED',
      version: 1,
      payload: {
        orderId: order.orderId,
        userId: 'customer-1',
        totalAmountCents: 2000,
        itemCount: 1,
      },
    });
  });

  it('rolls back the order when the outbox append fails', async () => {
    const failingPublisher = {
      appendCreated: jest.fn(async () => {
        throw new Error('outbox unavailable');
      }),
    } as unknown as OrderEventPublisher;
    const failingService = new OrdersService(
      orderModel,
      inventory,
      payments,
      reservationStub(orderModel),
      databaseService,
      failingPublisher,
    );

    await expect(
      failingService.create(
        { userId: 'customer-1', items: [{ productId: 'p-1', quantity: 1 }] },
        userA,
      ),
    ).rejects.toThrow('outbox unavailable');

    expect(await orderModel.countDocuments().exec()).toBe(0);
    expect(await outboxModel.countDocuments().exec()).toBe(0);
  });

  it('publishes the stored envelope to the original topic and partition key', async () => {
    const order = await createOrder();
    const kafka = fakeKafka();

    await relay(kafka).runOnce();

    expect(kafka.publish).toHaveBeenCalledTimes(1);
    const [topic, envelope, key] = kafka.publish.mock.calls[0] as [
      string,
      OrderCreatedEvent,
      string,
    ];
    expect(topic).toBe(ORDER_CREATED_TOPIC);
    expect(key).toBe(order.orderId);
    expect(envelope.eventType).toBe('ORDER_CREATED');
    expect(envelope.payload).toMatchObject({ orderId: order.orderId, totalAmountCents: 2000 });

    const stored = await outboxModel.findById(envelope.eventId).exec();
    expect(stored?.status).toBe('PUBLISHED');
    expect(stored?.publishedAt).toBeInstanceOf(Date);
    expect(stored?.attempts).toBe(1);
    expect(stored?.claimedBy).toBeUndefined();
  });

  it('returns the event to PENDING with backoff when Kafka fails', async () => {
    await createOrder();
    const kafka = fakeKafka(
      jest.fn(async () => {
        throw new Error('broker down');
      }),
    );
    const before = Date.now();

    await relay(kafka).runOnce();

    expect(await orderModel.countDocuments().exec()).toBe(1);
    const [event] = await outboxModel.find().exec();
    expect(event?.status).toBe('PENDING');
    expect(event?.attempts).toBe(1);
    expect(event?.lastError).toContain('broker down');
    expect(event?.lockedUntil).toBeUndefined();
    expect(event?.claimedBy).toBeUndefined();
    expect(event?.availableAt.getTime()).toBeGreaterThan(before);
  });

  it('reclaims an abandoned PUBLISHING lease', async () => {
    await createOrder();
    const [event] = await outboxModel.find().exec();
    await outboxModel
      .updateOne(
        { _id: event?._id },
        {
          $set: {
            status: 'PUBLISHING',
            claimedBy: 'dead-relay',
            lockedUntil: new Date(Date.now() - 1000),
            availableAt: new Date(Date.now() - 1000),
          },
        },
      )
      .exec();
    const kafka = fakeKafka();

    await relay(kafka).runOnce();

    expect(kafka.publish).toHaveBeenCalledTimes(1);
    const stored = await outboxModel.findById(event?._id).exec();
    expect(stored?.status).toBe('PUBLISHED');
  });

  it('retains the same eventId when a crash causes duplicate delivery', async () => {
    await createOrder();
    const [event] = await outboxModel.find().exec();
    const publishedIds: string[] = [];
    const kafka = fakeKafka(
      jest.fn(async (_topic: string, envelope: OrderCreatedEvent) => {
        publishedIds.push(envelope.eventId);
      }),
    );

    // The first relay claims and publishes, then "crashes" before finalizing.
    const claimed = await outboxService.claimNext('crashed-relay', 30000);
    expect(claimed).not.toBeNull();
    await kafka.publish(claimed?.topic, claimed?.envelope, claimed?.partitionKey);
    await outboxModel
      .updateOne({ _id: event?._id }, { $set: { lockedUntil: new Date(Date.now() - 1000) } })
      .exec();

    await relay(kafka).runOnce();

    expect(publishedIds).toEqual([event?.eventId, event?.eventId]);
    const stored = await outboxModel.findById(event?._id).exec();
    expect(stored?.status).toBe('PUBLISHED');
  });
});
