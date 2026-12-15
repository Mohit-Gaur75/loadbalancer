import type http from 'node:http';
import type net from 'node:net';

import { systemClock, type Clock } from '../utils/clock.js';
import { GatewayTimeoutError } from '../utils/errors.js';

export type TimeoutPhase = 'connect' | 'response' | 'idle';

export interface TimeoutManagerOptions {
  readonly connectTimeoutMs: number;
  readonly responseTimeoutMs: number;
  readonly idleSocketTimeoutMs: number;
  readonly clock?: Clock;
}

export interface AttachTimeoutTarget {
  readonly proxyReq: http.ClientRequest;
  readonly onTimeout: (
    error: PhasedGatewayTimeoutError,
    phase: TimeoutPhase,
    elapsedMs: number,
  ) => void;
}

export interface AttachedTimeoutController {
  readonly cleanup: () => void;
  readonly getPhase: () => TimeoutPhase | 'completed';
}

export class PhasedGatewayTimeoutError extends GatewayTimeoutError {
  public readonly phase: TimeoutPhase;
  public readonly elapsedMs: number;

  public constructor(phase: TimeoutPhase, elapsedMs: number) {
    const message =
      phase === 'connect'
        ? 'Upstream connect timed out'
        : phase === 'response'
          ? 'Upstream response timed out'
          : 'Upstream idle socket timed out';
    super(message);
    this.phase = phase;
    this.elapsedMs = elapsedMs;
  }
}

/**
 * Enforces phase-aware connect, response-header, and idle-socket timeouts on outbound
 * Node.js ClientRequests without leaving dangling timers after completion or abort.
 */
export class TimeoutManager {
  private readonly connectTimeoutMs: number;
  private readonly responseTimeoutMs: number;
  private readonly idleSocketTimeoutMs: number;
  private readonly clock: Clock;

  public constructor(options: TimeoutManagerOptions) {
    this.connectTimeoutMs = options.connectTimeoutMs;
    this.responseTimeoutMs = options.responseTimeoutMs;
    this.idleSocketTimeoutMs = options.idleSocketTimeoutMs;
    this.clock = options.clock ?? systemClock;
  }

  public attach(target: AttachTimeoutTarget): AttachedTimeoutController {
    const { proxyReq, onTimeout } = target;
    const startMs = this.clock.now();

    let phase: TimeoutPhase | 'completed' = 'connect';
    let cleanedUp = false;
    let connectTimer: NodeJS.Timeout | null = null;
    let responseTimer: NodeJS.Timeout | null = null;
    let attachedSocket: net.Socket | null = null;

    const clearAllTimers = (): void => {
      if (connectTimer !== null) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (responseTimer !== null) {
        clearTimeout(responseTimer);
        responseTimer = null;
      }
    };

    const detachSocketListeners = (): void => {
      if (attachedSocket !== null) {
        attachedSocket.off('connect', onSocketConnected);
        attachedSocket.off('secureConnect', onSocketConnected);
        attachedSocket = null;
      }
    };

    const cleanup = (): void => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      phase = 'completed';
      clearAllTimers();
      detachSocketListeners();
      proxyReq.setTimeout(0);
      proxyReq.off('socket', onSocket);
      proxyReq.off('response', onResponse);
      proxyReq.off('close', cleanup);
    };

    const triggerTimeout = (expiredPhase: TimeoutPhase): void => {
      if (cleanedUp) {
        return;
      }
      const elapsedMs = Math.max(0, this.clock.now() - startMs);
      cleanup();
      onTimeout(new PhasedGatewayTimeoutError(expiredPhase, elapsedMs), expiredPhase, elapsedMs);
    };

    const startResponsePhase = (): void => {
      if (cleanedUp || phase !== 'connect') {
        return;
      }
      if (connectTimer !== null) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      detachSocketListeners();
      phase = 'response';
      responseTimer = setTimeout(() => {
        triggerTimeout('response');
      }, this.responseTimeoutMs);
      responseTimer.unref();
    };

    const onSocketConnected = (): void => {
      startResponsePhase();
    };

    const onSocket = (socket: net.Socket): void => {
      if (cleanedUp || phase !== 'connect') {
        return;
      }
      attachedSocket = socket;
      if (!socket.connecting) {
        startResponsePhase();
        return;
      }
      const isTlsSocket =
        'encrypted' in socket && Boolean((socket as { encrypted?: boolean }).encrypted);
      if (isTlsSocket) {
        socket.once('secureConnect', onSocketConnected);
      } else {
        socket.once('connect', onSocketConnected);
      }
    };

    const onIdleTimeout = (): void => {
      triggerTimeout('idle');
    };

    const onResponse = (): void => {
      if (cleanedUp) {
        return;
      }
      clearAllTimers();
      detachSocketListeners();
      phase = 'idle';
      proxyReq.setTimeout(this.idleSocketTimeoutMs, onIdleTimeout);
    };

    connectTimer = setTimeout(() => {
      triggerTimeout('connect');
    }, this.connectTimeoutMs);
    connectTimer.unref();

    proxyReq.once('socket', onSocket);
    proxyReq.once('response', onResponse);
    proxyReq.once('close', cleanup);

    if (proxyReq.socket !== null) {
      onSocket(proxyReq.socket);
    }

    return {
      cleanup,
      getPhase: () => phase,
    };
  }
}
