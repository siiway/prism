// Linked accounts: third-party accounts (GitHub, Google, …) linked for
// sign-in. One settings card lists every provider, with its linked accounts
// (or a "not linked yet" row) under a header that carries the provider icon
// and a link button.

import {
  Avatar,
  Badge,
  Button,
  Image,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Spinner,
  Tooltip,
  makeStyles,
  mergeClasses,
  tokens,
} from "@fluentui/react-components";
import { ArrowClockwiseRegular, GlobeRegular } from "@fluentui/react-icons";
import { Fragment, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ApiError } from "../lib/api";
import { apiErrorText } from "../lib/apiError";
import { useApi } from "../lib/api-context";
import { formatDate } from "../lib/datetime";
import {
  GetStartedPanel,
  PageHeader,
  SettingsCard,
  SettingsEmpty,
  SettingsPage,
  SettingsRow,
  SettingsSubhead,
  SettingsToast,
  SkeletonSettingsCard,
  useConfirm,
  useToastMessage,
} from "@siiway/ui-react";
import { useAuthStore } from "../store/auth";
import { NoProvidersArt, ProviderSetupArt } from "../components/Illustrations";

const useStyles = makeStyles({
  // Provider logos are drawn for a light background, so the tile stays white.
  logo: {
    width: "32px",
    height: "32px",
    borderRadius: tokens.borderRadiusMedium,
    background: "#fff",
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    color: "#616161",
    fontSize: "18px",
  },
  // A dark-mode-aware tile for monochrome icons: the background follows the
  // theme instead of staying white, so the inverted icon stays visible.
  logoInvertible: {
    background: tokens.colorNeutralBackground1,
    color: tokens.colorNeutralForeground1,
  },
  // Provider ids can be long unbroken strings (Cloudflare's are 32 hex chars).
  wrap: { overflowWrap: "anywhere" },
  danger: { color: tokens.colorPaletteRedForeground1 },
  // The subhead's own line: icon at the far left, name, badges, action right.
  subheadLine: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: "8px",
  },
  subheadName: {
    flex: "1 1 auto",
    minWidth: 0,
    overflowWrap: "anywhere",
  },
});

// URL is pre-proxied by /api/site, so no client-side proxy registration.
function ProviderLogo({
  url,
  name,
  invertOnDark,
}: {
  url: string | null;
  name: string;
  invertOnDark?: boolean;
}) {
  const styles = useStyles();
  // A dead icon URL would otherwise show the browser's broken-image glyph.
  const [failed, setFailed] = useState(false);
  return (
    <span
      className={mergeClasses(
        styles.logo,
        // The tile stays white in dark mode too, so a black monochrome icon
        // never needs the dark-mode invert the free-floating icons do.
        invertOnDark ? styles.logoInvertible : undefined,
      )}
    >
      {url && !failed ? (
        <Image
          src={url}
          alt={name}
          width={20}
          height={20}
          fit="contain"
          onError={() => setFailed(true)}
        />
      ) : (
        <GlobeRegular />
      )}
    </span>
  );
}

// Error codes the connect/refresh flows can come back with.
const ERROR_CODES = [
  "invalid_state",
  "profile_fetch_failed",
  "token_exchange_failed",
  "no_access_token",
  "no_user_id",
  "missing_params",
  "access_denied",
  "registration_disabled",
  "user_creation_failed",
  "already_connected",
  "account_taken",
  "invalid_signature",
  "auth_expired",
  "unsupported_refresh",
  "account_mismatch",
  "reauthorization_required",
] as const;
const isErrorCode = (code: string): code is (typeof ERROR_CODES)[number] =>
  (ERROR_CODES as readonly string[]).includes(code);

function textField(profile: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    const value = profile[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" || typeof value === "bigint")
      return String(value);
  }
  return null;
}

function profileOf(profile: unknown): Record<string, unknown> | null {
  return profile && typeof profile === "object"
    ? (profile as Record<string, unknown>)
    : null;
}

function avatarUrl(conn: {
  provider_type?: string;
  provider_user_id: string;
  profile: unknown;
}): string | null {
  const profile = profileOf(conn.profile);
  if (!profile) return null;
  const direct = textField(profile, [
    "avatar_url",
    "photo_url",
    "picture",
    "image",
    "profile_image_url",
  ]);
  if (direct) return direct;
  if (conn.provider_type === "discord") {
    const id = textField(profile, ["id"]) ?? conn.provider_user_id;
    const hash = textField(profile, ["avatar"]);
    if (!id || !hash) return null;
    const ext = hash.startsWith("a_") ? "gif" : "png";
    return `https://cdn.discordapp.com/avatars/${id}/${hash}.${ext}?size=128`;
  }
  return null;
}

