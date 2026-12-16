import mongoose from 'mongoose';
import {
  PAYMENT_ATTEMPT_COLLECTION,
  PAYMENT_ATTEMPT_INDEXES,
  type PaymentAttemptIndexDefinition,
} from '../orders/payment-attempt.schema';

export interface MigrationCollection {
  aggregate<T>(pipeline: Record<string, unknown>[]): { toArray(): Promise<T[]> };
  countDocuments(filter: Record<string, unknown>): Promise<number>;
  createIndex(keys: Record<string, number>, options: Record<string, unknown>): Promise<string>;
  indexes(): Promise<
    Array<{
      name?: string;
      key?: Record<string, number>;
      unique?: boolean;
      sparse?: boolean;
    }>
  >;
}

export interface DuplicateGroup {
  keys: Record<string, unknown>;
  count: number;
}

export interface PaymentAttemptIndexMigrationResult {
  dryRun: boolean;
  planned: string[];
  created: string[];
  verified: string[];
}

export interface PaymentAttemptIndexMigrationOptions {
  dryRun?: boolean;
  log?: (message: string) => void;
}

const REQUIRED_SINGLE_FIELDS = ['attemptId', 'idempotencyKey', 'authorizationId'] as const;
const REQUIRED_COMPOUND_FIELDS = ['orderId', 'attemptNumber'] as const;
const OPTIONAL_SPARSE_FIELDS = ['paymentIntentId', 'fenceId', 'activeAttemptKey'] as const;

function formatDuplicateGroup(group: DuplicateGroup): string {
  const values = Object.entries(group.keys)
    .map(([field, value]) => `${field}=${String(value)}`)
    .join(', ');
  return `${values} (${group.count} attempts)`;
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

async function countMissingOrNull(collection: MigrationCollection, field: string): Promise<number> {
  return collection.countDocuments({
    $or: [{ [field]: { $exists: false } }, { [field]: null }, { [field]: '' }],
  });
}

async function countExplicitNull(collection: MigrationCollection, field: string): Promise<number> {
  return collection.countDocuments({
    $or: [{ [field]: { $type: 'null' } }, { [field]: '' }],
  });
}

/**
 * Explicit, non-destructive index migration for `payment_attempts`.
 *
 * It refuses to create indexes when existing data would violate them, and it
 * never deletes, updates or repairs a record. The migration is the only index
 * creator for this collection because `MONGODB_AUTO_INDEX` is false in normal
 * deployments.
 */
export async function runPaymentAttemptIndexMigration(
  collection: MigrationCollection,
  options: PaymentAttemptIndexMigrationOptions = {},
): Promise<PaymentAttemptIndexMigrationResult> {
  const log = options.log ?? (() => undefined);
  const problems: string[] = [];

  for (const field of REQUIRED_SINGLE_FIELDS) {
    const invalid = await countMissingOrNull(collection, field);
    if (invalid > 0) {
      problems.push(`${field} is missing, null or empty in ${invalid} document(s)`);
    }
  }

  for (const field of REQUIRED_COMPOUND_FIELDS) {
    const invalid = await countMissingOrNull(collection, field);
    if (invalid > 0) {
      problems.push(`${field} is missing, null or empty in ${invalid} document(s)`);
    }
  }

  for (const field of OPTIONAL_SPARSE_FIELDS) {
    const invalid = await countExplicitNull(collection, field);
    if (invalid > 0) {
      problems.push(
        `${field} must be omitted rather than null or empty; found ${invalid} document(s)`,
      );
    }
  }

  for (const field of REQUIRED_SINGLE_FIELDS) {
    const duplicates = await findDuplicateGroups(collection, [field]);
    if (duplicates.length > 0) {
      problems.push(
        `duplicate ${field} values: ${duplicates.map(formatDuplicateGroup).join(', ')}`,
      );
    }
  }

  const compoundDuplicates = await findDuplicateGroups(collection, REQUIRED_COMPOUND_FIELDS);
  if (compoundDuplicates.length > 0) {
    problems.push(
      `duplicate (orderId, attemptNumber) pairs: ${compoundDuplicates
        .map(formatDuplicateGroup)
        .join(', ')}`,
    );
  }

  for (const field of OPTIONAL_SPARSE_FIELDS) {
    const duplicates = await findDuplicateGroups(collection, [field]);
    if (duplicates.length > 0) {
      problems.push(
        `duplicate ${field} values: ${duplicates.map(formatDuplicateGroup).join(', ')}`,
      );
    }
  }

  if (problems.length > 0) {
    throw new Error(
      `Refusing to create payment attempt indexes: ${problems.join('; ')}. Resolve these records manually and rerun; this migration does not delete or modify records.`,
    );
  }

  const planned = PAYMENT_ATTEMPT_INDEXES.map((index) => index.options.name);
  log(`Preflight passed. Planned indexes: ${planned.join(', ')}`);

  if (options.dryRun === true) {
    return { dryRun: true, planned, created: [], verified: [] };
  }

  const created: string[] = [];
  for (const index of PAYMENT_ATTEMPT_INDEXES) {
    await collection.createIndex(index.keys, index.options);
    created.push(index.options.name);
    log(`Created index ${index.options.name}`);
  }

  const existing = await collection.indexes();
  const verified: string[] = [];
  for (const index of PAYMENT_ATTEMPT_INDEXES) {
    const actual = existing.find((candidate) => candidate.name === index.options.name);
    verifyIndex(index, actual);
    verified.push(index.options.name);
    log(`Verified index ${index.options.name}`);
  }

  return { dryRun: false, planned, created, verified };
}

function verifyIndex(
  expected: PaymentAttemptIndexDefinition,
  actual:
    { name?: string; key?: Record<string, number>; unique?: boolean; sparse?: boolean } | undefined,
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
  if ((expected.options.sparse === true) !== (actual.sparse === true)) {
    throw new Error(
      `Index verification failed: ${expected.options.name} must have sparse=${
        expected.options.sparse === true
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
export async function createPaymentAttemptIndexes(
  uri: string,
  options: PaymentAttemptIndexMigrationOptions = {},
): Promise<PaymentAttemptIndexMigrationResult> {
  const connection = mongoose.createConnection(uri);
  try {
    await connection.asPromise();
    const collection = connection.collection(
      PAYMENT_ATTEMPT_COLLECTION,
    ) as unknown as MigrationCollection;
    return await runPaymentAttemptIndexMigration(collection, options);
  } finally {
    await connection.close();
  }
}

if (require.main === module) {
  const uri = process.env.MONGODB_URI_ORDER;
  const dryRun = process.argv.includes('--dry-run');
  const log = (message: string): void => console.log(message);

  if (uri === undefined || uri.length === 0) {
    console.error(
      'MONGODB_URI_ORDER must be set before running the payment attempt index migration.',
    );
    process.exitCode = 1;
  } else {
    createPaymentAttemptIndexes(uri, { dryRun, log })
      .then((result) => {
        if (result.dryRun) {
          console.log(
            `Dry run completed. ${result.planned.length} indexes would be created: ${result.planned.join(', ')}`,
          );
        } else {
          console.log(
            `Payment attempt index migration completed. Verified ${result.verified.length} indexes.`,
          );
        }
      })
      .catch((error: unknown) => {
        console.error(
          'Payment attempt index migration failed:',
          error instanceof Error ? error.message : error,
        );
        process.exitCode = 1;
      });
  }
}
