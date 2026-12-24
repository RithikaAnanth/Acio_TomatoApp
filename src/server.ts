import { randomBytes, randomUUID, createHmac, timingSafeEqual, scryptSync } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import swaggerUi from "swagger-ui-express";
import { z } from "zod";
import { closeDatabase, databaseReady, isPostgresDatabase, query, transaction, updateRiderLocation } from "./db";
import { enqueueDispatch, startDispatchWorker } from "./dispatch";
import { authenticate, AuthRequest, errorHandler, HttpError, requireRoles, signToken, type Role } from "./http";
import { rateLimit } from "./rate-limit";
import { closeRedis, connectRedis } from "./redis";
import { getOrderView, publish, subscribe } from "./tracking";

const app = express();
const port = Number(process.env.PORT ?? 3000);
const evalEnabled = process.env.ENABLE_EVAL_ACTORS === "true";
const mockPaymentsEnabled = process.env.ENABLE_MOCK_PAYMENTS === "true";
const apiRateLimitPerMinute = Number(process.env.API_RATE_LIMIT_PER_MINUTE ?? 6000);
if (!Number.isInteger(apiRateLimitPerMinute) || apiRateLimitPerMinute < 1 || apiRateLimitPerMinute > 100_000) {
  throw new Error("API_RATE_LIMIT_PER_MINUTE must be an integer between 1 and 100000.");
}
const webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
if (process.env.NODE_ENV === "production" && !process.env.JWT_SECRET) {
  throw new Error("JWT_SECRET must be configured in production.");
}

app.use(express.json({
  verify: (req, _res, buffer) => { (req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buffer); },
}));
app.use((_req, _res, next) => { void databaseReady.then(() => next(), next); });
app.use("/api", rateLimit("api", apiRateLimitPerMinute, 60_000));

const schemas = {
  coordinates: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }),
  location: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }),
};

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, "VALIDATION_ERROR", result.error.message);
  return result.data;
}

function asyncRoute(handler: (req: AuthRequest, res: Response) => Promise<void>) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    void handler(req, res).catch(next);
  };
}

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${scryptSync(password, salt, 64).toString("hex")}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const expected = Buffer.from(hash, "hex");
  if (expected.length !== 64) return false;
  const actual = scryptSync(password, salt, expected.length);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

async function getOrderForActor(orderId: string, user: NonNullable<AuthRequest["user"]>) {
  const order = await query.get("SELECT * FROM orders WHERE id=?", orderId) as {
    id: string; customer_id: string; restaurant_id: string; rider_id: string | null;
  } | undefined;
  if (!order) throw new HttpError(404, "ORDER_NOT_FOUND", "Order not found.");
  if (user.role !== "admin" && order.customer_id !== user.id && order.restaurant_id !== user.id && order.rider_id !== user.id) {
    throw new HttpError(403, "FORBIDDEN", "You cannot access this order.");
  }
  return order;
}

async function orderResponse(orderId: string) {
  const view = await getOrderView(orderId);
  if (!view) throw new HttpError(404, "ORDER_NOT_FOUND", "Order not found.");
  return view;
}

async function addUser(role: Role, options: { id?: string; email?: string; password?: string; capacity?: number; lat?: number; lng?: number }) {
  const id = options.id ?? randomUUID();
  const passwordHash = options.password ? hashPassword(options.password) : null;
  await query.run(`
    INSERT INTO users(id,role,email,password_hash,capacity,lat,lng,last_seen_at,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)
  `, id, role, options.email ?? null, passwordHash, options.capacity ?? (role === "rider" ? 1 : null),
    options.lat ?? null, options.lng ?? null, role === "rider" ? Date.now() : null, Date.now());
  if (role === "rider" && options.lat !== undefined && options.lng !== undefined) {
    await updateRiderLocation(id, options.lat, options.lng, Date.now());
  }
  return { id };
}

app.get("/health", (_req, res) => res.json({ status: "ok" }));

app.post("/api/auth/register", rateLimit("register", 10, 60_000), asyncRoute(async (req, res) => {
  const body = parse(z.object({
    email: z.string().email().max(254),
    password: z.string().min(10).max(128),
  }), req.body);
  if (await query.get("SELECT 1 FROM users WHERE email=?", body.email)) {
    throw new HttpError(409, "EMAIL_IN_USE", "An account with this email already exists.");
  }
  const user = await addUser("customer", body);
  res.status(201).json({ id: user.id, role: "customer", token: signToken({ id: user.id, role: "customer" }) });
}));

app.post("/api/auth/login", rateLimit("login", 10, 60_000), asyncRoute(async (req, res) => {
  const body = parse(z.object({ email: z.string().email(), password: z.string().min(1) }), req.body);
  const user = await query.get("SELECT id,role,password_hash FROM users WHERE email=?", body.email) as
    { id: string; role: Role; password_hash: string | null } | undefined;
  if (!user?.password_hash || !verifyPassword(body.password, user.password_hash)) {
    throw new HttpError(401, "INVALID_CREDENTIALS", "Email or password is incorrect.");
  }
  res.json({ id: user.id, role: user.role, token: signToken({ id: user.id, role: user.role }) });
}));

app.post("/api/admin/actors", authenticate, requireRoles("admin"), asyncRoute(async (req: AuthRequest, res) => {
  const body = parse(z.object({
    role: z.enum(["restaurant", "rider", "customer"]),
    email: z.string().email().optional(),
    password: z.string().min(10).max(128).optional(),
    capacity: z.number().int().min(1).max(20).optional(),
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
  }).refine(value => (value.lat === undefined) === (value.lng === undefined), "lat and lng must be supplied together"), req.body);
  const user = await addUser(body.role, body);
  res.status(201).json({ ...user, role: body.role, token: signToken({ id: user.id, role: body.role }) });
}));

app.post("/api/eval/actors", asyncRoute(async (req, res) => {
  if (!evalEnabled) throw new HttpError(404, "NOT_FOUND", "Not found.");
  const body = parse(z.object({
    riders: z.number().int().min(0).max(500),
    restaurants: z.number().int().min(0).max(100),
    customers: z.number().int().min(0).max(500),
    near: schemas.coordinates,
    rider_capacity: z.number().int().min(1).max(20).default(2),
  }), req.body);
  const result = await transaction(async () => {
    const make = async (role: Role, capacity?: number) => {
      const { id } = await addUser(role, { capacity, lat: body.near.lat, lng: body.near.lng });
      return { id, token: signToken({ id, role }), ...(role === "rider" ? { capacity } : {}) };
    };
    return {
      riders: await Promise.all(Array.from({ length: body.riders }, () => make("rider", body.rider_capacity))),
      restaurants: await Promise.all(Array.from({ length: body.restaurants }, () => make("restaurant"))),
      customers: await Promise.all(Array.from({ length: body.customers }, () => make("customer"))),
    };
  });
  res.status(201).json(result);
}));

