import type { ConfigService } from '@nestjs/config';
import {
  AppLogger,
  OutboxRelay,
  outboxRetryDelay,
  type KafkaService,
  type OutboxDocument,
  type OutboxService,
} from '@orderflow/common';

function fakeConfig(overrides: Record<string, unknown> = {}): ConfigService {
  return {
    get: (key: string, defaultValue?: unknown) =>
      Object.prototype.hasOwnProperty.call(overrides, key) ? overrides[key] : defaultValue,
  } as unknown as ConfigService;
}

function fakeKafka(enabled = true, publish: jest.Mock = jest.fn(async () => undefined)) {
  return { enabled, publish } as unknown as KafkaService & { publish: jest.Mock };
}

function fakeOutbox() {
  return {
    claimNext: jest.fn(),
    markPublished: jest.fn(async () => true),
    markFailed: jest.fn(async () => true),
  };
}

const event = {
  eventId: 'event-1',
  topic: 'order.created.v1',
  eventType: 'ORDER_CREATED',
  partitionKey: 'order-1',
  envelope: { eventId: 'event-1', eventType: 'ORDER_CREATED' },
  attempts: 1,
  claimedBy: 'claim-1',
} as OutboxDocument;

describe('OutboxRelay', () => {
  it('does not claim or publish when the outbox is disabled', async () => {
    const outbox = fakeOutbox();
    const kafka = fakeKafka();
    const relay = new OutboxRelay(
      outbox as unknown as OutboxService,
      kafka,
      fakeConfig({ OUTBOX_ENABLED: 'false' }),
      new AppLogger('Test'),
    );

    await relay.runOnce();

    expect(outbox.claimNext).not.toHaveBeenCalled();
    expect(kafka.publish).not.toHaveBeenCalled();
  });

  it('does not publish when Kafka is disabled', async () => {
    const outbox = fakeOutbox();
    const kafka = fakeKafka(false);
    const relay = new OutboxRelay(
      outbox as unknown as OutboxService,
      kafka,
      fakeConfig({ OUTBOX_ENABLED: 'true' }),
      new AppLogger('Test'),
    );

    await relay.runOnce();

    expect(outbox.claimNext).not.toHaveBeenCalled();
    expect(kafka.publish).not.toHaveBeenCalled();
  });

  it('marks the event published after an acknowledged send', async () => {
    const outbox = fakeOutbox();
    outbox.claimNext.mockResolvedValueOnce(event).mockResolvedValue(null);
    const kafka = fakeKafka();
    const relay = new OutboxRelay(
      outbox as unknown as OutboxService,
      kafka,
      fakeConfig({ OUTBOX_ENABLED: 'true' }),
      new AppLogger('Test'),
    );

    await relay.runOnce();

    expect(kafka.publish).toHaveBeenCalledWith(event.topic, event.envelope, event.partitionKey);
    expect(outbox.markPublished).toHaveBeenCalledWith('event-1', 'claim-1');
    expect(outbox.markFailed).not.toHaveBeenCalled();
  });

  it('backs off exponentially up to the configured maximum', () => {
    expect(outboxRetryDelay(1, 1000, 60000)).toBe(1000);
    expect(outboxRetryDelay(2, 1000, 60000)).toBe(2000);
    expect(outboxRetryDelay(3, 1000, 60000)).toBe(4000);
    expect(outboxRetryDelay(20, 1000, 60000)).toBe(60000);
  });
});
