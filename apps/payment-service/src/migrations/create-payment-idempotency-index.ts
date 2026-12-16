import mongoose from 'mongoose';

export const PAYMENT_COLLECTION = 'payments';
export const IDEMPOTENCY_INDEX_NAME = 'idempotencyKey_1';
export const IDEMPOTENCY_INDEX_KEYS: Record<string, 1> = { idempotencyKey: 1 };

export interface DuplicateIdempotencyKey {
  idempotencyKey: string;
  count: number;
}

export interface IdempotencyIndexShape {
  name?: string;
  key?: Record<string, number>;
  unique?: boolean;
  sparse?: boolean;
}

export interface PaymentIdempotencyMigrationCollection {
  aggregate<T>(pipeline: Record<string, unknown>[]): { toArray(): Promise<T[]> };
  countDocuments(filter: Record<string, unknown>): Promise<number>;
  createIndex(
    keys: Record<string, 1>,
    options: { name: string; unique: true; sparse: false },
  ): Promise<string>;
  indexes(): Promise<IdempotencyIndexShape[]>;
}

export interface IdempotencyIndexMigrationOptions {
  dryRun?: boolean;
  log?: (message: string) => void;
}

export interface IdempotencyIndexMigrationResult {
  dryRun: boolean;
  name: string;
  unique: true;
  sparse: false;
  created: boolean;
  verified: boolean;
}

export function formatDuplicateIdempotencyKeys(duplicates: DuplicateIdempotencyKey[]): string {
  return duplicates
    .map(({ idempotencyKey, count }) => `${idempotencyKey} (${count} payments)`)
    .join(', ');
}

async function findDuplicateIdempotencyKeys(
  collection: PaymentIdempotencyMigrationCollection,
): Promise<DuplicateIdempotencyKey[]> {
  return collection
    .aggregate<DuplicateIdempotencyKey>([
      { $match: { idempotencyKey: { $exists: true, $ne: null } } },
      { $group: { _id: '$idempotencyKey', count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $project: { _id: 0, idempotencyKey: '$_id', count: 1 } },
      { $sort: { idempotencyKey: 1 } },
    ])
    .toArray();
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

function isNamespaceNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { code?: unknown }).code;
  const codeName = (error as { codeName?: unknown }).codeName;
  return code === 26 || codeName === 'NamespaceNotFound';
}

/**
 * A fresh deployment can run this migration before the `payments` collection has
 * been created. MongoDB reports that as NamespaceNotFound; treat it as "no
 * indexes yet" so the migration can still create the collection and index.
 */
async function listIndexes(
  collection: PaymentIdempotencyMigrationCollection,
): Promise<IdempotencyIndexShape[]> {
  try {
    return await collection.indexes();
  } catch (error) {
    if (isNamespaceNotFound(error)) return [];
    throw error;
  }
}

function verifyIndex(
  actual: IdempotencyIndexShape | undefined,
  phase: 'existing' | 'created',
): void {
  const details = JSON.stringify(actual ?? null);

  if (actual === undefined) {
    throw new Error(
      phase === 'created'
        ? `Index verification failed: ${IDEMPOTENCY_INDEX_NAME} was not created; found ${details}.`
        : `Index verification failed: ${IDEMPOTENCY_INDEX_NAME} is missing; found ${details}.`,
    );
  }

  if (!keysMatch(actual.key, IDEMPOTENCY_INDEX_KEYS)) {
    throw new Error(
      `Index verification failed: ${IDEMPOTENCY_INDEX_NAME} has key ${JSON.stringify(
        actual.key ?? null,
      )}, expected ${JSON.stringify(IDEMPOTENCY_INDEX_KEYS)}.`,
    );
  }

  if (actual.unique !== true) {
    throw new Error(
      `Index verification failed: ${IDEMPOTENCY_INDEX_NAME} must have unique=true; found ${details}.`,
    );
  }

  if (actual.sparse === true) {
    throw new Error(
      `Index verification failed: ${IDEMPOTENCY_INDEX_NAME} must have sparse=false; found ${details}.`,
    );
  }
}

/**
 * Explicit, non-destructive migration for the unique idempotencyKey index on
 * `payments`. It never updates, deletes or backfills payment documents, and it
 * never drops or renames an index. Existing data that cannot satisfy the unique
 * constraint aborts the migration with a diagnostic instead of being "fixed".
 */
