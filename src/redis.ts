import { createClient, type RedisClientType } from "redis";
import { randomUUID } from "node:crypto";

const redisUrl = process.env.REDIS_URL;
const instanceId = randomUUID();
let publisher: RedisClientType | undefined;
let subscriber: RedisClientType | undefined;

export async function connectRedis(): Promise<void> {
  if (!redisUrl || publisher) return;
  publisher = createClient({ url: redisUrl });
  publisher.on("error", error => console.error("Redis publisher error:", error));
  subscriber = publisher.duplicate();
  subscriber.on("error", error => console.error("Redis subscriber error:", error));
  await publisher.connect();
  await subscriber.connect();
  await subscriber.pSubscribe("tomato:order:*", (message, channel) => {
    const orderId = channel.slice("tomato:order:".length);
    if (!orderId) return;
    try {
      const envelope = JSON.parse(message) as { origin: string; event: { type: string; data: unknown } };
      if (envelope.origin === instanceId) return;
      const event = envelope.event;
      for (const listener of listeners.get(orderId) ?? []) listener(event);
    } catch (error) {
      console.error("Invalid realtime event from Redis:", error);
    }
  });
}

export async function closeRedis(): Promise<void> {
  const connections = [publisher, subscriber].filter((client): client is RedisClientType => Boolean(client?.isOpen));
  await Promise.all(connections.map(client => client.quit()));
  publisher = undefined;
  subscriber = undefined;
}

type Listener = (event: { type: string; data: unknown }) => void;
const listeners = new Map<string, Set<Listener>>();

export function subscribeOrder(orderId: string, listener: Listener): () => void {
  const group = listeners.get(orderId) ?? new Set<Listener>();
  group.add(listener);
  listeners.set(orderId, group);
  return () => {
    group.delete(listener);
    if (group.size === 0) listeners.delete(orderId);
  };
}

export function broadcastOrder(orderId: string, event: { type: string; data: unknown }): void {
  for (const listener of listeners.get(orderId) ?? []) listener(event);
  if (publisher?.isOpen) {
    void publisher.publish(`tomato:order:${orderId}`, JSON.stringify({ origin: instanceId, event }))
      .catch(error => console.error("Unable to publish realtime event:", error));
  }
}

export async function incrementRateLimit(key: string, windowMs: number): Promise<number> {
  if (!redisUrl) return 0;
  if (!publisher?.isOpen) throw new Error("Redis is configured but not connected.");
  const value = await publisher.incr(key);
  if (value === 1) await publisher.pExpire(key, windowMs);
  return value;
}
