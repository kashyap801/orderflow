import { model, models, Schema, type Model } from 'mongoose';
import { OUTBOX_STATUSES, type OutboxDocument } from './outbox.types';

export const OUTBOX_MODEL = Symbol('OUTBOX_MODEL');

export type OutboxModel = Model<OutboxDocument>;

const OutboxSchema = new Schema<OutboxDocument>(
  {
    _id: { type: String, required: true },
    eventId: { type: String, required: true, maxlength: 128 },
    topic: { type: String, required: true, maxlength: 128 },
    eventType: { type: String, required: true, maxlength: 128 },
    version: { type: Number, required: true, min: 1 },
    aggregateId: { type: String, required: true, maxlength: 128 },
    partitionKey: { type: String, required: true, maxlength: 128 },
    correlationId: { type: String, required: true, maxlength: 128 },
    causationId: { type: String, maxlength: 128 },
    occurredAt: { type: Date, required: true },
    envelope: { type: Schema.Types.Mixed, required: true },
    status: { type: String, required: true, enum: OUTBOX_STATUSES, default: 'PENDING' },
    attempts: { type: Number, required: true, default: 0, min: 0 },
    availableAt: { type: Date, required: true },
    lockedUntil: { type: Date },
    claimedBy: { type: String, maxlength: 256 },
    lastError: { type: String, maxlength: 2000 },
    lastAttemptAt: { type: Date },
    publishedAt: { type: Date },
  },
  { timestamps: true, strict: true, collection: 'outbox', versionKey: false },
);

// Claim scan: oldest due event first.
OutboxSchema.index({ status: 1, availableAt: 1, createdAt: 1 });
// Lease recovery: find abandoned PUBLISHING rows.
OutboxSchema.index({ status: 1, lockedUntil: 1 });
// Debugging and per-aggregate ordering.
OutboxSchema.index({ aggregateId: 1, createdAt: 1 });

export function outboxModelFactory(): OutboxModel {
  return (
    (models.Outbox as OutboxModel | undefined) ?? model<OutboxDocument>('Outbox', OutboxSchema)
  );
}
