-- The Drive change channel's token is now kept as a SHA-256 hash, not as text. Google sends the token back on every
-- notice (X-Goog-Channel-Token) and Carrel only has to recognize it, so a reader of D1 no longer gets a value that
-- would let them replay notices. The token is a random UUID, so a plain SHA-256 is enough (there is nothing to guess
-- and nothing to brute-force).
--
-- Expand only: a column is added and nothing is dropped. The old `token` column stays, written as '' from now on; the
-- row the channel already has is upgraded by the code (its token hashed, its text blanked) on the next cron run.
ALTER TABLE drive_watch ADD COLUMN token_hash TEXT;
