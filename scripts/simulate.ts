import { createHmac, randomUUID } from "node:crypto";

type Actor = { id: string; token: string };
type Actors = { riders: Actor[]; restaurants: Actor[]; customers: Actor[] };
type Order = { id: string; total: number };
type RiderOffer = { offer_id: string; order_id: string };

const MAX_ERRORS_TO_PRINT = 20;
const OFFER_POLL_INTERVAL_MS = 5_000;

class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>(resolve => this.waiters.push(resolve));
    } else {
      this.active++;
    }
    try {
      return await operation();
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.active--;
    }
  }
}

function positiveInt(name: string, value: string | undefined, fallback: number, max: number): number {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`${name} must be an integer from 1 to ${max}; received ${JSON.stringify(value)}.`);
  }
  return parsed;
}

function percentile(values: number[], fraction: number): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
}

function readConfig() {
  const baseUrl = process.env.BASE_URL ?? "http://127.0.0.1:3000";
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(baseUrl);
  } catch {
    throw new Error(`BASE_URL must be a valid HTTP(S) URL; received ${JSON.stringify(baseUrl)}.`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error("BASE_URL must use HTTP or HTTPS.");
  }

  const webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET;
  if (!webhookSecret) {
    throw new Error("PAYMENT_WEBHOOK_SECRET is required and must match the API server's webhook secret.");
  }

  const orders = positiveInt("ORDERS", process.env.ORDERS, 200, 50_000);
  const ordersPerSecond = process.env.ORDERS_PER_SECOND === undefined
    ? undefined
    : positiveInt("ORDERS_PER_SECOND", process.env.ORDERS_PER_SECOND, 1, 100);
  const simulateRiderAcceptanceValue = process.env.SIMULATE_RIDER_ACCEPTANCE;
  if (simulateRiderAcceptanceValue !== undefined
    && simulateRiderAcceptanceValue !== "true"
    && simulateRiderAcceptanceValue !== "false") {
    throw new Error("SIMULATE_RIDER_ACCEPTANCE must be true or false.");
  }
  const simulateRiderAcceptance = simulateRiderAcceptanceValue === "true";
  return {
    baseUrl: parsedUrl.origin,
    webhookSecret,
    orders,
    riders: positiveInt("RIDERS", process.env.RIDERS, 100, 500),
    customers: positiveInt("CUSTOMERS", process.env.CUSTOMERS, Math.min(orders, 500), 500),
    concurrency: positiveInt("CONCURRENCY", process.env.CONCURRENCY, 4, 20),
    pingIntervalMs: positiveInt("PING_INTERVAL_MS", process.env.PING_INTERVAL_MS, 5_000, 300_000),
    ordersPerSecond,
    simulateRiderAcceptance,
  };
}

const stats = {
  requests: 0,
  succeeded: 0,
  failed: 0,
  errors: 0,
  completedOrders: 0,
  failedOrders: 0,
  assignedOrders: 0,
  deliveredOrders: 0,
};
const errorDetails: string[] = [];
const requestDurations: number[] = [];
const orderDurations: number[] = [];

function recordError(context: string, error: unknown): void {
  stats.errors++;
  if (errorDetails.length < MAX_ERRORS_TO_PRINT) {
    const message = error instanceof Error ? error.message : String(error);
    errorDetails.push(`${context}: ${message}`);
  }
}

