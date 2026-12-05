-- 0033_connect_pkce.sql
-- Some services (Monday.com) require PKCE on sign-in: Metivo sends the hash of
-- a one-time secret when the sign-in starts and the secret itself when it
-- finishes, so a stolen sign-in code is useless without it. The secret waits
-- here with the state for at most ten minutes, sealed with the server's key
-- like the tokens are. No grants: only the system path reads this table.
ALTER TABLE connection_states ADD COLUMN verifier_cipher text CHECK (length(verifier_cipher) <= 500);
