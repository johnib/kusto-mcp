import net from 'node:net';

/**
 * Bounded connection-failure categories (see classifyConnectionFailure). Also
 * used as a span attribute and metric label, so keep the set closed.
 */
export type ConnectionFailureCategory =
  | 'dns_resolution'
  | 'connection_refused'
  | 'tls'
  | 'timeout'
  | 'network'
  | 'unreachable'
  | 'http_4xx'
  | 'http_5xx'
  | 'authz'
  | 'auth'
  | 'throttled'
  | 'unknown';

export interface ConnectionHintInput {
  category: ConnectionFailureCategory;
  httpStatus?: number;
  /** Which step was running when the connect deadline fired. */
  timedOutStep?: 'metadata' | 'token' | 'cluster';
  /** Bounded token-acquisition result from captureIdentity (no messages). */
  tokenFailed: boolean;
  authStage?: string;
  aadsts?: string;
  /** Why `az` gave no token (AzReason), when az was tried. */
  azReason?: string;
  authMethod?: string;
  source: 'auto' | 'manual';
  clusterUrl: string;
  database: string;
  timeoutMs: number;
}

// AADSTS codes meaning the account or cluster belongs to another tenant.
/**
 * How long a TCP connection to the cluster may take to open in the metadata
 * step (#442). Only the TCP handshake counts, not DNS or the response, so a
 * slow but reachable metadata endpoint still gets the whole connect deadline.
 */
export const CLUSTER_CONNECT_TIMEOUT_MS = 5000;

const TENANT_MISMATCH_CODES = new Set(['AADSTS50020', 'AADSTS90072']);
// The az step asks for AZURE_TENANT_ID's tenant when it is set.
const TENANT_FIX =
  "set AZURE_TENANT_ID to the cluster's tenant id in the MCP server env (sign in there first: `az login --tenant <tenant-id>`)";
const AZ_TOKEN_CHECK =
  '`az account get-access-token --resource https://kusto.kusto.windows.net`';

function hostOf(clusterUrl: string): string {
  try {
    return new URL(clusterUrl).host;
  } catch {
    return clusterUrl;
  }
}

/**
 * Turn a classified connection failure into the failed step and one short fix
 * for the user/agent. Built only from bounded categories plus the cluster and
 * database the user configured; never from the error message. The text goes
 * into the tool result only — it is never put on a span or metric.
 */
