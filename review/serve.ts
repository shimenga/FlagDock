import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server';
const dataDir = await mkdtemp(join(tmpdir(), 'ctf-ui-review-'));
const app = await createApp({ dataDir, port: 4317 });
console.log(JSON.stringify({ url: 'http://127.0.0.1:4317', dataDir }));
process.on('SIGINT', async () => { await app.close(); process.exit(0); });
