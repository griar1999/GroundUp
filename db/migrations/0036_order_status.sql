-- 0036_order_status.sql
-- Where an ordered item stands, for the steps of a job that are an order or a
-- delivery (floor, fixtures, graphics): paid, ordered, in transit, delivered.
-- Shown and changed on the job board in place of the e-mail icon
-- (PATCH /api/tasks/:id, src/services/projects.js). NULL means not started.
-- "delivered" also ticks the step done; the service does that, not the table.
ALTER TABLE project_tasks ADD COLUMN order_status text
  CHECK (order_status IN ('paid', 'ordered', 'in_transit', 'delivered'));
