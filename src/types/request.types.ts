import type { IncomingHttpHeaders } from 'node:http';

export type QueryParams = Readonly<Record<string, string | readonly string[]>>;

export interface RequestContext {
  readonly requestId: string;
  readonly method: string;
  readonly rawUrl: string;
  readonly pathname: string;
  readonly query: QueryParams;
  readonly headers: IncomingHttpHeaders;
  readonly clientIp: string;
  readonly startTimeNs: bigint;
}

export interface ParsedRequestDetails {
  readonly requestId: string;
  readonly method: string;
  readonly url: string;
  readonly pathname: string;
  readonly query: QueryParams;
  readonly headers: Record<string, string | readonly string[] | undefined>;
  readonly bodyBytes: number;
  readonly body: string;
}
