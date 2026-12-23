import { describe, it, expect, beforeEach, vi } from 'vitest';

describe('Config', () => {
  beforeEach(() => {
    // Reset module cache to allow re-importing config
    vi.resetModules();
    process.env.DB_PASSWORD = 'test';
    process.env.JWT_SECRET = 'a'.repeat(16);
  });

  it('should load valid config', async () => {
    const { loadConfig } = await import('../src/config/index.js');
    const config = loadConfig();
    expect(config.port).toBe(3000);
    expect(config.db.host).toBe('localhost');
    expect(config.redis.url).toBe('redis://localhost:6379');
    expect(config.redis.keyPrefix).toBe('llmgw:');
  });

  it('should use custom port from env', async () => {
    process.env.PORT = '8080';
    const { loadConfig } = await import('../src/config/index.js');
    const config = loadConfig();
    expect(config.port).toBe(8080);
  });

  it('should default db pool size to 10 and read DB_POOL_SIZE from env', async () => {
    const { loadConfig } = await import('../src/config/index.js');
    expect(loadConfig().db.poolSize).toBe(10);

    vi.resetModules();
    process.env.DB_POOL_SIZE = '32';
    const { loadConfig: reload } = await import('../src/config/index.js');
    expect(reload().db.poolSize).toBe(32);
  });

  it('should reject out-of-range DB_POOL_SIZE', async () => {
    process.env.DB_POOL_SIZE = '9999';
    const { loadConfig } = await import('../src/config/index.js');
    expect(() => loadConfig()).toThrow();
  });

});
