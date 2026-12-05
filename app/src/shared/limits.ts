// Input limits the Worker enforces and the forms mirror, so a form never
// accepts what the API will refuse.

export const PASSWORD_MIN_LENGTH = 8;
export const DISPLAY_NAME_MAX_LENGTH = 64;
export const NOTICE_TITLE_MAX_LENGTH = 120;
/** A notification ruleset's name, and each rule's inside it. */
export const RULE_NAME_MAX_LENGTH = 64;
/** A shared SAML profile's name. */
export const SAML_PROFILE_NAME_MAX_LENGTH = 64;

/** A TOTP code is six digits; a backup code is eight hex digits. Both may be
 *  typed with spaces or an optional hyphen, so this bounds the raw input. */
export const TWO_FACTOR_CODE_MAX_LENGTH = 11;

/** True when `code` is a six-digit TOTP code or an eight-hex-digit backup code,
 *  ignoring spaces and hyphens. The Worker normalises the same way. */
export function isTwoFactorCode(code: string): boolean {
  const normalized = code.replace(/[\s-]/g, "").toUpperCase();
  return /^\d{6}$/.test(normalized) || /^[0-9A-F]{8}$/.test(normalized);
}
