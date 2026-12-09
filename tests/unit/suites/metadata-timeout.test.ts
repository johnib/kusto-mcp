/**
 * #442: azure-kusto-data's cloud-metadata GET has no timeout, so an
 * unreachable cluster holds the connect deadline in the metadata step. The
 * step stays under that deadline only: telemetry shows working connects with
 * metadata_ms up to 14 s, so a shorter cap would break them. A deadline that
 * fires in this step gives timeout / metadata and a hint that names the
 * network causes.
 */
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';

let cloudInfo: () => Promise<unknown> = () => new Promise(() => {});
const metadataGets = jest.fn();
let cached: unknown = undefined;
jest.mock('azure-kusto-data', () => ({
  CloudSettings: {
    getCloudInfoForCluster: () => {
      metadataGets();
      return cloudInfo();
    },
    getFromCache: () => cached,
  },
  KustoConnectionStringBuilder: {
    withTokenCredential: (u: string) => `cs-${u}`,
  },
  Client: class {
    async execute() {
      return {};
    }
    close() {}
  },
  ClientRequestProperties: class {
    setClientTimeout() {}
  },
}));

const getToken = jest.fn(async () => ({
  token: 'mock-token',
  expiresOnTimestamp: Date.now() + 3600_000,
}));
jest.mock('../../../src/auth/token-credentials.js', () => ({
  ...jest.requireActual('../../../src/auth/token-credentials.js'),
  createTokenCredential: jest.fn(() => ({ getToken })),
}));

const probe = jest.fn(
  async (..._a: unknown[]): Promise<string | undefined> => undefined,
);
// The TCP check of the metadata step (#442). Default: the host answers.
let tcpCheck: (
  signal: AbortSignal,
) => Promise<boolean | undefined> = async () => true;
const tcpCalls = jest.fn();
jest.mock('../../../src/common/connection-hints.js', () => ({
  ...jest.requireActual('../../../src/common/connection-hints.js'),
  probeReachability: (...a: unknown[]) => probe(...(a as [])),
  tcpConnectsWithin: (_u: string, ms: number, signal: AbortSignal) => {
    tcpCalls(ms);
    return tcpCheck(signal);
  },
}));

import { KustoConnection } from '../../../src/operations/kusto/connection.js';
import { AuthenticationMethod } from '../../../src/types/config.js';

const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(exporter)],
});
const CLUSTER = 'https://10.255.255.1';

function start(connectionTimeout: number) {
  const conn = new KustoConnection({
    authMethod: AuthenticationMethod.AzureCli,
    connectionTimeout,
  });
  let settled: Error | 'ok' | undefined;
  const done = conn.initialize(CLUSTER, 'db').then(
    () => (settled = 'ok'),
    e => (settled = e as Error),
  );
  return { done, settled: () => settled };
}

function initSpan() {
  return exporter
    .getFinishedSpans()
    .find(s => s.name === 'mcp.connection.init')!;
}

// Every env var proxy-from-env reads, in both cases.
const PROXY_VARS = ['HTTPS', 'HTTP', 'ALL', 'NO'].flatMap(p => [
  `${p}_PROXY`,
  `${p.toLowerCase()}_proxy`,
]);
const savedEnv = Object.fromEntries(PROXY_VARS.map(k => [k, process.env[k]]));
function clearProxyEnv() {
  for (const k of PROXY_VARS) delete process.env[k];
}

