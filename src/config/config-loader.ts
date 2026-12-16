import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';

import type { NexusConfig } from '../types/config.types.js';
import { ConfigError } from '../utils/errors.js';
import { nexusConfigSchema } from './config-schema.js';
import { DEFAULT_CONFIG_PATH } from './default-config.js';

export interface LoadConfigOptions {
  readonly filePath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly allowMissingFile?: boolean;
  readonly cwd?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      const child = (value as Record<string, unknown>)[key];
      if (typeof child === 'object' && child !== null && !Object.isFrozen(child)) {
        deepFreeze(child);
      }
    }
  }
  return value;
}

function readYamlObject(resolvedPath: string, allowMissing: boolean): Record<string, unknown> {
  let rawContent: string;
  try {
    rawContent = fs.readFileSync(resolvedPath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' && allowMissing) {
      return {};
    }
    throw new ConfigError(`Failed to read configuration file at "${resolvedPath}"`, [], error);
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(rawContent) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown YAML parse error';
    throw new ConfigError(`Invalid YAML syntax in "${resolvedPath}": ${message}`, [message], error);
  }

  if (parsed === null || parsed === undefined) {
    return {};
  }

  if (!isPlainRecord(parsed)) {
    throw new ConfigError(`Configuration root in "${resolvedPath}" must be a YAML mapping/object`, [
      '<root>: Expected object',
    ]);
  }

  return parsed;
}

function applyEnvOverrides(
  baseConfig: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...baseConfig };

  const existingServer = isPlainRecord(result['server']) ? { ...result['server'] } : {};
  const existingLogging = isPlainRecord(result['logging']) ? { ...result['logging'] } : {};
  const existingMetrics = isPlainRecord(result['metrics']) ? { ...result['metrics'] } : {};
  const existingAdmin = isPlainRecord(result['admin']) ? { ...result['admin'] } : {};

  let serverModified = false;
  let loggingModified = false;
  let metricsModified = false;
  let adminModified = false;

  const envHost = env['NEXUSLB_HOST'];
  if (envHost !== undefined && envHost !== '') {
    existingServer['host'] = envHost;
    serverModified = true;
  }

  const envPort = env['NEXUSLB_PORT'];
  if (envPort !== undefined && envPort !== '') {
    existingServer['port'] = Number(envPort);
    serverModified = true;
  }

  const envLogLevel = env['NEXUSLB_LOG_LEVEL'];
  if (envLogLevel !== undefined && envLogLevel !== '') {
    existingLogging['level'] = envLogLevel;
    loggingModified = true;
  }

  const envMetricsHost = env['NEXUSLB_METRICS_HOST'];
  if (envMetricsHost !== undefined && envMetricsHost !== '') {
    existingMetrics['host'] = envMetricsHost;
    metricsModified = true;
  }

  const envMetricsPort = env['NEXUSLB_METRICS_PORT'];
  if (envMetricsPort !== undefined && envMetricsPort !== '') {
    existingMetrics['port'] = Number(envMetricsPort);
    metricsModified = true;
  }

  const envAdminHost = env['NEXUSLB_ADMIN_HOST'];
  if (envAdminHost !== undefined && envAdminHost !== '') {
    existingAdmin['host'] = envAdminHost;
    adminModified = true;
  }

  const envAdminPort = env['NEXUSLB_ADMIN_PORT'];
  if (envAdminPort !== undefined && envAdminPort !== '') {
    existingAdmin['port'] = Number(envAdminPort);
    adminModified = true;
  }

  if (serverModified || isPlainRecord(result['server'])) {
    result['server'] = existingServer;
  }
  if (loggingModified || isPlainRecord(result['logging'])) {
    result['logging'] = existingLogging;
  }
  if (metricsModified || isPlainRecord(result['metrics'])) {
    result['metrics'] = existingMetrics;
  }
  if (adminModified || isPlainRecord(result['admin'])) {
    result['admin'] = existingAdmin;
  }

  return result;
}

/**
 * Loads, merges environment overrides, validates with Zod, and returns an immutable NexusConfig.
 */
export function loadConfig(options: LoadConfigOptions = {}): NexusConfig {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();

  const envConfigPath = env['NEXUSLB_CONFIG_PATH'];
  const explicitPath = options.filePath ?? (envConfigPath !== '' ? envConfigPath : undefined);
  const targetPath = explicitPath ?? DEFAULT_CONFIG_PATH;
  const resolvedPath = path.resolve(cwd, targetPath);

  // Explicit paths must exist; default path may fall back if allowMissingFile is explicitly enabled.
  const allowMissing = options.allowMissingFile ?? false;
  const rawYaml = readYamlObject(resolvedPath, explicitPath === undefined && allowMissing);
  const merged = applyEnvOverrides(rawYaml, env);

  const validation = nexusConfigSchema.safeParse(merged);
  if (!validation.success) {
    const issues = validation.error.issues.map((issue) => {
      const issuePath = issue.path.length > 0 ? issue.path.join('.') : '<root>';
      return `${issuePath}: ${issue.message}`;
    });
    throw new ConfigError(
      `Configuration validation failed (${issues.join('; ')})`,
      issues,
      validation.error,
    );
  }

  return deepFreeze(validation.data);
}
