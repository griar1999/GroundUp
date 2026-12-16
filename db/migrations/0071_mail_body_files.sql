-- 0071_mail_body_files.sql
-- Mail reads the full text of a conversation to find its job, and saves the files that came with a conversation
-- filed under a job into that job's Files (owner, 2026-12-16: "Read the full email body to find the job too" and "if
-- invoices or images or files are attached placed them in under the FILE and dropbox folder"). src/services/mailbox.js:
--   * mail_threads.body_checked_at: when the conversation's full text and files were last read. Read again when
--     the conversation changes after that (a new message: updated_at is later), or when a person files it under a job
--     (set back to empty). Empty = not read yet.
--   * files.mail_ref: the e-mail file a job file came from (the message's Message-ID header and the file's place in
--     it), so the same file is saved once, even when it reached several people's mailboxes. The job file is then
--     copied to Dropbox like any other job file (src/services/dropbox.js copyPending).

ALTER TABLE mail_threads ADD COLUMN body_checked_at timestamptz;
ALTER TABLE files ADD COLUMN mail_ref text CHECK (length(mail_ref) <= 600);
CREATE UNIQUE INDEX files_mail_ref_idx ON files (company_id, mail_ref) WHERE mail_ref IS NOT NULL;