app.post("/api/orders", authenticate, requireRoles("customer"), asyncRoute(async (req: AuthRequest, res) => {
  const idempotencyKey = req.header("Idempotency-Key");
  if (!idempotencyKey || idempotencyKey.length > 200) {
    throw new HttpError(400, "IDEMPOTENCY_KEY_REQUIRED", "Provide an Idempotency-Key header of at most 200 characters.");
  }
  const body = parse(z.object({
    restaurant_id: z.string().min(1),
    delivery_address: schemas.coordinates,
    items: z.array(z.object({
      name: z.string().trim().min(1).max(200),
      quantity: z.number().int().min(1).max(100),
      unit_price: z.number().int().min(0).max(1_000_000_000),
    })).min(1).max(100),
  }), req.body);
  const previous = await query.get("SELECT order_id FROM idempotency_keys WHERE customer_id=? AND key=?",
    req.user!.id, idempotencyKey) as { order_id: string } | undefined;
  if (previous) {
    res.status(200).json(await orderResponse(previous.order_id));
    return;
  }
  const restaurant = await query.get("SELECT role FROM users WHERE id=?", body.restaurant_id) as { role: string } | undefined;
  if (restaurant?.role !== "restaurant") throw new HttpError(400, "INVALID_RESTAURANT", "restaurant_id must identify a restaurant.");

  const orderId = randomUUID();
  const total = body.items.reduce((sum, item) => sum + item.quantity * item.unit_price, 0);
  const createdId = await transaction(async tx => {
    await tx.get("SELECT id FROM users WHERE id=?" + (isPostgresDatabase ? " FOR UPDATE" : ""), req.user!.id);
    const concurrent = await tx.get("SELECT order_id FROM idempotency_keys WHERE customer_id=? AND key=?",
      req.user!.id, idempotencyKey) as { order_id: string } | undefined;
    if (concurrent) return concurrent.order_id;
    const now = Date.now();
    await tx.run(`
      INSERT INTO orders(id,customer_id,restaurant_id,status,total,delivery_lat,delivery_lng,created_at,updated_at)
      VALUES(?,?,?,'PLACED',?,?,?,?,?)
    `, orderId, req.user!.id, body.restaurant_id, total, body.delivery_address.lat, body.delivery_address.lng, now, now);
    for (const item of body.items) {
      await tx.run("INSERT INTO order_items(order_id,name,quantity,unit_price) VALUES(?,?,?,?)", orderId, item.name, item.quantity, item.unit_price);
    }
    await tx.run("INSERT INTO idempotency_keys(customer_id,key,order_id) VALUES(?,?,?)", req.user!.id, idempotencyKey, orderId);
    await publish(orderId, "order.status", { status: "PLACED" });
    return orderId;
  });
  res.status(createdId === orderId ? 201 : 200).json(await orderResponse(createdId));
}));

const transitions: Record<string, string[]> = {
  PLACED: ["ACCEPTED", "CANCELLED"],
  ACCEPTED: ["READY", "CANCELLED"],
  READY: ["PICKED_UP", "CANCELLED"],
  PICKED_UP: ["DELIVERED"],
  DELIVERED: [],
  CANCELLED: [],
};

app.post("/api/orders/:id/status", authenticate, asyncRoute(async (req: AuthRequest, res) => {
  const body = parse(z.object({ status: z.enum(["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"]) }), req.body);
  const order = await getOrderForActor(req.params.id, req.user!);
  const status = (await query.get("SELECT status,payment_status FROM orders WHERE id=?", order.id)) as { status: string; payment_status: string };
  if (!transitions[status.status]?.includes(body.status)) {
    throw new HttpError(409, "ILLEGAL_TRANSITION", `Cannot move order from ${status.status} to ${body.status}.`);
  }
  const allowed =
    body.status === "ACCEPTED" || body.status === "READY"
      ? req.user!.role === "restaurant" || req.user!.role === "admin"
      : body.status === "PICKED_UP" || body.status === "DELIVERED"
        ? req.user!.role === "rider" || req.user!.role === "admin"
        : req.user!.role === "customer" || req.user!.role === "restaurant" || req.user!.role === "admin";
  if (!allowed) throw new HttpError(403, "FORBIDDEN", "Your role cannot make this state transition.");
  if (body.status === "ACCEPTED" && status.payment_status !== "succeeded") {
    throw new HttpError(409, "PAYMENT_REQUIRED", "The order cannot be accepted until payment succeeds.");
  }
  if (body.status === "PICKED_UP" && order.rider_id !== req.user!.id && req.user!.role !== "admin") {
    throw new HttpError(403, "FORBIDDEN", "Only the assigned rider can pick up this order.");
  }
  if (body.status === "DELIVERED" && order.rider_id !== req.user!.id && req.user!.role !== "admin") {
    throw new HttpError(403, "FORBIDDEN", "Only the assigned rider can deliver this order.");
  }
  if (body.status === "CANCELLED" && req.user!.role === "customer" && (status.status !== "PLACED" || status.payment_status === "succeeded")) {
    throw new HttpError(409, "CANCELLATION_NOT_ALLOWED", "Customers may cancel only unpaid orders that have not been accepted.");
  }
  const now = Date.now();
  const column: Record<string, string> = { ACCEPTED: "accepted_at", READY: "ready_at", PICKED_UP: "picked_up_at", DELIVERED: "delivered_at" };
  await transaction(async tx => {
    const changed = await tx.run(`UPDATE orders SET status=?,updated_at=?${column[body.status] ? `,${column[body.status]}=?` : ""} WHERE id=? AND status=?`,
      ...(column[body.status] ? [body.status, now, now, order.id, status.status] : [body.status, now, order.id, status.status]));
    if (!changed.changes) throw new HttpError(409, "ILLEGAL_TRANSITION", "The order status changed concurrently.");
    if (body.status === "READY") await enqueueDispatch(order.id);
    await publish(order.id, "order.status", { status: body.status });
  });
  res.json(await orderResponse(order.id));
}));

