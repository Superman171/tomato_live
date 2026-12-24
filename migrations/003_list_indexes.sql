-- GET /api/orders lists the newest first. Customers and restaurants already had an index for that.
CREATE INDEX orders_rider_idx   ON orders (rider_id, created_at DESC);
CREATE INDEX orders_created_idx ON orders (created_at DESC);
