-- 0025_file_storage.sql
-- File contents move out of the database into object storage (Cloudflare R2;
-- src/services/storage.js). attachments keeps everything about a file except
-- its bytes: storage_key says where they are. Read and written by
-- src/services/attachments.js.
--
-- Why: photos and plans add up quickly, and a database is the wrong place
-- for them. Nothing about who may see a file changes: a file is still found
-- through this table, under the same row-level security, before its bytes
-- are fetched.
--
-- Files attached before this migration keep their bytes in file_base64 until
-- they are copied across; a row has exactly one of the two.

ALTER TABLE attachments ADD COLUMN storage_key text CHECK (length(storage_key) <= 200);
ALTER TABLE attachments ALTER COLUMN file_base64 DROP NOT NULL;
ALTER TABLE attachments ADD CONSTRAINT attachments_one_store CHECK (num_nonnulls(file_base64, storage_key) = 1);
