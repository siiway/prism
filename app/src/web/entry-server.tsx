// Server-side render entry. Imported by the worker's catch-all route.
//
// Per request we build:
//   • a fresh Griffel renderer (so its CSS map is request-scoped)
//   • a fresh QueryClient (so prefetched data doesn't leak across users)
//   • a static React Router instance bound to this request's URL
//
// The render output is a string of HTML + a set of <style> elements + the
// dehydrated query cache. The worker stitches these into the prebuilt
// dist/client/index.html template before responding.

import { renderToStaticMarkup, renderToString } from "react-dom/server";
import {
  StaticRouterProvider,
  createStaticHandler,
  createStaticRouter,
  isRouteErrorResponse,
  type StaticHandlerContext,
} from "react-router";
import {
  QueryClient,
  QueryClientProvider,
  dehydrate,
} from "@tanstack/react-query";
import {
  RendererProvider,
  SSRProvider,
  createDOMRenderer,
  renderToStyleElements,
} from "@fluentui/react-components";
import { I18nextProvider } from "react-i18next";
import { ThemeProvider } from "./components/ThemeProvider";
import { createRoutes } from "./routes";
import { createServerI18n } from "./i18n/init";
import { AuthStoreProvider, createAuthStore } from "./store/auth";
import {
  createApiClient,
  i18nErrorTranslator,
  type SessionUser,
} from "./lib/api";
import { ApiProvider } from "./lib/ApiProvider";
import { resolveSsrSeo } from "./lib/seo";

export interface RenderOptions {
  /** The prebuilt index.html template. */
  template: string;
  /** Safe user profile for hydration. Session credentials stay in cookies. */
  auth?: { user: SessionUser | null };
  /** Server-detected locale. */
  locale?: string;
  /**
   * Pre-fetched query data to seed the QueryClient with. The worker uses
   * this to hand the SSR pass things it can compute cheaply (site config,
   * the authenticated user's profile, etc.) so route components render
   * with real data instead of a "loading…" skeleton.
   */
  prefetched?: Array<{ queryKey: unknown[]; data: unknown }>;
  /**
   * In-process fetcher the api client uses while running on the server.
   * Cloudflare Workers reject relative-URL fetches, so without this every
   * route-loader `api.X()` call would silently fail and the rendered HTML
   * would show loading skeletons that the client then fills via real API
   * calls. The worker passes a fetcher that dispatches `/api/...` paths
   * through the same Hono app, carrying the original request cookies for
   * auth.
   */
  fetcher?: (input: string, init?: RequestInit) => Promise<Response>;
  /**
   * Resolved color scheme for this request (from cookie or client hint).
   * Used to render FluentProvider with the right theme on the server so the
   * client doesn't flash light → dark after hydration.
   */
  colorScheme?: "dark" | "light";
  /** Canonical origin (APP_URL without trailing slash) for canonical/OG/JSON-LD URLs. */
  canonicalOrigin?: string;
  /** True when the deployment sets NOINDEX; forces robots noindex on every page. */
  noIndex?: boolean;
}

export interface RenderResult {
  status: number;
  headers: Record<string, string>;
  body: string;
}

// `react-router-dom`'s `createStaticHandler` expects `Request`, but the static
// handler now lives in the framework-agnostic `react-router` package. Both are
// re-exports of the same module, so importing from either works.

