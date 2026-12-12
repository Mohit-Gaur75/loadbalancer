import { z } from 'zod';

import { LOG_LEVELS, type NexusConfig } from '../types/config.types.js';
import { DEFAULT_CONFIG } from './default-config.js';

const serverConfigSchema = z
  .object({
    host: z
      .string()
      .trim()
      .min(1, 'server.host cannot be empty')
      .default(DEFAULT_CONFIG.server.host),
    port: z
      .number()
      .int('server.port must be an integer')
      .min(0, 'server.port must be >= 0')
      .max(65535, 'server.port must be <= 65535')
      .default(DEFAULT_CONFIG.server.port),
    requestTimeoutMs: z
      .number()
      .int()
      .positive('server.requestTimeoutMs must be > 0')
      .default(DEFAULT_CONFIG.server.requestTimeoutMs),
    headersTimeoutMs: z
      .number()
      .int()
      .positive('server.headersTimeoutMs must be > 0')
      .default(DEFAULT_CONFIG.server.headersTimeoutMs),
    keepAliveTimeoutMs: z
      .number()
      .int()
      .nonnegative('server.keepAliveTimeoutMs must be >= 0')
      .default(DEFAULT_CONFIG.server.keepAliveTimeoutMs),
    maxBodyBytes: z
      .number()
      .int()
      .positive('server.maxBodyBytes must be > 0')
      .default(DEFAULT_CONFIG.server.maxBodyBytes),
    shutdownTimeoutMs: z
      .number()
      .int()
      .positive('server.shutdownTimeoutMs must be > 0')
      .default(DEFAULT_CONFIG.server.shutdownTimeoutMs),
  })
  .strict()
  .refine((server) => server.headersTimeoutMs > server.keepAliveTimeoutMs, {
    message:
      'server.headersTimeoutMs must be greater than server.keepAliveTimeoutMs to avoid Node.js keep-alive race conditions',
    path: ['headersTimeoutMs'],
  });

const loggingConfigSchema = z
  .object({
    level: z.enum(LOG_LEVELS).default(DEFAULT_CONFIG.logging.level),
  })
  .strict();

export const nexusConfigSchema = z
  .object({
    server: serverConfigSchema.default(DEFAULT_CONFIG.server),
    logging: loggingConfigSchema.default(DEFAULT_CONFIG.logging),
  })
  .strict() satisfies z.ZodType<NexusConfig, z.ZodTypeDef, unknown>;
