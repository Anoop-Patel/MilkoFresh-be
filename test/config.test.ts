import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';
import { dbNameFromUri } from '../src/db/mongo.js';

describe('config', () => {
  it('defaults everything except MONGODB_URI', () => {
    const c = loadConfig({ MONGODB_URI: 'mongodb://127.0.0.1:27017' }, { secretFile: null });
    expect(c).toMatchObject({ port: 4000, env: 'development', corsOrigins: ['http://localhost:5173'], razorpay: { keyId: null } });
    expect(c.jwtSecret.length).toBeGreaterThan(20);
  });
  it('persists a generated JWT secret in development', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'mf-')), '.jwt-secret');
    const a = loadConfig({}, { secretFile: file });
    const b = loadConfig({}, { secretFile: file });
    expect(a.jwtSecret).toBe(b.jwtSecret);
    expect(readFileSync(file, 'utf8').trim()).toBe(a.jwtSecret);
  });
  it('requires JWT_SECRET in production', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' }, { secretFile: null })).toThrow(ConfigError);
  });
  it('uses the database from the URI or milkofresh', () => {
    expect(dbNameFromUri('mongodb://127.0.0.1:27017/dairy')).toBe('dairy');
    expect(dbNameFromUri('mongodb://127.0.0.1:27017')).toBe('milkofresh');
    expect(dbNameFromUri('mongodb+srv://u:p@cluster0.abc.mongodb.net/?retryWrites=true&w=majority')).toBe('milkofresh');
  });
});
