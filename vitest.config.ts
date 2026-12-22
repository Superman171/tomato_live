import { defineConfig } from 'vitest/config';

// Files share one database and Redis, and each starts its own workers, so they run one at a time.
export default defineConfig({ test: { fileParallelism: false, testTimeout: 30_000, hookTimeout: 30_000 } });
