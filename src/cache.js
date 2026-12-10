import { createClient } from 'redis';

export async function openCache(url = process.env.REDIS_URL) {
  const ttl = 600;
  const entries = new Map();
  const client = url && createClient({ url, disableOfflineQueue: true,
    socket: { connectTimeout: 1800, reconnectStrategy: (tries) => tries < 3 ? 200 * (tries + 1) : false } });
  if (client) {
    client.on('error', () => {});
    try {
      await client.connect();
    } catch {
      console.warn('Redis unavailable. Student lookups will use the application cache.');
    }
  }
  const keyFor = (key) => `exam-seat:v1:${key}`;
  return {
    async get(key) {
      const value = entries.get(key);
      if (value?.until > Date.now()) return value.data;
      entries.delete(key);
      if (client?.isReady) {
        try {
          const remote = await client.get(keyFor(key));
          return remote ? JSON.parse(remote) : undefined;
        } catch {
          return undefined;
        }
      }
    },
    async set(key, data) {
      if (entries.size >= 12_000) entries.delete(entries.keys().next().value);
      entries.set(key, { until: Date.now() + ttl * 1000, data });
      if (client?.isReady) {
        try {
          await client.set(keyFor(key), JSON.stringify(data), { EX: ttl });
        } catch {
          // Local caching continues while Redis reconnects.
        }
      }
    },
    close() {
      if (client?.isOpen) client.destroy();
    },
  };
}