app.post("/api/riders/:id/location", authenticate, requireRoles("rider"), rateLimit("location", 30, 60_000, req => {
  const user = (req as AuthRequest).user;
  return user?.id ?? req.ip ?? "unknown";
}), asyncRoute(async (req: AuthRequest, res) => {
  if (req.params.id !== req.user!.id) throw new HttpError(403, "FORBIDDEN", "Riders may update only their own location.");
  const location = parse(schemas.location, req.body);
  const now = Date.now();
  await updateRiderLocation(req.user!.id, location.lat, location.lng, now);
  const orders = await query.all<{ id: string }>("SELECT id FROM orders WHERE rider_id=? AND status IN ('READY','PICKED_UP')", req.user!.id);
  for (const order of orders) {
    await publish(order.id, "rider.location", { ...location, recorded_at: now, eta_minutes: (await getOrderView(order.id))?.eta_minutes ?? null }, false);
  }
  res.status(204).end();
}));

app.get("/api/riders/:id/offers", authenticate, asyncRoute(async (req: AuthRequest, res) => {
  if (req.user!.role !== "admin" && (req.user!.role !== "rider" || req.params.id !== req.user!.id)) {
    throw new HttpError(403, "FORBIDDEN", "Riders may view only their own offers.");
  }
  const offers = await query.all(`
    SELECT f.id AS offer_id,oo.order_id FROM offers f
    JOIN offer_orders oo ON oo.offer_id=f.id
    WHERE f.rider_id=? AND f.status='pending' AND f.expires_at>? ORDER BY f.created_at,oo.order_id
  `, req.params.id, Date.now());
  res.json({ offers });
}));

app.post("/api/riders/:id/offers/:offerId/accept", authenticate, requireRoles("rider"), asyncRoute(async (req: AuthRequest, res) => {
  if (req.params.id !== req.user!.id) throw new HttpError(403, "FORBIDDEN", "A rider may accept only their own offer.");
  const now = Date.now();
  const result = await transaction(async tx => {
    const offer = await tx.get("SELECT * FROM offers WHERE id=? AND rider_id=?", req.params.offerId, req.user!.id) as
      { id: string; order_id: string; status: string; expires_at: number } | undefined;
    if (!offer) throw new HttpError(404, "OFFER_NOT_FOUND", "Offer not found.");
    if (offer.status !== "pending" || offer.expires_at <= now) {
      if (offer.status === "pending") {
        await tx.run("UPDATE offers SET status='expired' WHERE id=? AND status='pending'", offer.id);
        await tx.run("UPDATE offer_orders SET status='expired' WHERE offer_id=? AND status='pending'", offer.id);
        const orderIds = await tx.all<{ order_id: string }>("SELECT order_id FROM offer_orders WHERE offer_id=?", offer.id);
        for (const { order_id } of orderIds) await enqueueDispatch(order_id);
      }
      throw new HttpError(409, "OFFER_EXPIRED", "This offer is no longer available.");
    }
    const orderIds = await tx.all<{ order_id: string }>("SELECT order_id FROM offer_orders WHERE offer_id=? ORDER BY order_id", offer.id);
    if (!orderIds.length) throw new HttpError(409, "OFFER_UNAVAILABLE", "This offer has no available orders.");
    const orderPlaceholders = orderIds.map(() => "?").join(",");
    const orders = await tx.all<{ id: string; status: string; rider_id: string | null }>(
      `SELECT id,status,rider_id FROM orders WHERE id IN (${orderPlaceholders}) ORDER BY id${isPostgresDatabase ? " FOR UPDATE" : ""}`,
      ...orderIds.map(item => item.order_id));
    if (orders.length !== orderIds.length || orders.some(item => item.status !== "READY" || item.rider_id)) {
      throw new HttpError(409, "OFFER_UNAVAILABLE", "An order in this offer has already been assigned or is no longer ready.");
    }
    const rider = await tx.get("SELECT capacity,last_seen_at FROM users WHERE id=?" +
      (isPostgresDatabase ? " FOR UPDATE" : ""), req.user!.id) as
      { capacity: number; last_seen_at: number | null };
    const load = await tx.get<{ count: number }>("SELECT COUNT(*) AS count FROM orders WHERE rider_id=? AND status IN ('READY','PICKED_UP')",
      req.user!.id) as { count: number };
    if (!rider.last_seen_at || now - rider.last_seen_at >= 60_000 || load.count + orderIds.length > rider.capacity) {
      throw new HttpError(409, "RIDER_UNAVAILABLE", "The rider is offline or at capacity.");
    }
    for (const { order_id } of orderIds) {
      const claimed = await tx.run("UPDATE orders SET rider_id=?,updated_at=? WHERE id=? AND status='READY' AND rider_id IS NULL",
        req.user!.id, now, order_id);
      if (!claimed.changes) throw new HttpError(409, "OFFER_UNAVAILABLE", "Another rider has already claimed an order in this offer.");
      await tx.run("DELETE FROM dispatch_jobs WHERE order_id=?", order_id);
    }
    await tx.run("UPDATE offers SET status='accepted' WHERE id=? AND status='pending'", offer.id);
    await tx.run("UPDATE offer_orders SET status='accepted' WHERE offer_id=? AND status='pending'", offer.id);
    const conflictingOffers = await tx.all<{ id: string }>(`
      SELECT DISTINCT offer_id AS id FROM offer_orders
      WHERE status='pending' AND order_id IN (${orderPlaceholders}) AND offer_id<>?
    `, ...orderIds.map(item => item.order_id), offer.id);
    await tx.run(`
      UPDATE offers SET status='expired'
      WHERE status='pending' AND id<>?
        AND id IN (SELECT offer_id FROM offer_orders WHERE order_id IN (${orderPlaceholders}))
    `, offer.id, ...orderIds.map(item => item.order_id));
    for (const conflicting of conflictingOffers) {
      await tx.run("UPDATE offer_orders SET status='expired' WHERE offer_id=? AND status='pending'", conflicting.id);
    }
    for (const { order_id } of orderIds) await publish(order_id, "rider.assigned", { rider_id: req.user!.id, offer_id: offer.id });
    return offer.order_id;
  });
  const orderId = result;
  res.json(await orderResponse(orderId));
}));

