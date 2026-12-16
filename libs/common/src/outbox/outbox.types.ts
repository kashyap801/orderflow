export const OUTBOX_STATUSES = ['PENDING', 'PUBLISHING', 'PUBLISHED'] as const;

export type OutboxStatus = (typeof OUTBOX_STATUSES)[number];

/**
 * Structural subset of the shared `EventEnvelope` contract. Keeping the
 * dependency structural avoids coupling `@orderflow/common` to the contracts
 * package while still allowing a typed `OrderCreatedEvent` to be appended
 * without reconstruction.
 */
export interface OutboxEnvelope {
  eventId: string;
  eventType: string;
  version: number;
  correlationId: string;
  causationId?: string;
  occurredAt: string;
  payload: unknown;
}

export interface AppendOutboxInput<TEnvelope extends OutboxEnvelope = OutboxEnvelope> {
  topic: string;
  aggregateId: string;
  partitionKey: string;
  /** Stored verbatim; the relay publishes exactly this object. */
  envelope: TEnvelope;
}

export interface OutboxDocument<TEnvelope extends OutboxEnvelope = OutboxEnvelope> {
  _id: string;
  eventId: string;
  topic: string;
  eventType: string;
  version: number;
  aggregateId: string;
  partitionKey: string;
  correlationId: string;
  causationId?: string;
  occurredAt: Date;
  envelope: TEnvelope;
  status: OutboxStatus;
  attempts: number;
  availableAt: Date;
  lockedUntil?: Date;
  claimedBy?: string;
  lastError?: string;
  lastAttemptAt?: Date;
  publishedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}
