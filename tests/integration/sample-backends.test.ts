import { afterEach, describe, expect, it } from 'vitest';

import {
  createSampleBackend,
  type SampleBackendInstance,
} from '../../backend-servers/create-sample-backend.js';

const activeBackends: SampleBackendInstance[] = [];

async function launchBackend(id: string): Promise<{
  instance: SampleBackendInstance;
  baseUrl: string;
}> {
  const instance = createSampleBackend({ id, port: 0 });
  activeBackends.push(instance);
  const address = await instance.start();
  return {
    instance,
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
  };
}

afterEach(async () => {
  while (activeBackends.length > 0) {
    const server = activeBackends.pop();
    if (server !== undefined) {
      await server.stop();
    }
  }
});

describe('Sample backend servers integration', () => {
  it('starts multiple distinct backends and echoes server IDs and request details', async () => {
    const b1 = await launchBackend('backend-1');
    const b2 = await launchBackend('backend-2');
    const b3 = await launchBackend('backend-3');

    const [r1, r2, r3] = await Promise.all([
      fetch(`${b1.baseUrl}/orders?item=1`),
      fetch(`${b2.baseUrl}/orders?item=2`),
      fetch(`${b3.baseUrl}/orders?item=3`, { method: 'POST', body: 'hello-b3' }),
    ]);

    expect(r1.headers.get('x-backend-id')).toBe('backend-1');
    expect(r2.headers.get('x-backend-id')).toBe('backend-2');
    expect(r3.headers.get('x-backend-id')).toBe('backend-3');

    expect(await r1.json()).toMatchObject({ serverId: 'backend-1', pathname: '/orders' });
    expect(await r2.json()).toMatchObject({ serverId: 'backend-2', pathname: '/orders' });
    expect(await r3.json()).toMatchObject({
      serverId: 'backend-3',
      method: 'POST',
      body: 'hello-b3',
    });
  });

  it('toggles health endpoint status via /_control/health and supports /error, /slow, and /echo-stream', async () => {
    const { baseUrl } = await launchBackend('backend-1');

    const initialHealth = await fetch(`${baseUrl}/health`);
    expect(initialHealth.status).toBe(200);
    expect(await initialHealth.json()).toMatchObject({
      status: 'ok',
      serverId: 'backend-1',
      healthy: true,
    });

    const toggleOff = await fetch(`${baseUrl}/_control/health`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ healthy: false }),
    });
    expect(toggleOff.status).toBe(200);

    const unhealthy = await fetch(`${baseUrl}/health`);
    expect(unhealthy.status).toBe(503);

    const errorRes = await fetch(`${baseUrl}/error?status=502`);
    expect(errorRes.status).toBe(502);

    const slowRes = await fetch(`${baseUrl}/slow?ms=20`);
    expect(slowRes.status).toBe(200);
    expect(await slowRes.json()).toMatchObject({ serverId: 'backend-1', delayedMs: 20 });

    const streamRes = await fetch(`${baseUrl}/echo-stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'stream-payload',
    });
    expect(streamRes.status).toBe(200);
    expect(await streamRes.text()).toBe('stream-payload');
  });
});