export function connectionFailureHint(i: ConnectionHintInput): string {
  const urlSetting =
    i.source === 'auto' ? 'KUSTO_CLUSTER_URL' : 'the cluster_url argument';
  const dbSetting =
    i.source === 'auto' ? 'KUSTO_DEFAULT_DATABASE' : 'the database argument';
  const host = hostOf(i.clusterUrl);
  const waited =
    i.timeoutMs >= 1000
      ? `${Math.round(i.timeoutMs / 1000)}s`
      : `${i.timeoutMs}ms`;
  const status = i.httpStatus !== undefined ? ` (HTTP ${i.httpStatus})` : '';
  const hint = (step: string, fix: string) => `Failed step: ${step}. ${fix}`;
  const reach = 'reaching the cluster';
  const token = 'getting an Azure token';
  const database = 'opening the database';

  // A bad URL also breaks token acquisition, so network causes win.
  switch (i.category) {
    case 'dns_resolution':
      return hint(
        reach,
        `Can't resolve the cluster host ${host} – check ${urlSetting}.`,
      );
    case 'connection_refused':
      return hint(
        reach,
        `${host} refused the connection – check the host and port in ${urlSetting}.`,
      );
    case 'tls':
      return hint(
        reach,
        `TLS/certificate error talking to ${host}. If you are behind a proxy that inspects TLS, point NODE_EXTRA_CA_CERTS at its CA certificate.`,
      );
    case 'network':
      return hint(
        reach,
        `Network error talking to ${host} – check your network, VPN or proxy (HTTPS_PROXY).`,
      );
    case 'unreachable':
      return hint(
        reach,
        `No connection to ${host} within ${Math.round(CLUSTER_CONNECT_TIMEOUT_MS / 1000)}s – this machine cannot reach the cluster. Check your VPN, the cluster's private endpoint, your firewall or proxy (HTTPS_PROXY), and ${urlSetting}.`,
      );
    case 'timeout':
      if (i.timedOutStep === 'token') {
        return hint(
          token,
          `No token within ${waited} – check that ${AZ_TOKEN_CHECK} works and how long it takes. If it is slow, raise KUSTO_CONNECTION_TIMEOUT; if it fails, run \`az login\` again.`,
        );
      }
      // The first request to the cluster (cloud metadata) got no answer:
      // usually a network path problem, sometimes just a slow one (#442).
      if (i.timedOutStep === 'metadata') {
        return hint(
          reach,
          `No response from ${i.clusterUrl} within ${waited} – this machine may not reach the cluster. Check your VPN, the cluster's private endpoint, your proxy (HTTPS_PROXY), DNS for ${host}, and ${urlSetting}. If the cluster is reachable but slow, raise KUSTO_CONNECTION_TIMEOUT.`,
        );
      }
      return hint(
        reach,
        `No response from ${host} within ${waited} – check your network/VPN. If the cluster is slow to start, raise KUSTO_CONNECTION_TIMEOUT.`,
      );
  }

  if (i.tokenFailed || i.category === 'auth') {
    return hint(token, tokenFix(i, host, urlSetting));
  }

  switch (i.category) {
    case 'authz':
      if (i.httpStatus === 401) {
        return hint(
          database,
          `${host} rejected your token${status}: the cluster may be in another tenant – ${TENANT_FIX}, then connect again.`,
        );
      }
      return hint(
        database,
        `You are signed in but have no access to database '${i.database}' on ${host}${status} – ask its admin for the Viewer role.`,
      );
    case 'http_4xx':
      return hint(
        database,
        `${host} rejected the request${status} – check that database '${i.database}' (${dbSetting}) exists; names are case-sensitive.`,
      );
    case 'http_5xx':
      return hint(
        reach,
        `${host} returned a server error${status} – the cluster may be stopped or unhealthy. Check it in the Azure portal and retry.`,
      );
    case 'throttled':
      return hint(
        reach,
        `${host} is throttling requests${status} – wait a minute and connect again.`,
      );
    default:
      return hint(
        reach,
        `Couldn't connect to ${host} – check ${urlSetting}, your network/VPN, and that \`az login\` works.`,
      );
  }
}

function tokenFix(
  i: ConnectionHintInput,
  host: string,
  urlSetting: string,
): string {
  if (i.aadsts && TENANT_MISMATCH_CODES.has(i.aadsts)) {
    return `Your account is not in the cluster's tenant (${i.aadsts}) – ${TENANT_FIX}.`;
  }
  if (i.aadsts === 'AADSTS500011') {
    return `Azure AD does not know ${host} in your tenant (${i.aadsts}) – check ${urlSetting}, or ${TENANT_FIX}.`;
  }
  const code = i.aadsts ? ` (${i.aadsts})` : '';
  switch (i.azReason) {
    case 'not_found':
      return 'Azure CLI is not installed or not on PATH – install it (https://aka.ms/installazurecli), run `az login`, then connect again.';
    case 'not_logged_in':
      return 'Azure CLI is not signed in – run `az login`, then connect again.';
    case 'no_subscription':
      return 'Azure CLI is signed in but has no default subscription – run `az account list`, then `az account set --subscription <id>`, then connect again.';
    case 'expired':
      return `Your Azure sign-in expired or was revoked${code} – run \`az login\` again, then connect again.`;
    case 'mfa_required':
      return `Your sign-in needs MFA or a fresh login${code} – run \`az login\` again, then connect again.`;
    case 'tenant':
      return `Your account can't get a token in the cluster's tenant${code} – ${TENANT_FIX}.`;
    case 'timeout':
      return `Azure CLI did not return a token in time – check that ${AZ_TOKEN_CHECK} works and how long it takes. If it is slow, raise KUSTO_CONNECTION_TIMEOUT.`;
    case 'bad_response':
      return 'Azure CLI returned an unexpected response – update it (`az upgrade`), run `az login`, then connect again.';
  }
  switch (i.authStage) {
    case 'credential_unavailable':
      return i.authMethod === 'azure-cli'
        ? 'Azure CLI is not signed in (or not installed) – run `az login`, then connect again.'
        : 'No Azure credential was found – run `az login` (or set AZURE_TENANT_ID, AZURE_CLIENT_ID and AZURE_CLIENT_SECRET for a service principal), then connect again.';
    case 'interactive_required':
    case 'conditional_access':
      return 'Your sign-in needs MFA or a fresh login – run `az login` again, then connect again.';
    case 'invalid_grant':
      return 'Your Azure sign-in expired or was revoked – run `az login` again.';
    case 'consent_required':
      return 'Your tenant requires admin consent for this sign-in – ask your Azure AD admin, then run `az login` again.';
    case 'invalid_client':
      return 'The service principal credentials were rejected – check AZURE_CLIENT_ID, AZURE_TENANT_ID and the secret or certificate.';
    case 'invalid_scope':
      return `Azure AD rejected ${host} as a token audience – check ${urlSetting}.`;
    default:
      return `Couldn't get an Azure token for ${host} – run \`az login\` (or, if the cluster is in another tenant, ${TENANT_FIX}), then connect again.`;
  }
}

