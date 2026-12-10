-- 0061_plan_sheets.sql
-- The plan viewer's saved work per sheet (owner, 2026-12-10: "on a tablet, draw a line on the plans to check the
-- length of a wall or section"). A sheet is one page of a job's PDF file (files, 0026). For each sheet: its scale
-- (how many PDF points make one real foot, from a standard drawing scale or from two points of a known dimension)
-- and the marks drawn on it (lengths, runs, areas, counts), in PDF points so they stay put at any zoom.
-- Read and written by src/services/plan-sheets.js through /api/files/:id/sheets (src/app.js); drawn by the plan viewer
-- (public/plan-viewer.js).
--
-- Security: a sheet is seen by whoever may see its file (the files policies, 0052, decide; crew included, since
-- crew use the plans in the field). Saving a scale or marks needs projects.edit, so crew can measure but what they
-- draw is not kept.

CREATE TABLE plan_sheets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  file_id uuid NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  page integer NOT NULL CHECK (page BETWEEN 1 AND 2000),
  -- PDF points (1/72 inch of paper) per real foot; 1/4" = 1'-0" is 18. NULL until a scale is set.
  points_per_foot double precision CHECK (points_per_foot IS NULL OR (points_per_foot > 0.001 AND points_per_foot < 100000)),
  -- How the scale was set, as shown ("1/4\" = 1'-0\"", or "Set from 24'-0\"").
  scale_label text NOT NULL DEFAULT '' CHECK (length(scale_label) <= 60),
  -- [{ "kind": "line"|"run"|"area"|"count", "points": [[x, y], ...], "label": "..." }], at most 500 marks.
  marks jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(marks) = 'array' AND jsonb_array_length(marks) <= 500),
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (file_id, page)
);

ALTER TABLE plan_sheets ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON plan_sheets TO groundup_app;
CREATE POLICY plan_sheets_select ON plan_sheets FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('projects.view') AND EXISTS (SELECT 1 FROM files f WHERE f.id = plan_sheets.file_id));
CREATE POLICY plan_sheets_write ON plan_sheets FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('projects.edit') AND EXISTS (SELECT 1 FROM files f WHERE f.id = plan_sheets.file_id))
  WITH CHECK (company_id = app_company_id() AND app_can('projects.edit') AND EXISTS (SELECT 1 FROM files f WHERE f.id = plan_sheets.file_id));
