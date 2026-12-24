import { randomUUID } from "node:crypto";
import { db, isPostgresDatabase, query, transaction } from "./db";
import { distanceKm, publish } from "./tracking";

const OFFER_TTL_MS = 30_000;
const SEARCH_RADIUS_KM = Number(process.env.DISPATCH_RADIUS_KM ?? 8);
const MAX_RETRY_MS = 10_000;
const BATCH_RADIUS_KM = 2;
const BATCHING_ENABLED = process.env.ENABLE_ORDER_BATCHING !== "false";
const DISPATCH_WORKERS = Number(process.env.DISPATCH_WORKERS ?? 4);
if (!Number.isInteger(DISPATCH_WORKERS) || DISPATCH_WORKERS < 1 || DISPATCH_WORKERS > 32) {
  throw new Error("DISPATCH_WORKERS must be an integer between 1 and 32.");
}

export async function enqueueDispatch(orderId: string, delayMs = 0): Promise<void> {
  await query.run(`
    INSERT INTO dispatch_jobs(order_id,available_at,attempts) VALUES(?,?,0)
    ON CONFLICT(order_id) DO UPDATE SET available_at=excluded.available_at
  `, orderId, Date.now() + delayMs);
}

function enqueueDispatchSync(orderId: string, delayMs = 0): void {
  db.prepare(`
    INSERT INTO dispatch_jobs(order_id,available_at,attempts) VALUES(?,?,0)
    ON CONFLICT(order_id) DO UPDATE SET available_at=excluded.available_at
  `).run(orderId, Date.now() + delayMs);
}

function batchOrders(orderId: string): string[] {
  const first = db.prepare("SELECT restaurant_id,delivery_lat,delivery_lng FROM orders WHERE id=? AND status='READY' AND rider_id IS NULL")
    .get(orderId) as { restaurant_id: string; delivery_lat: number; delivery_lng: number } | undefined;
  if (!first || !BATCHING_ENABLED) return [orderId];
  const latitudeDelta = BATCH_RADIUS_KM / 111.32;
  const longitudeDelta = Math.min(180, BATCH_RADIUS_KM / Math.max(111.32 * Math.cos(first.delivery_lat * Math.PI / 180), 0.01));
  const peers = db.prepare(`
    SELECT id,delivery_lat,delivery_lng FROM orders
    WHERE restaurant_id=? AND id<>? AND status='READY' AND rider_id IS NULL
      AND delivery_lat BETWEEN ? AND ? AND delivery_lng BETWEEN ? AND ?
      AND NOT EXISTS (
        SELECT 1 FROM offer_orders oo JOIN offers f ON f.id=oo.offer_id
        WHERE oo.order_id=orders.id AND f.status='pending' AND f.expires_at>?
      )
    ORDER BY id LIMIT 50
  `).all(first.restaurant_id, orderId, first.delivery_lat - latitudeDelta, first.delivery_lat + latitudeDelta,
    first.delivery_lng - longitudeDelta, first.delivery_lng + longitudeDelta, Date.now()) as
    Array<{ id: string; delivery_lat: number; delivery_lng: number }>;
  const peer = peers.map(candidate => ({
    candidate,
    distance: distanceKm(first.delivery_lat, first.delivery_lng, candidate.delivery_lat, candidate.delivery_lng),
  })).filter(item => item.distance <= BATCH_RADIUS_KM).sort((a, b) => a.distance - b.distance)[0];
  return peer ? [orderId, peer.candidate.id] : [orderId];
}

function demandMultiplier(now: number): number {
  const ready = db.prepare("SELECT COUNT(*) AS count FROM (SELECT order_id FROM dispatch_jobs LIMIT 1000)")
    .get() as { count: number };
  const online = db.prepare("SELECT COUNT(*) AS count FROM users WHERE role='rider' AND last_seen_at>=?")
    .get(now - 60_000) as { count: number };
  const ratio = ready.count / Math.max(online.count, 1);
  return Math.min(2, 1 + Math.max(0, ratio - 1) * 0.25);
}