export async function render(
  request: Request,
  opts: RenderOptions,
): Promise<RenderResult> {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        // SSR queries run in-process against the Worker; retrying a 404/401
        // only stalls TTFB with a backoff delay.
        retry: false,
        // SSR shouldn't refetch; data is prefetched in loaders.
        refetchOnMount: false,
        refetchOnWindowFocus: false,
      },
    },
  });
  // Seed query cache with worker-supplied prefetches (e.g. ["site"]) so
  // route loaders see them as already-cached and don't refetch.
  for (const { queryKey, data } of opts.prefetched ?? []) {
    queryClient.setQueryData(queryKey, data);
  }

  // ─── useQuery auto-prefetch ───────────────────────────────────────────
  // React Query only fires queryFn from QueryObserver.onSubscribe (i.e.
  // useEffect on the client), so `useQuery` calls don't fetch during a
  // bare `renderToString` pass. To SSR every read query without forcing
  // each page to declare its data needs in a route loader, we intercept
  // defaultQueryOptions — which IS called synchronously from useQuery
  // during render — and record each (queryKey, queryFn) pair. After the
  // first render we drain the registry by prefetching, then re-render so
  // child components that were gated on parent data get a chance to fire
  // their own useQuery calls. Repeat until stable.
  //
  // Mutations don't auto-fire (useMutation only runs on .mutate()), so
  // this naturally excludes writes.
  interface CollectedQuery {
    queryKey: readonly unknown[];
    queryFn: (...args: unknown[]) => unknown;
  }
  const seenKeys = new Set<string>();
  let collected: CollectedQuery[] = [];
  const origDefaultQueryOptions =
    queryClient.defaultQueryOptions.bind(queryClient);
  queryClient.defaultQueryOptions = ((options: unknown) => {
    const out = origDefaultQueryOptions(
      options as Parameters<typeof origDefaultQueryOptions>[0],
    );
    const o = out as unknown as {
      queryKey?: readonly unknown[];
      queryFn?: (...args: unknown[]) => unknown;
      enabled?: unknown;
    };
    // skipToken disables a query — react-query represents it as a
    // symbol; just skip anything that isn't a callable. Also skip queries
    // that a route loader already settled (success or error) so SSR doesn't
    // run a second pass for a 404 or cached loader read.
    if (o.queryKey && typeof o.queryFn === "function" && o.enabled !== false) {
      const state = queryClient.getQueryState(o.queryKey);
      const settled = state?.status === "success" || state?.status === "error";
      const k = JSON.stringify(o.queryKey);
      if (!settled && !seenKeys.has(k)) {
        seenKeys.add(k);
        collected.push({ queryKey: o.queryKey, queryFn: o.queryFn });
      }
    }
    return out;
  }) as typeof queryClient.defaultQueryOptions;

  // Every mutable dependency below belongs to this render. Cloudflare may
  // interleave requests at any await, so none of these values may live in a
  // module singleton or on globalThis.
  const auth = opts.auth ?? { user: null };
  const requestUrl = new URL(request.url);
  const origin = requestUrl.origin;
  const authStore = createAuthStore({ initialAuth: auth });
  const i18n = createServerI18n(opts.locale ?? "en");
  const apiClient = createApiClient({
    fetcher: opts.fetcher,
    // A fresh navigation starts in ordinary membership mode. The admin layout
    // explicitly enables elevated mode after hydration when it opens a
    // team/app resource, matching the browser store's default.
    isNormalView: () => true,
    translate: i18nErrorTranslator(i18n),
  });

  const routes = createRoutes({ qc: queryClient, api: apiClient, authStore });
  const handler = createStaticHandler(routes);
  const context = await handler.query(request);

  // Loaders throwing redirect() bubble out as a Response; pass through as a
  // real 30x so the browser navigates without rendering an empty shell.
  if (context instanceof Response) {
    const location = context.headers.get("Location") ?? "/";
    return {
      status: context.status,
      headers: { Location: location },
      body: "",
    };
  }

  const renderer = createDOMRenderer();
  const router = createStaticRouter(handler.dataRoutes, context);

  // SSRProvider (here and in entry-client) lets Fluent's useIsSSR() report
  // the server render and the hydration pass. Tooltips with
  // relationship="description" otherwise render their hidden content during
  // hydration, which the server HTML doesn't have, and the page fails to
  // hydrate.
  const renderOnce = () =>
    renderToString(
      <RendererProvider renderer={renderer}>
        <SSRProvider>
          <I18nextProvider i18n={i18n}>
            <QueryClientProvider client={queryClient}>
              <ApiProvider client={apiClient} origin={origin}>
                <AuthStoreProvider store={authStore}>
                  <ThemeProvider initialColorScheme={opts.colorScheme}>
                    {/* hydrate={false}: the router's hydration data goes in
                        the app-state slot below, not inside #root. Rendered
                        here it is a <script> the client tree never has, and
                        that one node failed hydration on every page. */}
                    <StaticRouterProvider
                      router={router}
                      context={context}
                      hydrate={false}
                    />
                  </ThemeProvider>
                </AuthStoreProvider>
              </ApiProvider>
            </QueryClientProvider>
          </I18nextProvider>
        </SSRProvider>
      </RendererProvider>,
    );

  // First render registers queries that the initial tree calls. Then drain +
  // re-render until no new queries appear, or we hit the cap. Every collected
  // query closes over the request-local API client supplied by ApiProvider.
  const MAX_ITERATIONS = 5;
  let appHtml = renderOnce();
  for (let i = 0; i < MAX_ITERATIONS; i++) {
    if (collected.length === 0) break;
    const batch = collected;
    collected = [];
    await Promise.all(
      batch.map(({ queryKey, queryFn }) =>
        queryClient
          .prefetchQuery({
            queryKey: queryKey as readonly unknown[] & { length: 1 },
            queryFn: queryFn as () => Promise<unknown>,
          })
          .catch(() => {
            /* fall back to client-side fetch */
          }),
      ),
    );
    appHtml = renderOnce();
  }

  // Griffel emits an array of <style> elements with bucket, priority, media,
  // container and rehydration attributes; render them with React so every
  // attribute survives for client cache rehydration.
  const styleHtml = renderToStaticMarkup(
    <>{renderToStyleElements(renderer)}</>,
  );

  const initialPayload = {
    queryState: dehydrate(queryClient),
    auth: opts.auth ?? null,
    locale: opts.locale ?? null,
    colorScheme: opts.colorScheme ?? null,
  };
  // Escape `</` to keep the JSON safe inside a <script> tag.
  const initialJson = JSON.stringify(initialPayload).replace(/</g, "\\u003c");
  const initialScript = `<script>window.__INITIAL__=${initialJson}</script>`;

  // createBrowserRouter reads this global to start with the server's loader
  // results instead of re-running every loader before its first render.
  const routerJson = JSON.stringify(routerHydrationData(context)).replace(
    /</g,
    "\\u003c",
  );
  const routerScript = `<script>window.__staticRouterHydrationData=${routerJson}</script>`;

  const seo = resolveSsrSeo({
    requestUrl,
    canonicalOrigin: opts.canonicalOrigin,
    noIndexSite: opts.noIndex,
    locale: i18n.language,
    t: i18n.t.bind(i18n),
    context,
    queryClient,
  });

  const seoBlockRe = /<!--app-seo-start-->[\s\S]*?<!--app-seo-end-->/;
  const hasSeoSlot = seoBlockRe.test(opts.template);
  let body = opts.template.replace(
    '<html lang="en">',
    `<html lang="${i18n.language}">`,
  );
  if (hasSeoSlot) {
    body = body.replace(seoBlockRe, () => seo.headHtml);
  }
  body = body
    .replace("<!--app-head-->", () =>
      hasSeoSlot ? styleHtml : seo.headHtml + styleHtml,
    )
    .replace("<!--app-html-->", () => appHtml)
    .replace("<!--app-state-->", () => initialScript + routerScript);

  return {
    status: seo.status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
    body,
  };
}

// The payload StaticRouterProvider would have inlined with hydrate={true}.
// Errors need the same markers React Router uses so the client can revive
// route error responses and Error instances for errorElement boundaries.
function routerHydrationData(context: StaticHandlerContext) {
  let errors: Record<string, unknown> | null = null;
  if (context.errors) {
    errors = {};
    for (const [routeId, error] of Object.entries(context.errors)) {
      if (isRouteErrorResponse(error)) {
        errors[routeId] = { ...error, __type: "RouteErrorResponse" };
      } else if (error instanceof Error) {
        errors[routeId] = {
          message: error.message,
          __type: "Error",
          ...(error.name !== "Error" ? { __subType: error.name } : {}),
        };
      } else {
        errors[routeId] = error;
      }
    }
  }
  return {
    loaderData: context.loaderData,
    actionData: context.actionData,
    errors,
  };
}
