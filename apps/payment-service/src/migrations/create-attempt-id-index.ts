import mongoose from 'mongoose';

export const PAYMENT_COLLECTION = 'payments';
export const ATTEMPT_ID_INDEX_NAME = 'attemptId_1';

export interface DuplicateAttemptId {
  attemptId: string;
  count: number;
}

export interface AttemptIndexResult {
  name: string;
  unique: boolean;
  sparse: boolean;
}

interface AttemptIndexCollection {
  aggregate<T>(pipeline: Record<string, unknown>[]): { toArray(): Promise<T[]> };
  createIndex(
    keys: Record<string, 1>,
    options: { name: string; unique: true; sparse: true },
  ): Promise<string>;
  indexes(): Promise<Array<{ name?: string; unique?: boolean; sparse?: boolean }>>;
}

export function formatDuplicateAttemptIds(duplicates: DuplicateAttemptId[]): string {
  return duplicates.map(({ attemptId, count }) => `${attemptId} (${count} payments)`).join(', ');
}

async function findDuplicateAttemptIds(
  collection: AttemptIndexCollection,
): Promise<DuplicateAttemptId[]> {
  return collection
    .aggregate<DuplicateAttemptId>([
      { $match: { attemptId: { $exists: true, $ne: null } } },
      { $group: { _id: '$attemptId', count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $project: { _id: 0, attemptId: '$_id', count: 1 } },
      { $sort: { attemptId: 1 } },
    ])
    .toArray();
}

/**
 * Explicit, non-destructive migration for the sparse unique attemptId index.
 * Duplicate non-null values are reported and stop the migration; no payment
 * record is ever deleted or modified here.
 */
export async function runAttemptIndexMigration(
  collection: AttemptIndexCollection,
): Promise<AttemptIndexResult> {
  const duplicates = await findDuplicateAttemptIds(collection);
  if (duplicates.length > 0) {
    throw new Error(
      `Refusing to create ${ATTEMPT_ID_INDEX_NAME}: duplicate non-null attemptId values found: ${formatDuplicateAttemptIds(duplicates)}. Resolve these duplicates manually and rerun; this migration does not delete or modify payment records.`,
    );
  }

  // createIndex is a no-op when an equivalent index already exists.
  await collection.createIndex(
    { attemptId: 1 },
    { name: ATTEMPT_ID_INDEX_NAME, unique: true, sparse: true },
  );
  const indexes = await collection.indexes();
  const index = indexes.find((candidate) => candidate.name === ATTEMPT_ID_INDEX_NAME);
  if (index === undefined || index.unique !== true || index.sparse !== true) {
    throw new Error(
      `Index verification failed: ${ATTEMPT_ID_INDEX_NAME} must exist with unique=true and sparse=true; found ${JSON.stringify(index ?? null)}.`,
    );
  }
  return { name: ATTEMPT_ID_INDEX_NAME, unique: true, sparse: true };
}

/** Called only by the standalone migration process, never by application startup. */
export async function createAttemptIdIndex(uri: string): Promise<AttemptIndexResult> {
  const connection = mongoose.createConnection(uri);
  try {
    await connection.asPromise();
    const collection = connection.collection(
      PAYMENT_COLLECTION,
    ) as unknown as AttemptIndexCollection;
    return await runAttemptIndexMigration(collection);
  } finally {
    await connection.close();
  }
}

if (require.main === module) {
  const uri = process.env.MONGODB_URI_PAYMENT;
  if (uri === undefined || uri.length === 0) {
    console.error('MONGODB_URI_PAYMENT must be set before running the attemptId index migration.');
    process.exitCode = 1;
  } else {
    createAttemptIdIndex(uri)
      .then((result) => {
        console.log(
          `Verified index ${result.name}: unique=${result.unique} sparse=${result.sparse}`,
        );
      })
      .catch((error: unknown) => {
        console.error(
          'AttemptId index migration failed:',
          error instanceof Error ? error.message : error,
        );
        process.exitCode = 1;
      });
  }
}
