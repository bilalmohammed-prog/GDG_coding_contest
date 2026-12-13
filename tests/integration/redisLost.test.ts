// A Redis client that ends without our code closing it must be reported (the service
// then exits and Docker restarts it), and a client we close must not be.
import { describe, expect, it } from 'vitest';
import { createRedis } from '../../src/shared/redis.js';
import type { RedisRole } from '../../src/shared/redis.js';

function track() {
  const lost: RedisRole[] = [];
  return { lost, onLost: (role: RedisRole) => void lost.push(role) };
}

const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));

describe('createRedis: a client closed for good, not by us', () => {
  it('reports the ioredis race: connector closed while connecting -> status end', async () => {
    // Same path as the Sentinel failover race: the connector is closed during the
    // connection attempt, the attempt fails with "Connection is closed", and ioredis
    // sets `end` without retrying.
    const { lost, onLost } = track();
    const client = createRedis('command', undefined, onLost);
    (client as unknown as { connector: { disconnect(): void } }).connector.disconnect();
    await settle();
    expect(client.status).toBe('end');
    expect(lost).toEqual(['command']);
  });

  it('does not report quit()', async () => {
    const { lost, onLost } = track();
    const client = createRedis('limiter', undefined, onLost);
    await new Promise((r) => client.once('ready', r)); // limiter: no offline queue
    await client.ping();
    await client.quit();
    await settle();
    expect(client.status).toBe('end');
    expect(lost).toEqual([]);
  });

  it('does not report disconnect()', async () => {
    const { lost, onLost } = track();
    const client = createRedis('command', undefined, onLost);
    await client.ping();
    client.disconnect();
    await settle();
    expect(client.status).toBe('end');
    expect(lost).toEqual([]);
  });

  it('disconnect(true) reconnects and is not reported', async () => {
    const { lost, onLost } = track();
    const client = createRedis('command', undefined, onLost);
    await client.ping();
    client.disconnect(true);
    await settle(500);
    expect(await client.ping()).toBe('PONG');
    expect(lost).toEqual([]);
    client.disconnect();
  });
});