app.post("/api/payments/webhook", asyncRoute(async (req: AuthRequest, res) => {
  const signature = req.header("X-Signature") ?? "";
  const match = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(signature);
  if (!match) throw new HttpError(401, "INVALID_SIGNATURE", "A valid webhook signature is required.");
  const timestamp = Number(match[1]);
  if (!Number.isSafeInteger(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > 300) {
    throw new HttpError(401, "STALE_SIGNATURE", "The webhook signature is outside the allowed time window.");
  }
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  if (!rawBody) throw new HttpError(400, "INVALID_WEBHOOK", "Webhook body is missing.");
  const expected = createHmac("sha256", webhookSecret).update(`${match[1]}.`).update(rawBody).digest();
  const provided = Buffer.from(match[2], "hex");
  if (!timingSafeEqual(expected, provided)) throw new HttpError(401, "INVALID_SIGNATURE", "The webhook signature is invalid.");
  const event = parse(z.object({
    id: z.string().min(1),
    type: z.literal("payment.succeeded"),
    data: z.object({ order_id: z.string().min(1), amount: z.number().int().min(0) }),
  }), req.body);
  if (await query.get("SELECT 1 FROM payments WHERE event_id=?", event.id)) {
    throw new HttpError(409, "WEBHOOK_REPLAYED", "This payment event has already been processed.");
  }
  await transaction(async tx => {
    const order = await tx.get("SELECT total,payment_status FROM orders WHERE id=?" +
      (isPostgresDatabase ? " FOR UPDATE" : ""), event.data.order_id) as
      { total: number; payment_status: string } | undefined;
    if (!order) throw new HttpError(404, "ORDER_NOT_FOUND", "Order not found.");
    if (order.total !== event.data.amount) throw new HttpError(409, "PAYMENT_AMOUNT_MISMATCH", "Payment amount does not match the order total.");
    if (order.payment_status === "succeeded") throw new HttpError(409, "PAYMENT_ALREADY_COMPLETED", "This order has already been paid.");
    await tx.run("INSERT INTO payments(event_id,order_id,amount,received_at) VALUES(?,?,?,?)",
      event.id, event.data.order_id, event.data.amount, Date.now());
    await tx.run("UPDATE orders SET payment_status='succeeded',updated_at=? WHERE id=?", Date.now(), event.data.order_id);
    await publish(event.data.order_id, "payment.succeeded", { amount: event.data.amount });
  });
  res.json({ received: true });
}));

app.post("/api/payments/mock/charge", authenticate, requireRoles("customer"), asyncRoute(async (req: AuthRequest, res) => {
  if (!mockPaymentsEnabled) throw new HttpError(404, "NOT_FOUND", "Not found.");
  const body = parse(z.object({ order_id: z.string().min(1) }), req.body);
  const order = await getOrderForActor(body.order_id, req.user!);
  const payment = await query.get("SELECT total,payment_status FROM orders WHERE id=?", order.id) as
    { total: number; payment_status: string };
  if (payment.payment_status === "succeeded") throw new HttpError(409, "PAYMENT_ALREADY_COMPLETED", "This order has already been paid.");
  const event = {
    id: `mock_${randomUUID()}`,
    type: "payment.succeeded" as const,
    data: { order_id: order.id, amount: payment.total },
  };
  const rawBody = JSON.stringify(event);
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = createHmac("sha256", webhookSecret).update(`${timestamp}.${rawBody}`).digest("hex");
  const localPort = req.socket.localPort;
  if (!localPort) throw new HttpError(500, "MOCK_PROVIDER_UNAVAILABLE", "The mock provider cannot reach the local webhook endpoint.");
  const response = await fetch(`http://127.0.0.1:${localPort}/api/payments/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Signature": `t=${timestamp},v1=${signature}` },
    body: rawBody,
  });
  if (!response.ok) throw new HttpError(502, "MOCK_PROVIDER_FAILED", "The mock provider could not deliver its signed webhook.");
  res.status(200).json({ received: true, provider: "mock" });
}));

app.get("/api/orders/:id", authenticate, asyncRoute(async (req: AuthRequest, res) => {
  await getOrderForActor(req.params.id, req.user!);
  res.json(await orderResponse(req.params.id));
}));

app.get("/api/orders/:id/track", authenticate, asyncRoute(async (req: AuthRequest, res) => {
  await getOrderForActor(req.params.id, req.user!);
  const snapshot = await orderResponse(req.params.id);
  res.status(200).set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  const send = (event: { type: string; data: unknown }) => {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`);
  };
  let snapshotSent = false;
  const pendingEvents: Array<{ type: string; data: unknown }> = [];
  const unsubscribe = subscribe(req.params.id, event => {
    if (snapshotSent) send(event);
    else pendingEvents.push(event);
  });
  send({ type: "snapshot", data: snapshot });
  snapshotSent = true;
  for (const event of pendingEvents) send(event);
  const heartbeat = setInterval(() => res.write(": keep-alive\n\n"), 15_000);
  req.on("close", () => { clearInterval(heartbeat); unsubscribe(); });
}));

async function supportGetOrder(orderId: string, customerId?: string) {
  const order = await query.get("SELECT * FROM orders WHERE id=?", orderId) as
    { id: string; customer_id: string; status: string; created_at: number; accepted_at: number | null; ready_at: number | null; picked_up_at: number | null; rider_id: string | null } | undefined;
  if (!order || (customerId && order.customer_id !== customerId)) return null;
  const view = await orderResponse(orderId);
  return { order, view };
}

function classifyDelayReason(order: { status: string; created_at: number; accepted_at: number | null; ready_at: number | null; picked_up_at: number | null }, now: number) {
  if (order.status === "PLACED" && now - order.created_at > 15 * 60_000) return "restaurant_acceptance_delay";
  if (order.status === "ACCEPTED" && order.accepted_at && now - order.accepted_at > 25 * 60_000) return "food_preparation_delay";
  if (order.status === "READY" && order.ready_at && now - order.ready_at > 5 * 60_000) return "rider_assignment_delay";
  if (order.status === "PICKED_UP" && order.picked_up_at && now - order.picked_up_at > 45 * 60_000) return "delivery_delay";
  return "no_significant_delay";
}

app.get("/api/admin/ops/delays", authenticate, requireRoles("admin"), asyncRoute(async (_req, res) => {
  const activeOrders = await query.all<{
    id: string;
    status: string;
    created_at: number;
    accepted_at: number | null;
    ready_at: number | null;
    picked_up_at: number | null;
  }>(`
    SELECT id,status,created_at,accepted_at,ready_at,picked_up_at
    FROM orders
    WHERE status IN ('PLACED','ACCEPTED','READY','PICKED_UP')
    ORDER BY created_at ASC
    LIMIT 500
  `);
  const now = Date.now();
  res.json({
    orders: activeOrders.map(order => ({
      id: order.id,
      status: order.status,
      delay_reason: classifyDelayReason(order, now),
      age_minutes: Math.max(0, Math.floor((now - order.created_at) / 60_000)),
    })),
  });
}));

