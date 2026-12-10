import { createClient } from 'redis';

export async function openCache(url = process.env.REDIS_URL) {
  const ttl = 600;
  const entries = new Map();
  const channel = 'exam-desk:refresh:v1';
  const client = url && createClient({ url, disableOfflineQueue: true, commandsQueueMaxLength: 4096,
    socket: { connectTimeout: 1800, reconnectStrategy: (tries) => tries < 3 ? 200 * (tries + 1) : false } });
  let listener;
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
    get status() {
      return client?.isReady ? 'redis' : client ? 'redis-unavailable' : 'local-memory';
    },
    async subscribe(onRefresh) {
      if (!client?.isReady) return;
      listener = client.duplicate();
      listener.on('error', () => {});
      try {
        await listener.connect();
        await listener.subscribe(channel, onRefresh);
      } catch {
        if (listener.isOpen) listener.destroy();
      }
    },
    announce(tenant) {
      if (client?.isReady) client.publish(channel, tenant).catch(() => {});
    },
    async get(key) {
      const value = entries.get(key);
      if (value?.until > Date.now()) return value.data;
      entries.delete(key);
      if (client?.isReady) {
        let timeout;
        try {
          const remote = await Promise.race([
            client.withAbortSignal(AbortSignal.timeout(75)).get(keyFor(key)),
            new Promise((resolve) => { timeout = setTimeout(resolve, 75); }),
          ]);
          return remote ? JSON.parse(remote) : undefined;
        } catch {
          return undefined;
        } finally {
          clearTimeout(timeout);
        }
      }
    },
    set(key, data) {
      if (entries.size >= 12_000) entries.delete(entries.keys().next().value);
      entries.set(key, { until: Date.now() + ttl * 1000, data });
      if (client?.isReady) {
        client.set(keyFor(key), JSON.stringify(data), { EX: ttl }).catch(() => {});
      }
    },
    close() {
      if (listener?.isOpen) listener.destroy();
      if (client?.isOpen) client.destroy();
    },
  };
}
