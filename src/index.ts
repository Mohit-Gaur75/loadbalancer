import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { loadConfig } from './config/config-loader.js';
import { createLogger } from './logging/logger.js';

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

if (isDirectExecution()) {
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
    'Configuration and logger initialized',
  );
}