function isDispatchClaimConflict(error: unknown): error is Error & { code: string; constraint?: string } {
  if (!(error instanceof Error) || typeof error !== "object") return false;
  const databaseError = error as Error & { code?: unknown; constraint?: unknown };
  return databaseError.code === "40P01"
    || (databaseError.code === "23505"
      && (databaseError.constraint === "offers_one_pending_per_rider"
        || databaseError.constraint === "offer_orders_one_pending_per_order"));
}

async function retryDispatchClaim(orderId: string, error: Error & { code: string; constraint?: string }, now: number): Promise<void> {
  const job = await query.get<{ attempts: number }>("SELECT attempts FROM dispatch_jobs WHERE order_id=?", orderId);
  if (!job) return;
  const attempts = job.attempts + 1;
  const delayMs = Math.min(MAX_RETRY_MS, 100 * 2 ** Math.min(attempts, 7));
  await query.run("UPDATE dispatch_jobs SET available_at=?,attempts=? WHERE order_id=?",
    now + delayMs, attempts, orderId);
  console.warn(`Dispatch job ${orderId} hit concurrent claim conflict (${error.constraint ?? error.code}); retrying in ${delayMs} ms.`);
}

function chooseRider(orderId: string, now: number, batchSize: number): { rider: { id: string }; surgeMultiplier: number } | undefined {
  const order = db.prepare("SELECT restaurant_id FROM orders WHERE id=? AND status='READY'").get(orderId) as { restaurant_id: string } | undefined;
  if (!order) return undefined;
  const restaurant = db.prepare("SELECT lat,lng FROM users WHERE id=?").get(order.restaurant_id) as { lat: number | null; lng: number | null };
  if (restaurant.lat === null || restaurant.lng === null) return undefined;
  const latitudeDelta = SEARCH_RADIUS_KM / 111.32;
  const longitudeDelta = Math.min(180, SEARCH_RADIUS_KM / Math.max(111.32 * Math.cos(restaurant.lat * Math.PI / 180), 0.01));
  const surgeMultiplier = demandMultiplier(now);
  const riders = db.prepare(`
    SELECT u.id,u.lat,u.lng,u.capacity,
      (SELECT COUNT(*) FROM orders o WHERE o.rider_id=u.id AND o.status IN ('READY','PICKED_UP')) AS load
    FROM users u
    JOIN rider_geo_keys k ON k.rider_id=u.id
    JOIN rider_geo g ON g.id=k.id
    WHERE u.role='rider' AND u.last_seen_at >= ? AND u.lat IS NOT NULL AND u.lng IS NOT NULL
      AND g.min_lat <= ? AND g.max_lat >= ? AND g.min_lng <= ? AND g.max_lng >= ?
      AND u.capacity - (SELECT COUNT(*) FROM orders o WHERE o.rider_id=u.id AND o.status IN ('READY','PICKED_UP')) >= ?
      AND NOT EXISTS (SELECT 1 FROM offer_orders oo JOIN offers f ON f.id=oo.offer_id WHERE oo.order_id=? AND f.rider_id=u.id)
      AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.rider_id=u.id AND f.status='pending' AND f.expires_at>?)
  `).all(
    now - 60_000,
    restaurant.lat + latitudeDelta, restaurant.lat - latitudeDelta,
    restaurant.lng + longitudeDelta, restaurant.lng - longitudeDelta,
    batchSize, orderId, now,
  ) as Array<{ id: string; lat: number; lng: number; load: number }>;
  const rider = riders
    .map(candidate => ({
      rider: candidate,
      distance: distanceKm(restaurant.lat as number, restaurant.lng as number, candidate.lat, candidate.lng),
    }))
    .filter(item => item.distance <= SEARCH_RADIUS_KM)
    .sort((a, b) => a.distance - b.distance || a.rider.load * surgeMultiplier - b.rider.load * surgeMultiplier)[0]?.rider;
  return rider ? { rider, surgeMultiplier } : undefined;
}

