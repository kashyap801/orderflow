import { Inject, Injectable } from '@nestjs/common';
import type { ClientSession, FilterQuery, UpdateQuery } from 'mongoose';
import { createId } from '../ids';
import { AppLogger } from '../logging/app-logger';
import { OUTBOX_MODEL, type OutboxModel } from './outbox.schema';
import type { AppendOutboxInput, OutboxDocument, OutboxEnvelope } from './outbox.types';

const MAX_ERROR_LENGTH = 2000;

@Injectable()
export class OutboxService {
  private readonly logger: AppLogger;

  constructor(
    @Inject(OUTBOX_MODEL) private readonly model: OutboxModel,
    logger: AppLogger,
  ) {
    this.logger = logger.withContext('Outbox');
  }

  /**
   * Inserts one event. Pass the caller's transaction session to persist the
   * domain change and its event atomically.
   */
  async append<TEnvelope extends OutboxEnvelope>(
    input: AppendOutboxInput<TEnvelope>,
    session?: ClientSession,
  ): Promise<OutboxDocument> {
    const { envelope } = input;
    const occurredAt = new Date(envelope.occurredAt);
    if (Number.isNaN(occurredAt.getTime())) {
      throw new Error(`Invalid occurredAt for outbox event ${envelope.eventId}`);
    }

    const document: OutboxDocument = {
      _id: envelope.eventId,
      eventId: envelope.eventId,
      topic: input.topic,
      eventType: envelope.eventType,
      version: envelope.version,
      aggregateId: input.aggregateId,
      partitionKey: input.partitionKey,
      correlationId: envelope.correlationId,
      ...(envelope.causationId === undefined ? {} : { causationId: envelope.causationId }),
      occurredAt,
      envelope,
      status: 'PENDING',
      attempts: 0,
      availableAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const options = session === undefined ? {} : { session };
    const [created] = await this.model.create([document], options);
    if (created === undefined) throw new Error('Outbox insert returned no document');
    return created;
  }

  /**
   * Atomically claims the oldest due event. A claim is protected by a lease so
   * a crashed publisher's row becomes reclaimable after `lockedUntil`.
   */
  async claimNext(instanceId: string, leaseMs: number): Promise<OutboxDocument | null> {
    const now = new Date();
    const claimToken = `${instanceId}:${createId()}`;
    const filter: FilterQuery<OutboxDocument> = {
      status: { $in: ['PENDING', 'PUBLISHING'] },
      availableAt: { $lte: now },
      $or: [{ lockedUntil: { $exists: false } }, { lockedUntil: { $lte: now } }],
    };
    const update: UpdateQuery<OutboxDocument> = {
      $set: {
        status: 'PUBLISHING',
        lockedUntil: new Date(now.getTime() + leaseMs),
        claimedBy: claimToken,
        lastAttemptAt: now,
      },
      $inc: { attempts: 1 },
    };

    return this.model
      .findOneAndUpdate(filter, update, { sort: { createdAt: 1 }, new: true })
      .exec();
  }

  /** Finalizes only if the caller still owns the claim. */
  async markPublished(eventId: string, claimToken: string): Promise<boolean> {
    const result = await this.model
      .updateOne(
        { _id: eventId, claimedBy: claimToken },
        {
          $set: { status: 'PUBLISHED', publishedAt: new Date() },
          $unset: { lockedUntil: 1, claimedBy: 1, lastError: 1 },
        },
      )
      .exec();
    if (result.modifiedCount !== 1) {
      this.logger.warn(`Outbox claim lost before publish completed for ${eventId}`);
      return false;
    }
    return true;
  }

  /** Returns the event to PENDING with a backoff gate for the next attempt. */
  async markFailed(
    eventId: string,
    claimToken: string,
    error: unknown,
    availableAt: Date,
  ): Promise<boolean> {
    const message = error instanceof Error ? error.message : String(error);
    const result = await this.model
      .updateOne(
        { _id: eventId, claimedBy: claimToken },
        {
          $set: {
            status: 'PENDING',
            lastError: message.slice(0, MAX_ERROR_LENGTH),
            availableAt,
          },
          $unset: { lockedUntil: 1, claimedBy: 1 },
        },
      )
      .exec();
    if (result.modifiedCount !== 1) {
      this.logger.warn(`Outbox claim lost while recording failure for ${eventId}`);
      return false;
    }
    return true;
  }

  async findById(eventId: string): Promise<OutboxDocument | null> {
    return this.model.findById(eventId).exec();
  }
}
