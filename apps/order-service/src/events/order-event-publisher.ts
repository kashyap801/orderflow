import { Injectable } from '@nestjs/common';
import { AppLogger, CorrelationContext, createId, OutboxService } from '@orderflow/common';
import { ORDER_CREATED_TOPIC, type OrderCreatedEvent } from '@orderflow/contracts';
import type { ClientSession } from 'mongoose';
import type { Order } from '../orders/order.schema';

@Injectable()
export class OrderEventPublisher {
  private readonly logger: AppLogger;

  constructor(
    private readonly outbox: OutboxService,
    logger: AppLogger,
  ) {
    this.logger = logger.withContext('OrderEvents');
  }

  /**
   * Appends ORDER_CREATED to the outbox. Pass the order transaction session so
   * the order and its event commit or roll back together.
   */
  async appendCreated(order: Order, session?: ClientSession): Promise<void> {
    const event: OrderCreatedEvent = {
      eventId: createId(),
      eventType: 'ORDER_CREATED',
      version: 1,
      correlationId: CorrelationContext.getId() ?? createId(),
      occurredAt: new Date().toISOString(),
      producer: 'order-service',
      payload: {
        orderId: order.orderId,
        userId: order.userId,
        totalAmountCents: order.totalAmount,
        itemCount: order.items.length,
        status: order.status,
      },
    };

    await this.outbox.append(
      {
        topic: ORDER_CREATED_TOPIC,
        aggregateId: order.orderId,
        partitionKey: order.orderId,
        envelope: event,
      },
      session,
    );
    this.logger.log(`Queued ORDER_CREATED for ${order.orderId}`);
  }
}
