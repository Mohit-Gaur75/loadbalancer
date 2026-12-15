import type {
  BackendAdminState,
  BackendHealthStatus,
  ResponseTimeStats,
} from '../backend/backend-status.js';

export type BackendProtocol = 'http:' | 'https:';

export interface BackendConfig {
  readonly id: string;
  readonly url: string;
  readonly weight: number;
}

export interface ParsedBackendEndpoint {
  readonly protocol: BackendProtocol;
  readonly host: string;
  readonly port: number;
  readonly basePath: string;
  readonly baseUrl: string;
}

export interface BackendPoolStats {
  readonly activeSockets: number;
  readonly freeSockets: number;
  readonly pendingRequests: number;
}

export interface BackendSnapshot {
  readonly id: string;
  readonly url: string;
  readonly protocol: BackendProtocol;
  readonly host: string;
  readonly port: number;
  readonly basePath: string;
  readonly weight: number;
  readonly healthStatus: BackendHealthStatus;
  readonly adminState: BackendAdminState;
  readonly activeRequests: number;
  readonly totalRequests: number;
  readonly successCount: number;
  readonly failureCount: number;
  readonly responseTimeStats: ResponseTimeStats;
  readonly lastHealthCheckAt: string | null;
}
