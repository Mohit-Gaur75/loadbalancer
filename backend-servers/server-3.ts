import { runStandaloneBackend } from './create-sample-backend.js';

const port = Number(process.env['BACKEND_PORT'] ?? '3003');
const host = process.env['BACKEND_HOST'] ?? '127.0.0.1';

await runStandaloneBackend(import.meta.url, {
  id: 'backend-3',
  host,
  port,
});