export function runDispatchOnce(now = Date.now()): boolean {
  const job = db.prepare(`
    SELECT j.order_id,j.attempts,j.available_at,o.ready_at
    FROM dispatch_jobs j JOIN orders o ON o.id=j.order_id
    WHERE j.available_at<=? ORDER BY j.available_at LIMIT 1
  `)
    .get(now) as { order_id: string; attempts: number; available_at: number; ready_at: number | null } | undefined;
  if (!job) return false;
  const dispatch = db.transaction(() => {
    db.prepare("DELETE FROM dispatch_jobs WHERE order_id=?").run(job.order_id);
    const order = db.prepare("SELECT status,rider_id FROM orders WHERE id=?").get(job.order_id) as { status: string; rider_id: string | null } | undefined;
    if (!order || order.status !== "READY" || order.rider_id) return;
    const pendingOffer = db.prepare(`
      SELECT 1 FROM offer_orders oo JOIN offers f ON f.id=oo.offer_id
      WHERE oo.order_id=? AND oo.status='pending' AND f.status='pending' AND f.expires_at>?
    `).get(job.order_id, now);
    if (pendingOffer) return;
    let orderIds = batchOrders(job.order_id);
    let candidate = chooseRider(job.order_id, now, orderIds.length);
    if (!candidate && orderIds.length > 1) {
      orderIds = [job.order_id];
      candidate = chooseRider(job.order_id, now, 1);
    }
    if (!candidate) {
      const attempts = job.attempts + 1;
      db.prepare(`
        INSERT INTO dispatch_jobs(order_id,available_at,attempts) VALUES(?,?,?)
        ON CONFLICT(order_id) DO UPDATE SET available_at=excluded.available_at,attempts=excluded.attempts
      `).run(job.order_id, now + Math.min(MAX_RETRY_MS, 500 * 2 ** Math.min(attempts, 5)), attempts);
      return;
    }
    const offerId = randomUUID();
    db.prepare("INSERT INTO offers(id,order_id,rider_id,status,created_at,expires_at,surge_multiplier) VALUES(?,?,?,'pending',?,?,?)")
      .run(offerId, job.order_id, candidate.rider.id, now, now + OFFER_TTL_MS, candidate.surgeMultiplier);
    const addOrder = db.prepare("INSERT INTO offer_orders(offer_id,order_id) VALUES(?,?)");
    for (const id of orderIds) {
      addOrder.run(offerId, id);
      db.prepare("DELETE FROM dispatch_jobs WHERE order_id=?").run(id);
    }
    publish(job.order_id, "offer.created", {
      offer_id: offerId, rider_id: candidate.rider.id, order_ids: orderIds,
      expires_at: now + OFFER_TTL_MS, surge_multiplier: candidate.surgeMultiplier,
      dispatch_latency_ms: Math.max(0, now - (job.ready_at ?? job.available_at)),
    });
  });
  dispatch();
  return true;
}

export function expireOffers(now = Date.now()): number {
  const due = db.prepare("SELECT id FROM offers WHERE status='pending' AND expires_at<=?").all(now) as Array<{ id: string }>;
  if (!due.length) return 0;
  const expire = db.transaction(() => {
    for (const offer of due) {
      const result = db.prepare("UPDATE offers SET status='expired' WHERE id=? AND status='pending' AND expires_at<=?").run(offer.id, now);
      if (result.changes) {
        db.prepare("UPDATE offer_orders SET status='expired' WHERE offer_id=? AND status='pending'").run(offer.id);
        const orderIds = db.prepare("SELECT order_id FROM offer_orders WHERE offer_id=?").all(offer.id) as Array<{ order_id: string }>;
        for (const { order_id } of orderIds) {
          enqueueDispatchSync(order_id);
          publish(order_id, "offer.expired", { offer_id: offer.id });
        }
      }
    }
  });
  expire();
  return due.length;
}

export function startDispatchWorker(intervalMs = 100): NodeJS.Timeout {
  let running = false;
  return setInterval(() => {
    if (running) return;
    running = true;
    void (async () => {
      try {
        if (isPostgresDatabase) {
          await expireOffersAsync();
          await Promise.all(Array.from({ length: DISPATCH_WORKERS }, async () => {
            try {
              while (await runDispatchOnceAsync()) { /* Drain independently claimed queue jobs. */ }
            } catch (error) {
              console.error("Dispatch worker failed:", error);
            }
          }));
        } else {
          expireOffers();
          while (runDispatchOnce()) { /* drain ready jobs without blocking HTTP handlers */ }
        }
      } catch (error) {
        console.error("Dispatch worker failed:", error);
      } finally {
        running = false;
      }
    })();
  }, intervalMs);
}

