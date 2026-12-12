-- An authorization code records the consent it was issued under, so the
-- token endpoint can refuse to redeem one whose consent was revoked between
-- the approval reading that consent and the code being written (the
-- revocation deletes the codes it finds; this closes the window). First-party
-- apps need no consent, so their codes carry none.
ALTER TABLE oauth_codes ADD COLUMN consent_id TEXT;