async function chooseSupportTool(question: string): Promise<"get_order_status" | "classify_delay_reason"> {
  const apiKey = process.env.SUPPORT_AI_API_KEY;
  if (!apiKey) return question.match(/late|delay|why/i) ? "classify_delay_reason" : "get_order_status";
  const baseUrl = (process.env.SUPPORT_AI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  let response: Awaited<ReturnType<typeof fetch>>;
  try {
    response = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      signal: AbortSignal.timeout(8_000),
      body: JSON.stringify({
        model: process.env.SUPPORT_AI_MODEL ?? "gpt-4o-mini",
        temperature: 0,
        tool_choice: "required",
        messages: [
          { role: "system", content: "Choose exactly one tool to answer the customer's order question. Never answer from memory; the server will execute your selected tool and compose a verified response." },
          { role: "user", content: question.slice(0, 1000) },
        ],
        tools: [
          { type: "function", function: { name: "get_order_status", description: "Retrieve the real current order status, rider location, and ETA for a where/status question.", parameters: { type: "object", properties: {}, additionalProperties: false } } },
          { type: "function", function: { name: "classify_delay_reason", description: "Classify the delay using the actual order status and timestamps for a late/why question.", parameters: { type: "object", properties: {}, additionalProperties: false } } },
        ],
      }),
    });
  } catch {
    throw new HttpError(502, "SUPPORT_AI_UNAVAILABLE", "The configured support model could not process this request.");
  }
  if (!response.ok) throw new HttpError(502, "SUPPORT_AI_UNAVAILABLE", "The configured support model could not process this request.");
  let payload: { choices?: Array<{ message?: { tool_calls?: Array<{ function?: { name?: string } }> } }> };
  try {
    payload = await response.json() as typeof payload;
  } catch {
    throw new HttpError(502, "SUPPORT_AI_INVALID_RESPONSE", "The configured support model returned an invalid response.");
  }
  const selected = payload.choices?.[0]?.message?.tool_calls?.[0]?.function?.name;
  if (selected === "get_order_status" || selected === "classify_delay_reason") return selected;
  throw new HttpError(502, "SUPPORT_AI_INVALID_TOOL", "The configured support model did not select a supported order tool.");
}

app.post("/api/support/ask", authenticate, requireRoles("customer", "admin"), asyncRoute(async (req: AuthRequest, res) => {
  const body = parse(z.object({ question: z.string().min(1).max(1000), order_id: z.string().optional() }), req.body);
  const selectedTool = await chooseSupportTool(body.question);
  const latest = body.order_id ? undefined : await query.get<{ id: string }>(
    "SELECT id FROM orders WHERE customer_id=? ORDER BY created_at DESC LIMIT 1", req.user!.id);
  const orderId = body.order_id ?? latest?.id;
  if (!orderId) throw new HttpError(404, "ORDER_NOT_FOUND", "No order was found for this customer.");
  const tools = {
    get_order_status: () => supportGetOrder(orderId, req.user!.role === "admin" ? undefined : req.user!.id),
    classify_delay_reason: (order: NonNullable<Awaited<ReturnType<typeof supportGetOrder>>>["order"]) => classifyDelayReason(order, Date.now()),
  };
  const result = await tools.get_order_status();
  if (!result) throw new HttpError(404, "ORDER_NOT_FOUND", "Order not found for this customer.");
  let answer: string;
  let delayReason: string | undefined;
  if (selectedTool === "classify_delay_reason") {
    delayReason = tools.classify_delay_reason(result.order);
    const labels: Record<string, string> = {
      restaurant_acceptance_delay: "The restaurant has not accepted the order yet.",
      food_preparation_delay: "The restaurant is taking longer than usual to prepare the order.",
      rider_assignment_delay: "We are still assigning a rider to the ready order.",
      delivery_delay: "The delivery is taking longer than expected after pickup.",
      no_significant_delay: "The latest order data does not show a significant delay.",
    };
    answer = `${labels[delayReason]} Current status: ${result.view.status}.`;
  } else if (selectedTool === "get_order_status") {
    const loc = result.view.rider_location;
    answer = result.view.status === "DELIVERED" ? "Your order has been delivered."
      : loc ? `Your order is ${result.view.status}. Your rider is at ${loc.lat}, ${loc.lng}; estimated arrival is ${result.view.eta_minutes} minutes.`
        : `Your order is ${result.view.status}. ${result.view.eta_minutes === null ? "A delivery estimate is not available yet." : `Estimated delivery is in ${result.view.eta_minutes} minutes.`}`;
  } else {
    answer = `I can help with this order's location or delay. Its current status is ${result.view.status}.`;
  }
  res.json({
    answer, order_id: orderId, status: result.view.status,
    support_mode: process.env.SUPPORT_AI_API_KEY ? "ai_tool_call" : "grounded_offline",
    ...(delayReason ? { delay_reason: delayReason } : {}),
  });
}));

const openApiSchemaRef = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const openApiJsonRequest = (schema: string, description?: string) => ({
  required: true,
  ...(description ? { description } : {}),
  content: { "application/json": { schema: openApiSchemaRef(schema) } },
});
const openApiJsonResponse = (description: string, schema: string) => ({
  description,
  content: { "application/json": { schema: openApiSchemaRef(schema) } },
});
const openApiErrorCodes: Record<string, string> = {
  "400": "InvalidRequest",
  "401": "Unauthorized",
  "403": "Forbidden",
  "404": "NotFound",
  "409": "Conflict",
  "429": "RateLimited",
  "500": "ServerError",
  "502": "UpstreamFailure",
};
const openApiErrors = (...codes: string[]) => Object.fromEntries(
  codes.map(code => [code, { $ref: `#/components/responses/${openApiErrorCodes[code]}` }]),
);
const openApiResponses = (
  code: string,
  description: string,
  schema: string | undefined,
  errorCodes: string[],
) => ({
  [code]: schema ? openApiJsonResponse(description, schema) : { description },
  ...openApiErrors(...errorCodes),
});
const openApiPathParameter = (name: string, description: string) => ({
  in: "path",
  name,
  required: true,
  description,
  schema: { type: "string", minLength: 1 },
});
const bearerSecurity = [{ bearerAuth: [] }];
const commonErrors = ["400", "401", "403", "404", "409", "429", "500"];

