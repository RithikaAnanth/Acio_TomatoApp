import { afterCommit, query } from "./db";
import { broadcastOrder, subscribeOrder } from "./redis";

type Listener = (event: { type: string; data: unknown }) => void;
const ETA_SPEED_KM_PER_MINUTE = 0.35;
const STRAIGHT_LINE_ROUTE_ADJUSTMENT = 1.25;

function estimateTravelMinutes(straightLineDistanceKm: number): number {
  return Math.max(1, Math.ceil(straightLineDistanceKm * STRAIGHT_LINE_ROUTE_ADJUSTMENT / ETA_SPEED_KM_PER_MINUTE));
}

export async function publish(orderId: string, type: string, data: unknown, persist = true): Promise<void> {
  if (persist) {
    await query.run("INSERT INTO order_events (order_id,type,payload,created_at) VALUES (?,?,?,?)",
      orderId, type, JSON.stringify(data), Date.now());
  }
  afterCommit(() => broadcastOrder(orderId, { type, data }));
}

export function subscribe(orderId: string, listener: Listener): () => void {
  return subscribeOrder(orderId, listener);
}

export function distanceKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const radians = (degrees: number) => degrees * Math.PI / 180;
  const dLat = radians(lat2 - lat1);
  const dLng = radians(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export async function getOrderView(orderId: string) {
  const order = await query.get(`
    SELECT o.*, r.lat AS restaurant_lat, r.lng AS restaurant_lng,
      rider.lat AS rider_lat, rider.lng AS rider_lng
    FROM orders o
    JOIN users r ON r.id=o.restaurant_id
    LEFT JOIN users rider ON rider.id=o.rider_id
    WHERE o.id=?
  `, orderId) as Record<string, unknown> | undefined;
  if (!order) return undefined;

  let etaMinutes: number | null = null;
  if (typeof order.rider_lat === "number" && typeof order.rider_lng === "number") {
    const distance = distanceKm(order.rider_lat, order.rider_lng, order.delivery_lat as number, order.delivery_lng as number);
    etaMinutes = estimateTravelMinutes(distance);
  } else if (order.status === "ACCEPTED" || order.status === "PLACED") {
    etaMinutes = estimateTravelMinutes(distanceKm(
      order.restaurant_lat as number, order.restaurant_lng as number,
      order.delivery_lat as number, order.delivery_lng as number,
    ));
  }
  return {
    id: order.id,
    status: order.status,
    total: order.total,
    payment_status: order.payment_status,
    restaurant_id: order.restaurant_id,
    customer_id: order.customer_id,
    rider_id: order.rider_id,
    rider_location: order.rider_lat === null ? null : { lat: order.rider_lat, lng: order.rider_lng },
    eta_minutes: etaMinutes,
    created_at: order.created_at,
    updated_at: order.updated_at,
  };
}
