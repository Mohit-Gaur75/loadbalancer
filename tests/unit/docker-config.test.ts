import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config/config-loader.js';

describe('Docker configuration file', () => {
  it('validates config/nexuslb.docker.yaml cleanly with container service hostnames', () => {
    const configPath = path.resolve(process.cwd(), 'config/nexuslb.docker.yaml');
    const config = loadConfig({ filePath: configPath, env: {} });

    expect(config.server.host).toBe('0.0.0.0');
    expect(config.metrics.host).toBe('0.0.0.0');
    expect(config.admin.host).toBe('0.0.0.0');
    expect(config.backends.map((b) => b.url)).toEqual([
      'http://backend-1:3001',
      'http://backend-2:3002',
      'http://backend-3:3003',
    ]);
    expect(config.security.allowedBackendHosts).toContain('backend-1');
    expect(config.security.allowedBackendHosts).toContain('backend-2');
    expect(config.security.allowedBackendHosts).toContain('backend-3');
  });
});
