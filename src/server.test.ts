import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const databasePath = path.join(os.tmpdir(), `tomato-live-${randomUUID()}.sqlite`);
process.env.DATABASE_PATH = databasePath;
process.env.ENABLE_EVAL_ACTORS = "true";
process.env.PAYMENT_WEBHOOK_SECRET = "whsec_aiopen_r2_test";
process.env.ENABLE_MOCK_PAYMENTS = "true";

let server: Server;
let worker: NodeJS.Timeout;
let expireOffers: typeof import("./dispatch").expireOffers;
let runDispatchOnce: typeof import("./dispatch").runDispatchOnce;
let baseUrl = "";
let database: typeof import("./db").db;

before(async () => {
  const { app } = await import("./server");
  const dispatch = await import("./dispatch");
  const dbModule = await import("./db");
  database = dbModule.db;
  expireOffers = dispatch.expireOffers;
  runDispatchOnce = dispatch.runDispatchOnce;
  worker = dispatch.startDispatchWorker(10);
  await new Promise<void>(resolve => {
    server = app.listen(0, () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Test server did not bind a TCP port.");
      baseUrl = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
});

after(async () => {
  clearInterval(worker);
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  database.close();
  for (const suffix of ["", "-shm", "-wal"]) {
    const file = `${databasePath}${suffix}`;
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
});

async function request(pathname: string, options: RequestInit = {}) {
  return fetch(`${baseUrl}${pathname}`, options);
}

test("payment gating, idempotency, and concurrent offer acceptance preserve single assignment and rider capacity", async () => {
  const actorsResponse = await request("/api/eval/actors", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ riders: 3, restaurants: 1, customers: 1, near: { lat: 40.71, lng: -74.01 }, rider_capacity: 1 }),
  });
  assert.equal(actorsResponse.status, 201);
  const actors = await actorsResponse.json() as {
    riders: Array<{ id: string; token: string }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  };
  const restaurant = actors.restaurants[0];
  const customer = actors.customers[0];
  const rider = actors.riders[0];
  const customerHeaders = { authorization: `Bearer ${customer.token}`, "content-type": "application/json" };
  const restaurantHeaders = { authorization: `Bearer ${restaurant.token}`, "content-type": "application/json" };
  const payload = {
    restaurant_id: restaurant.id,
    delivery_address: { lat: 40.72, lng: -74.01 },
    items: [{ name: "Lunch", quantity: 2, unit_price: 1250 }],
  };
  const created = await request("/api/orders", {
    method: "POST", headers: { ...customerHeaders, "Idempotency-Key": "order-one" }, body: JSON.stringify(payload),
  });
  assert.equal(created.status, 201);
  const order = await created.json() as { id: string; total: number; status: string };
  assert.equal(order.total, 2500);
  assert.equal(order.status, "PLACED");

  const duplicate = await request("/api/orders", {
    method: "POST", headers: { ...customerHeaders, "Idempotency-Key": "order-one" }, body: JSON.stringify(payload),
  });
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json() as { id: string }).id, order.id);

  const blockedAccept = await request(`/api/orders/${order.id}/status`, {
    method: "POST", headers: restaurantHeaders, body: JSON.stringify({ status: "ACCEPTED" }),
  });
  assert.equal(blockedAccept.status, 409);
  const illegalTransition = await request(`/api/orders/${order.id}/status`, {
    method: "POST", headers: restaurantHeaders, body: JSON.stringify({ status: "DELIVERED" }),
  });
  assert.equal(illegalTransition.status, 409);

  const event = { id: "payment-1", type: "payment.succeeded", data: { order_id: order.id, amount: 2500 } };
  const rawBody = JSON.stringify(event);
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const forged = await request("/api/payments/webhook", {
    method: "POST", headers: { "content-type": "application/json", "X-Signature": `t=${timestamp},v1=${"0".repeat(64)}` }, body: rawBody,
  });
  assert.equal(forged.status, 401);
  const signature = createHmac("sha256", "whsec_aiopen_r2_test").update(`${timestamp}.${rawBody}`).digest("hex");
  const payment = await request("/api/payments/webhook", {
    method: "POST", headers: { "content-type": "application/json", "X-Signature": `t=${timestamp},v1=${signature}` }, body: rawBody,
  });
  assert.equal(payment.status, 200);
  const replay = await request("/api/payments/webhook", {
    method: "POST", headers: { "content-type": "application/json", "X-Signature": `t=${timestamp},v1=${signature}` }, body: rawBody,
  });
  assert.equal(replay.status, 409);

  for (const status of ["ACCEPTED", "READY"]) {
    const response = await request(`/api/orders/${order.id}/status`, {
      method: "POST", headers: restaurantHeaders, body: JSON.stringify({ status }),
    });
    assert.equal(response.status, 200);
  }
  await request(`/api/riders/${rider.id}/location`, {
    method: "POST", headers: { authorization: `Bearer ${rider.token}`, "content-type": "application/json" },
    body: JSON.stringify({ lat: 40.71, lng: -74.01 }),
  });
  let offers: Array<{ offer_id: string; order_id: string }> = [];
  for (let attempt = 0; attempt < 30 && offers.length === 0; attempt++) {
    const response = await request(`/api/riders/${rider.id}/offers`, { headers: { authorization: `Bearer ${rider.token}` } });
    offers = (await response.json() as { offers: typeof offers }).offers;
    if (offers.length === 0) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(offers.length, 1);
  const acceptPath = `/api/riders/${rider.id}/offers/${offers[0].offer_id}/accept`;
  const acceptOptions = { method: "POST", headers: { authorization: `Bearer ${rider.token}` } };
  const competingAccepts = await Promise.all([request(acceptPath, acceptOptions), request(acceptPath, acceptOptions)]);
  assert.equal(competingAccepts.filter(response => response.status === 200).length, 1);
  assert.equal(competingAccepts.filter(response => response.status === 409).length, 1);
  const finalOrder = await request(`/api/orders/${order.id}`, { headers: customerHeaders });
  const assignedRiderId = (await finalOrder.json() as { rider_id: string }).rider_id;
  assert.ok(actors.riders.some(candidate => candidate.id === assignedRiderId));
  const supportResponse = await request("/api/support/ask", {
    method: "POST", headers: customerHeaders, body: JSON.stringify({ question: "Where is my order?", order_id: order.id }),
  });
  const support = await supportResponse.json() as { status: string; answer: string };
  assert.equal(support.status, "READY");
  assert.match(support.answer, /estimated arrival/i);

  const tracker = new AbortController();
  const trackResponse = await request(`/api/orders/${order.id}/track`, {
    headers: { authorization: `Bearer ${customer.token}` }, signal: tracker.signal,
  });
  assert.equal(trackResponse.status, 200);
  const reader = trackResponse.body!.getReader();
  const decoder = new TextDecoder();
  const snapshotFrame = decoder.decode((await reader.read()).value);
  assert.match(snapshotFrame, /event: snapshot/);
  const snapshotData = JSON.parse(snapshotFrame.split("data: ")[1]) as { eta_minutes: number };
  assert.ok(Number.isFinite(snapshotData.eta_minutes));
  const assignedRider = actors.riders.find(candidate => candidate.id === assignedRiderId)!;
  const moved = await request(`/api/riders/${assignedRider.id}/location`, {
    method: "POST", headers: { authorization: `Bearer ${assignedRider.token}`, "content-type": "application/json" },
    body: JSON.stringify({ lat: 40.715, lng: -74.01 }),
  });
  assert.equal(moved.status, 204);
  const liveEvent = await Promise.race([
    reader.read(),
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("Timed out waiting for live rider location.")), 2000)),
  ]);
  const locationFrame = decoder.decode(liveEvent.value);
  assert.match(locationFrame, /event: rider\.location/);
  const locationData = JSON.parse(locationFrame.split("data: ")[1]) as { eta_minutes: number };
  assert.ok(locationData.eta_minutes < snapshotData.eta_minutes, "ETA should decrease as the rider moves closer.");
  tracker.abort();

  const secondCreated = await request("/api/orders", {
    method: "POST", headers: { ...customerHeaders, "Idempotency-Key": "order-two" }, body: JSON.stringify(payload),
  });
  const secondOrder = await secondCreated.json() as { id: string };
  const secondPayment = await request("/api/payments/mock/charge", {
    method: "POST", headers: customerHeaders, body: JSON.stringify({ order_id: secondOrder.id }),
  });
  assert.equal(secondPayment.status, 200);
  for (const status of ["ACCEPTED", "READY"]) {
    const response = await request(`/api/orders/${secondOrder.id}/status`, {
      method: "POST", headers: restaurantHeaders, body: JSON.stringify({ status }),
    });
    assert.equal(response.status, 200);
  }

  const pollOffers = async () => {
    const active: Array<{ offer_id: string; order_id: string; rider_id: string }> = [];
    for (const candidate of actors.riders) {
      const response = await request(`/api/riders/${candidate.id}/offers`, { headers: { authorization: `Bearer ${candidate.token}` } });
      const body = await response.json() as { offers: Array<{ offer_id: string; order_id: string }> };
      active.push(...body.offers.map(offer => ({ ...offer, rider_id: candidate.id })));
    }
    return active;
  };
  let secondOffers = (await pollOffers()).filter(offer => offer.order_id === secondOrder.id);
  for (let attempt = 0; attempt < 30 && secondOffers.length === 0; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    secondOffers = (await pollOffers()).filter(offer => offer.order_id === secondOrder.id);
  }
  assert.equal(secondOffers.length, 1);
  assert.notEqual(secondOffers[0].rider_id, assignedRiderId);

  expireOffers(Date.now() + 31_000);
  let reassignedOffers: Array<{ offer_id: string; order_id: string; rider_id: string }> = [];
  for (let attempt = 0; attempt < 30 && reassignedOffers.length === 0; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    reassignedOffers = (await pollOffers()).filter(offer => offer.order_id === secondOrder.id);
  }
  assert.equal(reassignedOffers.length, 1);
  assert.notEqual(reassignedOffers[0].offer_id, secondOffers[0].offer_id);
  const lateAccept = await request(`/api/riders/${secondOffers[0].rider_id}/offers/${secondOffers[0].offer_id}/accept`, {
    method: "POST", headers: { authorization: `Bearer ${actors.riders.find(candidate => candidate.id === secondOffers[0].rider_id)!.token}` },
  });
  assert.equal(lateAccept.status, 409);
});

