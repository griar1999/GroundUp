-- 0049_receipt_review.sql
-- Receipts photographed by crew. Anyone on a job may photograph a receipt from
-- the Jobs screen; it is read, the person confirms the job, and it goes onto
-- that job as a cost with its photo and items. When the person who saved it
-- may not change money (crew), the receipt is marked for review so an owner
-- or the office looks it over (src/services/receipts.js, /api/supplier-receipts).
--
-- Security: crew still cannot read receipts, costs or any other money
-- (the select policies of 0048 and 0010 are unchanged). Their one receipt is
-- written for them by the server, after it has checked they can see the job.

ALTER TABLE receipts ADD COLUMN needs_review boolean NOT NULL DEFAULT false;
CREATE INDEX receipts_review_idx ON receipts (company_id) WHERE needs_review;

-- "Is this a reimbursement for you?": the person paid out of their own pocket and is owed the money back.
-- The receipt is tagged, and its cost says who paid (the person who sent it in).
ALTER TABLE receipts ADD COLUMN reimbursement boolean NOT NULL DEFAULT false;
