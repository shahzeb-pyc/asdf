-- Spec 339: account cards show initials instead of Facebook's
-- default silhouette.
--
-- Accounts with no Facebook profile photo had the default silhouette
-- asset URL stored in social_accounts.avatar_url at connect (and
-- rewritten nightly by the identity refresh), so cards rendered a
-- grey silhouette instead of the initials fallback. The writers now
-- request picture{url,is_silhouette} and store null for a silhouette;
-- this backfill nulls the rows already stored (1,333 of 2,102
-- non-null Facebook avatars at diagnosis, 2026-12-18).
--
-- The asset id 84628273 is Facebook's default-profile-picture media
-- (path /v/t1.30497-1/84628273...). Older platform-lookaside avatar
-- URLs cannot be classified from the URL alone and are deliberately
-- not pattern-matched here: the daily identity refresh nulls them
-- after deploy if they are silhouettes.
--
-- Idempotent: re-applying matches zero rows. Safe in either deploy
-- order — avatar_url is nullable and every consumer already treats
-- null as "no picture"; if this lands before the code, an old writer
-- may re-store a silhouette until deploy, which the next daily
-- refresh then nulls. No reverse migration: the nulled URLs were
-- Facebook's shared default asset, not account data.

UPDATE public.social_accounts
SET avatar_url = NULL
WHERE platform = 'facebook'
  AND avatar_url LIKE '%84628273%';