test("two nearby ready orders can be offered and assigned together within rider capacity", async () => {
  clearInterval(worker);
  try {
    const actorsResponse = await request("/api/eval/actors", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ riders: 1, restaurants: 1, customers: 2, near: { lat: 37.77, lng: -122.42 }, rider_capacity: 2 }),
    });
    const actors = await actorsResponse.json() as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
    const restaurant = actors.restaurants[0];
    const headersForRestaurant = { authorization: `Bearer ${restaurant.token}`, "content-type": "application/json" };
    const orderIds: string[] = [];
    const customerTokens: string[] = [];
    for (let index = 0; index < 2; index++) {
      const customer = actors.customers[index];
      const created = await request("/api/orders", {
        method: "POST",
        headers: { authorization: `Bearer ${customer.token}`, "content-type": "application/json", "Idempotency-Key": `batch-${index}` },
        body: JSON.stringify({
          restaurant_id: restaurant.id,
          delivery_address: { lat: 37.78 + index * 0.001, lng: -122.42 },
          items: [{ name: "Meal", quantity: 1, unit_price: 1000 }],
        }),
      });
      assert.equal(created.status, 201);
      const order = await created.json() as { id: string };
      orderIds.push(order.id);
      customerTokens.push(customer.token);
      const event = { id: `batch-payment-${index}`, type: "payment.succeeded", data: { order_id: order.id, amount: 1000 } };
      const rawBody = JSON.stringify(event);
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const signature = createHmac("sha256", "whsec_aiopen_r2_test").update(`${timestamp}.${rawBody}`).digest("hex");
      const paid = await request("/api/payments/webhook", {
        method: "POST", headers: { "content-type": "application/json", "X-Signature": `t=${timestamp},v1=${signature}` }, body: rawBody,
      });
      assert.equal(paid.status, 200);
      for (const status of ["ACCEPTED", "READY"]) {
        const transitioned = await request(`/api/orders/${order.id}/status`, {
          method: "POST", headers: headersForRestaurant, body: JSON.stringify({ status }),
        });
        assert.equal(transitioned.status, 200);
      }
    }

    assert.equal(runDispatchOnce(), true);
    const rider = actors.riders[0];
    const offerResponse = await request(`/api/riders/${rider.id}/offers`, { headers: { authorization: `Bearer ${rider.token}` } });
    const offerList = (await offerResponse.json() as { offers: Array<{ offer_id: string; order_id: string }> }).offers;
    assert.equal(offerList.length, 2);
    assert.equal(new Set(offerList.map(offer => offer.offer_id)).size, 1);
    assert.deepEqual(new Set(offerList.map(offer => offer.order_id)), new Set(orderIds));

    const accepted = await request(`/api/riders/${rider.id}/offers/${offerList[0].offer_id}/accept`, {
      method: "POST", headers: { authorization: `Bearer ${rider.token}` },
    });
    assert.equal(accepted.status, 200);
    for (const [index, orderId] of orderIds.entries()) {
      const status = await request(`/api/orders/${orderId}`, { headers: { authorization: `Bearer ${customerTokens[index]}` } });
      assert.equal((await status.json() as { rider_id: string }).rider_id, rider.id);
    }
  } finally {
    worker = (await import("./dispatch")).startDispatchWorker(10);
  }
});

