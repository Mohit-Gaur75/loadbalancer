import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { loadConfig } from './config/config-loader.js';
import { createLogger } from './logging/logger.js';
import { ProxyServer } from './server/proxy-server.js';

export interface AppMetadata {
  readonly name: string;
  readonly version: string;
  readonly nodeVersion: string;
}

/**
 * Returns basic application metadata used during startup and health diagnostics.
 */
export function getAppMetadata(): AppMetadata {
  return {
    name: 'NexusLB',
    version: '0.1.0',
    nodeVersion: process.version,
  };
}

function isDirectExecution(): boolean {
  const entryPath = process.argv[1];
  if (!entryPath) {
    return false;
  }
  return import.meta.url === pathToFileURL(path.resolve(entryPath)).href;
}

async function bootstrap(): Promise<void> {
  const metadata = getAppMetadata();
  const config = loadConfig({ allowMissingFile: true });
  const logger = createLogger({ level: config.logging.level });

  logger.info(
    {
      version: metadata.version,
      nodeVersion: metadata.nodeVersion,
      host: config.server.host,
      port: config.server.port,
    },
    'Starting NexusLB HTTP server',
  );

  const server = new ProxyServer({
    config: config.server,
    logger,
  });

  await server.start();
}

if (isDirectExecution()) {
  bootstrap().catch((error: unknown) => {
    process.stderr.write(
      `Failed to start NexusLB: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