/** Display name, @username and platform id from a provider profile. */
function accountDetails(conn: { profile: unknown; provider_user_id: string }) {
  const profile = profileOf(conn.profile);
  const telegramName = profile
    ? [profile.first_name, profile.last_name]
        .filter((p): p is string => typeof p === "string" && !!p)
        .join(" ")
        .trim() || null
    : null;
  const name = profile
    ? (textField(profile, [
        "nickname",
        "display_name",
        "name",
        "global_name",
      ]) ?? telegramName)
    : null;
  const username = profile
    ? textField(profile, [
        "username",
        "login",
        "preferred_username",
        "user_name",
      ])
    : null;
  const id =
    (profile ? textField(profile, ["id", "sub", "user_id", "uid"]) : null) ??
    conn.provider_user_id;
  const email = profile ? textField(profile, ["email"]) : null;
  return { name: name ?? username ?? email ?? id, username, id };
}

export function Connections() {
  const api = useApi();
  const styles = useStyles();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { t } = useTranslation();
  const isAdmin = useAuthStore((s) => s.user?.role === "admin");
  const { message, showMsg } = useToastMessage(8000);
  const { confirm, confirmDialog } = useConfirm();

  const {
    data: connectionsData,
    isLoading: connsLoading,
    isError: connsError,
    refetch: refetchConnections,
  } = useQuery({
    queryKey: ["connections", "providers"],
    queryFn: api.listConnectionsWithProviders,
  });
  const {
    data: site,
    isLoading: siteLoading,
    isError: siteError,
    refetch: refetchSite,
  } = useQuery({
    queryKey: ["site"],
    queryFn: api.site,
    staleTime: 60_000,
  });
  const isLoading = connsLoading || siteLoading;

  const errorText = (code: string) =>
    isErrorCode(code)
      ? t(`connections.errors.${code}`)
      : t("connections.errors.unknown", { code: code.replace(/_/g, " ") });

  // Coming back from a provider: ?success=connected or ?error=<code>.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const error = params.get("error");
    const success = params.get("success");
    if (!error && success !== "connected") return;
    // Queued so the setState isn't part of the effect body proper; the
    // history rewrite stays here so a reload doesn't replay the message.
    queueMicrotask(() => {
      if (error) showMsg("error", errorText(error));
      else showMsg("success", t("connections.connectedSuccessfully"));
    });
    window.history.replaceState({}, "", window.location.pathname);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // One change at a time; holds what's being changed.
  const [busy, setBusy] = useState<string | null>(null);

  const connect = async (slug: string) => {
    if (busy) return;
    setBusy(`connect:${slug}`);
    try {
      const { token: intent } = await api.connectionIntent();
      const { redirect } = await api.connectionBegin(slug, {
        mode: "connect",
        intent,
      });
      window.location.assign(redirect);
    } catch (err) {
      // The source may have been turned off or deleted since this page loaded
      // its lists. Re-read both so a button that cannot work goes away: the
      // source rows come with the connections query, not /api/site.
      if (err instanceof ApiError && err.code === "provider_unavailable") {
        void qc.invalidateQueries({ queryKey: ["site"] });
        void qc.invalidateQueries({ queryKey: ["connections"] });
        showMsg("error", t("connections.providerUnavailable"));
      } else {
        showMsg(
          "error",
          apiErrorText(err, t("connections.failedStartConnection")),
        );
      }
      setBusy(null);
    }
  };

  const disconnect = async (
    id: string,
    accountName: string,
    providerName: string,
  ) => {
    if (busy) return;
    const ok = await confirm({
      title: t("connections.disconnectConfirm", {
        name: accountName,
        provider: providerName,
      }),
      body: t("connections.disconnectWarning"),
      confirmLabel: t("connections.disconnectAction"),
    });
    if (!ok) return;
    setBusy(`disconnect:${id}`);
    try {
      await api.disconnectConnection(id);
      await qc.invalidateQueries({ queryKey: ["connections"] });
      showMsg(
        "success",
        t("connections.disconnectedFrom", { provider: providerName }),
      );
    } catch (err) {
      showMsg("error", apiErrorText(err, t("connections.disconnectFailed")));
    } finally {
      setBusy(null);
    }
  };

  const refresh = async (id: string, providerName: string) => {
    if (busy) return;
    setBusy(`refresh:${id}`);
    try {
      await api.refreshConnection(id);
      await qc.invalidateQueries({ queryKey: ["connections"] });
      showMsg(
        "success",
        t("connections.refreshedFrom", { provider: providerName }),
      );
    } catch (err) {
      showMsg(
        "error",
        err instanceof ApiError
          ? errorText(err.message)
          : t("connections.refreshFailed"),
      );
    } finally {
      setBusy(null);
    }
  };

  const providers = site?.enabled_providers ?? [];
  const connections = connectionsData?.connections ?? [];
  // Sources read alongside the connections, enabled or not: a connection
  // outlives its source being switched off, and the page still has to name
  // and illustrate the provider it came from rather than showing its slug.
  const slugs = [
    ...providers.map((p) => p.slug),
    ...new Set(
      connections
        .map((c) => c.provider)
        .filter((s) => !providers.some((p) => p.slug === s)),
    ),
  ];
  const providerInfo = (slug: string) => {
    const p = providers.find((x) => x.slug === slug);
    const row = connectionsData?.providers?.find((x) => x.slug === slug);
    return {
      name: row?.name ?? p?.name ?? slug,
      type: row?.provider ?? p?.provider,
      logo: row?.icon_proxied_url ?? p?.icon_proxied_url ?? null,
      invertOnDark: row?.icon_invert_on_dark ?? p?.icon_invert_on_dark ?? false,
      // /api/site is cached for a minute, so when the row read alongside the
      // connections exists, its `enabled` is the fresher word in both
      // directions — a source just turned on shows on, one just turned off
      // shows off.
      enabled: row ? row.enabled : !!p,
      row,
    };
  };
  const linkedGroups = slugs.map((slug) => {
    const info = providerInfo(slug);
    // The source's state, each only once it is positively established.
    // A row that says enabled beats a stale /api/site; a row that says
    // disabled, or a complete lookup that found no row at all (the source
    // was deleted), settles it as off. Until then it is unknown, and an
    // unknown source keeps its link button so a stale page can still try.
    const state: "on" | "off" | "deleted" | "unknown" = info.enabled
      ? "on"
      : info.row
        ? "off"
        : siteError || !connectionsData?.sources_complete
          ? "unknown"
          : "deleted";
    return {
      slug,
      ...info,
      state,
      conns: connections.filter((c) => c.provider === slug),
      connsKnown: !connsError,
    };
  });

  return (
    <SettingsPage>
      <PageHeader
        title={t("connections.title")}
        subtitle={t("connections.description")}
        style={{ marginBottom: 0 }}
      />
      <SettingsToast message={message} />

      {/* Without the provider list we can't tell an enabled source from a
          disabled one, so say so rather than marking every group disabled. */}
      {siteError && (
        <MessageBar intent="warning">
          <MessageBarBody>
            {t("connections.providersUnavailable")}
          </MessageBarBody>
          <MessageBarActions
            containerAction={
              <Button size="small" onClick={() => void refetchSite()}>
                {t("common.retry")}
              </Button>
            }
          />
        </MessageBar>
      )}

      {/* Nothing loaded means nothing can be said about which accounts are
          linked, so say that instead of showing every provider as unlinked. */}
      {connsError && (
        <MessageBar intent="error">
          <MessageBarBody>
            {t("connections.connectionsUnavailable")}
          </MessageBarBody>
          <MessageBarActions
            containerAction={
              <Button size="small" onClick={() => void refetchConnections()}>
                {t("common.retry")}
              </Button>
            }
          />
        </MessageBar>
      )}

      {isLoading && <SkeletonSettingsCard rows={4} />}

      {/* Nothing to link — but only say so when both lists actually loaded;
          otherwise the error bars above explain the empty page. */}
      {!isLoading &&
        !siteError &&
        !connsError &&
        slugs.length === 0 &&
        (isAdmin ? (
          <GetStartedPanel
            art={<ProviderSetupArt />}
            title={t("connections.noProvidersAdminTitle")}
            description={t("connections.noProvidersAdminDesc")}
            steps={[
              t("connections.setupStep1"),
              t("connections.setupStep2"),
              t("connections.setupStep3"),
            ]}
            action={
              <Button
                appearance="primary"
                onClick={() => navigate("/admin/connections")}
              >
                {t("connections.setUpProviders")}
              </Button>
            }
          />
        ) : (
          <GetStartedPanel
            art={<NoProvidersArt />}
            title={t("connections.noProvidersTitle")}
            description={t("connections.noProvidersDesc")}
          />
        ))}

      {/* The accounts may be unknown, but a provider from /api/site is known
          enabled, and its link button does not depend on that list. */}
      {!isLoading && slugs.length > 0 && (
        <SettingsCard
          id="linked"
          title={t("connections.linkedTitle")}
          description={t("connections.linkedDesc")}
        >
          {linkedGroups.map((g) => {
            const providerIcon = (
              <ProviderLogo
                url={g.logo}
                name={g.name}
                invertOnDark={g.invertOnDark}
              />
            );
            // A source known to be off or deleted refuses connectionBegin, so
            // it gets no link action — only the accounts already linked
            // through it. An unknown one keeps the button so a stale page can
            // still try, and a failed start refreshes both lists.
            const linkButton =
              g.state !== "off" && g.state !== "deleted" ? (
                <Button
                  size="small"
                  disabled={busy !== null}
                  onClick={() => void connect(g.slug)}
                >
                  {busy === `connect:${g.slug}` ? (
                    <Spinner size="tiny" />
                  ) : g.conns.length > 0 ? (
                    t("connections.linkAnother")
                  ) : (
                    t("connections.linkAction")
                  )}
                </Button>
              ) : undefined;
            return (
              <Fragment key={g.slug}>
                <SettingsSubhead>
                  <div className={styles.subheadLine}>
                    {providerIcon}
                    <span className={styles.subheadName}>{g.name}</span>
                    {g.state === "off" && (
                      <Badge appearance="tint" color="warning" size="small">
                        {t("connections.providerDisabled")}
                      </Badge>
                    )}
                    {g.state === "deleted" && (
                      <Badge appearance="tint" color="warning" size="small">
                        {t("connections.providerDeleted")}
                      </Badge>
                    )}
                    {linkButton}
                  </div>
                </SettingsSubhead>
                {g.connsKnown && g.conns.length === 0 && (
                  <SettingsEmpty>{t("connections.notConnected")}</SettingsEmpty>
                )}
                {g.conns.map((conn) => {
                  const d = accountDetails(conn);
                  const canRefresh = g.enabled && g.type !== "telegram";
                  const facts = [
                    d.username && d.username !== d.name ? `@${d.username}` : "",
                    d.id !== d.name && d.id !== d.username
                      ? t("connections.detailId", { value: d.id })
                      : "",
                    t("connections.connectedOn", {
                      date: formatDate(conn.connected_at),
                    }),
                  ].filter(Boolean);
                  return (
                    <SettingsRow
                      key={conn.id}
                      icon={
                        <Avatar
                          size={32}
                          name={d.name}
                          image={(() => {
                            const src = avatarUrl({
                              ...conn,
                              provider_type: g.type,
                            });
                            return src ? { src } : undefined;
                          })()}
                        />
                      }
                      label={<span className={styles.wrap}>{d.name}</span>}
                      description={
                        <span className={styles.wrap}>{facts.join(" · ")}</span>
                      }
                    >
                      {canRefresh && (
                        <Tooltip
                          content={t("connections.refreshAction")}
                          relationship="label"
                        >
                          <Button
                            size="small"
                            appearance="subtle"
                            icon={
                              busy === `refresh:${conn.id}` ? (
                                <Spinner size="tiny" />
                              ) : (
                                <ArrowClockwiseRegular />
                              )
                            }
                            disabled={busy !== null}
                            onClick={() => void refresh(conn.id, g.name)}
                          />
                        </Tooltip>
                      )}
                      <Button
                        size="small"
                        className={styles.danger}
                        disabled={busy !== null}
                        onClick={() => void disconnect(conn.id, d.name, g.name)}
                      >
                        {busy === `disconnect:${conn.id}` ? (
                          <Spinner size="tiny" />
                        ) : (
                          t("connections.disconnectAction")
                        )}
                      </Button>
                    </SettingsRow>
                  );
                })}
              </Fragment>
            );
          })}
        </SettingsCard>
      )}
      {confirmDialog}
    </SettingsPage>
  );
}