export async function runPaymentIdempotencyIndexMigration(
  collection: PaymentIdempotencyMigrationCollection,
  options: IdempotencyIndexMigrationOptions = {},
): Promise<IdempotencyIndexMigrationResult> {
  const log = options.log ?? ((): void => undefined);
  const dryRun = options.dryRun === true;

  const existing = await listIndexes(collection);
  const sameName = existing.find((candidate) => candidate.name === IDEMPOTENCY_INDEX_NAME);

  if (sameName !== undefined) {
    verifyIndex(sameName, 'existing');
    log(`Index ${IDEMPOTENCY_INDEX_NAME} already exists with the expected shape.`);
  } else {
    const equivalent = existing.find((candidate) =>
      keysMatch(candidate.key, IDEMPOTENCY_INDEX_KEYS),
    );
    if (equivalent !== undefined) {
      throw new Error(
        `Refusing to create a duplicate index: ${JSON.stringify(
          IDEMPOTENCY_INDEX_KEYS,
        )} already exists as ${
          equivalent.name ?? '<unnamed>'
        }. Remove or rename the existing index manually, then rerun this migration.`,
      );
    }
  }

  const duplicates = await findDuplicateIdempotencyKeys(collection);
  if (duplicates.length > 0) {
    throw new Error(
      `Refusing to create ${IDEMPOTENCY_INDEX_NAME}: duplicate idempotencyKey values found: ${formatDuplicateIdempotencyKeys(
        duplicates,
      )}. Resolve these duplicates manually and rerun; this migration does not delete or modify payment records.`,
    );
  }

  const missing = await collection.countDocuments({ idempotencyKey: { $exists: false } });
  if (missing > 0) {
    throw new Error(
      `Refusing to create ${IDEMPOTENCY_INDEX_NAME}: ${missing} payment ${
        missing === 1 ? 'document has' : 'documents have'
      } a missing idempotencyKey. Repair or remove those documents manually, then rerun; this migration does not modify payment records.`,
    );
  }

  const nulls = await collection.countDocuments({ idempotencyKey: { $type: 'null' } });
  if (nulls > 0) {
    throw new Error(
      `Refusing to create ${IDEMPOTENCY_INDEX_NAME}: ${nulls} payment ${
        nulls === 1 ? 'document has' : 'documents have'
      } a null idempotencyKey. Repair or remove those documents manually, then rerun; this migration does not modify payment records.`,
    );
  }

  if (sameName !== undefined) {
    return {
      dryRun,
      name: IDEMPOTENCY_INDEX_NAME,
      unique: true,
      sparse: false,
      created: false,
      verified: true,
    };
  }

  log('Preflight passed for the payment idempotency index.');

  if (dryRun) {
    log(`${IDEMPOTENCY_INDEX_NAME} would be created.`);
    return {
      dryRun: true,
      name: IDEMPOTENCY_INDEX_NAME,
      unique: true,
      sparse: false,
      created: false,
      verified: false,
    };
  }

  // createIndex is a no-op when an equivalent index already exists.
  await collection.createIndex(IDEMPOTENCY_INDEX_KEYS, {
    name: IDEMPOTENCY_INDEX_NAME,
    unique: true,
    sparse: false,
  });
  log(`Created index ${IDEMPOTENCY_INDEX_NAME}`);

  const after = await listIndexes(collection);
  const actual = after.find((candidate) => candidate.name === IDEMPOTENCY_INDEX_NAME);
  verifyIndex(actual, 'created');
  log(`Verified index ${IDEMPOTENCY_INDEX_NAME}`);

  return {
    dryRun: false,
    name: IDEMPOTENCY_INDEX_NAME,
    unique: true,
    sparse: false,
    created: true,
    verified: true,
  };
}

/** Standalone entry point; never called by application bootstrap. */
export async function createPaymentIdempotencyIndex(
  uri: string,
  options: IdempotencyIndexMigrationOptions = {},
): Promise<IdempotencyIndexMigrationResult> {
  const connection = mongoose.createConnection(uri);
  try {
    await connection.asPromise();
    const collection = connection.collection(
      PAYMENT_COLLECTION,
    ) as unknown as PaymentIdempotencyMigrationCollection;
    return await runPaymentIdempotencyIndexMigration(collection, options);
  } finally {
    await connection.close();
  }
}

if (require.main === module) {
  const uri = process.env.MONGODB_URI_PAYMENT;
  const dryRun = process.argv.includes('--dry-run');
  const log = (message: string): void => console.log(message);

  if (uri === undefined || uri.length === 0) {
    console.error(
      'MONGODB_URI_PAYMENT must be set before running the payment idempotency index migration.',
    );
    process.exitCode = 1;
  } else {
    createPaymentIdempotencyIndex(uri, { dryRun, log })
      .then((result) => {
        if (result.dryRun) {
          console.log(
            result.verified
              ? `Dry run completed. ${result.name} already exists with the expected shape.`
              : `Dry run completed. ${result.name} would be created.`,
          );
        } else {
          console.log(
            `Payment idempotency index migration completed. ${
              result.created ? 'Created' : 'Already present'
            }; verified ${result.name}.`,
          );
        }
      })
      .catch((error: unknown) => {
        console.error(
          'Payment idempotency index migration failed:',
          error instanceof Error ? error.message : error,
        );
        process.exitCode = 1;
      });
  }
}