async function batchOrdersAsync(orderId: string): Promise<string[]> {
  const first = await query.get<{ restaurant_id: string; delivery_lat: number; delivery_lng: number }>(
    "SELECT restaurant_id,delivery_lat,delivery_lng FROM orders WHERE id=? AND status='READY' AND rider_id IS NULL", orderId);
  if (!first || !BATCHING_ENABLED) return [orderId];
  const latitudeDelta = BATCH_RADIUS_KM / 111.32;
  const longitudeDelta = Math.min(180, BATCH_RADIUS_KM / Math.max(111.32 * Math.cos(first.delivery_lat * Math.PI / 180), 0.01));
  const peerQuery = `
    SELECT id,delivery_lat,delivery_lng FROM orders
    WHERE restaurant_id=? AND id<>? AND status='READY' AND rider_id IS NULL
      AND delivery_lat BETWEEN ? AND ? AND delivery_lng BETWEEN ? AND ?
      AND NOT EXISTS (
        SELECT 1 FROM offer_orders oo JOIN offers f ON f.id=oo.offer_id
        WHERE oo.order_id=orders.id AND f.status='pending' AND f.expires_at>?
      )
  `;
  const peerParams = [
    first.restaurant_id, orderId, first.delivery_lat - latitudeDelta, first.delivery_lat + latitudeDelta,
    first.delivery_lng - longitudeDelta, first.delivery_lng + longitudeDelta, Date.now(),
  ];
  const peers = isPostgresDatabase
    ? await query.all<{ id: string; delivery_lat: number; delivery_lng: number }>(`
        ${peerQuery}
        ORDER BY ST_Distance(
          ST_SetSRID(ST_MakePoint(delivery_lng,delivery_lat),4326)::geography,
          ST_SetSRID(ST_MakePoint(?,?),4326)::geography
        )
        LIMIT 1 FOR UPDATE OF orders SKIP LOCKED
      `, ...peerParams, first.delivery_lng, first.delivery_lat)
    : await query.all<{ id: string; delivery_lat: number; delivery_lng: number }>(`
        ${peerQuery}
        ORDER BY id LIMIT 50
      `, ...peerParams);
  const peer = peers.map(candidate => ({
    candidate,
    distance: distanceKm(first.delivery_lat, first.delivery_lng, candidate.delivery_lat, candidate.delivery_lng),
  })).filter(item => item.distance <= BATCH_RADIUS_KM).sort((a, b) => a.distance - b.distance)[0];
  return peer ? [orderId, peer.candidate.id] : [orderId];
}

async function demandMultiplierAsync(now: number): Promise<number> {
  const ready = await query.get<{ count: number }>("SELECT COUNT(*) AS count FROM (SELECT order_id FROM dispatch_jobs LIMIT 1000) pending_jobs");
  const online = await query.get<{ count: number }>("SELECT COUNT(*) AS count FROM users WHERE role='rider' AND last_seen_at>=?", now - 60_000);
  const ratio = Number(ready?.count ?? 0) / Math.max(Number(online?.count ?? 0), 1);
  return Math.min(2, 1 + Math.max(0, ratio - 1) * 0.25);
}

