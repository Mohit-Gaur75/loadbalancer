import {
  createSampleBackend,
  type SampleBackendInstance,
} from '../backend-servers/create-sample-backend.js';

const BACKEND_SPECS = [
  { id: 'backend-1', port: 3001 },
  { id: 'backend-2', port: 3002 },
  { id: 'backend-3', port: 3003 },
] as const;

async function main(): Promise<void> {
  const host = process.env['BACKEND_HOST'] ?? '127.0.0.1';
  const servers: SampleBackendInstance[] = BACKEND_SPECS.map((spec) =>
    createSampleBackend({ id: spec.id, host, port: spec.port }),
  );

  const addresses = await Promise.all(servers.map((server) => server.start()));
  for (let i = 0; i < servers.length; i += 1) {
    const server = servers[i];
    const addr = addresses[i];
    if (server !== undefined && addr !== undefined) {
      process.stdout.write(
        `[${server.id}] listening on http://${addr.address}:${String(addr.port)}\n`,
      );
    }
  }

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    process.stdout.write('Stopping all sample backend servers...\n');
    void Promise.all(servers.map((server) => server.stop())).then(() => {
      process.stdout.write('All sample backend servers stopped.\n');
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error: unknown) => {
  process.stderr.write(
    `Failed to start sample backends: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
