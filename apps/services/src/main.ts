import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { LAYOUT, parseRole, storePath } from './roles.ts';
import { openStore } from './store.ts';

const role = parseRole(process.env.SERVICE_ROLE);
const dataRoot = process.env.DATA_DIR ?? '/data';
const port = Number(process.env.PORT ?? '8080');

const path = storePath(dataRoot, role);
const db = openStore(path);
db.exec('CREATE TABLE IF NOT EXISTS service_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');

const app = new Hono();
app.get('/health', (c) =>
  c.json({ service: role, user: LAYOUT[role].user, uid: process.getuid?.() ?? null, ok: true }),
);

serve({ fetch: app.fetch, port, hostname: '0.0.0.0' }, (info) => {
  console.log(`${role} listening on ${info.port}, store ${path}`);
});

const shutdown = () => {
  db.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
