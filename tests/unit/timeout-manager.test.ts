import { EventEmitter } from 'node:events';
import type http from 'node:http';
import type net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PhasedGatewayTimeoutError, TimeoutManager } from '../../src/resilience/timeout-manager.js';
import type { Clock } from '../../src/utils/clock.js';
import { GatewayTimeoutError } from '../../src/utils/errors.js';

class MockClientRequest extends EventEmitter {
  public socket: net.Socket | null = null;
  public timeoutMs = 0;
  public timeoutHandler: (() => void) | undefined;

  public setTimeout(msecs: number, callback?: () => void): this {
    this.timeoutMs = msecs;
    this.timeoutHandler = callback;
    return this;
  }

  public triggerIdleTimeout(): void {
    this.timeoutHandler?.();
  }
}

class MockSocket extends EventEmitter {
  public connecting: boolean;
  public encrypted?: boolean;

  public constructor(connecting: boolean, encrypted?: boolean) {
    super();
    this.connecting = connecting;
    if (encrypted !== undefined) {
      this.encrypted = encrypted;
    }
  }
}

function createSyncedFakeClock(initialMs = 10_000): Clock & { advance: (ms: number) => void } {
  let nowMs = initialMs;
  return {
    now: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
      vi.advanceTimersByTime(ms);
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('TimeoutManager', () => {
  it('fires connect timeout when socket fails to connect within connectTimeoutMs', () => {
    vi.useFakeTimers();
    const clock = createSyncedFakeClock();
    const manager = new TimeoutManager({
      connectTimeoutMs: 100,
      responseTimeoutMs: 500,
      idleSocketTimeoutMs: 1_000,
      clock,
    });

    const proxyReq = new MockClientRequest();
    const onTimeout = vi.fn();
    const attached = manager.attach({
      proxyReq: proxyReq as unknown as http.ClientRequest,
      onTimeout,
    });

    expect(attached.getPhase()).toBe('connect');

    const socket = new MockSocket(true);
    proxyReq.socket = socket as unknown as net.Socket;
    proxyReq.emit('socket', socket);

    clock.advance(99);
    expect(onTimeout).not.toHaveBeenCalled();

    clock.advance(1);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    const [err, phase, elapsedMs] = onTimeout.mock.calls[0] as [
      PhasedGatewayTimeoutError,
      string,
      number,
    ];
    expect(err).toBeInstanceOf(GatewayTimeoutError);
    expect(err).toBeInstanceOf(PhasedGatewayTimeoutError);
    expect(phase).toBe('connect');
    expect(elapsedMs).toBe(100);
    expect(attached.getPhase()).toBe('completed');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('transitions connect -> response on socket connect and fires response timeout if headers stall', () => {
    vi.useFakeTimers();
    const clock = createSyncedFakeClock();
    const manager = new TimeoutManager({
      connectTimeoutMs: 100,
      responseTimeoutMs: 250,
      idleSocketTimeoutMs: 1_000,
      clock,
    });

    const proxyReq = new MockClientRequest();
    const onTimeout = vi.fn();
    const attached = manager.attach({
      proxyReq: proxyReq as unknown as http.ClientRequest,
      onTimeout,
    });

    const socket = new MockSocket(true);
    proxyReq.emit('socket', socket);
    clock.advance(40);
    socket.connecting = false;
    socket.emit('connect');

    expect(attached.getPhase()).toBe('response');

    // Advancing past original connectTimeoutMs (100ms) must not trigger connect timeout
    clock.advance(200);
    expect(onTimeout).not.toHaveBeenCalled();

    // At 250ms into response phase, response timeout fires
    clock.advance(50);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(onTimeout.mock.calls[0]?.[1]).toBe('response');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('skips connect timer immediately when reusing a connected keep-alive socket', () => {
    vi.useFakeTimers();
    const clock = createSyncedFakeClock();
    const manager = new TimeoutManager({
      connectTimeoutMs: 50,
      responseTimeoutMs: 200,
      idleSocketTimeoutMs: 1_000,
      clock,
    });

    const proxyReq = new MockClientRequest();
    const onTimeout = vi.fn();
    const attached = manager.attach({
      proxyReq: proxyReq as unknown as http.ClientRequest,
      onTimeout,
    });

    const reusedSocket = new MockSocket(false);
    proxyReq.emit('socket', reusedSocket);
    expect(attached.getPhase()).toBe('response');

    clock.advance(199);
    expect(onTimeout).not.toHaveBeenCalled();

    clock.advance(1);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(onTimeout.mock.calls[0]?.[1]).toBe('response');
  });

  it('waits for secureConnect on TLS sockets and arms idleSocketTimeoutMs after response headers arrive', () => {
    vi.useFakeTimers();
    const clock = createSyncedFakeClock();
    const manager = new TimeoutManager({
      connectTimeoutMs: 100,
      responseTimeoutMs: 300,
      idleSocketTimeoutMs: 750,
      clock,
    });

    const proxyReq = new MockClientRequest();
    const onTimeout = vi.fn();
    const attached = manager.attach({
      proxyReq: proxyReq as unknown as http.ClientRequest,
      onTimeout,
    });

    const tlsSocket = new MockSocket(true, true);
    proxyReq.emit('socket', tlsSocket);
    // Plain 'connect' should not advance TLS socket until 'secureConnect'
    tlsSocket.emit('connect');
    expect(attached.getPhase()).toBe('connect');

    tlsSocket.emit('secureConnect');
    expect(attached.getPhase()).toBe('response');

    proxyReq.emit('response');
    expect(attached.getPhase()).toBe('idle');
    expect(proxyReq.timeoutMs).toBe(750);
    expect(vi.getTimerCount()).toBe(0);

    clock.advance(750);
    proxyReq.triggerIdleTimeout();
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(onTimeout.mock.calls[0]?.[1]).toBe('idle');
    expect(proxyReq.timeoutMs).toBe(0);
  });

  it('leaves zero dangling timers and ignores late events after idempotent cleanup()', () => {
    vi.useFakeTimers();
    const clock = createSyncedFakeClock();
    const manager = new TimeoutManager({
      connectTimeoutMs: 100,
      responseTimeoutMs: 300,
      idleSocketTimeoutMs: 500,
      clock,
    });

    const proxyReq = new MockClientRequest();
    const onTimeout = vi.fn();
    const attached = manager.attach({
      proxyReq: proxyReq as unknown as http.ClientRequest,
      onTimeout,
    });

    expect(vi.getTimerCount()).toBe(1);
    attached.cleanup();
    attached.cleanup(); // idempotent

    expect(attached.getPhase()).toBe('completed');
    expect(vi.getTimerCount()).toBe(0);
    expect(proxyReq.timeoutMs).toBe(0);

    clock.advance(5_000);
    expect(onTimeout).not.toHaveBeenCalled();
  });
});
