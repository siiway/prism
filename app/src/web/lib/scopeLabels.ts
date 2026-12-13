// Plain-language names for OAuth scopes (oauth.scope<Name>Label / Desc), the
// one list behind the approval screen, the device-code screen and Connected
// apps. Scopes without one, such as another app's app:<client>:<perm> scopes,
// fall back to the raw value.

import type { TFunction } from "i18next";

const KEYS = {
  openid: "Identity",
  profile: "Profile",
  email: "Email",
  "profile:write": "ProfileWrite",
  offline_access: "Offline",
  "apps:read": "Apps",
  "apps:write": "AppsWrite",
  "teams:read": "Teams",
  "teams:write": "TeamsWrite",
  "teams:create": "TeamsCreate",
  "teams:delete": "TeamsDelete",
  "domains:read": "Domains",
  "domains:write": "DomainsWrite",
  "social:read": "SocialRead",
  "social:write": "SocialWrite",
  "webhooks:read": "WebhooksRead",
  "webhooks:write": "WebhooksWrite",
} as const;
type ScopeName = (typeof KEYS)[keyof typeof KEYS];

export interface ScopeLabel {
  label: string;
  desc?: string;
}

export function scopeLabel(t: TFunction, scope: string): ScopeLabel {
  const key: ScopeName | undefined = (KEYS as Record<string, ScopeName>)[scope];
  if (!key) return { label: scope };
  return {
    label: t(`oauth.scope${key}Label`),
    desc: t(`oauth.scope${key}Desc`),
  };
}
