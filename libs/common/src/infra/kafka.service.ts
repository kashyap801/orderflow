import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Kafka, type Consumer, type Producer } from 'kafkajs';
import { AppLogger } from '../logging/app-logger';

export interface KafkaConsumeOptions {
  /** Max handler attempts including the initial attempt. Defaults to KAFKA_RETRY_MAX_ATTEMPTS. */
  maxAttempts?: number;
  /** Base delay in ms for exponential backoff between attempts. Defaults to KAFKA_RETRY_BASE_DELAY_MS. */
  baseDelayMs?: number;
  /** DLQ topic. Defaults to `${topic}.dlq`. */
  dlqTopic?: string;
  /** Test seam: sleep implementation. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface KafkaDlqEnvelope {
  originalTopic: string;
  dlqReason: string;
  failedAt: string;
  attempts: number;
  consumerGroupId: string;
  key?: string;
  originalValue: string;
  originalEvent?: unknown;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_DELAY_MS = 1000;
const MAX_BACKOFF_EXPONENT = 30;

export function kafkaRetryDelayMs(attempt: number, baseMs: number): number {
  const exponent = Math.min(MAX_BACKOFF_EXPONENT, Math.max(0, attempt - 1));
  return baseMs * 2 ** exponent;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(new Error('Kafka consumer shutdown requested'));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new Error('Kafka consumer shutdown requested'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

@Injectable()
export class KafkaService implements OnApplicationShutdown {
  private readonly logger: AppLogger;
  private readonly config: ConfigService;
  private readonly consumers = new Map<string, Consumer>();
  private readonly shutdownController = new AbortController();
  private client?: Kafka;
  private producer?: Producer;
  private connected = false;
  private shuttingDown = false;

  constructor(config: ConfigService, logger: AppLogger) {
    this.config = config;
    this.logger = logger.withContext('Kafka');
  }

  get enabled(): boolean {
    return this.config.get<string>('KAFKA_ENABLED', 'false') === 'true';
  }

  async onApplicationBootstrap(): Promise<void> {
    if (!this.enabled) {
      this.logger.log('Disabled; skipping connection');
      return;
    }

    try {
      await this.getProducer().connect();
      this.connected = true;
      this.logger.log('Producer connected');
    } catch (error) {
      this.logger.error('Producer connection failed; readiness will report unavailable', error);
    }
  }

  private getClient(): Kafka {
    if (this.client === undefined) {
      const brokers = this.config
        .getOrThrow<string>('KAFKA_BROKERS')
        .split(',')
        .map((broker) => broker.trim())
        .filter((broker) => broker.length > 0);

      this.client = new Kafka({
        clientId: this.config.get<string>('KAFKA_CLIENT_ID', 'orderflow'),
        brokers,
      });
    }
    return this.client;
  }

  getProducer(): Producer {
    if (!this.enabled) throw new Error('Kafka is disabled; set KAFKA_ENABLED=true first');
    if (this.producer === undefined) this.producer = this.getClient().producer();
    return this.producer;
  }

  getConsumer(groupId: string): Consumer {
    if (!this.enabled) throw new Error('Kafka is disabled; set KAFKA_ENABLED=true first');
    let consumer = this.consumers.get(groupId);
    if (consumer === undefined) {
      consumer = this.getClient().consumer({
        groupId,
        sessionTimeout: 10000,
        allowAutoTopicCreation: true,
      });
      this.consumers.set(groupId, consumer);
    }
    return consumer;
  }

  async publish(topic: string, value: unknown, key?: string): Promise<void> {
    if (!this.enabled) return;
    await this.getProducer().send({
      topic,
      messages: [{ ...(key === undefined ? {} : { key }), value: JSON.stringify(value) }],
    });
  }

  async consume<T>(
    topic: string,
    groupId: string,
    handler: (event: T) => Promise<void>,
    options: KafkaConsumeOptions = {},
  ): Promise<void> {
    if (!this.enabled) return;
    const consumer = this.getConsumer(groupId);

    // A fresh broker may not have created the topic yet on the first metadata request.
    let subscribed = false;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        await consumer.subscribe({ topic, fromBeginning: false });
        subscribed = true;
        break;
      } catch (error) {
        this.logger.warn(`Topic ${topic} not ready (attempt ${attempt}/5)`, error);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    if (!subscribed) {
      this.logger.warn(`Could not subscribe to ${topic}; notifications disabled`);
      return;
    }

    const maxAttempts = this.resolveMaxAttempts(options.maxAttempts);
    const baseDelayMs = this.resolveBaseDelayMs(options.baseDelayMs);
    const dlqTopic = options.dlqTopic ?? `${topic}.dlq`;
    const sleep =
      options.sleep ?? ((ms: number) => sleepWithSignal(ms, this.shutdownController.signal));

    await consumer.run({
      // Explicit: preserve per-partition ordering and ack semantics.
      autoCommit: true,
      eachMessage: async ({ topic: receivedTopic, message }) => {
        if (message.value === null) return;
        const rawValue = message.value.toString();
        const key = message.key?.toString();
        let parsedEvent: unknown = rawValue;
        try {
          parsedEvent = JSON.parse(rawValue) as unknown;
        } catch {
          // Keep raw string as originalValue; parsing failure is handled by the retry/DLQ flow below.
        }

        let lastError: unknown;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          if (this.shuttingDown) {
            throw new Error('Kafka consumer shutdown requested');
          }
          try {
            const event =
              typeof parsedEvent === 'string' ? (JSON.parse(rawValue) as T) : (parsedEvent as T);
            await handler(event);
            return;
          } catch (error) {
            lastError = error;
            const retryable = attempt < maxAttempts;
            this.logger.warn(
              `Kafka handler failed for ${receivedTopic} (attempt ${attempt}/${maxAttempts})`,
              error,
            );
            if (!retryable) break;
            const delayMs = kafkaRetryDelayMs(attempt, baseDelayMs);
            await sleep(delayMs, this.shutdownController.signal);
          }
        }

        await this.publishToDlqOrThrow({
          dlqTopic,
          originalTopic: receivedTopic,
          consumerGroupId: groupId,
          key,
          originalValue: rawValue,
          originalEvent: typeof parsedEvent === 'string' ? undefined : parsedEvent,
          attempts: maxAttempts,
          error: lastError,
        });
      },
    });
  }

  private async publishToDlqOrThrow(input: {
    dlqTopic: string;
    originalTopic: string;
    consumerGroupId: string;
    key?: string;
    originalValue: string;
    originalEvent?: unknown;
    attempts: number;
    error: unknown;
  }): Promise<void> {
    const reason = input.error instanceof Error ? input.error.message : String(input.error);
    const envelope: KafkaDlqEnvelope = {
      originalTopic: input.originalTopic,
      dlqReason: reason,
      failedAt: new Date().toISOString(),
      attempts: input.attempts,
      consumerGroupId: input.consumerGroupId,
      ...(input.key === undefined ? {} : { key: input.key }),
      originalValue: input.originalValue,
      ...(input.originalEvent === undefined ? {} : { originalEvent: input.originalEvent }),
    };

    try {
      await this.getProducer().send({
        topic: input.dlqTopic,
        messages: [
          {
            ...(input.key === undefined ? {} : { key: input.key }),
            value: JSON.stringify(envelope),
          },
        ],
      });
      this.logger.error(
        `Kafka handler exhausted retries for ${input.originalTopic}; message routed to ${input.dlqTopic}`,
        input.error,
      );
      // DLQ publish succeeded: acknowledge original by returning normally.
    } catch (dlqError) {
      this.logger.error(
        `Kafka DLQ publish failed for ${input.originalTopic}; original message will NOT be acknowledged`,
        dlqError,
      );
      // Do not silently acknowledge the original message.
      throw dlqError instanceof Error ? dlqError : new Error(String(dlqError));
    }
  }

  private resolveMaxAttempts(override?: number): number {
    if (typeof override === 'number' && Number.isSafeInteger(override) && override >= 1) {
      return override;
    }
    const configured = this.config.get<number | string>(
      'KAFKA_RETRY_MAX_ATTEMPTS',
      DEFAULT_MAX_ATTEMPTS,
    );
    const parsed = typeof configured === 'number' ? configured : Number(configured);
    if (!Number.isSafeInteger(parsed) || parsed < 1) return DEFAULT_MAX_ATTEMPTS;
    return parsed;
  }

  private resolveBaseDelayMs(override?: number): number {
    if (typeof override === 'number' && Number.isFinite(override) && override >= 0) {
      return Math.floor(override);
    }
    const configured = this.config.get<number | string>(
      'KAFKA_RETRY_BASE_DELAY_MS',
      DEFAULT_BASE_DELAY_MS,
    );
    const parsed = typeof configured === 'number' ? configured : Number(configured);
    if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_BASE_DELAY_MS;
    return Math.floor(parsed);
  }

  isReady(): boolean {
    if (!this.enabled) return true;
    return this.connected;
  }

  async onApplicationShutdown(): Promise<void> {
    this.shuttingDown = true;
    this.shutdownController.abort();
    for (const consumer of this.consumers.values()) {
      await consumer.disconnect().catch((error: unknown) => {
        this.logger.warn('Consumer disconnect failed', error);
      });
    }
    this.consumers.clear();

    if (this.producer === undefined) return;
    await this.producer.disconnect().catch((error: unknown) => {
      this.logger.warn('Producer disconnect failed', error);
    });
  }
}
