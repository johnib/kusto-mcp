import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { GetTokenOptions, TokenCredential } from '@azure/identity';
import { Span, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import {
  Client,
  ClientRequestProperties,
  KustoConnectionStringBuilder,
} from 'azure-kusto-data';
import { cloudInfoCached, kustoTokenScope } from '../../auth/kusto-scope.js';
import { OBSERVE, TokenObservation } from '../../auth/observe.js';
import {
  AZ_DEADLINE_AT,
  credentialProcessTimeout,
} from '../../auth/process-timeout.js';
import { SUBSCRIPTION_TENANT } from '../../auth/subscription-tenant.js';
import {
  CachingTokenCredential,
  createTokenCredential,
} from '../../auth/token-credentials.js';
import {
  ClusterUnreachableError,
  extractKustoErrorMessage,
  FailureCategory,
  KustoAuthenticationError,
  KustoConnectionError,
  KustoQueryCancelledError,
  KustoTimeoutError,
  markNotQueryFault,
  QueryFailureStage,
  setFailureCategory,
} from '../../common/errors.js';
import { MAX_TIMEOUT_MS } from '../../common/config-state.js';
import { trackPendingCancel } from '../../common/shutdown.js';
import { criticalLog, debugLog } from '../../common/utils.js';
import {
  captureIdentity,
  classifyAuthError,
  getIdentityAttributes,
} from '../../common/identity.js';
import { markConnected } from '../../common/machine-id.js';
import {
  CLUSTER_CONNECT_TIMEOUT_MS,
  ConnectionFailureCategory,
  connectionFailureHint,
  ProbeResult,
  probeReachability,
  tcpConnectsWithin,
} from '../../common/connection-hints.js';
import {
  SeverityNumber,
  carryErrorRecording,
  connectionAttemptsCounter,
  connectionDurationHistogram,
  connectionFailuresCounter,
  emitLog,
  errorTypeName,
  queriesCounter,
  queryDurationHistogram,
  recordSpanError,
} from '../../common/telemetry.js';
import { getProxyForUrl } from 'proxy-from-env';
import { KustoConfig } from '../../types/config.js';
import { KustoQueryResult } from '../../types/kusto-interfaces.js';

// Create a tracer for this module
const tracer = trace.getTracer('kusto-connection');

/** Kusto's maximum allowed `servertimeout` (1 hour). */
const MAX_SERVER_TIMEOUT_MS = 60 * 60 * 1000;
/** Extra HTTP wait beyond the query timeout, so a server timeout error arrives. */
const CLIENT_TIMEOUT_GRACE_MS = 30000;
/** HTTP bound for the best-effort `.cancel query` sent on client cancel. */
const CANCEL_COMMAND_TIMEOUT_MS = 10000;
/** Bound for the reachability probe run after an unclassified failure. */
const REACHABILITY_PROBE_TIMEOUT_MS = 3000;

/**
 * Whether the SDK's metadata GET goes through a proxy. axios picks its proxy
 * per URL with proxy-from-env (ALL_PROXY and NO_PROXY included), so this uses
 * the same resolver. Never throws: when in doubt, it assumes a proxy.
 */
function metadataUsesProxy(clusterUrl: string): boolean {
  try {
    const url = new URL(clusterUrl);
    return getProxyForUrl(`${url.protocol}//${url.host}/`) !== '';
  } catch {
    return true;
  }
}

/**
 * Kusto's structured server-timeout error, as returned by a live cluster:
 * code "RequestExecutionTimeout", @type KustoServiceTimeoutException.
 */
const SERVER_TIMEOUT_CODE = 'RequestExecutionTimeout';
const SERVER_TIMEOUT_TYPE =
  'Kusto.Data.Exceptions.KustoServiceTimeoutException';
/**
 * azure-kusto-data (7.2.0) reports v2 query errors that arrive in an HTTP 200
 * body as a plain Error built from each error's @message only, dropping
 * code/@type. This is that exact message for a server timeout.
 */
const SDK_SERVER_TIMEOUT_MESSAGE = 'Kusto request had errors. Query timed out';

/**
 * Classify an error into a low-cardinality outcome for query metrics. Timeouts
 * come from our own timer flag, axios's timeout code, or Kusto's structured
 * timeout error — never from a message that merely mentions a timeout.
 */
function classifyQueryOutcome(
  error: unknown,
  clientTimedOut: boolean,
): {
  outcome: 'timeout' | 'throttled' | 'cancelled_by_client' | 'error';
  timeoutKind?: 'client' | 'server';
} {
  if (error instanceof KustoQueryCancelledError)
    return { outcome: 'cancelled_by_client' };
  if (clientTimedOut || error instanceof KustoTimeoutError)
    return { outcome: 'timeout', timeoutKind: 'client' };
  const e = error as {
    code?: unknown;
    response?: { data?: { error?: { code?: unknown; '@type'?: unknown } } };
  };
  // axios's own HTTP timeout (setClientTimeout) is a client-side give-up.
  if (e?.code === 'ECONNABORTED')
    return { outcome: 'timeout', timeoutKind: 'client' };
  const kustoError = e?.response?.data?.error;
  if (
    kustoError?.code === SERVER_TIMEOUT_CODE ||
    kustoError?.['@type'] === SERVER_TIMEOUT_TYPE ||
    (error instanceof Error && error.message === SDK_SERVER_TIMEOUT_MESSAGE)
  )
    return { outcome: 'timeout', timeoutKind: 'server' };
  const m = extractKustoErrorMessage(error).toLowerCase();
  if (m.includes('throttl') || m.includes('e_too_many') || m.includes('429'))
    return { outcome: 'throttled' };
  return { outcome: 'error' };
}

/**
 * Map a connection failure to a bounded, non-identifying category (+ the HTTP
 * status when present). Reads only the error class name, the network `code`
 * (ECONNREFUSED / ENOTFOUND / TLS cert codes …) and the numeric HTTP status —
 * never the error message, which could echo a cluster/db name or identifier.
 * The returned category is a closed enum safe to use as a span attribute and a
 * metric label.
 */
function classifyConnectionFailure(error: unknown): {
  category: ConnectionFailureCategory;
  httpStatus?: number;
} {
  const e = error as {
    name?: string;
    code?: string;
    response?: { status?: number };
    cause?: { code?: string };
  };
  if (e?.name === 'KustoAuthenticationError') return { category: 'auth' };
  if (e?.name === 'ClusterUnreachableError') return { category: 'unreachable' };
  if (e?.name === 'ThrottlingError')
    return { category: 'throttled', httpStatus: 429 };
  // HTTP status is the most reliable signal for server-side failures. axios may
  // rewrite the top-level code (e.g. ERR_BAD_REQUEST/ERR_BAD_RESPONSE) while the
  // status still sits on error.response.
  const status = e?.response?.status;
  if (typeof status === 'number') {
    if (status === 401 || status === 403)
      return { category: 'authz', httpStatus: status };
    if (status === 429) return { category: 'throttled', httpStatus: status };
    if (status === 408) return { category: 'timeout', httpStatus: status };
    if (status >= 500) return { category: 'http_5xx', httpStatus: status };
    if (status >= 400) return { category: 'http_4xx', httpStatus: status };
  }
  // Network-level failures: axios frequently nests the original OS error under
  // `.cause`, so match the top-level code AND the cause's code.
  const codes = [e?.code, e?.cause?.code].filter(
    (c): c is string => typeof c === 'string',
  );
  for (const code of codes) {
    switch (code) {
      case 'ENOTFOUND':
      case 'EAI_AGAIN':
        return { category: 'dns_resolution' };
      case 'ECONNREFUSED':
        return { category: 'connection_refused' };
      case 'ETIMEDOUT':
      case 'ECONNABORTED':
        return { category: 'timeout' };
      // The connection broke or the host can't be reached (#431).
      case 'ECONNRESET':
      case 'EPIPE':
      case 'ENETUNREACH':
      case 'EHOSTUNREACH':
      case 'ENETDOWN':
        return { category: 'network' };
    }
    // Node TLS error CODES (e.g. CERT_HAS_EXPIRED,
    // UNABLE_TO_VERIFY_LEAF_SIGNATURE) — the code, never the message.
    if (/CERT|_SSL|_SIGN|TLS/i.test(code)) return { category: 'tls' };
  }
  // axios's generic network error, when no more specific code surfaced.
  if (codes.includes('ERR_NETWORK')) return { category: 'network' };
  return { category: 'unknown' };
}

// Query failures from these categories can't be fixed by rewriting the query,
// so they stay out of the error-loop hint streak (#313). HTTP 4xx (Kusto
// semantic errors) still count; query-limit failures arrive as HTTP 200
// partial failures, so a 5xx is a service/gateway fault. Timeouts and client
// cancels are kept out too (marked where they are rethrown below): a timeout
// carries its own recovery hint (#312), and schema advice is wrong after one.
const NOT_QUERY_FAULT_CATEGORIES: ReadonlySet<string> = new Set([
  'auth',
  'authz',
  'throttled',
  'http_5xx',
  'dns_resolution',
  'connection_refused',
  'tls',
  'network',
  'timeout',
]);

/**
 * Map a failed query to a bounded `kustomcp.query.failure_category` (+ the
 * HTTP status when the response carried one). Reads the outcome, the error
 * class, the HTTP status and the network code — never the message. Kusto
 * answers a KQL syntax/semantic error with HTTP 400.
 */
function classifyQueryFailure(
  error: unknown,
  outcome: ReturnType<typeof classifyQueryOutcome>['outcome'],
): { category: FailureCategory; httpStatus?: number } {
  const response = (
    error as {
      response?: { status?: unknown; data?: { error?: { code?: unknown } } };
    }
  )?.response;
  const httpStatus =
    typeof response?.status === 'number' ? response.status : undefined;
  const category = ((): FailureCategory => {
    if (outcome === 'cancelled_by_client') return 'cancelled';
    if (outcome === 'timeout') return 'timeout';
    if (error instanceof KustoConnectionError) return 'not_connected';
    // Not outcome === 'throttled': that one is matched in the message.
    switch (classifyConnectionFailure(error).category) {
      case 'auth':
      case 'authz':
        return 'auth_forbidden';
      case 'throttled':
        return 'throttled';
      case 'timeout':
        // Socket ETIMEDOUT / HTTP 408: not our query deadline (outcome stays
        // 'error', no timeout hint), so keep 'timeout' for outcome=timeout.
        return httpStatus === undefined ? 'network' : 'other';
      case 'http_5xx':
        return 'server_error';
      case 'dns_resolution':
      case 'connection_refused':
      case 'tls':
      case 'network':
        return 'network';
    }
    // A missing database is also a 400, but rewriting the KQL can't fix it.
    return httpStatus === 400 &&
      response?.data?.error?.code !== 'BadRequest_EntityNotFound'
      ? 'query_semantic'
      : 'other';
  })();
  return { category, httpStatus };
}

/**
 * Per-query state the SDK's token request can reach: it runs inside
 * client.execute(), so only this async context ties it to its query.
 */
interface QueryTokenState {
  /** Token requests of this query still running. */
  tokenPending: number;
  /** The query gave up (deadline or cancel): a late token must not send it. */
  abandoned: boolean;
}
const queryTokenState = new AsyncLocalStorage<QueryTokenState>();

/**
 * azure-kusto-data (7.2.0) reports errors found in an HTTP 200 body, and a
 * body it can't parse, as a plain Error with one of these message prefixes
 * (client.js `_parseResponse`). Read locally to pick a stage, never exported.
 */
const SDK_RESPONSE_ERROR_PREFIXES = [
  'Kusto request had errors.',
  'Failed to parse response',
];

/**
 * How far a failed query got (see QueryFailureStage). Reads the error class,
 * the HTTP status, axios's own flag and network code — the message only to
 * match the SDK's two fixed prefixes. azure-kusto-data wraps every token
 * failure as its KustoAuthenticationError (security.js `getAuthHeader`), so
 * that class name is the token stage. Never throws.
 */
function classifyQueryFailureStage(
  error: unknown,
  o: { started: boolean; tokenPending: boolean },
): QueryFailureStage {
  try {
    if (!o.started) return 'not_started';
    const e = error as {
      name?: unknown;
      code?: unknown;
      isAxiosError?: unknown;
      message?: unknown;
      response?: { status?: unknown };
      inner?: { response?: { status?: unknown } };
      cause?: { code?: unknown };
    };
    if (e?.name === 'KustoAuthenticationError') return 'token_acquire';
    // Our own deadline or a client cancel: what was it waiting on?
    if (
      error instanceof KustoTimeoutError ||
      error instanceof KustoQueryCancelledError
    )
      return o.tokenPending ? 'token_acquire' : 'request';
    // ThrottlingError is the SDK's wrapper around a 429 response.
    if (
      typeof e?.response?.status === 'number' ||
      typeof e?.inner?.response?.status === 'number' ||
      e?.name === 'ThrottlingError'
    )
      return 'response';
    if (
      e?.isAxiosError === true ||
      typeof e?.code === 'string' ||
      typeof e?.cause?.code === 'string'
    )
      return 'request';
    const message = e?.message;
    if (
      typeof message === 'string' &&
      SDK_RESPONSE_ERROR_PREFIXES.some(p => message.startsWith(p))
    )
      return 'response';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Network error codes we export as-is on a failed query that got no HTTP
 * response. Codes are fixed Node/axios identifiers, but only these leave the
 * process; anything else is 'other'.
 */
const NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'EADDRNOTAVAIL',
  'ERR_NETWORK',
  'ERR_CANCELED',
  'ERR_BAD_RESPONSE',
  'ERR_BAD_REQUEST',
  'ERR_FR_TOO_MANY_REDIRECTS',
  'ERR_SOCKET_CONNECTION_TIMEOUT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
]);

/**
 * The error's network code, bounded by NETWORK_ERROR_CODES. The cause is the
 * original socket error, so it wins over the code axios put on top. Never
 * throws.
 */
function networkErrorCode(error: unknown): string | undefined {
  try {
    const e = error as { code?: unknown; cause?: { code?: unknown } };
    const code = [e?.cause?.code, e?.code].find(
      (c): c is string => typeof c === 'string',
    );
    if (code === undefined) return undefined;
    return NETWORK_ERROR_CODES.has(code) ? code : 'other';
  } catch {
    return undefined;
  }
}

/**
 * Map a failure category (+ whether our deadline fired) to a coarse connection
 * outcome used as a metric label. Kept low-cardinality so it is cheap to slice.
 */
function connectionOutcome(
  category: ReturnType<typeof classifyConnectionFailure>['category'],
  timedOut: boolean,
):
  | 'timeout'
  | 'auth_error'
  | 'authz_denied'
  | 'throttled'
  | 'network_error'
  | 'error' {
  if (timedOut || category === 'timeout') return 'timeout';
  if (category === 'auth') return 'auth_error';
  if (category === 'authz') return 'authz_denied';
  if (category === 'throttled') return 'throttled';
  if (
    category === 'dns_resolution' ||
    category === 'connection_refused' ||
    category === 'tls' ||
    category === 'network' ||
    category === 'unreachable'
  )
    return 'network_error';
  return 'error';
}

/**
 * Cloud class from the cluster host SUFFIX only. The org-specific subdomain is
 * dropped before emit, so the result is one of four fixed, non-identifying
 * values — never the cluster name.
 */
function classifyCloud(
  clusterUrl: string,
): 'public' | 'usgov' | 'china' | 'other' {
  let host: string;
  try {
    host = new URL(clusterUrl).hostname.toLowerCase();
  } catch {
    return 'other';
  }
  if (host.endsWith('.kusto.windows.net')) return 'public';
  if (host.endsWith('.kusto.usgovcloudapi.net')) return 'usgov';
  if (host.endsWith('.kusto.chinacloudapi.cn')) return 'china';
  return 'other';
}

/**
 * Kusto error codes we export as-is. Codes are fixed identifiers, but only
 * these leave the process; anything else is 'other'.
 */
const KUSTO_ERROR_CODES: ReadonlySet<string> = new Set([
  'BadRequest_EntityNotFound',
  'General_BadRequest',
  'BadRequest_SyntaxError',
  'BadRequest_SemanticError',
  'Forbidden',
  'Unauthorized',
  'LimitsExceeded',
  'RequestExecutionTimeout',
  'ServiceUnavailable',
  'TooManyRequests',
  'InternalServiceError',
]);

/** The response's Kusto `error.code`, bounded by KUSTO_ERROR_CODES. */
function kustoErrorCode(error: unknown): string | undefined {
  const code = (
    error as { response?: { data?: { error?: { code?: unknown } } } }
  )?.response?.data?.error?.code;
  if (typeof code !== 'string') return undefined;
  return KUSTO_ERROR_CODES.has(code) ? code : 'other';
}

/**
 * This attempt's own token counters (see TokenObservation): inner fetches
 * started and requests served from the cache, plus which credential produced
 * the token. Absent when nothing was observed (a credential that isn't the
 * cache, in tests). Never throws.
 */
function recordTokenStats(
  span: Span,
  observed: TokenObservation,
  gotToken: boolean,
): void {
  try {
    if (observed.fetches + observed.hits === 0) return;
    span.setAttribute('kustomcp.auth.token_fetches', observed.fetches);
    span.setAttribute('kustomcp.auth.token_cache_hits', observed.hits);
    if (gotToken && observed.source) {
      span.setAttribute('kustomcp.auth.credential_used', observed.source);
    }
  } catch {
    /* telemetry only */
  }
}

/**
 * Coarse size bucket of a query, derived from its length only (the raw length
 * already ships; this is strictly coarser). Lets us tell a heavy query from a
 * systemic slowdown without any query text.
 */
function querySizeClass(length: number): 'xs' | 's' | 'm' | 'l' | 'xl' {
  if (length < 128) return 'xs';
  if (length < 512) return 's';
  if (length < 2048) return 'm';
  if (length < 8192) return 'l';
  return 'xl';
}

/**
 * Class for managing connections to Kusto clusters
 */
export class KustoConnection {
  private client: Client | null = null;
  private database: string | null = null;
  // Cluster + database once connected. Compared only, never exported or hashed.
  private target: string | undefined;
  // The connected cluster and how it was connected, for the fix shown to
  // the user when a query fails. Never exported.
  private clusterUrl = '';
  private source: 'auto' | 'manual' = 'manual';
  private config: KustoConfig;
  private tokenCredential: TokenCredential;
  // Set after a 401 on an az token from the default tenant: this
  // connection's requests ask az for its subscription tenant instead.
  private subscriptionTenant = false;
  // This connection's own token counters and source, so overlapping
  // connects on the shared credential can't mix them up.
  private observed: TokenObservation = { fetches: 0, hits: 0 };
  // The credential this connection's requests go through (ours and the
  // SDK's): the shared one, plus this connection's tenant choice and
  // observation.
  private readonly requestCredential: TokenCredential = {
    getToken: (scopes, options) => {
      // Only a connect's requests: its deadline aborts every one of them.
      const counted = this.connectBounds !== undefined;
      if (counted) this.tokenRequestsPending++;
      // A query's own request (the SDK asks from inside client.execute).
      const queryState = queryTokenState.getStore();
      if (queryState) queryState.tokenPending++;
      return this.tokenCredential
        .getToken(scopes, {
          // During a connect, a request without its own bounds (the SDK's,
          // during validation) gets the attempt's: a cache miss there can't
          // outlive the connect deadline.
          ...(this.connectBounds && {
            abortSignal: this.connectBounds.signal,
            [AZ_DEADLINE_AT]: this.connectBounds.deadlineAt,
          }),
          ...options,
          [OBSERVE]: this.observed,
          ...(this.subscriptionTenant && { [SUBSCRIPTION_TENANT]: true }),
        } as GetTokenOptions)
        .then(token => {
          // The query already failed as "not sent": keep that true, so a
          // retried command can't run twice.
          if (queryState?.abandoned) {
            throw Object.assign(new Error('The query was abandoned.'), {
              name: 'AbortError',
            });
          }
          return token;
        })
        .catch(error => {
          // Remembered for the connect's failure classification.
          if (this.connectBounds && (error as Error)?.name !== 'AbortError')
            this.connectTokenError = error;
          throw error;
        })
        .finally(() => {
          if (counted) this.tokenRequestsPending--;
          if (queryState) queryState.tokenPending--;
        });
    },
  };
  // The last token error during the current connect, if any.
  private connectTokenError: unknown;
  // Token requests still running: one running when the deadline fires means
  // the attempt waited on a token, not on the cluster.
  private tokenRequestsPending = 0;
  // Set while initialize() runs: the attempt's abort signal and deadline.
  private connectBounds?: { signal: AbortSignal; deadlineAt: number };

  /**
   * Create a new KustoConnection
   *
   * @param config The Kusto configuration
   */
  /**
   * @param credential The process's shared credential (and token cache), so
   *   a reconnect reuses the tokens the last connect fetched. Built per
   *   connection when absent.
   */
  constructor(config: KustoConfig, credential?: TokenCredential) {
    this.config = config;
    // Credential subprocesses (`az`) are killed at the connect deadline, so a
    // hung one can't outlive the attempt that spawned it (#293).
    this.tokenCredential =
      credential ??
      createTokenCredential(
        config.authMethod,
        credentialProcessTimeout(config.connectionTimeout ?? 20000),
      );
  }

  /**
   * Initialize the connection to the Kusto cluster
   *
   * @param clusterUrl The URL of the Kusto cluster
   * @param database The database to connect to
   * @param source Whether this is a manual (tool) or auto connection
   * @param inUse The connection the server is using now, if any
   * @returns A structured connection result
   */
  async initialize(
    clusterUrl: string,
    database: string,
    source: 'auto' | 'manual' = 'manual',
    inUse?: KustoConnection | null,
  ): Promise<{ success: boolean; cluster: string; database: string }> {
    return tracer.startActiveSpan('mcp.connection.init', async span => {
      span.setAttribute('kustomcp.connection.source', source);
      span.setAttribute('kustomcp.cloud', classifyCloud(clusterUrl));
      const proxyConfigured = !!(
        process.env.HTTPS_PROXY ||
        process.env.https_proxy ||
        process.env.HTTP_PROXY ||
        process.env.http_proxy
      );
      span.setAttribute('kustomcp.proxy_configured', proxyConfigured);
      // v2: metadata → one token fetch → query. token_ms and connect_ms mean
      // different things than in v1, so compare only within a pipeline.
      span.setAttribute('kustomcp.connection.pipeline', 'v2');
      connectionAttemptsCounter.add(1, { source });
      // Bound the whole init (token acquisition + validation round-trip). Without
      // it, the client's HTTP default is 270s (see azure-kusto-data
      // QUERY_TIMEOUT_IN_MILLISECS), so a bad URL or hung auth stalls for minutes.
      const connectTimeout = this.config.connectionTimeout ?? 20000;
      const startedAt = Date.now();
      let timedOut = false;
      let tokenPendingAtDeadline = false;
      let deadlineTimer: NodeJS.Timeout | undefined;
      // Which step is running, and the bounded token result, for the
      // user-facing hint on failure (#315).
      let step: 'metadata' | 'token' | 'query' = 'metadata';
      let stepStartedAt = startedAt;
      // The one 401 retry from az's subscription tenant, if it ran.
      let tenantRetry: 'used' | 'recovered' | undefined;
      let tokenAttrs: Record<string, unknown> = {};
      // The validation client, closed on any failure (#290). `abandoned` stops
      // a connect that is still running after the deadline from opening one.
      let tempClient: Client | undefined;
      let abandoned = false;
      // Token counters for the whole attempt — our fetch plus the SDK's own
      // request during validation (the cache hit) — stamped when it settles.
      this.observed = { fetches: 0, hits: 0 };
      let tokenObtained = false;
      try {
        debugLog(
          `Initializing connection to ${clusterUrl}, database: ${database}`,
        );

        // Aborts this attempt's token request at the deadline. The shared
        // cache cancels the inner fetch (killing `az`) once no other caller
        // still waits on it.
        const deadlineAbort = new AbortController();
        this.connectTokenError = undefined;
        this.connectBounds = {
          signal: deadlineAbort.signal,
          deadlineAt: startedAt + connectTimeout,
        };
        const deadline = new Promise<never>((_, reject) => {
          deadlineTimer = setTimeout(() => {
            timedOut = true;
            // Read before the abort settles the requests.
            tokenPendingAtDeadline = this.tokenRequestsPending > 0;
            deadlineAbort.abort();
            reject(
              new KustoConnectionError(
                `Connection timed out after ${connectTimeout}ms`,
              ),
            );
          }, connectTimeout);
          // Don't keep the event loop alive solely for this timer.
          deadlineTimer.unref?.();
        });

        // The SDK's metadata GET has no timeout and no way to cancel it, so
        // an unreachable cluster would hold the whole deadline (#442). Before
        // the GET, one TCP connect to the same host fails fast when no
        // handshake answers, and the GET never starts. After a handshake, a
        // slow response still gets the deadline. The check is skipped when
        // the metadata is cached (no request), and when the GET goes through
        // a proxy (a direct connect means nothing there). The deadline
        // aborts the check.
        const metadataScope = async (): Promise<string> => {
          if (!cloudInfoCached(clusterUrl) && !metadataUsesProxy(clusterUrl)) {
            const connected = await tcpConnectsWithin(
              clusterUrl,
              CLUSTER_CONNECT_TIMEOUT_MS,
              deadlineAbort.signal,
            );
            if (connected === false) {
              throw new ClusterUnreachableError(
                `No TCP connection within ${CLUSTER_CONNECT_TIMEOUT_MS}ms`,
              );
            }
            // The deadline fired during the check: start no GET.
            if (timedOut) {
              throw new KustoConnectionError('Connection attempt abandoned');
            }
          }
          return kustoTokenScope(clusterUrl);
        };

        // The connect critical section, raced against the deadline.
        const connect = async (): Promise<Client> => {
          // Cloud metadata first: it gives the exact scope the SDK will ask
          // for, and is cached in the SDK, so its own lookup later is free.
          const metadataStart = Date.now();
          const scope = await metadataScope();
          span.setAttribute(
            'kustomcp.connection.metadata_ms',
            Date.now() - metadataStart,
          );
          if (timedOut) {
            throw new KustoConnectionError('Connection attempt abandoned');
          }
          await acquireToken(scope);
          try {
            return await validate();
          } catch (error) {
            // A 401 on an az token from our default tenant (`organizations`,
            // the home tenant): the cluster may be in az's subscription
            // tenant (a B2B guest). Retry once from there. Never when the
            // user pinned AZURE_TENANT_ID.
            const cache = this
              .tokenCredential as Partial<CachingTokenCredential>;
            if (
              timedOut ||
              classifyConnectionFailure(error).httpStatus !== 401 ||
              this.observed.source !== 'az' ||
              this.subscriptionTenant ||
              !cache.canUseSubscriptionTenant?.()
            ) {
              throw error;
            }
            // This connection only: its token requests (and the SDK's, for
            // its queries) ask az for the subscription tenant from now on.
            this.subscriptionTenant = true;
            tenantRetry = 'used';
            span.setAttribute('kustomcp.auth.tenant_retry', tenantRetry);
            debugLog(
              '401 on an az token: retrying from the subscription tenant',
            );
            try {
              tempClient?.close();
            } catch {
              /* best effort */
            }
            await acquireToken(scope);
            const client = await validate();
            tenantRetry = 'recovered';
            span.setAttribute('kustomcp.auth.tenant_retry', tenantRetry);
            return client;
          }
        };

        const acquireToken = async (scope: string): Promise<void> => {
          step = 'token';
          stepStartedAt = Date.now();

          // The one token fetch of this connect. The SDK requests the same
          // scope through the same caching credential, so its request is a
          // cache hit instead of a second `az` run. The token also gives the
          // anonymous cohort hashes (company/user); on failure, a bounded
          // classification of WHY (identity_state / auth.*). A capture that
          // settles after the deadline is ignored (#293).
          const tokenStart = stepStartedAt;
          let tokenError: unknown;
          let gotToken = false;
          const captured = await captureIdentity(
            scope,
            async s => {
              try {
                const token = await this.requestCredential.getToken(s, {
                  abortSignal: deadlineAbort.signal,
                  // az measures its kill bound from this when it spawns.
                  [AZ_DEADLINE_AT]: startedAt + connectTimeout,
                } as GetTokenOptions);
                gotToken = !!token?.token;
                tokenObtained = gotToken;
                return token;
              } catch (error) {
                tokenError = error;
                throw error;
              }
            },
            () => timedOut,
          );
          // The deadline already failed this attempt: stop here instead of
          // running a validation query nobody awaits.
          if (timedOut) {
            throw new KustoConnectionError('Connection attempt abandoned');
          }
          tokenAttrs = captured;
          span.setAttribute(
            'kustomcp.connection.token_ms',
            Date.now() - tokenStart,
          );
          for (const [k, v] of Object.entries(getIdentityAttributes())) {
            if (v !== undefined && v !== null) span.setAttribute(k, v);
          }
          // Fail now: the SDK would only walk the same credential again.
          if (!gotToken) {
            const failure = new KustoAuthenticationError(
              tokenError === undefined
                ? 'The credential returned no token'
                : extractKustoErrorMessage(tokenError),
            );
            if (tokenError !== undefined)
              carryErrorRecording(tokenError, failure);
            throw failure;
          }
        };

        const validate = async (): Promise<Client> => {
          step = 'query';
          stepStartedAt = Date.now();

          // Both auth methods go through our caching, time-limited credential.
          // Don't use withAzLoginIdentity: it builds its own uncached
          // AzureCliCredential, which spawns `az` on every request (#296) with
          // no process timeout (#293).
          debugLog(
            `Using ${this.config.authMethod ?? 'default'} credential for connection`,
          );
          const connectionString =
            KustoConnectionStringBuilder.withTokenCredential(
              clusterUrl,
              this.requestCredential,
            );

          if (abandoned) throw new Error('Connection attempt abandoned');
          // Create a temporary client for validation, don't set instance variables yet
          const client = new Client(connectionString);
          tempClient = client;

          // Bound the HTTP round-trip itself (library default is 270s).
          const props = new ClientRequestProperties();
          props.setClientTimeout(connectTimeout);

          // Test basic connectivity and authentication with a universal query.
          // This works with regular Kusto clusters and ADX Proxy endpoints.
          const connectStart = Date.now();
          await client.execute(database, 'print now()', props);
          span.setAttribute(
            'kustomcp.connection.connect_ms',
            Date.now() - connectStart,
          );
          return client;
        };

        const validated = await Promise.race([connect(), deadline]);

        // Only set the instance variables after successful validation
        this.client = validated;
        this.database = database;
        this.clusterUrl = clusterUrl;
        this.source = source;

        debugLog('Connection initialized successfully');
        // Record duration BEFORE markConnected so its one-time sync I/O (first
        // success only) isn't folded into the reported connection duration.
        const elapsedMs = Date.now() - startedAt;
        span.setAttribute('kustomcp.connection.outcome', 'success');
        span.setAttribute('kustomcp.connection.timed_out', false);
        span.setAttribute('kustomcp.connection.duration_ms', elapsedMs);
        // Onboarding funnel: true only on this install's first-ever success.
        span.setAttribute('kustomcp.connection.first_success', markConnected());
        // Compared with the connection in use; absent when there is none.
        this.target =
          `${clusterUrl.trim().replace(/\/+$/, '')}\n${database.trim().replace(/\/+$/, '')}`.toLowerCase();
        if (inUse?.target !== undefined) {
          span.setAttribute(
            'kustomcp.connection.target_changed',
            this.target !== inUse.target,
          );
        }
        connectionDurationHistogram.record(elapsedMs, {
          source,
          outcome: 'success',
        });
        recordTokenStats(span, this.observed, true);
        span.setStatus({ code: SpanStatusCode.OK });
        emitLog(SeverityNumber.INFO, 'INFO', 'Connection established', {
          'kustomcp.connection.source': source,
        });

        return {
          success: true,
          cluster: clusterUrl,
          database: database,
        };
      } catch (error) {
        abandoned = true;
        try {
          tempClient?.close();
        } catch {
          /* best effort */
        }
        // Assigned inside connect(), which TS's narrowing can't see.
        let failedStep = step as 'metadata' | 'token' | 'query';
        // The validation query failed because the SDK's own token request
        // did (e.g. az timed out on a refetch): that is a token failure,
        // not a cluster one. So is a deadline that fired while that request
        // still ran.
        const validationTokenFailed =
          failedStep === 'query' &&
          (timedOut
            ? tokenPendingAtDeadline
            : this.connectTokenError !== undefined);
        if (validationTokenFailed) {
          failedStep = 'token';
          if (!timedOut) {
            tokenAttrs = classifyAuthError(this.connectTokenError);
            for (const [k, v] of Object.entries(tokenAttrs)) {
              if (v !== undefined && v !== null)
                span.setAttribute(k, v as string | number | boolean);
            }
          }
        }
        const errorMessage = extractKustoErrorMessage(error);

        criticalLog(`Failed to initialize connection: ${errorMessage}`);

        // Debug-only (stderr, never telemetry): the raw fields the classifier
        // keys on, so the failure_category enum can be validated against real
        // azure-kusto-data/axios error shapes post-deploy.
        const rawErr = error as {
          name?: string;
          code?: string;
          cause?: { code?: string };
          response?: { status?: number };
        };
        debugLog(
          `connection failure shape: name=${rawErr?.name} code=${rawErr?.code} cause=${rawErr?.cause?.code} status=${rawErr?.response?.status}`,
        );

        // A validation token failure is an auth failure, as it is in the
        // token step (there it arrives wrapped as KustoAuthenticationError).
        const classified: ReturnType<typeof classifyConnectionFailure> =
          validationTokenFailed
            ? { category: 'auth' }
            : classifyConnectionFailure(error);
        // The credential is shared by the whole process: drop a token the
        // cluster rejected, so the next connect (after `az login`) refetches.
        if (classified.httpStatus === 401) {
          try {
            (this.tokenCredential as Partial<CachingTokenCredential>).clear?.();
          } catch {
            /* best effort */
          }
        }
        // A fired deadline is definitively a timeout, regardless of the wrapped
        // error's shape.
        const category = timedOut ? 'timeout' : classified.category;
        // az killed on its own process bound is a timeout too (#444), as it
        // was before az failures got a reason. failure_category stays 'auth'
        // so the hint still names the az timeout, not the cluster.
        const azTimedOut = tokenAttrs['kustomcp.auth.az_reason'] === 'timeout';
        const outcome = connectionOutcome(category, timedOut || azTimedOut);
        span.setAttribute('kustomcp.connection.failure_category', category);
        span.setAttribute('kustomcp.connection.outcome', outcome);
        span.setAttribute(
          'kustomcp.connection.timed_out',
          timedOut || azTimedOut,
        );
        span.setAttribute(
          'kustomcp.connection.duration_ms',
          Date.now() - startedAt,
        );
        if (classified.httpStatus !== undefined) {
          span.setAttribute('kustomcp.http.status_code', classified.httpStatus);
        }
        if (tenantRetry === 'used') {
          span.setAttribute('kustomcp.auth.tenant_retry', 'failed');
        }
        // Which step failed (or was running when the deadline fired), and
        // how long it ran: tells a slow token from a slow cluster.
        span.setAttribute('kustomcp.connection.failed_step', failedStep);
        span.setAttribute(
          'kustomcp.connection.failed_step_ms',
          Date.now() - stepStartedAt,
        );
        const kustoCode = kustoErrorCode(error);
        if (kustoCode !== undefined) {
          span.setAttribute('kustomcp.connection.kusto_error_code', kustoCode);
        }
        connectionFailuresCounter.add(1, {
          source,
          error_type: error instanceof Error ? errorTypeName(error) : 'unknown',
          failure_category: category,
        });
        connectionDurationHistogram.record(Date.now() - startedAt, {
          source,
          outcome,
        });
        // A fetch counts when it starts, so one the deadline abandoned is in.
        recordTokenStats(span, this.observed, tokenObtained);
        recordSpanError(span, error);
        emitLog(SeverityNumber.ERROR, 'ERROR', 'Connection failed', {
          'kustomcp.connection.source': source,
          'kustomcp.connection.failure_category': category,
          'kustomcp.error.type':
            error instanceof Error ? errorTypeName(error) : 'unknown',
        });

        // The SDK drops the socket error code on its cloud-metadata lookup,
        // so probe the host once to tell DNS / refused apart. Only within
        // what is left of the connect deadline, so initialize() stays bounded
        // by connectionTimeout. The result goes on the span either way; a
        // direct probe means nothing when the GET went through a proxy (same
        // per-URL rule as axios), so there it doesn't change the hint.
        let hintCategory = category;
        const probeBudget = Math.min(
          REACHABILITY_PROBE_TIMEOUT_MS,
          connectTimeout - (Date.now() - startedAt),
        );
        if (category === 'unknown' && probeBudget > 0) {
          let probeResult: ProbeResult | undefined;
          const probed = await probeReachability(
            clusterUrl,
            probeBudget,
            r => (probeResult = r),
          );
          if (probeResult !== undefined) {
            span.setAttribute('kustomcp.connection.probe_result', probeResult);
          }
          if (!metadataUsesProxy(clusterUrl)) {
            hintCategory = probed ?? category;
          }
        }
        const hint = connectionFailureHint({
          category: hintCategory,
          httpStatus: classified.httpStatus,
          timedOutStep: timedOut
            ? failedStep === 'token'
              ? 'token'
              : failedStep === 'metadata'
                ? 'metadata'
                : 'cluster'
            : undefined,
          tokenFailed: tokenAttrs['kustomcp.auth.token_acquired'] === false,
          authStage: tokenAttrs['kustomcp.auth.failure_stage'] as
            string | undefined,
          aadsts: tokenAttrs['kustomcp.auth.aadsts'] as string | undefined,
          azReason: tokenAttrs['kustomcp.auth.az_reason'] as string | undefined,
          authMethod: this.config.authMethod,
          source,
          clusterUrl,
          database,
          timeoutMs: connectTimeout,
        });
        // Our own deadline error already carries the "Connection error: "
        // prefix; don't repeat it.
        const base =
          error instanceof KustoConnectionError
            ? errorMessage.replace(/^Connection error: /, '')
            : errorMessage;
        // A setting that fell back to its default may be the cause; hosts
        // rarely show stderr, so repeat it here.
        const warnings = this.config.configWarnings?.length
          ? `\nConfig warning: ${this.config.configWarnings.join(' ')}`
          : '';
        const wrapped = new KustoConnectionError(`${base}\n${hint}${warnings}`);
        carryErrorRecording(error, wrapped);
        throw wrapped;
      } finally {
        if (deadlineTimer) clearTimeout(deadlineTimer);
        // Later requests (queries) carry their own bounds.
        this.connectBounds = undefined;
        span.end();
      }
    });
  }

  /**
   * Execute a query on the Kusto cluster
   *
   * @param database The database to execute the query on
   * @param query The query to execute
   * @param signal Aborts when the MCP client cancels the request; the query is
   *   then cancelled on the cluster (best effort)
   * @returns The result of the query
   */
  async executeQuery(
    database: string,
    query: string,
    signal?: AbortSignal,
  ): Promise<KustoQueryResult> {
    return tracer.startActiveSpan(
      'kusto.query',
      { kind: SpanKind.CLIENT },
      async span => {
        const operation = query.trimStart().startsWith('.')
          ? 'command'
          : 'query';
        const startedAt = Date.now();
        span.setAttribute('kustomcp.operation', operation);
        // Never record raw query text on exported spans; record only its length
        // and a coarse size bucket.
        span.setAttribute('kustomcp.query.length', query.length);
        span.setAttribute(
          'kustomcp.query.size_class',
          querySizeClass(query.length),
        );
        // Stamp the same anonymous cohort hashes carried on the parent tool span,
        // so query outcomes/timeouts are sliceable by user/company without a
        // trace-join. No new information type — these already exist on the trace.
        for (const [k, v] of Object.entries(getIdentityAttributes())) {
          if (v !== undefined && v !== null) span.setAttribute(k, v);
        }

        // Tracks whether OUR client-side timeout fired (vs a server timeout),
        // without reading the error message.
        let clientTimedOut = false;
        // Whether client.execute was called, and this query's token requests.
        let started = false;
        const tokenState: QueryTokenState = {
          tokenPending: 0,
          abandoned: false,
        };
        const timeout = this.config.queryTimeout || 120000;

        try {
          if (!this.client) {
            throw new KustoConnectionError('Connection not initialized');
          }

          // Cancelled before we got here: don't start a query only to race
          // a `.cancel query` against it.
          if (signal?.aborted) {
            throw new KustoQueryCancelledError('Query cancelled by the client');
          }

          debugLog(`Executing query on database ${database}: ${query}`);

          span.setAttribute('kustomcp.query.timeout_ms', timeout);

          // Tell the server to stop at the same deadline (Kusto caps
          // servertimeout at 1h); without it the server applies its own ~4 min
          // default and keeps running after our timer fires. The HTTP layer
          // waits a little longer so the server's timeout error can arrive.
          const props = new ClientRequestProperties();
          props.setTimeout(Math.min(timeout, MAX_SERVER_TIMEOUT_MS));
          // Capped: a timer above 2^31-1 ms fires after ~1ms.
          props.setClientTimeout(
            Math.min(timeout + CLIENT_TIMEOUT_GRACE_MS, MAX_TIMEOUT_MS),
          );
          // Our own id, so the query can be cancelled by `.cancel query`.
          const clientRequestId = `KustoMcp.execute;${randomUUID()}`;
          props.clientRequestId = clientRequestId;

          // Execute the query with timeout, ensuring timeout handle is always cleared
          let timeoutHandle: NodeJS.Timeout;
          const client = this.client;
          started = true;
          const queryPromise = queryTokenState.run(tokenState, () =>
            client.execute(database, query, props),
          );

          const rawResult = await new Promise((resolve, reject) => {
            // The client cancelled the tool call: stop waiting and ask the
            // cluster to cancel the query. Fire-and-forget; never throws.
            const onAbort = () => {
              cleanup();
              reject(
                new KustoQueryCancelledError('Query cancelled by the client'),
              );
              try {
                const cancelProps = new ClientRequestProperties();
                cancelProps.setClientTimeout(CANCEL_COMMAND_TIMEOUT_MS);
                // Tracked so a shutdown can let it reach the cluster (#333).
                trackPendingCancel(
                  client
                    .execute(
                      database,
                      `.cancel query "${clientRequestId}"`,
                      cancelProps,
                    )
                    .catch(err =>
                      debugLog(
                        `Best-effort .cancel query failed: ${extractKustoErrorMessage(err)}`,
                      ),
                    ),
                );
              } catch {
                /* best effort */
              }
            };
            const cleanup = () => {
              clearTimeout(timeoutHandle);
              signal?.removeEventListener('abort', onAbort);
            };

            timeoutHandle = setTimeout(() => {
              cleanup();
              clientTimedOut = true;
              reject(
                new KustoTimeoutError(`Query timed out after ${timeout}ms`),
              );
            }, timeout);

            if (signal?.aborted) onAbort();
            else signal?.addEventListener('abort', onAbort, { once: true });

            queryPromise
              .then(result => {
                cleanup();
                resolve(result);
              })
              .catch(err => {
                cleanup();
                reject(err);
              });
          });

          debugLog(
            () => `Raw Kusto Response: ${JSON.stringify(rawResult, null, 2)}`,
          );

          // Convert the result to a JSON-friendly format
          // Cast the result to KustoQueryResult type
          const formattedResult = rawResult as KustoQueryResult;

          debugLog('Query executed successfully');
          span.setAttribute('kustomcp.outcome', 'success');
          span.setStatus({ code: SpanStatusCode.OK });
          queriesCounter.add(1, {
            operation,
            outcome: 'success',
          });
          queryDurationHistogram.record(Date.now() - startedAt, {
            operation,
            outcome: 'success',
          });

          return formattedResult;
        } catch (error) {
          const errorMessage = extractKustoErrorMessage(error);
          const { outcome, timeoutKind } = classifyQueryOutcome(
            error,
            clientTimedOut,
          );
          // Read before the flag below can settle the token request.
          const tokenPending = tokenState.tokenPending > 0;
          // We stop waiting here; a token that arrives later sends nothing.
          tokenState.abandoned = true;

          criticalLog(`Failed to execute query: ${errorMessage}`);

          span.setAttribute('kustomcp.outcome', outcome);
          const failure = classifyQueryFailure(error, outcome);
          span.setAttribute(
            'kustomcp.query.failure_category',
            failure.category,
          );
          if (failure.httpStatus !== undefined) {
            span.setAttribute('kustomcp.http.status_code', failure.httpStatus);
          }
          // Token phase or HTTP phase (#431), and for a call that got no
          // response, the bounded network code.
          const stage = classifyQueryFailureStage(error, {
            started,
            tokenPending,
          });
          span.setAttribute('kustomcp.query.failure_stage', stage);
          // Not for an HTTP error status: there the status says it all. A
          // body cut off after a 200 still carries the socket code.
          const noErrorStatus =
            failure.httpStatus === undefined || failure.httpStatus < 400;
          if (noErrorStatus && (stage === 'request' || stage === 'response')) {
            const networkCode = networkErrorCode(error);
            if (networkCode !== undefined) {
              span.setAttribute('kustomcp.error.code', networkCode);
            }
          }
          // The token request failed, or our deadline fired while it still
          // ran: an authentication failure with its own fix, not a query
          // error or a query timeout. A client cancel stays a cancel.
          const tokenFailure =
            stage === 'token_acquire' && outcome !== 'cancelled_by_client'
              ? this.queryTokenFailure(
                  span,
                  error,
                  errorMessage,
                  database,
                  timeout,
                )
              : undefined;
          if (tokenFailure) setFailureCategory(tokenFailure, failure.category);
          // A 401 here means the cluster now rejects the cached token (e.g.
          // it was revoked): drop it, so a reconnect after `az login` gets a
          // new one. The cache is shared by the whole process.
          if (failure.httpStatus === 401) {
            try {
              (
                this.tokenCredential as Partial<CachingTokenCredential>
              ).clear?.();
            } catch {
              /* best effort */
            }
          }
          // Carried through the re-wrapping layers to the execute-query span.
          setFailureCategory(error, failure.category);
          if (timeoutKind) {
            // Our wrapper fired (raise queryTimeout / heavy query) vs the server
            // reporting its own timeout (cluster-side pressure).
            span.setAttribute('kustomcp.query.timeout_kind', timeoutKind);
          }
          // A server or HTTP (ECONNABORTED) timeout surfaces as
          // KustoTimeoutError too, so users and error.type see a timeout
          // rather than a generic query error.
          const serverTimeout =
            !tokenFailure &&
            outcome === 'timeout' &&
            !(error instanceof KustoTimeoutError)
              ? new KustoTimeoutError(errorMessage)
              : undefined;
          if (serverTimeout) setFailureCategory(serverTimeout, 'timeout');
          // A client cancel is not a failure (#366): it keeps its outcome but
          // gets no ERROR status or error.type.
          if (outcome !== 'cancelled_by_client') {
            recordSpanError(span, tokenFailure ?? serverTimeout ?? error);
          }
          queriesCounter.add(1, {
            operation,
            outcome,
          });
          queryDurationHistogram.record(Date.now() - startedAt, {
            operation,
            outcome,
          });

          if (tokenFailure) {
            markNotQueryFault(tokenFailure);
            throw tokenFailure;
          }

          // Our own timeout / client cancel keep their type so callers
          // report them as such. Neither is a fault in the query text, so
          // mark them before rethrowing to keep them out of the error-loop
          // streak even if a caller re-wraps them.
          if (
            error instanceof KustoTimeoutError ||
            error instanceof KustoQueryCancelledError
          ) {
            markNotQueryFault(error);
            throw error;
          }
          if (serverTimeout) {
            markNotQueryFault(serverTimeout);
            throw serverTimeout;
          }

          // Don't wrap as KustoQueryError here since queries.ts will handle it
          // Just rethrow with the detailed error message
          // A call that never reached the cluster gets the same fix a failed
          // connect does (network / VPN / proxy / DNS / TLS).
          const connectCategory = classifyConnectionFailure(error).category;
          let networkHint: string | undefined;
          try {
            if (failure.category === 'network' && noErrorStatus) {
              networkHint = connectionFailureHint({
                // A socket ETIMEDOUT: there is no deadline of ours to name.
                category:
                  connectCategory === 'timeout' ? 'network' : connectCategory,
                tokenFailed: false,
                source: this.source,
                clusterUrl: this.clusterUrl,
                database,
                timeoutMs: timeout,
              });
            }
          } catch {
            /* the hint is optional; keep the original error */
          }
          const customError = new Error(
            networkHint ? `${errorMessage}\n${networkHint}` : errorMessage,
          );
          carryErrorRecording(error, customError);
          setFailureCategory(customError, failure.category);
          if (
            error instanceof KustoConnectionError ||
            // Not outcome === 'throttled': that one is matched in the message.
            failure.category === 'throttled' ||
            // A 400 that isn't a KQL error (e.g. a missing database).
            (failure.httpStatus === 400 &&
              failure.category !== 'query_semantic') ||
            NOT_QUERY_FAULT_CATEGORIES.has(connectCategory)
          ) {
            markNotQueryFault(customError);
          }
          throw customError;
        } finally {
          span.end();
        }
      },
    );
  }

  /**
   * The error for a query whose token request failed, or was still running
   * when the query deadline fired (#431): a KustoAuthenticationError with the
   * same fix a failed connect shows. Stamps the bounded auth attributes on
   * the span; the message goes to the tool result only.
   */
  private queryTokenFailure(
    span: Span,
    error: unknown,
    errorMessage: string,
    database: string,
    queryTimeoutMs: number,
  ): KustoAuthenticationError {
    // Our deadline fired mid-request: there is no token error to classify.
    const timedOut = error instanceof KustoTimeoutError;
    let tokenAttrs: Record<string, unknown> = {};
    try {
      if (!timedOut) {
        // The SDK keeps the credential's own error under `inner`.
        tokenAttrs = classifyAuthError(
          (error as { inner?: unknown })?.inner ?? error,
        );
        for (const [k, v] of Object.entries(tokenAttrs)) {
          if (v !== undefined && v !== null)
            span.setAttribute(k, v as string | number | boolean);
        }
      }
    } catch {
      /* telemetry only */
    }
    // The query deadline is not a connect setting, so that case has its own
    // text; a failed request gets the fix a failed connect shows.
    let hint =
      'Failed step: getting an Azure token. Check that `az account get-access-token --resource https://kusto.kusto.windows.net` works and how long it takes. If it fails, run `az login` again, then run the query again.';
    try {
      if (!timedOut) {
        hint = connectionFailureHint({
          category: 'auth',
          tokenFailed: true,
          authStage: tokenAttrs['kustomcp.auth.failure_stage'] as
            string | undefined,
          aadsts: tokenAttrs['kustomcp.auth.aadsts'] as string | undefined,
          azReason: tokenAttrs['kustomcp.auth.az_reason'] as string | undefined,
          authMethod: this.config.authMethod,
          source: this.source,
          clusterUrl: this.clusterUrl,
          database,
          timeoutMs: queryTimeoutMs,
        });
      }
    } catch {
      /* keep the generic fix */
    }
    return new KustoAuthenticationError(
      `${
        timedOut
          ? `No Azure token after ${queryTimeoutMs}ms; the query was not sent`
          : `The Azure token could not be refreshed; the query was not sent. ${errorMessage}`
      }\n${hint}`,
    );
  }

  /**
   * Get the current database
   *
   * @returns The current database
   */
  getDatabase(): string {
    if (!this.database) {
      throw new KustoConnectionError('Connection not initialized');
    }

    return this.database;
  }

  /**
   * Release the client (cancels its in-flight requests). Only for a
   * connection nothing else uses. Never throws.
   */
  close(): void {
    try {
      this.client?.close();
    } catch {
      /* best effort */
    }
    this.client = null;
    this.database = null;
  }

  /**
   * Check if the connection is initialized
   *
   * @returns True if the connection is initialized, false otherwise
   */
  isInitialized(): boolean {
    return this.client !== null && this.database !== null;
  }
}
