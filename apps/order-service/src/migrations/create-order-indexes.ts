import mongoose from 'mongoose';
import { ORDER_COLLECTION, ORDER_INDEXES, type OrderIndexDefinition } from '../orders/order.schema';

export interface MigrationCollection {
  createIndex(keys: Record<string, number>, options: Record<string, unknown>): Promise<string>;
  indexes(): Promise<
    Array<{
      name?: string;
      key?: Record<string, number>;
      unique?: boolean;
    }>
  >;
}

export const RESERVATION_SYNC_INDEX_NAME =
  'reservationSync_operation_1_reservationSync.leaseUntil_1';

export interface OrderIndexMigrationResult {
  dryRun: boolean;
  planned: string[];
  created: string[];
  verified: string[];
}

export interface OrderIndexMigrationOptions {
  dryRun?: boolean;
  log?: (message: string) => void;
}

/**
 * Explicit, non-destructive index migration for reservation recovery on `orders`.
 *
 * It never drops, updates, repairs or deletes records or indexes. It creates only
 * the declared reservation-sync index and verifies its shape afterwards.
 * `MONGODB_AUTO_INDEX` is false in normal deployments, so this migration is the
 * supported way to materialize the index. The index is non-unique, so there is no
 * duplicate-data preflight to perform; the only preflight is an index-shape check.
 */
export async function runOrderIndexMigration(
  collection: MigrationCollection,
  options: OrderIndexMigrationOptions = {},
): Promise<OrderIndexMigrationResult> {
  const log = options.log ?? (() => undefined);
  const planned = ORDER_INDEXES.filter(
    (index) => index.options.name === RESERVATION_SYNC_INDEX_NAME,
  );

  if (planned.length !== 1) {
    throw new Error('Reservation sync index definition is missing from ORDER_INDEXES.');
  }

  const existing = await collection.indexes();
  const plannedNames = planned.map((index) => index.options.name);
  const alreadyPresent = new Set<string>();

  for (const index of planned) {
    const sameName = existing.find((candidate) => candidate.name === index.options.name);
    if (sameName !== undefined) {
      verifyIndex(index, sameName);
      alreadyPresent.add(index.options.name);
      log(`Index ${index.options.name} already exists with the expected shape.`);
      continue;
    }

    const equivalent = existing.find((candidate) => keysMatch(candidate.key, index.keys));
    if (equivalent !== undefined) {
      throw new Error(
        `Refusing to create a duplicate index: ${JSON.stringify(index.keys)} already exists as ${
          equivalent.name ?? '<unnamed>'
        }. Remove or rename the existing index manually, then rerun this migration.`,
      );
    }
  }

  log(`Preflight passed. Planned indexes: ${plannedNames.join(', ')}`);

  if (options.dryRun === true) {
    return { dryRun: true, planned: plannedNames, created: [], verified: [] };
  }

  const created: string[] = [];
  for (const index of planned) {
    if (alreadyPresent.has(index.options.name)) continue;
    await collection.createIndex(index.keys, index.options);
    created.push(index.options.name);
    log(`Created index ${index.options.name}`);
  }

  const after = await collection.indexes();
  const verified: string[] = [];
  for (const index of planned) {
    const actual = after.find((candidate) => candidate.name === index.options.name);
    verifyIndex(index, actual);
    verified.push(index.options.name);
    log(`Verified index ${index.options.name}`);
  }

  return { dryRun: false, planned: plannedNames, created, verified };
}

function verifyIndex(
  expected: OrderIndexDefinition,
  actual: { name?: string; key?: Record<string, number>; unique?: boolean } | undefined,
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

function keysMatch(
  actual: Record<string, number> | undefined,
  expected: Record<string, number>,
): boolean {
  if (actual === undefined) return false;
  const actualKeys = Object.keys(actual);
  const expectedKeys = Object.keys(expected);
  if (actualKeys.length !== expectedKeys.length) return false;
  return expectedKeys.every((key) => actual[key] === expected[key]);
}

/** Standalone entry point; never called by application bootstrap. */
export async function createOrderIndexes(
  uri: string,
  options: OrderIndexMigrationOptions = {},
): Promise<OrderIndexMigrationResult> {
  const connection = mongoose.createConnection(uri);
  try {
    await connection.asPromise();
    const collection = connection.collection(ORDER_COLLECTION) as unknown as MigrationCollection;
    return await runOrderIndexMigration(collection, options);
  } finally {
    await connection.close();
  }
}

if (require.main === module) {
  const uri = process.env.MONGODB_URI_ORDER;
  const dryRun = process.argv.includes('--dry-run');
  const log = (message: string): void => console.log(message);

  if (uri === undefined || uri.length === 0) {
    console.error('MONGODB_URI_ORDER must be set before running the order index migration.');
    process.exitCode = 1;
  } else {
    createOrderIndexes(uri, { dryRun, log })
      .then((result) => {
        if (result.dryRun) {
          console.log(
            `Dry run completed. ${result.planned.length} indexes would be created: ${result.planned.join(', ')}`,
          );
        } else {
          console.log(
            `Order index migration completed. Verified ${result.verified.length} indexes.`,
          );
        }
      })
      .catch((error: unknown) => {
        console.error(
          'Order index migration failed:',
          error instanceof Error ? error.message : error,
        );
        process.exitCode = 1;
      });
  }
}