const openApi = {
  openapi: "3.0.3",
  info: {
    title: "Tomato Live API",
    version: "1.0.0",
    description: "Order creation, payment-gated lifecycle, rider dispatch, live tracking, and grounded customer support.",
  },
  servers: [{ url: "/" }],
  tags: [
    { name: "Health" },
    { name: "Authentication" },
    { name: "Actors" },
    { name: "Orders" },
    { name: "Riders" },
    { name: "Payments" },
    { name: "Operations" },
    { name: "Support" },
  ],
  components: {
    securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" } },
    responses: {
      InvalidRequest: { description: "The request is invalid.", content: { "application/json": { schema: openApiSchemaRef("ErrorResponse") } } },
      Unauthorized: { description: "Authentication is required or the supplied credentials are invalid.", content: { "application/json": { schema: openApiSchemaRef("ErrorResponse") } } },
      Forbidden: { description: "The authenticated actor is not allowed to perform this operation.", content: { "application/json": { schema: openApiSchemaRef("ErrorResponse") } } },
      NotFound: { description: "The requested resource was not found.", content: { "application/json": { schema: openApiSchemaRef("ErrorResponse") } } },
      Conflict: { description: "The request conflicts with the current resource state.", content: { "application/json": { schema: openApiSchemaRef("ErrorResponse") } } },
      RateLimited: { description: "The request rate limit was exceeded.", content: { "application/json": { schema: openApiSchemaRef("ErrorResponse") } } },
      ServerError: { description: "An unexpected server error occurred.", content: { "application/json": { schema: openApiSchemaRef("ErrorResponse") } } },
      UpstreamFailure: { description: "A configured upstream provider failed.", content: { "application/json": { schema: openApiSchemaRef("ErrorResponse") } } },
    },
    schemas: {
      ErrorResponse: {
        type: "object",
        required: ["error"],
        properties: {
          error: {
            type: "object",
            required: ["code", "message"],
            properties: { code: { type: "string" }, message: { type: "string" } },
          },
        },
      },
      HealthResponse: {
        type: "object",
        required: ["status"],
        properties: { status: { type: "string", enum: ["ok"] } },
      },
      Coordinates: {
        type: "object",
        required: ["lat", "lng"],
        properties: {
          lat: { type: "number", minimum: -90, maximum: 90 },
          lng: { type: "number", minimum: -180, maximum: 180 },
        },
      },
      Role: { type: "string", enum: ["customer", "restaurant", "rider", "admin"] },
      OrderStatus: { type: "string", enum: ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"] },
      PaymentStatus: { type: "string", enum: ["pending", "succeeded"] },
      DelayReason: {
        type: "string",
        enum: ["restaurant_acceptance_delay", "food_preparation_delay", "rider_assignment_delay", "delivery_delay", "no_significant_delay"],
      },
      RegisterRequest: {
        type: "object",
        required: ["email", "password"],
        properties: {
          email: { type: "string", format: "email", maxLength: 254 },
          password: { type: "string", minLength: 10, maxLength: 128 },
        },
      },
      LoginRequest: {
        type: "object",
        required: ["email", "password"],
        properties: {
          email: { type: "string", format: "email" },
          password: { type: "string", minLength: 1 },
        },
      },
      TokenResponse: {
        type: "object",
        required: ["id", "role", "token"],
        properties: {
          id: { type: "string", format: "uuid" },
          role: openApiSchemaRef("Role"),
          token: { type: "string", description: "Bearer JWT." },
        },
      },
      AdminCreateActorRequest: {
        type: "object",
        required: ["role"],
        description: "For riders, lat and lng must either both be supplied or both be omitted.",
        properties: {
          role: { type: "string", enum: ["restaurant", "rider", "customer"] },
          email: { type: "string", format: "email" },
          password: { type: "string", minLength: 10, maxLength: 128 },
          capacity: { type: "integer", minimum: 1, maximum: 20 },
          lat: { type: "number", minimum: -90, maximum: 90 },
          lng: { type: "number", minimum: -180, maximum: 180 },
        },
      },
      EvalActorsRequest: {
        type: "object",
        required: ["riders", "restaurants", "customers", "near"],
        properties: {
          riders: { type: "integer", minimum: 0, maximum: 500 },
          restaurants: { type: "integer", minimum: 0, maximum: 100 },
          customers: { type: "integer", minimum: 0, maximum: 500 },
          near: openApiSchemaRef("Coordinates"),
          rider_capacity: { type: "integer", minimum: 1, maximum: 20, default: 2 },
        },
      },
      Actor: {
        type: "object",
        required: ["id", "token"],
        properties: {
          id: { type: "string", format: "uuid" },
          token: { type: "string" },
          capacity: { type: "integer", minimum: 1, maximum: 20 },
        },
      },
      EvalActorsResponse: {
        type: "object",
        required: ["riders", "restaurants", "customers"],
        properties: {
          riders: { type: "array", items: openApiSchemaRef("Actor") },
          restaurants: { type: "array", items: openApiSchemaRef("Actor") },
          customers: { type: "array", items: openApiSchemaRef("Actor") },
        },
      },
      OrderItemRequest: {
        type: "object",
        required: ["name", "quantity", "unit_price"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 200 },
          quantity: { type: "integer", minimum: 1, maximum: 100 },
          unit_price: { type: "integer", minimum: 0, maximum: 1000000000, description: "Price in the smallest currency unit." },
        },
      },
      CreateOrderRequest: {
        type: "object",
        required: ["restaurant_id", "delivery_address", "items"],
        properties: {
          restaurant_id: { type: "string", minLength: 1 },
          delivery_address: openApiSchemaRef("Coordinates"),
          items: { type: "array", minItems: 1, maxItems: 100, items: openApiSchemaRef("OrderItemRequest") },
        },
      },
      UpdateOrderStatusRequest: {
        type: "object",
        required: ["status"],
        properties: {
          status: { type: "string", enum: ["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"] },
        },
      },
      OrderResponse: {
        type: "object",
        required: ["id", "status", "total", "payment_status", "restaurant_id", "customer_id", "rider_id", "rider_location", "eta_minutes", "created_at", "updated_at"],
        properties: {
          id: { type: "string", format: "uuid" },
          status: openApiSchemaRef("OrderStatus"),
          total: { type: "integer", description: "Order total in the smallest currency unit." },
          payment_status: openApiSchemaRef("PaymentStatus"),
          restaurant_id: { type: "string", format: "uuid" },
          customer_id: { type: "string", format: "uuid" },
          rider_id: { type: "string", format: "uuid", nullable: true },
          rider_location: {
            type: "object",
            nullable: true,
            required: ["lat", "lng"],
            properties: { lat: { type: "number" }, lng: { type: "number" } },
          },
          eta_minutes: { type: "integer", nullable: true, minimum: 1, description: "Road-adjusted straight-line estimate; recalculated on rider-location pings." },
          created_at: { type: "integer", format: "int64", description: "Unix timestamp in milliseconds." },
          updated_at: { type: "integer", format: "int64", description: "Unix timestamp in milliseconds." },
        },
      },
      RiderLocationRequest: { allOf: [openApiSchemaRef("Coordinates")] },
      RiderOffersResponse: {
        type: "object",
        required: ["offers"],
        properties: {
          offers: {
            type: "array",
            items: {
              type: "object",
              required: ["offer_id", "order_id"],
              properties: {
                offer_id: { type: "string", format: "uuid" },
                order_id: { type: "string", format: "uuid" },
              },
            },
          },
        },
      },
      PaymentWebhookRequest: {
        type: "object",
        required: ["id", "type", "data"],
        properties: {
          id: { type: "string", minLength: 1 },
          type: { type: "string", enum: ["payment.succeeded"] },
          data: {
            type: "object",
            required: ["order_id", "amount"],
            properties: {
              order_id: { type: "string" },
              amount: { type: "integer", minimum: 0 },
            },
          },
        },
      },
      PaymentWebhookResponse: {
        type: "object",
        required: ["received"],
        properties: { received: { type: "boolean", enum: [true] } },
      },
      MockChargeRequest: {
        type: "object",
        required: ["order_id"],
        properties: { order_id: { type: "string", minLength: 1 } },
      },
      MockChargeResponse: {
        type: "object",
        required: ["received", "provider"],
        properties: {
          received: { type: "boolean", enum: [true] },
          provider: { type: "string", enum: ["mock"] },
        },
      },
      OpsDelaysResponse: {
        type: "object",
        required: ["orders"],
        properties: {
          orders: {
            type: "array",
            items: {
              type: "object",
              required: ["id", "status", "delay_reason", "age_minutes"],
              properties: {
                id: { type: "string", format: "uuid" },
                status: { type: "string", enum: ["PLACED", "ACCEPTED", "READY", "PICKED_UP"] },
                delay_reason: openApiSchemaRef("DelayReason"),
                age_minutes: { type: "integer", minimum: 0 },
              },
            },
          },
        },
      },
      SupportAskRequest: {
        type: "object",
        required: ["question"],
        properties: {
          question: { type: "string", minLength: 1, maxLength: 1000 },
          order_id: { type: "string", minLength: 1 },
        },
      },
      SupportAskResponse: {
        type: "object",
        required: ["answer", "order_id", "status", "support_mode"],
        properties: {
          answer: { type: "string" },
          order_id: { type: "string", format: "uuid" },
          status: openApiSchemaRef("OrderStatus"),
          support_mode: { type: "string", enum: ["ai_tool_call", "grounded_offline"] },
          delay_reason: openApiSchemaRef("DelayReason"),
        },
      },
      OrderStatusEventPayload: {
        type: "object",
        required: ["status"],
        properties: { status: openApiSchemaRef("OrderStatus") },
      },
      RiderLocationEventPayload: {
        type: "object",
        required: ["lat", "lng", "recorded_at", "eta_minutes"],
        properties: {
          lat: { type: "number", minimum: -90, maximum: 90 },
          lng: { type: "number", minimum: -180, maximum: 180 },
          recorded_at: { type: "integer", format: "int64", description: "Unix timestamp in milliseconds." },
          eta_minutes: { type: "integer", nullable: true, minimum: 1, description: "Road-adjusted straight-line estimate at this rider location." },
        },
      },
      RiderAssignedEventPayload: {
        type: "object",
        required: ["rider_id", "offer_id"],
        properties: {
          rider_id: { type: "string", format: "uuid" },
          offer_id: { type: "string", format: "uuid" },
        },
      },
      PaymentSucceededEventPayload: {
        type: "object",
        required: ["amount"],
        properties: { amount: { type: "integer", minimum: 0 } },
      },
      OfferCreatedEventPayload: {
        type: "object",
        required: ["offer_id", "rider_id", "order_ids", "expires_at", "surge_multiplier", "dispatch_latency_ms"],
        properties: {
          offer_id: { type: "string", format: "uuid" },
          rider_id: { type: "string", format: "uuid" },
          order_ids: { type: "array", items: { type: "string", format: "uuid" } },
          expires_at: { type: "integer", format: "int64", description: "Unix timestamp in milliseconds." },
          surge_multiplier: { type: "number", minimum: 1, maximum: 2 },
          dispatch_latency_ms: { type: "integer", minimum: 0, description: "Milliseconds from READY state to rider offer creation." },
        },
      },
      OfferExpiredEventPayload: {
        type: "object",
        required: ["offer_id"],
        properties: { offer_id: { type: "string", format: "uuid" } },
      },
      TrackingEvent: {
        type: "object",
        required: ["event", "data"],
        description: "Decoded view of an SSE frame: event is the SSE event name and data is parsed from its JSON data field.",
        properties: {
          event: { type: "string", enum: ["snapshot", "order.status", "offer.created", "offer.expired", "rider.location", "rider.assigned", "payment.succeeded"] },
          data: {
            oneOf: [
              openApiSchemaRef("OrderResponse"),
              openApiSchemaRef("OrderStatusEventPayload"),
              openApiSchemaRef("OfferCreatedEventPayload"),
              openApiSchemaRef("OfferExpiredEventPayload"),
              openApiSchemaRef("RiderLocationEventPayload"),
              openApiSchemaRef("RiderAssignedEventPayload"),
              openApiSchemaRef("PaymentSucceededEventPayload"),
            ],
          },
        },
      },
    },
  },
  paths: {
    "/health": {
      get: {
        tags: ["Health"],
        summary: "Check API health",
        responses: {
          "200": openApiJsonResponse("The API is healthy.", "HealthResponse"),
          ...openApiErrors("500"),
        },
      },
    },
    "/api/auth/register": {
      post: {
        tags: ["Authentication"],
        summary: "Register a customer",
        requestBody: openApiJsonRequest("RegisterRequest"),
        responses: openApiResponses("201", "Customer account and bearer token created.", "TokenResponse", ["400", "409", "429", "500"]),
      },
    },
    "/api/auth/login": {
      post: {
        tags: ["Authentication"],
        summary: "Log in and receive a bearer token",
        requestBody: openApiJsonRequest("LoginRequest"),
        responses: openApiResponses("200", "Authenticated user and bearer token.", "TokenResponse", ["400", "401", "429", "500"]),
      },
    },
    "/api/admin/actors": {
      post: {
        tags: ["Actors"],
        summary: "Create a user actor",
        security: bearerSecurity,
        requestBody: openApiJsonRequest("AdminCreateActorRequest"),
        responses: openApiResponses("201", "Actor and bearer token created.", "TokenResponse", commonErrors),
      },
    },
    "/api/eval/actors": {
      post: {
        tags: ["Actors"],
        summary: "Create evaluation actors (only when ENABLE_EVAL_ACTORS=true)",
        requestBody: openApiJsonRequest("EvalActorsRequest"),
        responses: openApiResponses("201", "Evaluation actors and tokens created.", "EvalActorsResponse", ["400", "404", "429", "500"]),
      },
    },
    "/api/orders": {
      post: {
        tags: ["Orders"],
        summary: "Create an idempotent order",
        security: bearerSecurity,
        parameters: [{
          in: "header",
          name: "Idempotency-Key",
          required: true,
          description: "A customer-scoped key of at most 200 characters. Reusing it returns the existing order.",
          schema: { type: "string", minLength: 1, maxLength: 200 },
        }],
        requestBody: openApiJsonRequest("CreateOrderRequest"),
        responses: {
          "200": openApiJsonResponse("Existing order returned for a repeated idempotency key.", "OrderResponse"),
          ...openApiResponses("201", "New order created.", "OrderResponse", commonErrors),
        },
      },
    },
    "/api/orders/{id}": {
      parameters: [openApiPathParameter("id", "Order ID.")],
      get: {
        tags: ["Orders"],
        summary: "Get an order visible to the authenticated actor",
        security: bearerSecurity,
        responses: openApiResponses("200", "Order details.", "OrderResponse", commonErrors),
      },
    },
    "/api/orders/{id}/status": {
      parameters: [openApiPathParameter("id", "Order ID.")],
      post: {
        tags: ["Orders"],
        summary: "Advance an order through a legal state transition",
        description: "Acceptance is payment-gated. Restaurants accept/prepare; only the assigned rider may pick up or deliver; customers may cancel only unpaid orders before acceptance.",
        security: bearerSecurity,
        requestBody: openApiJsonRequest("UpdateOrderStatusRequest"),
        responses: openApiResponses("200", "Updated order.", "OrderResponse", commonErrors),
      },
    },
    "/api/orders/{id}/track": {
      parameters: [openApiPathParameter("id", "Order ID.")],
      get: {
        tags: ["Orders"],
        summary: "Subscribe to a snapshot and live order updates via SSE",
        security: bearerSecurity,
        responses: {
          "200": {
            description: "Server-sent events. Each frame has an event name and JSON data; the first event is snapshot. Decoded event payloads are described by TrackingEvent.",
            content: { "text/event-stream": { schema: { type: "string", description: "SSE frames carrying the event/data described by #/components/schemas/TrackingEvent." } } },
          },
          ...openApiErrors(...commonErrors),
        },
      },
    },
    "/api/riders/{id}/location": {
      parameters: [openApiPathParameter("id", "Rider ID; must match the authenticated rider.")],
      post: {
        tags: ["Riders"],
        summary: "Update the authenticated rider's location",
        security: bearerSecurity,
        requestBody: openApiJsonRequest("RiderLocationRequest"),
        responses: openApiResponses("204", "Location saved; no response body.", undefined, commonErrors),
      },
    },
    "/api/riders/{id}/offers": {
      parameters: [openApiPathParameter("id", "Rider ID.")],
      get: {
        tags: ["Riders"],
        summary: "List active offers for a rider",
        security: bearerSecurity,
        responses: openApiResponses("200", "Active offers.", "RiderOffersResponse", commonErrors),
      },
    },
    "/api/riders/{id}/offers/{offerId}/accept": {
      parameters: [
        openApiPathParameter("id", "Rider ID; must match the authenticated rider."),
        openApiPathParameter("offerId", "Offer ID."),
      ],
      post: {
        tags: ["Riders"],
        summary: "Accept an active offer",
        description: "An accepted offer may contain a batch of orders; all orders in the offer are assigned atomically. The response is the primary order.",
        security: bearerSecurity,
        responses: openApiResponses("200", "Primary assigned order.", "OrderResponse", commonErrors),
      },
    },
    "/api/payments/webhook": {
      post: {
        tags: ["Payments"],
        summary: "Verify and process a signed payment provider event",
        parameters: [{
          in: "header",
          name: "X-Signature",
          required: true,
          description: 'Signature format: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>.',
          schema: { type: "string", pattern: "^t=\\d+,v1=[a-f0-9]{64}$" },
        }],
        requestBody: openApiJsonRequest("PaymentWebhookRequest"),
        responses: openApiResponses("200", "Payment event processed.", "PaymentWebhookResponse", ["400", "401", "404", "409", "429", "500"]),
      },
    },
    "/api/payments/mock/charge": {
      post: {
        tags: ["Payments"],
        summary: "Run the local mock payment provider (only when ENABLE_MOCK_PAYMENTS=true)",
        security: bearerSecurity,
        requestBody: openApiJsonRequest("MockChargeRequest"),
        responses: openApiResponses("200", "Mock payment processed through the signed webhook.", "MockChargeResponse", commonErrors),
      },
    },
    "/api/admin/ops/delays": {
      get: {
        tags: ["Operations"],
        summary: "Classify active order delays for operations",
        security: bearerSecurity,
        responses: openApiResponses("200", "Delay classifications.", "OpsDelaysResponse", commonErrors),
      },
    },
    "/api/support/ask": {
      post: {
        tags: ["Support"],
        summary: "Ask a grounded order support question",
        security: bearerSecurity,
        requestBody: openApiJsonRequest("SupportAskRequest"),
        responses: openApiResponses("200", "Answer grounded in the selected order's data.", "SupportAskResponse", commonErrors),
      },
    },
  },
};
app.get("/openapi.json", (_req, res) => res.json(openApi));
app.use("/docs", swaggerUi.serve, swaggerUi.setup(openApi));

