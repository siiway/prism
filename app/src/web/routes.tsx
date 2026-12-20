// Route tree as a factory: createRoutes(ctx) returns the same RouteObject[]
// for both client and server, but with closures that hold the request-scoped
// QueryClient and auth state. This lets loaders prefetch and check auth
// without a global "current request" singleton.
//
// Lazy-loaded route components (`lazy: () => import(...)`) keep the initial
// JS payload small — the entry bundle only ships the router, providers, and
// the route-tree skeleton; each page's code arrives on demand (and is fetched
// alongside the SSR HTML for first paint).

import type { ComponentType } from "react";
import { redirect, useParams, type RouteObject } from "react-router-dom";
import type { QueryClient } from "@tanstack/react-query";
import { Layout } from "./components/Layout";
import type { AuthStore } from "./store/auth";
import { ApiError, type ApiClient } from "./lib/api";
import type { PublicLoaderResult } from "./lib/seo";

// Eager imports for the auth-callback handler (tiny, used post-login redirect)
// and NotFound (needed to know its route id at static-handler time).
import { AuthCallback } from "./components/Guards";
import { NotFound } from "./pages/NotFound";
import { Unauthorized } from "./pages/Unauthorized";
import { ErrorElement } from "./components/ErrorElement";

export interface RouteContext {
  qc: QueryClient;
  /** API transport bound to this browser runtime or SSR request. */
  api: ApiClient;
  /** Auth state bound to the same runtime/request as the API client. */
  authStore: AuthStore;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** A detail page that starts over when its record changes. React Router
 *  reuses the component when only the params change (e.g. jumping from one
 *  app to another from the command palette), which would carry one record's
 *  unsaved edits onto the next and let a save send them there. */
function perRecord(Page: ComponentType): ComponentType {
  function PerRecord() {
    const params = useParams();
    return <Page key={JSON.stringify(params)} />;
  }
  PerRecord.displayName = `PerRecord(${Page.displayName ?? Page.name})`;
  return PerRecord;
}

function getAuth(ctx: RouteContext) {
  return { user: ctx.authStore.getState().user };
}

function loginRedirect(request: Request): Response {
  const url = new URL(request.url);
  const next = url.pathname + url.search;
  // "/" is already Login's default destination; omitting `?redirect=%2F` keeps
  // the landing URL clean for visitors and search crawlers alike.
  if (next === "/") return redirect("/login");
  return redirect(`/login?redirect=${encodeURIComponent(next)}`);
}

/** Prefetch a query if not already cached. Errors are swallowed so a flaky
 * upstream doesn't hard-fail the SSR pass; the client useQuery will retry. */
async function prefetch(
  qc: QueryClient,
  queryKey: unknown[],
  queryFn: () => Promise<unknown>,
): Promise<void> {
  if (qc.getQueryData(queryKey) !== undefined) return;
  try {
    await qc.prefetchQuery({ queryKey, queryFn });
  } catch {
    /* swallow — client will refetch */
  }
}

/** Prefetch a public resource along with ["site"] and record any HTTP error
 *  status so SSR can emit a real 404/410 instead of a soft 200 and the client
 *  hydrates the exact same fallback without a flash. */
async function prefetchPublicResource(
  ctx: RouteContext,
  queryKey: unknown[],
  queryFn: () => Promise<unknown>,
): Promise<PublicLoaderResult> {
  const result: PublicLoaderResult = {
    errorStatus: null,
    errorCode: null,
    errorMessage: null,
  };
  await Promise.all([
    prefetch(ctx.qc, ["site"], ctx.api.site),
    ctx.qc
      .fetchQuery({ queryKey, queryFn, retry: false })
      .catch((err: unknown) => {
        // Drop any stale cached data so a newly private/deleted resource
        // renders its not-found fallback instead of stale content.
        ctx.qc.removeQueries({ queryKey, exact: true });
        if (err instanceof ApiError) {
          result.errorStatus = err.status;
          result.errorCode = err.code;
          result.errorMessage = err.message;
        } else {
          result.errorStatus = 500;
          result.errorCode = "http_error";
          result.errorMessage = "";
        }
      }),
  ]);
  return result;
}

// ─── Route factory ───────────────────────────────────────────────────────────

export function createRoutes(ctx: RouteContext): RouteObject[] {
  const requireAuthLoader = (request: Request) => {
    const auth = getAuth(ctx);
    if (!auth.user) throw loginRedirect(request);
    return auth;
  };

  const requireAdminLoader = (request: Request) => {
    const auth = requireAuthLoader(request);
    if (auth.user?.role !== "admin") throw redirect("/");
    return auth;
  };

  // The /login (and /register) route should bounce already-logged-in users
  // home, and bounce the platform to /init when not yet set up. Two exceptions
  // keep the login form visible for a visitor who is already signed in:
  //   - `?reauth=1` (OIDC prompt=login / max_age): re-authenticate for a
  //     pending authorization request.
  const publicAuthLoader = async ({ request }: { request: Request }) => {
    await prefetch(ctx.qc, ["site"], ctx.api.site);
    const site = ctx.qc.getQueryData<{ initialized?: boolean }>(["site"]);
    if (site && site.initialized === false) throw redirect("/init");
    const params = new URL(request.url).searchParams;
    const skipBounce = params.get("reauth") === "1";
    if (getAuth(ctx).user && !skipBounce) throw redirect("/");
    return null;
  };

  return [
    // ── Public ──────────────────────────────────────────────────────────────
    {
      id: "init",
      path: "/init",
      errorElement: <ErrorElement />,
      lazy: () => import("./pages/Init").then((m) => ({ Component: m.Init })),
    },
    {
      id: "login",
      path: "/login",
      loader: publicAuthLoader,
      errorElement: <ErrorElement />,
      lazy: () => import("./pages/Login").then((m) => ({ Component: m.Login })),
    },
    {
      id: "register",
      path: "/register",
      loader: publicAuthLoader,
      errorElement: <ErrorElement />,
      lazy: () =>
        import("./pages/Register").then((m) => ({ Component: m.Register })),
    },
    {
      // Standalone, team-branded registration entry. Deliberately not behind
      // publicAuthLoader: an already-signed-in visitor should still be able
      // to read the page and be pointed at the ordinary join flow.
      id: "join-team-register",
      path: "/join/:teamId",
      loader: async ({ params }) => {
        const teamId = params.teamId ?? "";
        if (!teamId) {
          return {
            errorStatus: 404,
            errorCode: "not_found",
            errorMessage: "",
          } satisfies PublicLoaderResult;
        }
        return prefetchPublicResource(ctx, ["join-page", teamId], () =>
          ctx.api.joinPageInfo(teamId),
        );
      },
      errorElement: <ErrorElement />,
      lazy: () =>
        import("./pages/JoinRegister").then((m) => ({
          Component: m.JoinRegister,
        })),
    },
    { path: "/auth/callback", element: <AuthCallback /> },
    {
      path: "/auth/tg-callback",
      errorElement: <ErrorElement />,
      lazy: () =>
        import("./pages/TgAuthCallback").then((m) => ({
          Component: m.TgAuthCallback,
        })),
    },
    {
      path: "/social-confirm",
      errorElement: <ErrorElement />,
      lazy: () =>
        import("./pages/SocialConfirm").then((m) => ({
          Component: m.SocialConfirm,
        })),
    },
    {
      path: "/social-select",
      errorElement: <ErrorElement />,
      lazy: () =>
        import("./pages/SocialSelect").then((m) => ({
          Component: m.SocialSelect,
        })),
    },
    {
      path: "/social-2fa",
      errorElement: <ErrorElement />,
      lazy: () =>
        import("./pages/Social2fa").then((m) => ({
          Component: m.Social2fa,
        })),
    },

    // ── Email verification ──────────────────────────────────────────────────
    {
      path: "/verify-email",
      errorElement: <ErrorElement />,
      lazy: () =>
        import("./pages/VerifyEmail").then((m) => ({
          Component: m.VerifyEmail,
        })),
    },
    {
      path: "/verify-choose",
      errorElement: <ErrorElement />,
      lazy: () =>
        import("./pages/VerifyChoose").then((m) => ({
          Component: m.VerifyChoose,
        })),
    },

    // ── Team invite ─────────────────────────────────────────────────────────
    {
      id: "team-invite",
      path: "/teams/join/:token",
      loader: async ({ params }) => {
        const token = params.token ?? "";
        if (!token) {
          return {
            errorStatus: 404,
            errorCode: "not_found",
            errorMessage: "",
          } satisfies PublicLoaderResult;
        }
        return prefetchPublicResource(ctx, ["team-invite", token], () =>
          ctx.api.getTeamInvite(token),
        );
      },
      errorElement: <ErrorElement />,
      lazy: () =>
        import("./pages/teams/TeamJoin").then((m) => ({
          Component: m.TeamJoin,
        })),
    },

    // ── OAuth consent ───────────────────────────────────────────────────────
    {
      path: "/oauth/authorize",
      loader: ({ request }) => {
        requireAuthLoader(request);
        return null;
      },
      errorElement: <ErrorElement />,
      lazy: () =>
        import("./pages/oauth/Authorize").then((m) => ({
          Component: m.Authorize,
        })),
    },
    {
      path: "/oauth/2fa",
      loader: ({ request }) => {
        requireAuthLoader(request);
        return null;
      },
      errorElement: <ErrorElement />,
      lazy: () =>
        import("./pages/oauth/Verify2FA").then((m) => ({
          Component: m.Verify2FA,
        })),
    },
    {
      // RFC 8628 device verification — requires an authenticated user (the
      // page bounces to /login when the session is missing, like /oauth/authorize).
      path: "/device",
      loader: ({ request }) => {
        requireAuthLoader(request);
        return null;
      },
      errorElement: <ErrorElement />,
      lazy: () =>
        import("./pages/oauth/DeviceVerify").then((m) => ({
          Component: m.DeviceVerify,
        })),
    },
    {
      // SAML sign-in. No auth loader: the page sends the user to /login
      // itself, because an IsPassive request must be answered without one.
      path: "/saml/authorize",
      errorElement: <ErrorElement />,
      lazy: () =>
        import("./pages/saml/SamlAuthorize").then((m) => ({
          Component: m.SamlAuthorize,
        })),
    },
    {
      // A browser sign-out: confirms one another site asked for, then
      // visits each SAML app in turn. Public, since the session ends on the
      // way.
      id: "logout",
      path: "/logout",
      errorElement: <ErrorElement />,
      lazy: () =>
        import("./pages/Logout").then((m) => ({ Component: m.Logout })),
    },
    {
      // OIDC RP-Initiated Logout landing page (public — the session is already
      // ended by the time the browser lands here).
      id: "logged-out",
      path: "/logged-out",
      errorElement: <ErrorElement />,
      lazy: () =>
        import("./pages/LoggedOut").then((m) => ({ Component: m.LoggedOut })),
    },

    // ── Public user/team profiles ───────────────────────────────────────────
    {
      id: "public-profile",
      path: "/u/:username",
      loader: async ({ params }) => {
        const username = params.username ?? "";
        if (!username) {
          return {
            errorStatus: 404,
            errorCode: "not_found",
            errorMessage: "",
          } satisfies PublicLoaderResult;
        }
        return prefetchPublicResource(ctx, ["public-profile", username], () =>
          ctx.api.getPublicProfile(username),
        );
      },
      errorElement: <ErrorElement />,
      lazy: () =>
        import("./pages/PublicProfile").then((m) => ({
          Component: m.PublicProfile,
        })),
    },
    {
      id: "public-team",
      path: "/t/:id",
      loader: async ({ params }) => {
        const id = params.id ?? "";
        if (!id) {
          return {
            errorStatus: 404,
            errorCode: "not_found",
            errorMessage: "",
          } satisfies PublicLoaderResult;
        }
        return prefetchPublicResource(ctx, ["public-team", id], () =>
          ctx.api.getPublicTeamProfile(id),
        );
      },
      errorElement: <ErrorElement />,
      lazy: () =>
        import("./pages/PublicTeam").then((m) => ({
          Component: m.PublicTeam,
        })),
    },

    // ── Legal pages (public, operator-configured) ───────────────────────────
    {
      id: "privacy",
      path: "/privacy",
      loader: async () => {
        await Promise.all([
          prefetch(ctx.qc, ["site"], ctx.api.site),
          prefetch(ctx.qc, ["legal", "privacy"], () =>
            ctx.api.legal("privacy"),
          ),
        ]);
        return null;
      },
      errorElement: <ErrorElement />,
      lazy: () =>
        import("./pages/Legal").then((m) => ({ Component: m.PrivacyPage })),
    },
    {
      id: "terms",
      path: "/terms",
      loader: async () => {
        await Promise.all([
          prefetch(ctx.qc, ["site"], ctx.api.site),
          prefetch(ctx.qc, ["legal", "terms"], () => ctx.api.legal("terms")),
        ]);
        return null;
      },
      errorElement: <ErrorElement />,
      lazy: () =>
        import("./pages/Legal").then((m) => ({ Component: m.TermsPage })),
    },

    // ── Protected app shell ─────────────────────────────────────────────────
    {
      // Element is eager (Layout is on every authenticated page).
      Component: Layout,
      errorElement: <ErrorElement />,
      loader: async ({ request }) => {
        requireAuthLoader(request);
        // Prefetch global state used by Layout's nav.
        await prefetch(ctx.qc, ["site"], ctx.api.site);
        return null;
      },
      children: [
        {
          index: true,
          loader: async ({ request }) => {
            requireAuthLoader(request);
            // Dashboard pulls the user's apps + site overview.
            await Promise.all([
              prefetch(ctx.qc, ["apps"], ctx.api.listApps),
              prefetch(ctx.qc, ["domains"], ctx.api.listDomains),
            ]);
            return null;
          },
          lazy: () =>
            import("./pages/Dashboard").then((m) => ({
              Component: m.Dashboard,
            })),
        },
        {
          path: "profile",
          loader: async ({ request }) => {
            requireAuthLoader(request);
            await prefetch(ctx.qc, ["me"], ctx.api.me);
            return null;
          },
          lazy: () =>
            import("./pages/Profile").then((m) => ({ Component: m.Profile })),
        },
        {
          path: "security",
          loader: ({ request }) => {
            requireAuthLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/Security").then((m) => ({
              Component: m.Security,
            })),
        },
        {
          path: "apps",
          loader: async ({ request }) => {
            requireAuthLoader(request);
            await prefetch(ctx.qc, ["apps"], ctx.api.listApps);
            return null;
          },
          lazy: () =>
            import("./pages/apps/AppList").then((m) => ({
              Component: m.AppList,
            })),
        },
        {
          path: "apps/new",
          loader: ({ request }) => {
            requireAuthLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/apps/AppCreate").then((m) => ({
              Component: m.AppCreate,
            })),
        },
        {
          path: "apps/:id",
          loader: ({ request }) => {
            requireAuthLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/apps/AppDetail").then((m) => ({
              Component: perRecord(m.AppDetail),
            })),
        },
        {
          path: "teams",
          loader: async ({ request }) => {
            requireAuthLoader(request);
            await prefetch(ctx.qc, ["teams"], ctx.api.listTeams);
            return null;
          },
          lazy: () =>
            import("./pages/teams/TeamList").then((m) => ({
              Component: m.TeamList,
            })),
        },
        {
          path: "teams/new",
          loader: ({ request }) => {
            requireAuthLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/teams/TeamCreate").then((m) => ({
              Component: m.TeamCreate,
            })),
        },
        {
          path: "teams/:id",
          loader: ({ request }) => {
            requireAuthLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/teams/TeamDetail").then((m) => ({
              Component: perRecord(m.TeamDetail),
            })),
        },
        {
          path: "domains",
          loader: async ({ request }) => {
            requireAuthLoader(request);
            await prefetch(ctx.qc, ["domains"], ctx.api.listDomains);
            return null;
          },
          lazy: () =>
            import("./pages/Domains").then((m) => ({ Component: m.Domains })),
        },
        {
          path: "domains/new",
          loader: ({ request }) => {
            requireAuthLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/domains/DomainNew").then((m) => ({
              Component: m.DomainNew,
            })),
        },
        {
          path: "domains/:id",
          loader: ({ request }) => {
            requireAuthLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/domains/DomainDetail").then((m) => ({
              Component: perRecord(m.DomainDetail),
            })),
        },
        {
          path: "teams/:teamId/domains/new",
          loader: ({ request }) => {
            requireAuthLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/domains/DomainNew").then((m) => ({
              Component: m.DomainNew,
            })),
        },
        {
          path: "teams/:teamId/domains/:id",
          loader: ({ request }) => {
            requireAuthLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/domains/DomainDetail").then((m) => ({
              Component: perRecord(m.DomainDetail),
            })),
        },
        {
          path: "connections",
          loader: ({ request }) => {
            requireAuthLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/Connections").then((m) => ({
              Component: m.Connections,
            })),
        },
        {
          path: "connected-apps",
          loader: ({ request }) => {
            requireAuthLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/ConnectedApps").then((m) => ({
              Component: m.ConnectedApps,
            })),
        },
        {
          path: "saml-profiles",
          loader: ({ request }) => {
            requireAuthLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/samlProfiles/SamlProfiles").then((m) => ({
              Component: m.SamlProfiles,
            })),
        },
        {
          path: "saml-profiles/new",
          loader: ({ request }) => {
            requireAuthLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/samlProfiles/SamlProfileNew").then((m) => ({
              Component: m.SamlProfileNew,
            })),
        },
        {
          path: "saml-profiles/:id",
          loader: ({ request }) => {
            requireAuthLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/samlProfiles/SamlProfileDetail").then((m) => ({
              Component: perRecord(m.SamlProfileDetail),
            })),
        },
        {
          path: "tokens",
          loader: ({ request }) => {
            requireAuthLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/Tokens").then((m) => ({ Component: m.Tokens })),
        },
        {
          path: "tokens/new",
          loader: ({ request }) => {
            requireAuthLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/TokenCreate").then((m) => ({
              Component: m.TokenCreate,
            })),
        },
        {
          path: "notifications",
          loader: ({ request }) => {
            requireAuthLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/Notifications").then((m) => ({
              Component: m.Notifications,
            })),
        },
        {
          path: "notifications/rulesets/new",
          loader: ({ request }) => {
            requireAuthLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/notifications/RulesetNew").then((m) => ({
              Component: m.RulesetNew,
            })),
        },
        {
          path: "notifications/rulesets/:id",
          loader: ({ request }) => {
            requireAuthLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/notifications/RulesetDetail").then((m) => ({
              Component: m.RulesetDetail,
            })),
        },
        {
          path: "notifications/rulesets/:id/rules/new",
          loader: ({ request }) => {
            requireAuthLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/notifications/RuleDetail").then((m) => ({
              Component: m.RuleDetail,
            })),
        },
        {
          path: "notifications/rulesets/:id/rules/:ruleId",
          loader: ({ request }) => {
            requireAuthLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/notifications/RuleDetail").then((m) => ({
              Component: m.RuleDetail,
            })),
        },
        {
          path: "audit-log",
          loader: ({ request }) => {
            requireAuthLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/AuditLogPage").then((m) => ({
              Component: m.AuditLogPage,
            })),
        },

        // ── Admin ─────────────────────────────────────────────────────────
        {
          path: "admin",
          loader: ({ request }) => {
            requireAdminLoader(request);
            return null;
          },
          lazy: () =>
            import("./pages/admin/AdminLayout").then((m) => ({
              Component: m.AdminLayout,
            })),
          children: [
            {
              index: true,
              lazy: () =>
                import("./pages/admin/AdminDashboard").then((m) => ({
                  Component: m.AdminDashboard,
                })),
            },
            {
              path: "users",
              lazy: () =>
                import("./pages/admin/AdminUsers").then((m) => ({
                  Component: m.AdminUsers,
                })),
            },
            {
              path: "users/:id",
              lazy: () =>
                import("./pages/admin/AdminUserDetail").then((m) => ({
                  Component: perRecord(m.AdminUserDetail),
                })),
            },
            {
              path: "apps",
              lazy: () =>
                import("./pages/admin/AdminApps").then((m) => ({
                  Component: m.AdminApps,
                })),
            },
            {
              path: "teams",
              lazy: () =>
                import("./pages/admin/AdminTeams").then((m) => ({
                  Component: m.AdminTeams,
                })),
            },
            // Each settings section is its own sidebar entry and URL. One
            // route (not one per section) so the page, and any unsaved
            // edits it holds, survives moving between sections.
            {
              path: "settings",
              loader: () => redirect("/admin/settings/general"),
            },
            {
              path: "settings/:tab",
              lazy: () =>
                import("./pages/admin/AdminSettings").then((m) => ({
                  Component: m.AdminSettings,
                })),
            },
            {
              path: "invites",
              lazy: () =>
                import("./pages/admin/AdminInvites").then((m) => ({
                  Component: m.AdminInvites,
                })),
            },
            {
              path: "invites/new",
              lazy: () =>
                import("./pages/admin/AdminInviteNew").then((m) => ({
                  Component: m.AdminInviteNew,
                })),
            },
            {
              path: "invites/:id",
              lazy: () =>
                import("./pages/admin/AdminInviteDetail").then((m) => ({
                  Component: perRecord(m.AdminInviteDetail),
                })),
            },
            {
              path: "connections",
              lazy: () =>
                import("./pages/admin/AdminConnections").then((m) => ({
                  Component: m.AdminConnections,
                })),
            },
            {
              path: "connections/new",
              lazy: () =>
                import("./pages/admin/sources/SourceNew").then((m) => ({
                  Component: m.SourceNew,
                })),
            },
            {
              path: "connections/:id",
              lazy: () =>
                import("./pages/admin/sources/SourceDetail").then((m) => ({
                  Component: perRecord(m.SourceDetail),
                })),
            },
            {
              path: "audit",
              lazy: () =>
                import("./pages/admin/AdminAudit").then((m) => ({
                  Component: m.AdminAudit,
                })),
            },
            {
              path: "login-errors",
              lazy: () =>
                import("./pages/admin/AdminLoginErrors").then((m) => ({
                  Component: m.AdminLoginErrors,
                })),
            },
            {
              path: "image-proxy",
              lazy: () =>
                import("./pages/admin/AdminImageProxy").then((m) => ({
                  Component: m.AdminImageProxy,
                })),
            },
            {
              path: "domains",
              lazy: () =>
                import("./pages/admin/AdminDomains").then((m) => ({
                  Component: m.AdminDomains,
                })),
            },
            {
              path: "notices",
              lazy: () =>
                import("./pages/admin/AdminNotices").then((m) => ({
                  Component: m.AdminNotices,
                })),
            },
            {
              path: "notices/new",
              lazy: () =>
                import("./pages/admin/notices/NoticeNew").then((m) => ({
                  Component: m.NoticeNew,
                })),
            },
            {
              path: "notices/:id",
              lazy: () =>
                import("./pages/admin/notices/NoticeDetail").then((m) => ({
                  Component: perRecord(m.NoticeDetail),
                })),
            },
            {
              path: "scope-grants",
              lazy: () =>
                import("./pages/admin/AdminScopeGrants").then((m) => ({
                  Component: m.AdminScopeGrants,
                })),
            },
            {
              path: "scope-grants/:id",
              lazy: () =>
                import("./pages/admin/AdminScopeGrantDetail").then((m) => ({
                  Component: perRecord(m.AdminScopeGrantDetail),
                })),
            },
            {
              path: "database",
              lazy: () =>
                import("./pages/admin/AdminDatabase").then((m) => ({
                  Component: m.AdminDatabase,
                })),
            },
          ],
        },
      ],
    },

    // ── Unauthorized ───────────────────────────────────────────────────────
    {
      id: "unauthorized",
      path: "/unauthorized",
      element: <Unauthorized />,
    },

    // ── 404 ─────────────────────────────────────────────────────────────────
    { id: "not-found", path: "*", element: <NotFound /> },
  ];
}