function responseMessage(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const value = body as { error?: { code?: unknown; message?: unknown } | string; message?: unknown };
  if (typeof value.error === "string") return value.error;
  if (value.error && typeof value.error === "object") {
    const code = typeof value.error.code === "string" ? value.error.code : undefined;
    const message = typeof value.error.message === "string" ? value.error.message : undefined;
    if (code && message) return `${code}: ${message}`;
    if (message || code) return message ?? code;
  }
  return typeof value.message === "string" ? value.message : undefined;
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  let config: ReturnType<typeof readConfig> | undefined;
  let requests: Semaphore | undefined;
  let stopping = false;
  let interrupted = false;
  let wakePinger: (() => void) | undefined;
  let pingLoop: Promise<void> | undefined;
  let locationTick = 0;
  let center = { lat: 40.7128, lng: -74.006 };
  let riders: Actor[] = [];
  let orderProductionDone = false;
  let productionFinishedAt = 0;
  const readyOrderIds = new Set<string>();
  const ordersInProgress = new Set<string>();
  const deliveredOrderIds = new Set<string>();

  const stop = () => {
    interrupted = true;
    stopping = true;
    wakePinger?.();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  const callApi = async <T>(
    method: string,
    path: string,
    body?: unknown,
    token?: string,
    rawBody?: string,
    extraHeaders: Record<string, string> = {},
  ): Promise<T> => {
    if (!config || !requests) throw new Error("API client was not initialized.");
    const headers: Record<string, string> = { ...extraHeaders };
    if (body !== undefined || rawBody !== undefined) headers["content-type"] = "application/json";
    if (token) headers.authorization = `Bearer ${token}`;
    return requests.run(async () => {
      const requestStartedAt = Date.now();
      stats.requests++;
      try {
        let response: Response;
        try {
          response = await fetch(new URL(path, `${config!.baseUrl}/`), {
            method,
            headers,
            body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
          });
        } catch (error) {
          stats.failed++;
          const detail = error instanceof Error ? error.message : String(error);
          throw new Error(`${method} ${path} could not reach the server: ${detail}`);
        }

        const text = await response.text();
        let data: unknown;
        if (text) {
          try {
            data = JSON.parse(text);
          } catch {
            data = text;
          }
        }
        if (!response.ok) {
          stats.failed++;
          const detail = responseMessage(data) ?? (typeof data === "string" ? data.slice(0, 300) : response.statusText);
          throw new Error(`${method} ${path} returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
        }
        stats.succeeded++;
        return data as T;
      } finally {
        requestDurations.push(Date.now() - requestStartedAt);
      }
    });
  };

  const pingRiders = async (): Promise<void> => {
    const tick = locationTick++;
    const width = Math.max(1, riders.length);
    await Promise.all(Array.from({ length: Math.min(config!.concurrency, width) }, async (_, worker) => {
      for (let index = worker; index < width; index += Math.min(config!.concurrency, width)) {
        const angle = tick * 0.31 + index * 0.17;
        const location = {
          lat: center.lat + Math.sin(angle) * 0.001,
          lng: center.lng + Math.cos(angle) * 0.001,
        };
        try {
          await callApi("POST", `/api/riders/${encodeURIComponent(riders[index].id)}/location`, location, riders[index].token);
        } catch (error) {
          recordError(`rider location ${index + 1}`, error);
        }
      }
    }));
  };

  try {
    config = readConfig();
    requests = new Semaphore(config.concurrency);
    console.log(`Tomato Live simulation → ${config.baseUrl}`);
    console.log(`Orders: ${config.orders}; riders: ${config.riders}; customers: ${config.customers}; concurrency: ${config.concurrency}`);
    if (config.ordersPerSecond) console.log(`Target order creation rate: ${config.ordersPerSecond}/second`);

    const actorResult = await callApi<Actors>("POST", "/api/eval/actors", {
      riders: config.riders,
      restaurants: 1,
      customers: config.customers,
      near: center,
      rider_capacity: 2,
    });
    const restaurant = actorResult.restaurants?.[0];
    riders = actorResult.riders ?? [];
    const customers = actorResult.customers ?? [];
    if (!restaurant?.id || !restaurant.token || riders.length !== config.riders || customers.length !== config.customers) {
      throw new Error("POST /api/eval/actors returned an incomplete actor list.");
    }

    await pingRiders();
    pingLoop = (async () => {
      while (!stopping) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(() => {
            wakePinger = undefined;
            resolve();
          }, config!.pingIntervalMs);
          wakePinger = () => {
            clearTimeout(timer);
            wakePinger = undefined;
            resolve();
          };
        });
        if (!stopping) await pingRiders();
      }
    })();

    const runId = randomUUID();
    let nextOrder = 0;
    const workerCount = Math.min(config.concurrency, config.orders);
    const workloadStartedAt = Date.now();
    const orderWorker = async () => {
      while (!stopping) {
        const index = nextOrder++;
        if (index >= config!.orders) return;
        if (config!.ordersPerSecond) {
          const scheduledAt = workloadStartedAt + index * 1000 / config!.ordersPerSecond;
          const waitMs = scheduledAt - Date.now();
          if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
        }
        const orderStartedAt = Date.now();
        try {
          const customer = customers[index % customers.length];
          const order = await callApi<Order>("POST", "/api/orders", {
            restaurant_id: restaurant.id,
            delivery_address: { lat: center.lat + 0.01, lng: center.lng + 0.01 },
            items: [{ name: `Simulation meal ${index + 1}`, quantity: 1, unit_price: 2500 }],
          }, customer.token, undefined, { "Idempotency-Key": `tomato-sim-${runId}-${index + 1}` });
          if (!order?.id || !Number.isSafeInteger(order.total)) {
            throw new Error("Order creation returned no order ID or a non-integer total.");
          }

          const event = {
            id: `tomato-sim-${runId}-${index + 1}`,
            type: "payment.succeeded",
            data: { order_id: order.id, amount: order.total },
          };
          const rawBody = JSON.stringify(event);
          const timestamp = Math.floor(Date.now() / 1000).toString();
          const signature = createHmac("sha256", config!.webhookSecret)
            .update(`${timestamp}.${rawBody}`)
            .digest("hex");
          await callApi("POST", "/api/payments/webhook", undefined, undefined, rawBody, {
            "X-Signature": `t=${timestamp},v1=${signature}`,
          });

          const restaurantToken = restaurant.token;
          await callApi("POST", `/api/orders/${encodeURIComponent(order.id)}/status`, { status: "ACCEPTED" }, restaurantToken);
          await callApi("POST", `/api/orders/${encodeURIComponent(order.id)}/status`, { status: "READY" }, restaurantToken);
          readyOrderIds.add(order.id);
          stats.completedOrders++;
          orderDurations.push(Date.now() - orderStartedAt);
        } catch (error) {
          stats.failedOrders++;
          recordError(`order ${index + 1}`, error);
        }
      }
    };

    const produceOrders = Promise.all(Array.from({ length: workerCount }, () => orderWorker())).then(() => {
      orderProductionDone = true;
      productionFinishedAt = Date.now();
    });
    if (config.simulateRiderAcceptance) {
      const acceptOffers = async () => {
        while (!orderProductionDone || deliveredOrderIds.size < stats.completedOrders) {
          if (orderProductionDone && Date.now() - productionFinishedAt > 120_000) {
            recordError("rider acceptance", new Error(
              `Timed out after accepting and delivering ${deliveredOrderIds.size} of ${stats.completedOrders} ready orders.`,
            ));
            return;
          }

          const pendingOffers = new Map<string, { rider: Actor; offerId: string; orderIds: Set<string> }>();
          await Promise.all(riders.map(async rider => {
            try {
              const result = await callApi<{ offers: RiderOffer[] }>(
                "GET", `/api/riders/${encodeURIComponent(rider.id)}/offers`, undefined, rider.token,
              );
              for (const offer of result.offers ?? []) {
                const key = `${rider.id}:${offer.offer_id}`;
                let group = pendingOffers.get(key);
                if (!group) {
                  group = { rider, offerId: offer.offer_id, orderIds: new Set() };
                  pendingOffers.set(key, group);
                }
                group.orderIds.add(offer.order_id);
              }
            } catch (error) {
              recordError(`offers for rider ${rider.id}`, error);
            }
          }));

          if (pendingOffers.size === 0) {
            await new Promise(resolve => setTimeout(resolve, OFFER_POLL_INTERVAL_MS));
            continue;
          }

          await Promise.all(Array.from(pendingOffers.values(), async group => {
            const orderIds = [...group.orderIds];
            if (orderIds.length === 0 || orderIds.some(orderId =>
              !readyOrderIds.has(orderId) || deliveredOrderIds.has(orderId) || ordersInProgress.has(orderId))) return;
            orderIds.forEach(orderId => ordersInProgress.add(orderId));
            try {
              await callApi(
                "POST",
                `/api/riders/${encodeURIComponent(group.rider.id)}/offers/${encodeURIComponent(group.offerId)}/accept`,
                undefined,
                group.rider.token,
              );
              stats.assignedOrders += orderIds.length;
              for (const orderId of orderIds) {
                await callApi(
                  "POST", `/api/orders/${encodeURIComponent(orderId)}/status`, { status: "PICKED_UP" }, group.rider.token,
                );
                await callApi(
                  "POST", `/api/orders/${encodeURIComponent(orderId)}/status`, { status: "DELIVERED" }, group.rider.token,
                );
                deliveredOrderIds.add(orderId);
                stats.deliveredOrders++;
              }
            } catch (error) {
              recordError(`accept offer ${group.offerId}`, error);
            } finally {
              orderIds.forEach(orderId => ordersInProgress.delete(orderId));
            }
          }));
          await new Promise(resolve => setTimeout(resolve, OFFER_POLL_INTERVAL_MS));
        }
      };
      await Promise.all([produceOrders, acceptOffers()]);
    } else {
      await produceOrders;
    }
  } catch (error) {
    recordError("setup", error);
  } finally {
    stopping = true;
    wakePinger?.();
    await pingLoop;
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }

  const seconds = ((Date.now() - startedAt) / 1000).toFixed(2);
  console.log("\nSimulation summary");
  console.log(`Orders completed: ${stats.completedOrders}${config ? ` / ${config.orders}` : ""}; failed workflows: ${stats.failedOrders}`);
  console.log(`Requests: ${stats.requests} attempted, ${stats.succeeded} successful, ${stats.failed} failed; errors: ${stats.errors}`);
  console.log(`Duration: ${seconds}s`);
  if (config && stats.completedOrders) {
    const durationSeconds = (Date.now() - startedAt) / 1000;
    console.log(`Completed workflow rate: ${(stats.completedOrders / durationSeconds).toFixed(2)} orders/second`);
    console.log(`Successful workflow latency: p50 ${percentile(orderDurations, 0.5)}ms; p95 ${percentile(orderDurations, 0.95)}ms`);
    console.log(`API request latency: p50 ${percentile(requestDurations, 0.5)}ms; p95 ${percentile(requestDurations, 0.95)}ms`);
    if (config.simulateRiderAcceptance) {
      console.log(`Rider assignments: ${stats.assignedOrders}; delivered: ${stats.deliveredOrders}`);
    }
  }
  if (errorDetails.length) {
    console.error("Errors:");
    for (const detail of errorDetails) console.error(`- ${detail}`);
    if (stats.errors > errorDetails.length) {
      console.error(`- …and ${stats.errors - errorDetails.length} more error(s).`);
    }
  }
  if (interrupted) {
    console.error("Simulation interrupted; in-flight requests were allowed to finish.");
    process.exitCode = 130;
  } else if (stats.errors > 0) {
    process.exitCode = 1;
  }
}

void main();