app.use((_req, _res, next) => next(new HttpError(404, "NOT_FOUND", "Not found.")));
app.use((error: unknown, req: Request, res: Response, next: NextFunction) => errorHandler(error, req, res, next));

export { app };
export async function startServer() {
  if (process.env.NODE_ENV === "production" && !isPostgresDatabase) {
    throw new Error("PostgreSQL must be configured with DATABASE_URL in production.");
  }
  if (isPostgresDatabase && !process.env.REDIS_URL) {
    throw new Error("REDIS_URL must be configured when PostgreSQL is selected.");
  }
  await databaseReady;
  const adminEmail = process.env.ADMIN_EMAIL;
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (adminEmail && adminPassword && !await query.get("SELECT 1 FROM users WHERE email=?", adminEmail)) {
    await addUser("admin", { email: adminEmail, password: adminPassword });
  }
  await connectRedis();
  const worker = startDispatchWorker();
  const server = app.listen(port, () => console.log(`Tomato Live listening on port ${port}`));
  const stop = () => {
    clearInterval(worker);
    server.close(() => {
      void closeRedis().then(() => closeDatabase());
    });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return server;
}

if (require.main === module) {
  void startServer().catch(error => {
    console.error("Unable to start Tomato Live:", error);
    process.exitCode = 1;
  });
}
