import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';

import type { LogLevel } from '../types/config.types.js';

export type AppLogger = Logger;

export interface CreateLoggerOptions {
  readonly level?: LogLevel;
  readonly name?: string;
}

const REDACTED_PATHS: string[] = [
  'authorization',
  'token',
  'adminToken',
  'headers.authorization',
  'headers.cookie',
  'headers["set-cookie"]',
  'headers["x-api-key"]',
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["set-cookie"]',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
];

/**
 * Creates a structured JSON Pino logger with automatic redaction for sensitive headers and tokens.
 */
export function createLogger(
  options: CreateLoggerOptions = {},
  destination?: DestinationStream,
): AppLogger {
  const pinoOptions: LoggerOptions = {
    level: options.level ?? 'info',
    base: { service: 'nexuslb' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: REDACTED_PATHS,
      censor: '[REDACTED]',
    },
  };

  if (options.name !== undefined) {
    pinoOptions.name = options.name;
  }

  return destination !== undefined ? pino(pinoOptions, destination) : pino(pinoOptions);
}