test("login endpoint is rate limited with the common error envelope", async () => {
  for (let attempt = 0; attempt < 10; attempt++) {
    const response = await request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "missing@example.test", password: "no-such-password" }),
    });
    assert.equal(response.status, 401);
  }
  const limited = await request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "missing@example.test", password: "no-such-password" }),
  });
  assert.equal(limited.status, 429);
  const body = await limited.json() as { error: { code: string } };
  assert.equal(body.error.code, "RATE_LIMITED");
});

test("configured support model selects a server-side tool while the response stays grounded", async () => {
  const actorsResponse = await request("/api/eval/actors", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ riders: 0, restaurants: 1, customers: 1, near: { lat: 51.5, lng: -0.12 }, rider_capacity: 2 }),
  });
  const actors = await actorsResponse.json() as {
    restaurants: Array<{ id: string }>;
    customers: Array<{ id: string; token: string }>;
  };
  const orderResponse = await request("/api/orders", {
    method: "POST",
    headers: {
      authorization: `Bearer ${actors.customers[0].token}`,
      "content-type": "application/json",
      "Idempotency-Key": "support-model-test",
    },
    body: JSON.stringify({
      restaurant_id: actors.restaurants[0].id,
      delivery_address: { lat: 51.51, lng: -0.12 },
      items: [{ name: "Test", quantity: 1, unit_price: 500 }],
    }),
  });
  const order = await orderResponse.json() as { id: string };
  const modelServer = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      choices: [{ message: { tool_calls: [{ function: { name: "get_order_status" } }] } }],
    }));
  });
  await new Promise<void>(resolve => modelServer.listen(0, resolve));
  const address = modelServer.address();
  if (!address || typeof address === "string") throw new Error("Mock model server did not bind a TCP port.");
  const oldKey = process.env.SUPPORT_AI_API_KEY;
  const oldBase = process.env.SUPPORT_AI_BASE_URL;
  process.env.SUPPORT_AI_API_KEY = "test-key-not-a-real-credential";
  process.env.SUPPORT_AI_BASE_URL = `http://127.0.0.1:${address.port}/v1`;
  try {
    const response = await request("/api/support/ask", {
      method: "POST",
      headers: { authorization: `Bearer ${actors.customers[0].token}`, "content-type": "application/json" },
      body: JSON.stringify({ question: "Where is my order?", order_id: order.id }),
    });
    const result = await response.json() as { status: string; support_mode: string };
    assert.equal(response.status, 200);
    assert.equal(result.status, "PLACED");
    assert.equal(result.support_mode, "ai_tool_call");
  } finally {
    if (oldKey === undefined) delete process.env.SUPPORT_AI_API_KEY;
    else process.env.SUPPORT_AI_API_KEY = oldKey;
    if (oldBase === undefined) delete process.env.SUPPORT_AI_BASE_URL;
    else process.env.SUPPORT_AI_BASE_URL = oldBase;
    await new Promise<void>((resolve, reject) => modelServer.close(error => error ? reject(error) : resolve()));
  }
});

