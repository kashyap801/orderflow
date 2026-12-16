import {
  Injectable,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createId } from '../ids';
import { KafkaService } from '../infra/kafka.service';
import { AppLogger } from '../logging/app-logger';
import { OutboxService } from './outbox.service';
import type { OutboxDocument } from './outbox.types';

const MAX_BACKOFF_EXPONENT = 30;

export function outboxRetryDelay(attempts: number, baseMs: number, maxMs: number): number {
  const exponent = Math.min(MAX_BACKOFF_EXPONENT, Math.max(0, attempts - 1));
  return Math.min(maxMs, baseMs * 2 ** exponent);
}

@Injectable()
export class OutboxRelay implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger: AppLogger;
  private readonly instanceId = createId();
  private timer?: ReturnType<typeof setInterval>;
  private inFlight?: Promise<void>;
  private stopped = false;

  constructor(
    private readonly outbox: OutboxService,
    private readonly kafka: KafkaService,
    private readonly config: ConfigService,
    logger: AppLogger,
  ) {
    this.logger = logger.withContext('OutboxRelay');
  }

  get enabled(): boolean {
    return (
      this.config.get<string>('OUTBOX_ENABLED', 'false') === 'true' && this.kafka.enabled === true
    );
  }

  onApplicationBootstrap(): void {
    if (!this.enabled) {
      this.logger.log('Disabled; outbox events stay pending');
      return;
    }

    const interval = this.config.get<number>('OUTBOX_POLL_INTERVAL_MS', 1000);
    this.timer = setInterval(() => this.schedule(), interval);
    this.schedule();
    this.logger.log(`Started with a ${interval}ms poll interval`);
  }

  onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    const inFlight = this.inFlight;
    if (inFlight === undefined) return Promise.resolve();
    return inFlight.catch(() => undefined);
  }

  /** One poll cycle. Exposed for tests and callers that schedule manually. */
  async runOnce(): Promise<void> {
    if (this.stopped || !this.enabled) return;
    if (this.inFlight !== undefined) return this.inFlight;

    this.inFlight = this.poll().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private schedule(): void {
    this.runOnce().catch((error: unknown) => this.logger.error('Outbox poll failed', error));
  }

  private async poll(): Promise<void> {
    const batchSize = this.config.get<number>('OUTBOX_BATCH_SIZE', 50);
    const leaseMs = this.config.get<number>('OUTBOX_LEASE_DURATION_MS', 30000);

    for (let claimed = 0; claimed < batchSize; claimed += 1) {
      if (this.stopped) return;

      let event: OutboxDocument | null;
      try {
        event = await this.outbox.claimNext(this.instanceId, leaseMs);
      } catch (error) {
        this.logger.error('Outbox claim failed', error);
        return;
      }

      if (event === null) return;
      await this.publish(event);
    }
  }

  private async publish(event: OutboxDocument): Promise<void> {
    const claimToken = event.claimedBy;
    if (claimToken === undefined) {
      this.logger.warn(`Claimed ${event.eventId} without a claim token; skipping`);
      return;
    }

    try {
      await this.kafka.publish(event.topic, event.envelope, event.partitionKey);
    } catch (error) {
      const baseDelay = this.config.get<number>('KAFKA_RETRY_BASE_DELAY_MS', 1000);
      const maxDelay = this.config.get<number>('OUTBOX_BACKOFF_MAX_MS', 60000);
      const delay = outboxRetryDelay(event.attempts, baseDelay, maxDelay);
      const availableAt = new Date(Date.now() + delay);
      try {
        await this.outbox.markFailed(event.eventId, claimToken, error, availableAt);
      } catch (markError) {
        this.logger.error(
          `Failed to record publish failure for ${event.eventId}; the lease will expire`,
          markError,
        );
      }
      this.logger.warn(
        `Publish failed for ${event.eventId}; attempt ${event.attempts}, retrying after ${delay}ms`,
        error,
      );
      return;
    }

    try {
      const finalized = await this.outbox.markPublished(event.eventId, claimToken);
      if (finalized) this.logger.log(`Published ${event.eventType} (${event.eventId})`);
    } catch (error) {
      // Kafka already acked. The lease expires and the event is redelivered with
      // the same eventId; consumers must stay idempotent.
      this.logger.error(
        `Published ${event.eventId} but could not mark it PUBLISHED; it will be redelivered`,
        error,
      );
    }
  }
}