/** What the reachability probe saw (bounded; also a span attribute). */
export type ProbeResult =
  'reachable' | 'dns_resolution' | 'connection_refused' | 'inconclusive';

/**
 * azure-kusto-data rethrows network failures from its cloud-metadata lookup as
 * a plain Error with no code, so they classify as 'unknown'. Probe the host
 * with one TCP connect and map the socket error CODE (never a message) to a
 * category. Returns undefined when the host is reachable or the probe can't
 * tell (including its own timeout); `report` gets the finer ProbeResult.
 * Never throws.
 */
export function probeReachability(
  clusterUrl: string,
  timeoutMs: number,
  report?: (result: ProbeResult) => void,
): Promise<ConnectionFailureCategory | undefined> {
  return new Promise(resolve => {
    let settled = false;
    let socket: net.Socket | undefined;
    let timer: NodeJS.Timeout | undefined;
    const done = (result: ProbeResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        socket?.destroy();
      } catch {
        /* ignore */
      }
      try {
        report?.(result);
      } catch {
        /* telemetry only */
      }
      resolve(
        result === 'dns_resolution' || result === 'connection_refused'
          ? result
          : undefined,
      );
    };
    try {
      const url = new URL(clusterUrl);
      const port = Number(url.port) || (url.protocol === 'http:' ? 80 : 443);
      const host = url.hostname.replace(/^\[|\]$/g, '');
      timer = setTimeout(() => done('inconclusive'), timeoutMs);
      timer.unref?.();
      socket = net.connect({ host, port });
      socket.unref();
      socket.once('connect', () => done('reachable'));
      socket.once('error', (err: NodeJS.ErrnoException) => {
        switch (err?.code) {
          case 'ENOTFOUND':
          case 'EAI_AGAIN':
            return done('dns_resolution');
          case 'ECONNREFUSED':
            return done('connection_refused');
          default:
            return done('inconclusive');
        }
      });
    } catch {
      done('inconclusive');
    }
  });
}

/**
 * Whether a TCP connection to the cluster opens within `timeoutMs` (#442).
 * Only the TCP handshake counts: slow DNS stays under the connect deadline
 * alone. true:
 * it opened. false: no answer in time (a blackholed address, or a private
 * endpoint off VPN). undefined: another socket error, or `signal` aborted;
 * the metadata request then reports the cause. Never rejects.
 */
export function tcpConnectsWithin(
  clusterUrl: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<boolean | undefined> {
  return new Promise(resolve => {
    let settled = false;
    let socket: net.Socket | undefined;
    let timer: NodeJS.Timeout | undefined;
    const done = (result: boolean | undefined) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      try {
        socket?.destroy();
      } catch {
        /* ignore */
      }
      resolve(result);
    };
    const onAbort = () => done(undefined);
    const arm = () => {
      if (settled || timer) return;
      timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();
    };
    try {
      if (signal.aborted) return done(undefined);
      signal.addEventListener('abort', onAbort, { once: true });
      const url = new URL(clusterUrl);
      const port = Number(url.port) || (url.protocol === 'http:' ? 80 : 443);
      const host = url.hostname.replace(/^\[|\]$/g, '');
      socket = net.connect({ host, port });
      socket.unref();
      // An IP literal has no DNS step, so its clock starts now. For a host
      // name it starts when DNS answers.
      if (net.isIP(host)) arm();
      else socket.once('lookup', arm);
      socket.once('connect', () => done(true));
      // `on`, not `once`: a second socket error must not go unhandled.
      socket.on('error', () => done(undefined));
    } catch {
      done(undefined);
    }
  });
}
