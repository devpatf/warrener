// e2e environment: dedicated test database, fast long-poll, no rate limits.
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://warrener:warrener@127.0.0.1:5434/warrener_test';
process.env.PUBLIC_URL = 'http://localhost:3300';
process.env.MASTER_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
process.env.JWT_SECRET = 'test-jwt-secret-that-is-long-enough-0123456789';
process.env.RATE_LIMIT_DISABLED = 'true';
process.env.NETMAP_HOLD_MS = '1500';
process.env.SWAGGER_ENABLED = 'false';
process.env.BOOTSTRAP_ADMIN_EMAIL = '';
process.env.BOOTSTRAP_ADMIN_PASSWORD = '';
