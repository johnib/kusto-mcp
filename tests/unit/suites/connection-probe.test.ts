/**
 * #315: azure-kusto-data drops the socket error code on its cloud-metadata
 * lookup, so after an unclassified connect failure we probe the host once.
 * Uses the real probe (setup.ts mocks it for every other suite) against local
 * sockets only.
 */

import net from 'node:net';

const { probeReachability, tcpConnectsWithin } = jest.requireActual(
  '../../../src/common/connection-hints.js',
) as typeof import('../../../src/common/connection-hints.js');

function listen(): Promise<net.Server> {
  return new Promise(resolve => {
    const server = net.createServer(socket => socket.destroy());
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

describe('probeReachability (#315)', () => {
  test('a listening host is reachable (undefined)', async () => {
    const server = await listen();
    const { port } = server.address() as net.AddressInfo;
    try {
      await expect(
        probeReachability(`https://127.0.0.1:${port}`, 2000),
      ).resolves.toBeUndefined();
    } finally {
      server.close();
    }
  });

  test('a closed port is connection_refused', async () => {
    const server = await listen();
    const { port } = server.address() as net.AddressInfo;
    await new Promise(r => server.close(r));
    await expect(
      probeReachability(`https://127.0.0.1:${port}`, 2000),
    ).resolves.toBe('connection_refused');
  });

  test('an unresolvable host is dns_resolution', async () => {
    // RFC 6761: .invalid never resolves.
    await expect(
      probeReachability('https://kusto-mcp-probe.invalid', 5000),
    ).resolves.toBe('dns_resolution');
  });

  test('a malformed URL never throws', async () => {
    await expect(probeReachability('not a url', 100)).resolves.toBeUndefined();
  });
});

describe('tcpConnectsWithin (#442)', () => {
  const live = () => new AbortController().signal;

  test('a listening host connects (true)', async () => {
    const server = await listen();
    const { port } = server.address() as net.AddressInfo;
    try {
      await expect(
        tcpConnectsWithin(`https://127.0.0.1:${port}`, 2000, live()),
      ).resolves.toBe(true);
    } finally {
      server.close();
    }
  });

  test('a closed port is no decision (undefined), not unreachable', async () => {
    const server = await listen();
    const { port } = server.address() as net.AddressInfo;
    await new Promise(r => server.close(r));
    await expect(
      tcpConnectsWithin(`https://127.0.0.1:${port}`, 2000, live()),
    ).resolves.toBeUndefined();
  });

  test('no handshake within the limit is false', async () => {
    // A socket that never connects stands in for a blackholed address.
    const fake = Object.assign(new (require('node:events').EventEmitter)(), {
      unref: () => fake,
      destroy: jest.fn(),
    });
    const spy = jest.spyOn(net, 'connect').mockReturnValue(fake as never);
    try {
      await expect(
        tcpConnectsWithin('https://10.255.255.1', 50, live()),
      ).resolves.toBe(false);
      expect(fake.destroy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test('for a host name, slow DNS does not count against the limit', async () => {
    jest.useFakeTimers();
    const fake = Object.assign(new (require('node:events').EventEmitter)(), {
      unref: () => fake,
      destroy: jest.fn(),
    });
    const spy = jest.spyOn(net, 'connect').mockReturnValue(fake as never);
    try {
      let result: boolean | undefined | 'pending' = 'pending';
      void tcpConnectsWithin('https://slow-dns.example', 5000, live()).then(
        r => (result = r),
      );
      // DNS takes 8 s: the 5 s clock has not started yet.
      await jest.advanceTimersByTimeAsync(8000);
      expect(result).toBe('pending');
      fake.emit('lookup', null, '10.255.255.1', 4, 'slow-dns.example');
      await jest.advanceTimersByTimeAsync(4999);
      expect(result).toBe('pending');
      await jest.advanceTimersByTimeAsync(1);
      expect(result).toBe(false);
    } finally {
      spy.mockRestore();
      jest.useRealTimers();
    }
  });

  test('an abort stops the check (undefined) and closes the socket', async () => {
    const fake = Object.assign(new (require('node:events').EventEmitter)(), {
      unref: () => fake,
      destroy: jest.fn(),
    });
    const spy = jest.spyOn(net, 'connect').mockReturnValue(fake as never);
    const ac = new AbortController();
    try {
      const result = tcpConnectsWithin(
        'https://10.255.255.1',
        60000,
        ac.signal,
      );
      ac.abort();
      await expect(result).resolves.toBeUndefined();
      expect(fake.destroy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test('a malformed URL never throws', async () => {
    await expect(
      tcpConnectsWithin('not a url', 100, live()),
    ).resolves.toBeUndefined();
  });
});