test("OpenAPI documents request bodies, success responses, and the shared error envelope", async () => {
  type OpenApiOperation = {
    requestBody?: { content?: Record<string, { schema?: { $ref?: string } }> };
    parameters?: Array<{ schema?: { pattern?: string } }>;
    responses?: Record<string, { $ref?: string; content?: Record<string, { schema?: { $ref?: string } }> }>;
  };
  type OpenApiDocument = {
    components: {
      schemas: Record<string, unknown>;
      responses: Record<string, { content?: Record<string, { schema?: { $ref?: string } }> }>;
    };
    paths: Record<string, Partial<Record<"get" | "post", OpenApiOperation>>>;
  };

  const response = await request("/openapi.json");
  assert.equal(response.status, 200);
  const document = await response.json() as OpenApiDocument;
  assert.ok(document.components.schemas.CreateOrderRequest);
  assert.ok(document.components.schemas.OrderResponse);
  assert.ok(document.components.schemas.EvalActorsResponse);
  assert.ok(document.components.schemas.ErrorResponse);
  assert.ok(document.components.schemas.TrackingEvent);
  assert.ok(document.components.schemas.OfferCreatedEventPayload);

  const createOrder = document.paths["/api/orders"]?.post;
  assert.equal(
    createOrder?.requestBody?.content?.["application/json"]?.schema?.$ref,
    "#/components/schemas/CreateOrderRequest",
  );
  assert.equal(
    createOrder?.responses?.["201"]?.content?.["application/json"]?.schema?.$ref,
    "#/components/schemas/OrderResponse",
  );
  assert.equal(createOrder?.responses?.["400"]?.$ref, "#/components/responses/InvalidRequest");
  assert.equal(
    document.components.responses.InvalidRequest.content?.["application/json"]?.schema?.$ref,
    "#/components/schemas/ErrorResponse",
  );
  assert.equal(
    document.paths["/api/payments/webhook"]?.post?.parameters?.[0]?.schema?.pattern,
    "^t=\\d+,v1=[a-f0-9]{64}$",
  );
  assert.ok(document.paths["/api/orders/{id}/track"]?.get);
});

