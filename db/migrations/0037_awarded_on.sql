-- 0037_awarded_on.sql
-- The day a job was awarded (the contract was won). The Dashboard counts a
-- job's contract value as Revenue in the period of this day, whether or not
-- construction has started (public/app.js dashboardScreen; read through
-- GET /api/reports/work, changed with PATCH /api/projects/:id). NULL means
-- not filled in yet; the Dashboard then falls back to the construction date.
ALTER TABLE projects ADD COLUMN awarded_on date;
