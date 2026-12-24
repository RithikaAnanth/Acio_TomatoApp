export const postgresMigrations = [{
  version: "001_initial_postgis_schema",
  sql: `
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
      email TEXT UNIQUE,
      password_hash TEXT,
      capacity INTEGER,
      lat DOUBLE PRECISION,
      lng DOUBLE PRECISION,
      geo geometry(Point,4326),
      last_seen_at BIGINT,
      created_at BIGINT NOT NULL
    );
    CREATE INDEX users_rider_geo_gist ON users USING GIST ((geo::geography));
    CREATE TABLE orders (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL REFERENCES users(id),
      restaurant_id TEXT NOT NULL REFERENCES users(id),
      status TEXT NOT NULL CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
      payment_status TEXT NOT NULL DEFAULT 'pending' CHECK (payment_status IN ('pending','succeeded')),
      total BIGINT NOT NULL,
      delivery_lat DOUBLE PRECISION NOT NULL,
      delivery_lng DOUBLE PRECISION NOT NULL,
      rider_id TEXT REFERENCES users(id),
      created_at BIGINT NOT NULL,
      accepted_at BIGINT,
      ready_at BIGINT,
      picked_up_at BIGINT,
      delivered_at BIGINT,
      updated_at BIGINT NOT NULL
    );
    CREATE INDEX orders_rider_status ON orders(rider_id,status);
    CREATE INDEX orders_dispatch_candidates ON orders(restaurant_id,status) WHERE rider_id IS NULL;
    CREATE TABLE order_items (
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      unit_price BIGINT NOT NULL
    );
    CREATE TABLE idempotency_keys (
      customer_id TEXT NOT NULL REFERENCES users(id),
      key TEXT NOT NULL,
      order_id TEXT NOT NULL REFERENCES orders(id),
      PRIMARY KEY (customer_id,key)
    );
    CREATE TABLE dispatch_jobs (
      order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
      available_at BIGINT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX dispatch_jobs_available ON dispatch_jobs(available_at);
    CREATE TABLE offers (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      rider_id TEXT NOT NULL REFERENCES users(id),
      status TEXT NOT NULL CHECK (status IN ('pending','accepted','expired','declined')),
      created_at BIGINT NOT NULL,
      expires_at BIGINT NOT NULL,
      surge_multiplier DOUBLE PRECISION NOT NULL DEFAULT 1,
      UNIQUE(order_id,rider_id)
    );
    CREATE INDEX offers_rider_status ON offers(rider_id,status);
    CREATE INDEX offers_order_status ON offers(order_id,status);
    CREATE UNIQUE INDEX offers_one_pending_per_rider ON offers(rider_id) WHERE status='pending';
    CREATE TABLE offer_orders (
      offer_id TEXT NOT NULL REFERENCES offers(id) ON DELETE CASCADE,
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      PRIMARY KEY(offer_id,order_id),
      UNIQUE(order_id,offer_id)
    );
    CREATE TABLE payments (
      event_id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES orders(id),
      amount BIGINT NOT NULL,
      received_at BIGINT NOT NULL
    );
    CREATE TABLE order_events (
      id BIGSERIAL PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at BIGINT NOT NULL
    );
    CREATE INDEX order_events_order_id_id ON order_events(order_id,id);
  `,
}, {
  version: "002_pending_order_offer_claims",
  sql: `
    ALTER TABLE offer_orders ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending','accepted','expired'));
    UPDATE offer_orders oo SET status=o.status
      FROM offers o WHERE o.id=oo.offer_id AND o.status<>'pending';
    CREATE UNIQUE INDEX offer_orders_one_pending_per_order
      ON offer_orders(order_id) WHERE status='pending';
  `,
}, {
  version: "003_dispatch_expiry_indexes",
  sql: `
    CREATE INDEX IF NOT EXISTS offers_pending_expiry
      ON offers(expires_at) WHERE status='pending';
  `,
}] as const;