async function chooseRiderAsync(orderId: string, now: number, batchSize: number): Promise<{ rider: { id: string }; surgeMultiplier: number } | undefined> {
  const order = await query.get<{ restaurant_id: string }>("SELECT restaurant_id FROM orders WHERE id=? AND status='READY'", orderId);
  if (!order) return undefined;
  const restaurant = await query.get<{ lat: number | null; lng: number | null }>("SELECT lat,lng FROM users WHERE id=?", order.restaurant_id);
  if (!restaurant || restaurant.lat === null || restaurant.lng === null) return undefined;
  const surgeMultiplier = await demandMultiplierAsync(now);
  const riders = isPostgresDatabase
    ? await query.all<{ id: string; lat: number; lng: number; load: number }>(`
        SELECT u.id,u.lat,u.lng,
          (SELECT COUNT(*) FROM orders o WHERE o.rider_id=u.id AND o.status IN ('READY','PICKED_UP')) AS load
        FROM users u
        WHERE u.role='rider' AND u.last_seen_at>=? AND u.geo IS NOT NULL
          AND ST_DWithin(u.geo::geography,ST_SetSRID(ST_MakePoint(?,?),4326)::geography,?)
          AND u.capacity-(SELECT COUNT(*) FROM orders o WHERE o.rider_id=u.id AND o.status IN ('READY','PICKED_UP'))>=?
          AND NOT EXISTS (SELECT 1 FROM offer_orders oo JOIN offers f ON f.id=oo.offer_id WHERE oo.order_id=? AND f.rider_id=u.id)
          AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.rider_id=u.id AND f.status='pending' AND f.expires_at>?)
        ORDER BY ST_Distance(u.geo::geography,ST_SetSRID(ST_MakePoint(?,?),4326)::geography),
          (SELECT COUNT(*) FROM orders o WHERE o.rider_id=u.id AND o.status IN ('READY','PICKED_UP'))
        LIMIT 1 FOR UPDATE OF u SKIP LOCKED
      `, now - 60_000, restaurant.lng, restaurant.lat, SEARCH_RADIUS_KM * 1000, batchSize, orderId, now,
      restaurant.lng, restaurant.lat)
    : await (() => {
        const latitudeDelta = SEARCH_RADIUS_KM / 111.32;
        const longitudeDelta = Math.min(180, SEARCH_RADIUS_KM / Math.max(111.32 * Math.cos(restaurant.lat! * Math.PI / 180), 0.01));
        return query.all<{ id: string; lat: number; lng: number; load: number }>(`
          SELECT u.id,u.lat,u.lng,
            (SELECT COUNT(*) FROM orders o WHERE o.rider_id=u.id AND o.status IN ('READY','PICKED_UP')) AS load
          FROM users u JOIN rider_geo_keys k ON k.rider_id=u.id JOIN rider_geo g ON g.id=k.id
          WHERE u.role='rider' AND u.last_seen_at>=? AND u.lat IS NOT NULL AND u.lng IS NOT NULL
            AND g.min_lat<=? AND g.max_lat>=? AND g.min_lng<=? AND g.max_lng>=?
            AND u.capacity-(SELECT COUNT(*) FROM orders o WHERE o.rider_id=u.id AND o.status IN ('READY','PICKED_UP'))>=?
            AND NOT EXISTS (SELECT 1 FROM offer_orders oo JOIN offers f ON f.id=oo.offer_id WHERE oo.order_id=? AND f.rider_id=u.id)
            AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.rider_id=u.id AND f.status='pending' AND f.expires_at>?)
        `, now - 60_000, restaurant.lat! + latitudeDelta, restaurant.lat! - latitudeDelta,
        restaurant.lng! + longitudeDelta, restaurant.lng! - longitudeDelta, batchSize, orderId, now);
      })();
  const rider = riders.map(candidate => ({
    rider: candidate,
    distance: distanceKm(restaurant.lat!, restaurant.lng!, candidate.lat, candidate.lng),
  })).filter(item => item.distance <= SEARCH_RADIUS_KM)
    .sort((a, b) => a.distance - b.distance || a.rider.load * surgeMultiplier - b.rider.load * surgeMultiplier)[0]?.rider;
  return rider ? { rider, surgeMultiplier } : undefined;
}