describe('cloud-metadata step under the connect deadline (#442)', () => {
  beforeAll(() => provider.register());
  beforeEach(() => {
    jest.useFakeTimers();
    exporter.reset();
    getToken.mockClear();
    probe.mockReset();
    probe.mockImplementation(async () => undefined);
    cloudInfo = () => new Promise(() => {});
    tcpCheck = async () => true;
    tcpCalls.mockClear();
    metadataGets.mockClear();
    cached = undefined;
    clearProxyEnv();
  });
  afterEach(() => {
    jest.useRealTimers();
    clearProxyEnv();
  });
  afterAll(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v !== undefined) process.env[k] = v;
    }
  });

  test('a hung metadata GET to a host that answers TCP fails at the connect deadline with a network hint', async () => {
    const run = start(20000);
    await jest.advanceTimersByTimeAsync(19999);
    expect(run.settled()).toBeUndefined();
    await jest.advanceTimersByTimeAsync(1);
    await run.done;
    const err = run.settled() as Error;
    expect(err).toBeInstanceOf(Error);

    const attrs = initSpan().attributes;
    expect(attrs['kustomcp.connection.failure_category']).toBe('timeout');
    expect(attrs['kustomcp.connection.outcome']).toBe('timeout');
    expect(attrs['kustomcp.connection.failed_step']).toBe('metadata');
    expect(attrs['kustomcp.connection.timed_out']).toBe(true);
    expect(attrs['kustomcp.connection.duration_ms']).toBe(20000);
    // No token request was made, and no probe (the category is known).
    expect(getToken).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    // Telemetry carries no message text or the cluster address.
    for (const v of Object.values(attrs)) {
      if (typeof v === 'string') expect(v).not.toContain('10.255.255.1');
    }

    // The user hint names the likely network causes and the cluster URL.
    expect(err.message).toMatch(/Failed step: reaching the cluster/);
    expect(err.message).toContain(CLUSTER);
    expect(err.message).toMatch(/within 20s/);
    for (const word of [/VPN/, /private endpoint/, /proxy/, /DNS/]) {
      expect(err.message).toMatch(word);
    }
  });

  test('a slow metadata step (8 s) under a 20 s deadline still connects', async () => {
    cloudInfo = () =>
      new Promise(resolve =>
        setTimeout(
          () =>
            resolve({
              KustoServiceResourceId: 'https://kusto.kusto.windows.net',
              LoginMfaRequired: false,
            }),
          8000,
        ),
      );
    const run = start(20000);
    await jest.advanceTimersByTimeAsync(8000);
    await run.done;
    expect(run.settled()).toBe('ok');
    expect(getToken).toHaveBeenCalledTimes(1);
    const attrs = initSpan().attributes;
    expect(attrs['kustomcp.connection.outcome']).toBe('success');
    expect(attrs['kustomcp.connection.metadata_ms']).toBe(8000);
  });
  // A blackholed address: no TCP handshake within the short limit.
  const noAnswer = () =>
    (tcpCheck = () =>
      new Promise(resolve => setTimeout(() => resolve(false), 5000)));

  test('an unreachable cluster fails after 5 s with unreachable, not after 20 s', async () => {
    noAnswer();
    const run = start(20000);
    await jest.advanceTimersByTimeAsync(4999);
    expect(run.settled()).toBeUndefined();
    await jest.advanceTimersByTimeAsync(1);
    await run.done;
    const err = run.settled() as Error;
    expect(err).toBeInstanceOf(Error);
    expect(tcpCalls).toHaveBeenCalledWith(5000);

    const attrs = initSpan().attributes;
    expect(attrs['kustomcp.connection.failure_category']).toBe('unreachable');
    expect(attrs['kustomcp.connection.outcome']).toBe('network_error');
    expect(attrs['kustomcp.connection.failed_step']).toBe('metadata');
    expect(attrs['kustomcp.connection.timed_out']).toBe(false);
    expect(attrs['kustomcp.connection.duration_ms']).toBe(5000);
    expect(attrs['kustomcp.error.type']).toBe('ClusterUnreachableError');
    expect(getToken).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    for (const v of Object.values(attrs)) {
      if (typeof v === 'string') expect(v).not.toContain('10.255.255.1');
    }

    expect(err.message).toMatch(/Failed step: reaching the cluster/);
    expect(err.message).toMatch(/within 5s/);
    for (const word of [/VPN/, /private endpoint/, /proxy/]) {
      expect(err.message).toMatch(word);
    }

    // The SDK GET (no timeout, no cancel) never started, so nothing is
    // left running after the failure.
    expect(metadataGets).not.toHaveBeenCalled();
  });

  test('the metadata GET starts only after the TCP handshake answers', async () => {
    let answer: (v: boolean) => void = () => {};
    tcpCheck = () => new Promise(resolve => (answer = resolve));
    cloudInfo = async () => ({
      KustoServiceResourceId: 'https://kusto.kusto.windows.net',
      LoginMfaRequired: false,
    });
    const run = start(20000);
    await jest.advanceTimersByTimeAsync(1000);
    expect(metadataGets).not.toHaveBeenCalled();
    answer(true);
    await jest.advanceTimersByTimeAsync(0);
    await run.done;
    expect(run.settled()).toBe('ok');
    expect(metadataGets).toHaveBeenCalledTimes(1);
  });

  test('the connect deadline aborts a running check and starts no GET', async () => {
    let aborted = false;
    // DNS still runs when the deadline (3 s) fires.
    tcpCheck = signal =>
      new Promise(resolve => {
        signal.addEventListener('abort', () => {
          aborted = true;
          resolve(undefined);
        });
      });
    const run = start(3000);
    await jest.advanceTimersByTimeAsync(3000);
    await run.done;
    expect(aborted).toBe(true);
    expect(metadataGets).not.toHaveBeenCalled();
    expect(initSpan().attributes['kustomcp.connection.failure_category']).toBe(
      'timeout',
    );
  });

  test('cached cloud metadata skips the check (no request is sent)', async () => {
    cached = { KustoServiceResourceId: 'https://kusto.kusto.windows.net' };
    cloudInfo = async () => cached;
    const run = start(20000);
    await jest.advanceTimersByTimeAsync(0);
    await run.done;
    expect(run.settled()).toBe('ok');
    expect(tcpCalls).not.toHaveBeenCalled();
  });

  test('behind a proxy there is no TCP check, so the deadline applies', async () => {
    process.env.HTTPS_PROXY = 'http://127.0.0.1:3128';
    noAnswer();
    const run = start(20000);
    await jest.advanceTimersByTimeAsync(19999);
    expect(run.settled()).toBeUndefined();
    await jest.advanceTimersByTimeAsync(1);
    await run.done;
    expect(tcpCalls).not.toHaveBeenCalled();
    expect(initSpan().attributes['kustomcp.connection.failure_category']).toBe(
      'timeout',
    );
  });

  test('ALL_PROXY alone also skips the TCP check', async () => {
    process.env.ALL_PROXY = 'http://127.0.0.1:3128';
    noAnswer();
    const run = start(20000);
    await jest.advanceTimersByTimeAsync(20000);
    await run.done;
    expect(tcpCalls).not.toHaveBeenCalled();
    expect(initSpan().attributes['kustomcp.connection.failure_category']).toBe(
      'timeout',
    );
  });

  test('a proxy that NO_PROXY bypasses for the cluster keeps the TCP check', async () => {
    process.env.HTTPS_PROXY = 'http://127.0.0.1:3128';
    process.env.NO_PROXY = '10.255.255.1';
    noAnswer();
    const run = start(20000);
    await jest.advanceTimersByTimeAsync(5000);
    await run.done;
    expect(tcpCalls).toHaveBeenCalledWith(5000);
    expect(initSpan().attributes['kustomcp.connection.failure_category']).toBe(
      'unreachable',
    );
  });

  // An SDK metadata error has no code, so the post-failure probe names DNS.
  const dnsProbe = () => {
    tcpCheck = async () => undefined;
    cloudInfo = () => Promise.reject(new Error('cloud info failed'));
    probe.mockImplementation(async () => 'dns_resolution');
  };

  test('the post-failure probe hint follows NO_PROXY (direct route)', async () => {
    process.env.HTTPS_PROXY = 'http://127.0.0.1:3128';
    process.env.NO_PROXY = '10.255.255.1';
    dnsProbe();
    const run = start(20000);
    await jest.advanceTimersByTimeAsync(0);
    await run.done;
    expect((run.settled() as Error).message).toMatch(/Can't resolve/);
  });

  test('the post-failure probe hint ignores a direct probe behind ALL_PROXY', async () => {
    process.env.ALL_PROXY = 'http://127.0.0.1:3128';
    dnsProbe();
    const run = start(20000);
    await jest.advanceTimersByTimeAsync(0);
    await run.done;
    expect(probe).toHaveBeenCalled();
    expect((run.settled() as Error).message).not.toMatch(/Can't resolve/);
  });
});
