import mongoose from 'mongoose';
import {
  RESERVATION_COLLECTION,
  RESERVATION_INDEXES,
  type ReservationIndexDefinition,
} from '../reservations/reservation.schema';

export interface MigrationCollection {
  aggregate<T>(pipeline: Record<string, unknown>[]): { toArray(): Promise<T[]> };
  countDocuments(filter: Record<string, unknown>): Promise<number>;
  createIndex(
    keys: Record<string, 1>,
    options: { name: string; unique?: boolean },
  ): Promise<string>;
  indexes(): Promise<Array<{ name?: string; key?: Record<string, 1>; unique?: boolean }>>;
}

export interface DuplicateGroup {
  keys: Record<string, unknown>;
  count: number;
}

export interface ReservationIndexMigrationResult {
  dryRun: boolean;
  planned: string[];
  created: string[];
  verified: string[];
}

export interface ReservationIndexMigrationOptions {
  dryRun?: boolean;
  log?: (message: string) => void;
}

/** Fields whose index is unique; existing duplicates must be resolved first. */
const UNIQUE_FIELDS = ['reservationId', 'orderId'] as const;

function formatDuplicateGroup(group: DuplicateGroup): string {
  const values = Object.entries(group.keys)
    .map(([field, value]) => `${field}=${String(value)}`)
    .join(', ');
  return `${values} (${group.count} records)`;
}

async function findDuplicateGroups(
  collection: MigrationCollection,
  fields: readonly string[],
): Promise<DuplicateGroup[]> {
  const groupId = Object.fromEntries(fields.map((field) => [field, `$${field}`]));
  const match = Object.fromEntries(fields.map((field) => [field, { $exists: true }]));

  return collection
    .aggregate<DuplicateGroup>([
      { $match: match },
      { $group: { _id: groupId, count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $project: { _id: 0, keys: '$_id', count: 1 } },
      { $sort: { count: -1 } },
    ])
    .toArray();
}

function verifyIndex(
  expected: ReservationIndexDefinition,
  actual: { name?: string; key?: Record<string, 1>; unique?: boolean } | undefined,
): void {
  const details = JSON.stringify(actual ?? null);
  if (actual === undefined) {
    throw new Error(
      `Index verification failed: ${expected.options.name} was not created; found ${details}.`,
    );
  }
  if (!keysMatch(actual.key, expected.keys)) {
    throw new Error(
      `Index verification failed: ${expected.options.name} has key ${JSON.stringify(
        actual.key ?? null,
      )}, expected ${JSON.stringify(expected.keys)}.`,
    );
  }
  if ((expected.options.unique === true) !== (actual.unique === true)) {
    throw new Error(
      `Index verification failed: ${expected.options.name} must have unique=${
        expected.options.unique === true
      }; found ${details}.`,
    );
  }
}

function keysMatch(actual: Record<string, 1> | undefined, expected: Record<string, 1>): boolean {
  if (actual === undefined) return false;
  const actualKeys = Object.keys(actual);
  const expectedKeys = Object.keys(expected);
  if (actualKeys.length !== expectedKeys.length) return false;
  return expectedKeys.every((key) => actual[key] === expected[key]);
}

/**
 * Explicit, non-destructive index migration for `inventory_reservations`.
 *
 * It refuses to create unique indexes when existing data would violate them
 * and never deletes or rewrites a record. It is the only index creator in
 * production, where `MONGODB_AUTO_INDEX` is normally false.
 */
export async function runReservationIndexMigration(
  collection: MigrationCollection,
  options: ReservationIndexMigrationOptions = {},
): Promise<ReservationIndexMigrationResult> {
  const log = options.log ?? (() => undefined);
  const problems: string[] = [];

  for (const field of UNIQUE_FIELDS) {
    const missing = await collection.countDocuments({
      $or: [{ [field]: { $exists: false } }, { [field]: null }],
    });
    if (missing > 0) {
      problems.push(`missing or null ${field}: ${missing} record(s)`);
    }

    const duplicates = await findDuplicateGroups(collection, [field]);
    if (duplicates.length > 0) {
      problems.push(
        `duplicate ${field} values: ${duplicates.map(formatDuplicateGroup).join(', ')}`,
      );
    }
  }

  if (problems.length > 0) {
    throw new Error(
      `Refusing to create reservation indexes: ${problems.join('; ')}. Resolve these records manually and rerun; this migration does not delete or modify records.`,
    );
  }

  const planned = RESERVATION_INDEXES.map((index) => index.options.name);
  log(`Preflight passed. Planned indexes: ${planned.join(', ')}`);

  if (options.dryRun === true) {
    return { dryRun: true, planned, created: [], verified: [] };
  }

  const created: string[] = [];
  for (const index of RESERVATION_INDEXES) {
    await collection.createIndex(index.keys, index.options);
    created.push(index.options.name);
    log(`Created index ${index.options.name}`);
  }

  const existing = await collection.indexes();
  const verified: string[] = [];
  for (const index of RESERVATION_INDEXES) {
    const actual = existing.find((candidate) => candidate.name === index.options.name);
    verifyIndex(index, actual);
    verified.push(index.options.name);
    log(`Verified index ${index.options.name}`);
  }

  return { dryRun: false, planned, created, verified };
}

/** Standalone entry point; never called by application bootstrap. */
export async function createReservationIndexes(
  uri: string,
  options: ReservationIndexMigrationOptions = {},
): Promise<ReservationIndexMigrationResult> {
  const connection = mongoose.createConnection(uri);
  try {
    await connection.asPromise();
    const collection = connection.collection(
      RESERVATION_COLLECTION,
    ) as unknown as MigrationCollection;
    return await runReservationIndexMigration(collection, options);
  } finally {
    await connection.close();
  }
}

if (require.main === module) {
  const uri = process.env.MONGODB_URI_INVENTORY;
  const dryRun = process.argv.includes('--dry-run');
  const log = (message: string): void => console.log(message);

  if (uri === undefined || uri.length === 0) {
    console.error(
      'MONGODB_URI_INVENTORY must be set before running the reservation index migration.',
    );
    process.exitCode = 1;
  } else {
    createReservationIndexes(uri, { dryRun, log })
      .then((result) => {
        if (result.dryRun) {
          console.log(
            `Dry run completed. ${result.planned.length} indexes would be created: ${result.planned.join(', ')}`,
          );
        } else {
          console.log(
            `Reservation index migration completed. Verified ${result.verified.length} indexes.`,
          );
        }
      })
      .catch((error: unknown) => {
        console.error(
          'Reservation index migration failed:',
          error instanceof Error ? error.message : error,
        );
        process.exitCode = 1;
      });
  }
}
