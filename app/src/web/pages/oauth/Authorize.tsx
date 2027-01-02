// OAuth 2.0 Authorization / Consent screen

import {
  Avatar,
  Button,
  Checkbox,
  Dropdown,
  Option,
  Spinner,
  Text,
  Title2,
  makeStyles,
  tokens,
} from "@fluentui/react-components";
import { LoadingPage } from "@siiway/ui-react";
import {
  CheckmarkRegular,
  DismissRegular,
  PeopleRegular,
} from "@fluentui/react-icons";
import { useState, useEffect, useRef } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useSiteName } from "../../lib/useSiteName";
import { ApiError } from "../../lib/api";
import { apiErrorText } from "../../lib/apiError";
import { useApi } from "../../lib/api-context";
import { scopeLabel } from "../../lib/scopeLabels";
import { AuthShell } from "../../components/AuthShell";
import { useAuthStore } from "../../store/auth";
import { AppScopeList } from "../../components/AppScopeList";
import { OAuthConsentHeader } from "../../components/OAuthConsentHeader";
import type { TeamPermission } from "../../../shared/scopes";

const TEAM_PERMISSION_KEYS: Record<TeamPermission, string> = {
  read: "oauth.teamScopePermRead",
  write: "oauth.teamScopePermWrite",
  delete: "oauth.teamScopePermDelete",
  "member:read": "oauth.teamScopePermMemberRead",
  "member:write": "oauth.teamScopePermMemberWrite",
  "member:profile:read": "oauth.teamScopePermMemberProfileRead",
};

const useStyles = makeStyles({
  scopeList: {
    display: "flex",
    flexDirection: "column",
    gap: "8px",
  },
  scopeItem: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    fontSize: tokens.fontSizeBase300,
  },
  actions: {
    display: "flex",
    flexDirection: "column",
    gap: "8px",
  },
  divider: {
    borderTop: `1px solid ${tokens.colorNeutralStroke1}`,
  },
  teamField: {
    display: "flex",
    flexDirection: "column",
    gap: "4px",
  },
  teamScopeSection: {
    padding: "16px",
    borderRadius: "8px",
    border: `1.5px solid ${tokens.colorPaletteMarigoldBorder1}`,
    background: tokens.colorPaletteMarigoldBackground1,
    display: "flex",
    flexDirection: "column",
    gap: "12px",
  },
});

