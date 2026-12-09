import { MongoMemoryReplSet } from 'mongodb-memory-server';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    mongoUri: string;
  }
}

let rs: MongoMemoryReplSet | undefined;

/** One in-memory single-node replica set for the whole run (so transactions are real); each test gets its own database */
export async function setup(project: TestProject) {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  project.provide('mongoUri', rs.getUri());
}

export async function teardown() {
  await rs?.stop({ doCleanup: true, force: true });
}
