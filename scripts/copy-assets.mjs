import { copyFileSync, mkdirSync } from 'node:fs';
mkdirSync('server/dist/db', { recursive: true });
copyFileSync('server/src/db/schema.sql', 'server/dist/db/schema.sql');
