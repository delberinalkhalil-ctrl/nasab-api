import { buildApp } from './app.js';
import { config } from './config.js';
import { migrate } from './migrate.js';
// Shared hosting has no shell step for migrations, so apply pending ones at start (idempotent).
if (process.env.MIGRATE_ON_START !== '0')
    await migrate();
const app = await buildApp({ logger: true });
await app.listen({ port: config.port, host: '0.0.0.0' });
