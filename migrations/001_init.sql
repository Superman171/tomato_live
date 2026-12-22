CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  email         text UNIQUE,
  password_hash text,
  name          text NOT NULL,
  lat           double precision,
  lng           double precision,
  is_eval       boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- A restaurant or rider shares its id with its user, so token subject = resource id.
CREATE TABLE restaurants (
  id   uuid PRIMARY KEY REFERENCES users(id),
  name text NOT NULL,
  lat  double precision NOT NULL,
  lng  double precision NOT NULL
);

CREATE TABLE menu_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  name          text NOT NULL,
  price_paise   integer NOT NULL CHECK (price_paise > 0),
  UNIQUE (restaurant_id, name)
);

-- load counts accepted orders not yet delivered PLUS live offers. A pending offer holds a slot,
-- so a rider can never accept their way past capacity.
CREATE TABLE riders (
  id       uuid PRIMARY KEY REFERENCES users(id),
  capacity integer NOT NULL CHECK (capacity > 0),
  load     integer NOT NULL DEFAULT 0,
  CONSTRAINT rider_load_within_capacity CHECK (load BETWEEN 0 AND capacity)
);

CREATE TABLE orders (
  id                uuid PRIMARY KEY,
  customer_id       uuid NOT NULL REFERENCES users(id),
  restaurant_id     uuid NOT NULL REFERENCES restaurants(id),
  rider_id          uuid REFERENCES riders(id),
  status            text NOT NULL DEFAULT 'PLACED'
                    CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status    text NOT NULL DEFAULT 'PENDING'
                    CHECK (payment_status IN ('PENDING','PAID','REFUND_PENDING')),
  total_paise       integer NOT NULL CHECK (total_paise > 0),
  drop_lat          double precision NOT NULL,
  drop_lng          double precision NOT NULL,
  prep_minutes      integer NOT NULL DEFAULT 15,
  batched_with      uuid REFERENCES orders(id),
  dispatch_attempts integer NOT NULL DEFAULT 0,
  next_dispatch_at  timestamptz,
  promised_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  accepted_at       timestamptz,
  ready_at          timestamptz,
  assigned_at       timestamptz,
  picked_up_at      timestamptz,
  delivered_at      timestamptz,
  cancelled_at      timestamptz,
  CONSTRAINT moving_order_has_rider CHECK (status NOT IN ('PICKED_UP','DELIVERED') OR rider_id IS NOT NULL)
);
CREATE INDEX orders_waiting_idx  ON orders (next_dispatch_at) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX orders_customer_idx ON orders (customer_id, created_at DESC);
CREATE INDEX orders_restaurant_idx ON orders (restaurant_id, created_at DESC);
CREATE INDEX orders_rider_active_idx ON orders (rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE INDEX orders_active_idx   ON orders (promised_at) WHERE status IN ('ACCEPTED','READY','PICKED_UP');

CREATE TABLE order_items (
  order_id    uuid NOT NULL REFERENCES orders(id),
  line        integer NOT NULL,
  name        text NOT NULL,
  quantity    integer NOT NULL CHECK (quantity > 0),
  price_paise integer NOT NULL CHECK (price_paise > 0),
  PRIMARY KEY (order_id, line)
);

CREATE TABLE order_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders(id),
  from_status text,
  to_status   text NOT NULL,
  actor_role  text NOT NULL,
  actor_id    uuid,
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX order_events_order_idx ON order_events (order_id, id);

CREATE TABLE offers (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   uuid NOT NULL REFERENCES orders(id),
  rider_id   uuid NOT NULL REFERENCES riders(id),
  status     text NOT NULL DEFAULT 'PENDING'
             CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','REJECTED','CANCELLED')),
  distance_m integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  closed_at  timestamptz
);
-- The guarantee behind "never two riders for one order": at most one live offer per order.
CREATE UNIQUE INDEX one_live_offer_per_order ON offers (order_id) WHERE status IN ('PENDING','ACCEPTED');
CREATE INDEX offers_order_idx   ON offers (order_id);
CREATE INDEX offers_pending_rider_idx  ON offers (rider_id)   WHERE status = 'PENDING';
CREATE INDEX offers_pending_expiry_idx ON offers (expires_at) WHERE status = 'PENDING';

CREATE TABLE webhook_events (
  id          text PRIMARY KEY,
  type        text NOT NULL,
  body_hash   text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE payments (
  event_id     text PRIMARY KEY REFERENCES webhook_events(id),
  order_id     uuid NOT NULL REFERENCES orders(id),
  amount_paise integer NOT NULL,
  outcome      text NOT NULL CHECK (outcome IN ('APPLIED','ALREADY_PAID','REFUND_PENDING')),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX one_applied_payment_per_order ON payments (order_id) WHERE outcome = 'APPLIED';

CREATE TABLE idempotency_keys (
  customer_id  uuid NOT NULL REFERENCES users(id),
  key          text NOT NULL,
  request_hash text NOT NULL,
  order_id     uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, key)
);