test("mock payment delivery reaches the webhook through the API listener", async () => {
  const actorsResponse = await request("/api/eval/actors", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ riders: 0, restaurants: 1, customers: 1, near: { lat: 40.71, lng: -74.01 }, rider_capacity: 2 }),
  });
  const actors = await actorsResponse.json() as {
    restaurants: Array<{ id: string }>;
    customers: Array<{ id: string; token: string }>;
  };
  const customer = actors.customers[0];
  const orderResponse = await request("/api/orders", {
    method: "POST",
    headers: {
      authorization: `Bearer ${customer.token}`,
      "content-type": "application/json",
      "Idempotency-Key": "mock-payment-listener-test",
    },
    body: JSON.stringify({
      restaurant_id: actors.restaurants[0].id,
      delivery_address: { lat: 40.72, lng: -74.01 },
      items: [{ name: "Test", quantity: 1, unit_price: 500 }],
    }),
  });
  const order = await orderResponse.json() as { id: string };
  const charge = await request("/api/payments/mock/charge", {
    method: "POST",
    headers: { authorization: `Bearer ${customer.token}`, "content-type": "application/json" },
    body: JSON.stringify({ order_id: order.id }),
  });
  assert.equal(charge.status, 200);
  const orderResult = await request(`/api/orders/${order.id}`, {
    headers: { authorization: `Bearer ${customer.token}` },
  });
  assert.equal((await orderResult.json() as { payment_status: string }).payment_status, "succeeded");
});

