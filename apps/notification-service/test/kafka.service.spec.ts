import { ConfigService } from '@nestjs/config';
import { AppLogger, KafkaService, kafkaRetryDelayMs } from '@orderflow/common';

jest.mock('kafkajs', () => {
  class FakeKafka {
    producer() {
      return {
        connect: jest.fn(async () => undefined),
        disconnect: jest.fn(async () => undefined),
        send: jest.fn(async () => undefined),
      };
    }
    consumer() {
      return {
        connect: jest.fn(async () => undefined),
        disconnect: jest.fn(async () => undefined),
        subscribe: jest.fn(async () => undefined),
        run: jest.fn(async () => undefined),
      };
    }
  }
  return { Kafka: FakeKafka };
});

function config(values: Record<string, unknown> = {}): ConfigService {
  return {
    get: (key: string, def?: unknown) =>
      Object.prototype.hasOwnProperty.call(values, key) ? values[key] : def,
    getOrThrow: (key: string) => {
      if (!Object.prototype.hasOwnProperty.call(values, key)) throw new Error(`missing ${key}`);
      return values[key];
    },
  } as unknown as ConfigService;
}

type EachMessage = (payload: {
  topic: string;
  partition: number;
  message: { key: Buffer | null; value: Buffer | null };
}) => Promise<void>;

describe('KafkaService consume reliability', () => {
  beforeEach(() => {
    jest.useRealTimers();
  });

  function makeService(values: Record<string, unknown> = {}) {
    const svc = new KafkaService(
      config({
        KAFKA_ENABLED: 'true',
        KAFKA_BROKERS: 'localhost:9092',
        KAFKA_RETRY_MAX_ATTEMPTS: 3,
        KAFKA_RETRY_BASE_DELAY_MS: 10,
        ...values,
      }),
      new AppLogger('Test'),
    );
    const producer = {
      connect: jest.fn(async () => undefined),
      disconnect: jest.fn(async () => undefined),
      send: jest.fn(async () => undefined),
    };
    const consumer = {
      connect: jest.fn(async () => undefined),
      disconnect: jest.fn(async () => undefined),
      subscribe: jest.fn(async () => undefined),
      run: jest.fn(async (_cfg: any) => undefined),
    };
    (svc as any).getProducer = () => producer;
    (svc as any).getConsumer = () => consumer;
    (svc as any).producer = producer;
    return { svc, producer, consumer };
  }

  async function runWithHandler(
    svc: KafkaService,
    consumer: any,
    handler: jest.Mock,
    options: any = {},
  ) {
    let eachMessage: EachMessage | undefined;
    consumer.run.mockImplementation(async (cfg: any) => {
      eachMessage = cfg.eachMessage;
    });
    await svc.consume('order.created.v1', 'g1', handler, options);
    if (!eachMessage) throw new Error('eachMessage not captured');
    return eachMessage;
  }

  it('processes a valid message successfully (acks by returning)', async () => {
    const { svc, consumer, producer } = makeService();
    const handler = jest.fn(async () => undefined);
    const eachMessage = await runWithHandler(svc, consumer, handler, {
      baseDelayMs: 1,
      sleep: async () => undefined,
    });
    await eachMessage({
      topic: 'order.created.v1',
      partition: 0,
      message: { key: Buffer.from('k1'), value: Buffer.from(JSON.stringify({ eventId: 'e1' })) },
    });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(producer.send).not.toHaveBeenCalled(); // no DLQ
  });

  it('retries transient failure then succeeds (bounded)', async () => {
    const { svc, consumer, producer } = makeService();
    const handler = jest.fn(async () => {
      if (handler.mock.calls.length === 1) throw new Error('transient');
    });
    const sleeps: number[] = [];
    const eachMessage = await runWithHandler(svc, consumer, handler, {
      maxAttempts: 3,
      baseDelayMs: 10,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
    });
    await eachMessage({
      topic: 'order.created.v1',
      partition: 0,
      message: { key: null, value: Buffer.from(JSON.stringify({ eventId: 'e2' })) },
    });
    expect(handler).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([10]);
    expect(producer.send).not.toHaveBeenCalled();
  });

  it('routes to DLQ after exhausted retries and acknowledges original (returns)', async () => {
    const { svc, consumer, producer } = makeService();
    const handler = jest.fn(async () => {
      throw new Error('boom');
    });
    const sleeps: number[] = [];
    const eachMessage = await runWithHandler(svc, consumer, handler, {
      maxAttempts: 3,
      baseDelayMs: 5,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
    });
    await eachMessage({
      topic: 'order.created.v1',
      partition: 0,
      message: { key: Buffer.from('k3'), value: Buffer.from(JSON.stringify({ eventId: 'e3' })) },
    });
    expect(handler).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([5, 10]); // exponential
    expect(producer.send).toHaveBeenCalledTimes(1);
    const dlq = (producer.send.mock.calls[0] as any[])[0] as any;
    expect(dlq.topic).toBe('order.created.v1.dlq');
    const payload = JSON.parse(dlq.messages[0].value);
    expect(payload.originalTopic).toBe('order.created.v1');
    expect(payload.dlqReason).toBe('boom');
    expect(payload.attempts).toBe(3);
    expect(payload.key).toBe('k3');
    expect(payload.originalEvent.eventId).toBe('e3');
  });

  it('does not acknowledge original when DLQ publish fails (throws)', async () => {
    const { svc, consumer, producer } = makeService();
    const handler = jest.fn(async () => {
      throw new Error('boom');
    });
    producer.send.mockRejectedValue(new Error('dlq down'));
    const eachMessage = await runWithHandler(svc, consumer, handler, {
      maxAttempts: 2,
      baseDelayMs: 1,
      sleep: async () => undefined,
    });
    await expect(
      eachMessage({
        topic: 'order.created.v1',
        partition: 0,
        message: { key: null, value: Buffer.from(JSON.stringify({ eventId: 'e4' })) },
      }),
    ).rejects.toThrow('dlq down');
    expect(handler).toHaveBeenCalledTimes(2);
    expect(producer.send).toHaveBeenCalledTimes(1);
  });

  it('handles duplicate delivery (handler called again) without DLQ', async () => {
    const { svc, consumer, producer } = makeService();
    const handler = jest.fn(async () => undefined);
    const eachMessage = await runWithHandler(svc, consumer, handler, {
      maxAttempts: 2,
      baseDelayMs: 1,
      sleep: async () => undefined,
    });
    const msg = {
      topic: 'order.created.v1',
      partition: 0,
      message: { key: null, value: Buffer.from(JSON.stringify({ eventId: 'e5' })) },
    };
    await eachMessage(msg);
    await eachMessage(msg);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(producer.send).not.toHaveBeenCalled();
  });

  it('stops retry sleep on shutdown signal', async () => {
    const { svc, consumer } = makeService();
    const handler = jest.fn(async () => {
      throw new Error('fail');
    });
    // use real sleep with abort
    const eachMessage = await runWithHandler(svc, consumer, handler, {
      maxAttempts: 3,
      baseDelayMs: 10000,
    });
    const p = eachMessage({
      topic: 'order.created.v1',
      partition: 0,
      message: { key: null, value: Buffer.from(JSON.stringify({ eventId: 'e6' })) },
    });
    await (svc as any).onApplicationShutdown();
    await expect(p).rejects.toThrow(/shutdown/i);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('computes exponential backoff delay', () => {
    expect(kafkaRetryDelayMs(1, 1000)).toBe(1000);
    expect(kafkaRetryDelayMs(2, 1000)).toBe(2000);
    expect(kafkaRetryDelayMs(3, 1000)).toBe(4000);
  });
});
