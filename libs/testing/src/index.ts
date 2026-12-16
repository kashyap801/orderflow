import mongoose from 'mongoose';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';

export interface TestDatabase {
  readonly uri: string;
  clear(): Promise<void>;
  close(): Promise<void>;
}

function withDatabase(uri: string, name: string): string {
  const [authority, query] = uri.split('?');
  const base = (authority ?? uri).replace(/\/$/, '');
  return `${base}/${name}${query === undefined ? '' : `?${query}`}`;
}

function databaseHandle(uri: string, stop: () => Promise<unknown>): TestDatabase {
  return {
    uri,
    async clear(): Promise<void> {
      const database = mongoose.connection.db;
      if (database === undefined) return;
      const collections = await database.collections();
      await Promise.all(collections.map((collection) => collection.deleteMany({})));
    },
    async close(): Promise<void> {
      await mongoose.disconnect();
      await stop();
    },
  };
}

export async function createTestDatabase(name = 'orderflow_test'): Promise<TestDatabase> {
  const server = await MongoMemoryServer.create();
  const uri = withDatabase(server.getUri(), name);
  await mongoose.connect(uri);
  return databaseHandle(uri, () => server.stop());
}

/**
 * Single-node replica set required for multi-document transactions. The
 * standalone helper above cannot validate `session.withTransaction`.
 */
export async function createReplicaSetTestDatabase(name = 'orderflow_test'): Promise<TestDatabase> {
  const server = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  const uri = withDatabase(server.getUri(), name);
  await mongoose.connect(uri);
  return databaseHandle(uri, () => server.stop());
}
