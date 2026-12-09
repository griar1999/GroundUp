-- 0056_bid_stage.sql
-- Bids are kept apart from jobs until they are won (owner, 2026-12-09: "the bid does not become a job until it is
-- approved"). A bid and a job are the same projects row with a stage: 'bid' while it is being priced, 'job' once
-- won (the client approved the proposal, or the company marked it won), 'lost' when another company got it. The
-- estimate, proposal, sub bids and files stay on the row through every stage, so nothing is copied on winning.
-- Read and written by src/services/projects.js (stage, Won, Lost) and src/services/estimates.js (an approved
-- proposal wins the bid) through /api/projects* (src/app.js); shown on the Bids screen and a job's Bid tab
-- (public/app.js). Jobs, Board, Calendar and the Dashboard list only stage 'job'.
--
-- Every row that exists today is a job.

ALTER TABLE projects ADD COLUMN stage text NOT NULL DEFAULT 'job' CHECK (stage IN ('bid', 'job', 'lost'));
CREATE INDEX projects_stage_idx ON projects (company_id, stage);
-- What the company learned when a bid was lost (for comparing its prices later): the winning price in whole cents
-- if known, who won, why, and the day it was marked lost.
ALTER TABLE projects ADD COLUMN lost_price_cents bigint CHECK (lost_price_cents IS NULL OR lost_price_cents BETWEEN 0 AND 100000000000);
ALTER TABLE projects ADD COLUMN lost_to text CHECK (lost_to IS NULL OR length(lost_to) <= 120);
ALTER TABLE projects ADD COLUMN lost_reason text CHECK (lost_reason IS NULL OR length(lost_reason) <= 300);
ALTER TABLE projects ADD COLUMN lost_on date;