test("dispatch selects the closest eligible rider before using load as a tie-breaker", async () => {
  const actorsResponse = await request("/api/eval/actors", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ riders: 2, restaurants: 1, customers: 1, near: { lat: 35.68, lng: 139.69 }, rider_capacity: 2 }),
  });
  const actors = await actorsResponse.json() as {
    riders: Array<{ id: string; token: string }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  };
  const closest = actors.riders[0];
  const farther = actors.riders[1];
  const customer = actors.customers[0];
  const restaurant = actors.restaurants[0];
  const customerHeaders = { authorization: `Bearer ${customer.token}`, "content-type": "application/json" };
  const restaurantHeaders = { authorization: `Bearer ${restaurant.token}`, "content-type": "application/json" };
  for (const [rider, lat] of [[closest, 35.6805], [farther, 35.685]] as const) {
    const location = await request(`/api/riders/${rider.id}/location`, {
      method: "POST",
      headers: { authorization: `Bearer ${rider.token}`, "content-type": "application/json" },
      body: JSON.stringify({ lat, lng: 139.69 }),
    });
    assert.equal(location.status, 204);
  }

  const createReadyOrder = async (key: string) => {
    const created = await request("/api/orders", {
      method: "POST",
      headers: { ...customerHeaders, "Idempotency-Key": key },
      body: JSON.stringify({
        restaurant_id: restaurant.id,
        delivery_address: { lat: 35.69, lng: 139.69 },
        items: [{ name: "Nearest rider test", quantity: 1, unit_price: 1000 }],
      }),
    });
    assert.equal(created.status, 201);
    const order = await created.json() as { id: string; total: number };
    const event = { id: `nearest-${key}`, type: "payment.succeeded", data: { order_id: order.id, amount: order.total } };
    const rawBody = JSON.stringify(event);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = createHmac("sha256", "whsec_aiopen_r2_test").update(`${timestamp}.${rawBody}`).digest("hex");
    const payment = await request("/api/payments/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Signature": `t=${timestamp},v1=${signature}` },
      body: rawBody,
    });
    assert.equal(payment.status, 200);
    for (const status of ["ACCEPTED", "READY"]) {
      const changed = await request(`/api/orders/${order.id}/status`, {
        method: "POST",
        headers: restaurantHeaders,
        body: JSON.stringify({ status }),
      });
      assert.equal(changed.status, 200);
    }
    return order.id;
  };
  const nextOfferFor = async (orderId: string) => {
    for (let attempt = 0; attempt < 60; attempt++) {
      for (const rider of [closest, farther]) {
        const response = await request(`/api/riders/${rider.id}/offers`, {
          headers: { authorization: `Bearer ${rider.token}` },
        });
        const body = await response.json() as { offers: Array<{ offer_id: string; order_id: string }> };
        const offer = body.offers.find(candidate => candidate.order_id === orderId);
        if (offer) return { rider, offer };
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const orderState = database.prepare("SELECT id,status,rider_id,restaurant_id FROM orders WHERE id=?").get(orderId);
    const jobState = database.prepare("SELECT * FROM dispatch_jobs WHERE order_id=?").get(orderId);
    const riderState = database.prepare(`
      SELECT id,lat,lng,capacity,last_seen_at,
        (SELECT COUNT(*) FROM orders o WHERE o.rider_id=users.id AND o.status IN ('READY','PICKED_UP')) AS load
      FROM users WHERE id IN (?,?)
    `).all(closest.id, farther.id);
    const offerState = database.prepare("SELECT id,rider_id,status,expires_at FROM offers WHERE order_id=?").all(orderId);
    const assignedState = database.prepare("SELECT id,status,rider_id FROM orders WHERE rider_id IN (?,?)").all(closest.id, farther.id);
    throw new Error(`No rider offer was created for order ${orderId}; order=${JSON.stringify(orderState)} job=${JSON.stringify(jobState)} offers=${JSON.stringify(offerState)} assigned=${JSON.stringify(assignedState)} riders=${JSON.stringify(riderState)}.`);
  };
  const acceptOffer = async (rider: typeof closest, offerId: string) => {
    const accepted = await request(`/api/riders/${rider.id}/offers/${offerId}/accept`, {
      method: "POST",
      headers: { authorization: `Bearer ${rider.token}` },
    });
    assert.equal(accepted.status, 200);
  };

  const firstOrderId = await createReadyOrder("nearest-first");
  const first = await nextOfferFor(firstOrderId);
  assert.equal(first.rider.id, closest.id);
  await acceptOffer(first.rider, first.offer.offer_id);

  const secondOrderId = await createReadyOrder("nearest-second");
  const second = await nextOfferFor(secondOrderId);
  assert.equal(second.rider.id, closest.id);

  const storedEvent = database.prepare(
    "SELECT payload FROM order_events WHERE order_id=? AND type='offer.created' ORDER BY id DESC LIMIT 1",
  ).get(secondOrderId) as { payload: string } | undefined;
  assert.ok(storedEvent);
  const payload = JSON.parse(storedEvent.payload) as { dispatch_latency_ms: number };
  assert.ok(Number.isFinite(payload.dispatch_latency_ms));
  assert.ok(payload.dispatch_latency_ms >= 0);
  assert.ok(payload.dispatch_latency_ms < 5_000, `Dispatch took ${payload.dispatch_latency_ms} ms.`);
});