export function Authorize() {
  const api = useApi();
  const styles = useStyles();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { user } = useAuthStore();
  const { t } = useTranslation();
  const siteName = useSiteName();

  const params = Object.fromEntries(searchParams.entries());

  const { data, isLoading, error } = useQuery({
    // Keyed on the whole query: any other authorization request, even for the
    // same client and redirect_uri, needs its own answer.
    queryKey: ["oauth-authorize", searchParams.toString()],
    // The raw query, so the server sees (and refuses) a repeated parameter
    // that Object.fromEntries above would have collapsed.
    queryFn: () => api.oauthAuthorizeInfo(searchParams),
    retry: false,
  });

  useEffect(() => {
    if (
      error instanceof ApiError &&
      error.status === 403 &&
      typeof error.data === "object" &&
      error.data !== null &&
      (error.data as Record<string, unknown>).error === "unauthorized_whitelist"
    ) {
      const appName = (error.data as Record<string, unknown>).app_name ?? "";
      navigate(`/unauthorized?app_name=${encodeURIComponent(String(appName))}`);
    }
  }, [error, navigate]);

  const [loading, setLoading] = useState(false);
  const inFlight = useRef(false);
  const autoApproved = useRef(false);

  const [selectedTeamId, setSelectedTeamId] = useState<string>("");
  const [teamScopeError, setTeamScopeError] = useState<string | null>(null);
  const [declinedScopes, setDeclinedScopes] = useState<Set<string>>(new Set());

  const requiresTeamGrant = data?.requires_team_grant ?? false;

  // "Log back in" — offered when the user already has a token for this app
  // and the scopes they're about to grant match the prior consent exactly,
  // so the new token cleanly replaces the old one. Skipped for team grants
  // because the user could pick a different team than they did last time.
  const approvedScopesSorted = (data?.scopes ?? [])
    .filter((s) => !declinedScopes.has(s))
    .slice()
    .sort();
  const priorScopesSorted = (data?.existing_consent_scopes ?? [])
    .slice()
    .sort();
  const canLogBackIn =
    !requiresTeamGrant &&
    (data?.existing_token_count ?? 0) > 0 &&
    data?.existing_consent_scopes != null &&
    approvedScopesSorted.length === priorScopesSorted.length &&
    approvedScopesSorted.every((s, i) => s === priorScopesSorted[i]);
  const teamGrantReady = !requiresTeamGrant || selectedTeamId.length > 0;
  const canAlwaysAuthorize =
    data && !data.app.is_first_party && !requiresTeamGrant;

  const handleDecision = async (
    action: "approve" | "deny",
    mode: "once" | "always" = "once",
  ) => {
    if (!data || loading || inFlight.current) return;
    setTeamScopeError(null);
    inFlight.current = true;
    setLoading(true);
    try {
      const approvedScopes = data.scopes.filter((s) => !declinedScopes.has(s));
      const res = await api.oauthApprove({
        client_id: params.client_id,
        redirect_uri: params.redirect_uri,
        scope: approvedScopes.join(" "),
        state: params.state,
        code_challenge: params.code_challenge,
        code_challenge_method: params.code_challenge_method,
        nonce: params.nonce,
        // RFC 9126: when the request was pushed, forward its request_uri; the
        // server reads redirect_uri / PKCE / nonce / resource from it.
        ...(params.request_uri ? { request_uri: params.request_uri } : {}),
        // OIDC: forward max_age so the server can enforce re-authentication.
        ...(params.max_age ? { max_age: Number(params.max_age) } : {}),
        ...(params.prompt ? { prompt: params.prompt } : {}),
        action,
        ...(action === "approve"
          ? {
              authorization_mode: mode,
            }
          : {}),
        ...(requiresTeamGrant && action === "approve"
          ? { team_id: selectedTeamId }
          : {}),
        ...(action === "approve" && canLogBackIn
          ? { revoke_existing_tokens: true }
          : {}),
      });
      window.location.href = res.redirect;
    } catch (err) {
      if (err instanceof ApiError) {
        // Session expired / invalid during the POST — redirect to login
        // so the user can re-authenticate and return to the consent screen.
        if (err.status === 401 || err.code === "unauthorized") {
          const loginUrl = `/login?redirect=${encodeURIComponent(window.location.pathname + window.location.search)}`;
          navigate(loginUrl, { replace: true });
          return;
        }

        const errorCode = err.code;
        const humanMsg = err.message; // already translated
        if (
          errorCode === "team_id_required" ||
          errorCode === "team_scope_forbidden" ||
          errorCode === "team_scope_owner_required"
        ) {
          setTeamScopeError(humanMsg);
          setLoading(false);
          return;
        }
        // With a pushed request the browser URL carries no redirect_uri; use
        // the one the server resolved and returned via app-info.
        const redirectTarget = data?.redirect_uri ?? params.redirect_uri;
        const url = new URL(redirectTarget);
        url.searchParams.set("error", "server_error");
        // For the app's developers, not the person here: the stable code.
        url.searchParams.set("error_description", errorCode);
        if (params.state) url.searchParams.set("state", params.state);
        window.location.href = url.toString();
      } else {
        const redirectTarget = data?.redirect_uri ?? params.redirect_uri;
        const url = new URL(redirectTarget);
        url.searchParams.set("error", "server_error");
        if (params.state) url.searchParams.set("state", params.state);
        window.location.href = url.toString();
      }
    } finally {
      inFlight.current = false;
    }
  };

  // If the user navigates back and the browser restores this page from
  // bfcache, don't leave the action buttons permanently disabled.
  useEffect(() => {
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted && !inFlight.current) setLoading(false);
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  // A "reauth_done" marker on the URL means the user just re-authenticated for
  // this request (we set it on the return from /login), so a prompt=login /
  // max_age requirement is now satisfied even though the server still reports it.
  const reauthSatisfied = params.reauth_done === "1";

  // OIDC prompt=none: no UI is allowed. If the server says the request can't be
  // satisfied silently, bounce the error straight back to the client.
  useEffect(() => {
    if (data?.prompt_none_error) {
      const target = data.redirect_uri;
      if (!target) return;
      const url = new URL(target);
      url.searchParams.set("error", data.prompt_none_error);
      const st = data.state ?? params.state;
      if (st) url.searchParams.set("state", st);
      window.location.href = url.toString();
    }
  }, [data, params.state]);

  // OIDC prompt=login / max_age: force a fresh authentication, then return here
  // with a marker so the requirement is treated as satisfied (no loop). Only
  // for interactive prompts — prompt=none errors above instead.
  useEffect(() => {
    if (
      data &&
      data.reauth_required &&
      data.prompt !== "none" &&
      !reauthSatisfied
    ) {
      const back = new URL(window.location.href);
      back.searchParams.set("reauth_done", "1");
      const returnTo = back.pathname + back.search;
      navigate(`/login?redirect=${encodeURIComponent(returnTo)}&reauth=1`, {
        replace: true,
      });
    }
  }, [data, navigate, reauthSatisfied]);

  // Auto-approve first-party apps, remembered auto-authorization apps,
  // or any app under prompt=none whose prior consent covers the request —
  // but never skip consent for team-level scopes, nor when the client explicitly asked for consent.
  useEffect(() => {
    if (!user || !data || autoApproved.current) return;
    if (data.requires_team_grant) return;
    if (data.prompt === "consent") return;
    if (data.reauth_required && !reauthSatisfied) return;
    const silentPromptNone = data.prompt === "none" && !data.prompt_none_error;
    if (
      data.app.is_first_party ||
      data.auto_authorize_eligible ||
      silentPromptNone
    ) {
      autoApproved.current = true;
      // Defer out of the effect body so the approval's setState doesn't run
      // synchronously during render.
      queueMicrotask(() => handleDecision("approve", "once"));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- handleDecision is intentionally not a dep; the autoApproved ref guards against double-fire
  }, [data, user]);

  // If not logged in, redirect to login (client-side safety net; the route
  // loader handles the SSR redirect). Guarded against window-less SSR.
  // Also catches the case where an API session failure clears the profile.
  useEffect(() => {
    if (!user) {
      const loginUrl = `/login?redirect=${encodeURIComponent(window.location.pathname + window.location.search)}`;
      navigate(loginUrl, { replace: true });
    }
  }, [user, navigate]);

  // API-level session check: even when the in-memory profile is still present,
  // /app-info may return user:null if the cookie expired or was revoked.
  useEffect(() => {
    if (data && !data.user) {
      const loginUrl = `/login?redirect=${encodeURIComponent(window.location.pathname + window.location.search)}`;
      navigate(loginUrl, { replace: true });
    }
  }, [data, navigate]);

  // While waiting for the auth-redirect effect to fire, show a spinner.
  // The route loader handles the SSR redirect (302), so this only runs on
  // the client as a safety net when the store is momentarily out of sync.
  if (!user) {
    return <LoadingPage />;
  }

  if (isLoading) {
    return <LoadingPage />;
  }

  if (error || !data) {
    return (
      <AuthShell maxWidth={440} gap={24}>
        <Title2>{t("oauth.authorizationError")}</Title2>
        <Text style={{ color: tokens.colorPaletteRedForeground1 }}>
          {apiErrorText(error, t("oauth.invalidRequest"))}
        </Text>
      </AuthShell>
    );
  }

  // A prompt=none error redirect or a prompt=login/max_age re-auth is being
  // navigated by the effects above — show a spinner rather than flashing the
  // consent screen.
  if (
    data.prompt_none_error ||
    (data.reauth_required && data.prompt !== "none" && !reauthSatisfied)
  ) {
    return <LoadingPage />;
  }

  return (
    <AuthShell maxWidth={440} gap={24}>
      <>
        <Title2>{t("oauth.authorizationRequest")}</Title2>

        {/* App info */}
        <OAuthConsentHeader app={data.app} user={user} />

        <div className={styles.divider} />

        {/* Requested scopes */}
        <div>
          <Text weight="semibold" block style={{ marginBottom: 12 }}>
            {t("oauth.requestingAccess", { appName: data.app.name })}
          </Text>
          <div className={styles.scopeList}>
            {data.scopes
              .filter((s) => !s.startsWith("app:"))
              .map((scope) => {
                const info = scopeLabel(t, scope);
                const isOptional = (data.optional_scopes ?? []).includes(scope);
                const isDeclined = declinedScopes.has(scope);
                return (
                  <div key={scope} className={styles.scopeItem}>
                    {isOptional ? (
                      <Checkbox
                        checked={!isDeclined}
                        onChange={(_, d) => {
                          setDeclinedScopes((prev) => {
                            const next = new Set(prev);
                            if (d.checked) next.delete(scope);
                            else next.add(scope);
                            return next;
                          });
                        }}
                        style={{ flexShrink: 0 }}
                      />
                    ) : (
                      <CheckmarkRegular
                        style={{
                          color: tokens.colorBrandForeground1,
                          flexShrink: 0,
                        }}
                      />
                    )}
                    <div style={{ opacity: isDeclined ? 0.45 : 1 }}>
                      <Text weight="semibold" block size={300}>
                        {info?.label ?? scope}
                      </Text>
                      {isOptional && (
                        <Text
                          size={100}
                          block
                          style={{ color: tokens.colorNeutralForeground3 }}
                        >
                          {t("oauth.optionalScopeHint")}
                        </Text>
                      )}
                      {info?.desc && (
                        <Text
                          size={200}
                          block
                          style={{
                            color: tokens.colorNeutralForeground3,
                            ...(isOptional ? { marginTop: 2 } : {}),
                          }}
                        >
                          {info.desc}
                        </Text>
                      )}
                    </div>
                  </div>
                );
              })}
          </div>

          {/* Team-scoped permissions */}
          {requiresTeamGrant && (
            <div style={{ marginTop: 16 }}>
              <div className={styles.teamScopeSection}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <PeopleRegular
                    fontSize={20}
                    style={{
                      color: tokens.colorPaletteMarigoldForeground1,
                      flexShrink: 0,
                    }}
                  />
                  <Text
                    weight="semibold"
                    style={{ color: tokens.colorPaletteMarigoldForeground1 }}
                  >
                    {t("oauth.teamScopeTitle")}
                  </Text>
                </div>
                <Text
                  size={200}
                  style={{ color: tokens.colorNeutralForeground2 }}
                >
                  {t("oauth.teamScopeDesc")}
                </Text>

                {/* Requested permissions list */}
                <div className={styles.scopeList}>
                  {(data.team_grant_permissions ?? []).map((perm) => {
                    return (
                      <div key={perm} className={styles.scopeItem}>
                        <CheckmarkRegular
                          style={{
                            color: tokens.colorPaletteMarigoldForeground1,
                            flexShrink: 0,
                          }}
                        />
                        <Text size={300}>{t(TEAM_PERMISSION_KEYS[perm])}</Text>
                      </div>
                    );
                  })}
                </div>

                {/* Team picker */}
                {(data.user_admin_teams ?? []).length === 0 ? (
                  <Text
                    size={200}
                    style={{ color: tokens.colorPaletteRedForeground1 }}
                  >
                    {t("oauth.teamScopeNoTeams")}
                  </Text>
                ) : (
                  <div className={styles.teamField}>
                    <Text size={200} weight="semibold">
                      {t("oauth.teamScopeSelectLabel")}
                    </Text>
                    <Dropdown
                      placeholder={t("oauth.teamScopeSelectPlaceholder")}
                      value={
                        data.user_admin_teams.find(
                          (t) => t.id === selectedTeamId,
                        )?.name ?? ""
                      }
                      selectedOptions={selectedTeamId ? [selectedTeamId] : []}
                      onOptionSelect={(_, d) => {
                        setSelectedTeamId(d.optionValue ?? "");
                        setTeamScopeError(null);
                      }}
                    >
                      {data.user_admin_teams.map((team) => (
                        <Option key={team.id} value={team.id} text={team.name}>
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: 8,
                            }}
                          >
                            {team.avatar_url ? (
                              <Avatar
                                image={{ src: team.avatar_url }}
                                name={team.name}
                                size={20}
                              />
                            ) : (
                              <Avatar name={team.name} size={20} />
                            )}
                            <Text>{team.name}</Text>
                            <Text
                              size={100}
                              style={{
                                color: tokens.colorNeutralForeground3,
                                marginLeft: 4,
                              }}
                            >
                              {team.role}
                            </Text>
                          </div>
                        </Option>
                      ))}
                    </Dropdown>
                  </div>
                )}

                {teamScopeError && (
                  <Text
                    size={200}
                    style={{ color: tokens.colorPaletteRedForeground1 }}
                  >
                    {teamScopeError}
                  </Text>
                )}
              </div>
            </div>
          )}

          {/* Scopes the app asked for but isn't allowed to receive — surfaced
              so the user can see the gap between what was requested and what
              the app is registered to use. */}
          {(data.rejected_scopes ?? []).length > 0 && (
            <div style={{ marginTop: 12 }}>
              <Text
                size={200}
                weight="semibold"
                block
                style={{
                  color: tokens.colorPaletteDarkOrangeForeground1,
                  marginBottom: 4,
                }}
              >
                {t("oauth.rejectedScopesHeading")}
              </Text>
              <Text
                size={200}
                block
                style={{
                  color: tokens.colorNeutralForeground3,
                  marginBottom: 8,
                }}
              >
                {t("oauth.rejectedScopesHint")}
              </Text>
              <div className={styles.scopeList}>
                {(data.rejected_scopes ?? []).map((rs) => (
                  <div
                    key={rs.scope}
                    className={styles.scopeItem}
                    style={{ alignItems: "flex-start" }}
                  >
                    <DismissRegular
                      style={{
                        color: tokens.colorPaletteDarkOrangeForeground1,
                        flexShrink: 0,
                        marginTop: 2,
                      }}
                    />
                    <div>
                      <Text
                        size={300}
                        style={{
                          fontFamily: "monospace",
                          wordBreak: "break-all",
                        }}
                      >
                        {rs.scope}
                      </Text>
                      <Text
                        block
                        size={200}
                        style={{ color: tokens.colorNeutralForeground3 }}
                      >
                        {t(`oauth.rejectedScopeReason_${rs.reason}`)}
                      </Text>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* App-delegation scopes */}
          {(data.app_scopes ?? []).length > 0 && (
            <div style={{ marginTop: 12 }}>
              <AppScopeList
                appName={data.app.name}
                scopes={data.app_scopes ?? []}
              />
            </div>
          )}
        </div>

        {data.app.description && (
          <Text
            size={200}
            style={{
              color: tokens.colorNeutralForeground3,
              fontStyle: "italic",
            }}
          >
            "{data.app.description}"
          </Text>
        )}

        <div className={styles.divider} />

        <div className={styles.actions}>
          <Button
            appearance="primary"
            icon={loading ? <Spinner size="tiny" /> : <CheckmarkRegular />}
            disabled={loading || !teamGrantReady}
            onClick={() => handleDecision("approve", "once")}
          >
            {canLogBackIn
              ? t("oauth.logBackIn", { appName: data.app.name })
              : t("oauth.authorize", { appName: data.app.name })}
          </Button>
          {canAlwaysAuthorize && (
            <Button
              appearance="secondary"
              disabled={loading || !teamGrantReady}
              onClick={() => handleDecision("approve", "always")}
            >
              {t("oauth.alwaysAuthorize", { appName: data.app.name })}
            </Button>
          )}
          {canLogBackIn && (
            <Text
              size={100}
              style={{
                color: tokens.colorNeutralForeground3,
                textAlign: "center",
                marginTop: -4,
              }}
            >
              {t("oauth.logBackInHint", {
                count: data.existing_token_count,
              })}
            </Text>
          )}
          <Button
            appearance="outline"
            icon={<DismissRegular />}
            disabled={loading}
            onClick={() => handleDecision("deny")}
          >
            {t("oauth.deny")}
          </Button>
        </div>

        <Text
          size={100}
          style={{ color: tokens.colorNeutralForeground4, textAlign: "center" }}
        >
          {t("oauth.footerNote", { appName: data.app.name, siteName })}
        </Text>
      </>
    </AuthShell>
  );
}
