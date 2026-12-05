-- 0035_board_order.sql
-- A job's place in the queue on the board. People who run jobs drag jobs up
-- and down (PUT /api/projects/order, src/services/projects.js); the board
-- lists jobs in that order. NULL means "never placed": such a job comes after
-- the placed ones, by construction date, as the board was ordered before.
ALTER TABLE projects ADD COLUMN board_order integer;
