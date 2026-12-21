import 'dotenv/config';
import { defineConfig } from 'prisma/config';

// Client generation runs at install time, before a database is configured.
const url = process.env.DIRECT_URL || process.env.DATABASE_URL;

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // Migrations should use Neon's direct connection when available; the app
  // can continue using the pooled/serverless DATABASE_URL at runtime.
  ...(url && { datasource: { url } }),
});
