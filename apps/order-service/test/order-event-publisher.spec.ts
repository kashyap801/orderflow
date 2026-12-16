import { AppLogger, type OutboxService } from '@orderflow/common';
import { ORDER_CREATED_TOPIC, type OrderCreatedEvent } from '@orderflow/contracts';
import type { ClientSession } from 'mongoose';
import { OrderEventPublisher } from '../src/events/order-event-publisher';
import type { Order } from '../src/orders/order.schema';

const order = {
  orderId: 'order-1',
  userId: 'customer-1',
  totalAmount: 4998,
  status: 'PENDING',
  items: [
    {
      productId: 'p-1',
      quantity: 2,
    },
  ],
} as Order;

describe('OrderEventPublisher', () => {
  it('appends ORDER_CREATED with the original payload and partition key', async () => {
    const append = jest.fn(async () => undefined);
    const publisher = new OrderEventPublisher(
      { append } as unknown as OutboxService,
      new AppLogger('Test'),
    );

    await publisher.appendCreated(order);

    expect(append).toHaveBeenCalledTimes(1);
    const [input, session] = append.mock.calls[0] as unknown as [
      {
        topic: string;
        aggregateId: string;
        partitionKey: string;
        envelope: OrderCreatedEvent;
      },
      ClientSession | undefined,
    ];
    expect(input.topic).toBe(ORDER_CREATED_TOPIC);
    expect(input.aggregateId).toBe('order-1');
    expect(input.partitionKey).toBe('order-1');
    expect(input.envelope.eventType).toBe('ORDER_CREATED');
    expect(input.envelope.version).toBe(1);
    expect(input.envelope.payload).toMatchObject({
      orderId: 'order-1',
      totalAmountCents: 4998,
      itemCount: 1,
      status: 'PENDING',
    });
    expect(session).toBeUndefined();
  });

  it('passes the caller transaction session through to the outbox', async () => {
    const append = jest.fn(async () => undefined);
    const publisher = new OrderEventPublisher(
      { append } as unknown as OutboxService,
      new AppLogger('Test'),
    );
    const session = {} as ClientSession;

    await publisher.appendCreated(order, session);

    expect(append).toHaveBeenCalledWith(expect.anything(), session);
  });
});