export async function runDispatchOnceAsync(now = Date.now()): Promise<boolean> {
  let claimedOrderId: string | undefined;
  try {
    return await transaction(async tx => {
      const job = await tx.get<{ order_id: string; attempts: number; available_at: number; ready_at: number | null }>(
        `SELECT j.order_id,j.attempts,j.available_at,o.ready_at
         FROM dispatch_jobs j JOIN orders o ON o.id=j.order_id
         WHERE j.available_at<=? ORDER BY j.available_at LIMIT 1${isPostgresDatabase ? " FOR UPDATE OF j SKIP LOCKED" : ""}`, now);
      if (!job) return false;
      claimedOrderId = job.order_id;
      const order = await tx.get<{ status: string; rider_id: string | null }>(
        `SELECT status,rider_id FROM orders WHERE id=?${isPostgresDatabase ? " FOR UPDATE SKIP LOCKED" : ""}`, job.order_id);
      if (!order) {
        await tx.run("UPDATE dispatch_jobs SET available_at=? WHERE order_id=?", now + 100, job.order_id);
        return true;
      }
      if (order.status !== "READY" || order.rider_id) {
        await tx.run("DELETE FROM dispatch_jobs WHERE order_id=?", job.order_id);
        return true;
      }
      const pendingOffer = await tx.get(`
        SELECT 1 FROM offer_orders oo JOIN offers f ON f.id=oo.offer_id
        WHERE oo.order_id=? AND oo.status='pending' AND f.status='pending' AND f.expires_at>?
      `, job.order_id, now);
      if (pendingOffer) {
        await tx.run("DELETE FROM dispatch_jobs WHERE order_id=?", job.order_id);
        return true;
      }
      await tx.run("DELETE FROM dispatch_jobs WHERE order_id=?", job.order_id);
      let orderIds = await batchOrdersAsync(job.order_id);
      let candidate = await chooseRiderAsync(job.order_id, now, orderIds.length);
      if (!candidate && orderIds.length > 1) {
        orderIds = [job.order_id];
        candidate = await chooseRiderAsync(job.order_id, now, 1);
      }
      if (!candidate) {
        const attempts = job.attempts + 1;
        await tx.run(`
          INSERT INTO dispatch_jobs(order_id,available_at,attempts) VALUES(?,?,?)
          ON CONFLICT(order_id) DO UPDATE SET available_at=excluded.available_at,attempts=excluded.attempts
        `, job.order_id, now + Math.min(MAX_RETRY_MS, 500 * 2 ** Math.min(attempts, 5)), attempts);
        return true;
      }
      const offerId = randomUUID();
      await tx.run("INSERT INTO offers(id,order_id,rider_id,status,created_at,expires_at,surge_multiplier) VALUES(?,?,?,'pending',?,?,?)",
        offerId, job.order_id, candidate.rider.id, now, now + OFFER_TTL_MS, candidate.surgeMultiplier);
      for (const id of orderIds) {
        await tx.run("INSERT INTO offer_orders(offer_id,order_id) VALUES(?,?)", offerId, id);
        if (!isPostgresDatabase || id === job.order_id) await tx.run("DELETE FROM dispatch_jobs WHERE order_id=?", id);
      }
      await publish(job.order_id, "offer.created", {
        offer_id: offerId, rider_id: candidate.rider.id, order_ids: orderIds,
        expires_at: now + OFFER_TTL_MS, surge_multiplier: candidate.surgeMultiplier,
        dispatch_latency_ms: Math.max(0, now - (job.ready_at ?? job.available_at)),
      });
      return true;
    });
  } catch (error) {
    if (!isPostgresDatabase || !claimedOrderId || !isDispatchClaimConflict(error)) throw error;
    await retryDispatchClaim(claimedOrderId, error, now);
    return true;
  }
}

export async function expireOffersAsync(now = Date.now()): Promise<number> {
  return transaction(async tx => {
    const due = await tx.all<{ id: string }>(`
      SELECT id FROM offers WHERE status='pending' AND expires_at<=? ORDER BY expires_at
      ${isPostgresDatabase ? "FOR UPDATE SKIP LOCKED" : ""}
    `, now);
    for (const offer of due) {
      const result = await tx.run("UPDATE offers SET status='expired' WHERE id=? AND status='pending' AND expires_at<=?", offer.id, now);
      if (result.changes) {
        await tx.run("UPDATE offer_orders SET status='expired' WHERE offer_id=? AND status='pending'", offer.id);
        const orderIds = await tx.all<{ order_id: string }>("SELECT order_id FROM offer_orders WHERE offer_id=?", offer.id);
        for (const { order_id } of orderIds) {
          await tx.run(`
            INSERT INTO dispatch_jobs(order_id,available_at,attempts) VALUES(?,?,0)
            ON CONFLICT(order_id) DO UPDATE SET available_at=excluded.available_at
          `, order_id, now);
          await publish(order_id, "offer.expired", { offer_id: offer.id });
        }
      }
    }
    return due.length;
  });
}
