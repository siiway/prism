import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "../src/web/entry-server";
import type { ApiFetcher } from "../src/web/lib/api";
import { markdownToExcerpt } from "../src/web/lib/seo";
import { buildSearchIndex } from "../vite/searchIndex";

const TEMPLATE = readFileSync(
  join(import.meta.dir, "..", "index.html"),
  "utf8",
);

const BASE_SITE = {
  initialized: true,
  site_name: "Acme Identity",
  site_description: "Single sign-on for Acme services",
  site_icon_url:
    "https://prism.example/api/proxy/image/0123456789abcdef0123456789abcdef",
  allow_registration: true,
  invite_only: false,
  captcha: {
    captcha_providers: [],
    captcha_switch_timeout_seconds: 15,
    turnstile_site_key: "",
    turnstile_endpoint: "global",
    turnstile_china_site_key: "",
    hcaptcha_site_key: "",
    recaptcha_site_key: "",
    geetest_captcha_id: "",
    cap_mode: "embedded",
    cap_site_key: "",
    cap_api_endpoint: "",
  },
  require_email_verification: false,
  email_verify_methods: "both",
  accent_color: "#0078d4",
  custom_css: "",
  has_privacy_policy: true,
  has_terms_of_service: false,
  show_powered_by: true,
  r2_enabled: false,
  tg_notify_source_slug: "",
  discord_notify_source_slug: "",
  enable_public_profiles: true,
  enabled_providers: [],
};

function makeFetcher(
  routes: Record<string, { status?: number; body: unknown }>,
): ApiFetcher {
  return async (input) => {
    const url = new URL(input, "https://prism.example");
    const hit = routes[url.pathname];
    if (hit) {
      return Response.json(hit.body, { status: hit.status ?? 200 });
    }
    if (url.pathname === "/api/notices") {
      return Response.json({ notices: [] });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  };
}

function extractAllJsonLd(html: string): Record<string, unknown>[] {
  return [
    ...html.matchAll(
      /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g,
    ),
  ].map((m) => JSON.parse(m[1]) as Record<string, unknown>);
}

function extractJsonLd(html: string): Record<string, unknown> | null {
  return extractAllJsonLd(html)[0] ?? null;
}

describe("markdownToExcerpt", () => {
  test("strips markdown syntax, badges, code blocks, and HTML while keeping prose", () => {
    const md = [
      "![badge](https://img.shields.io/badge/build-passing-green)",
      "# Hello World",
      "```ts\nconst secret = 1;\n```",
      "<script>alert(1)</script><svg><path d='M0 0'/></svg>",
      "Building **open** tools at [Acme](https://acme.example) &amp; beyond.",
    ].join("\n\n");
    expect(markdownToExcerpt(md)).toBe(
      "Hello World Building open tools at Acme & beyond.",
    );
    // Single-pass decoding must not double-unescape `&amp;lt;` into `<`.
    expect(markdownToExcerpt("Show &amp;lt;tag&amp;gt; literally")).toBe(
      "Show &lt;tag&gt; literally",
    );
  });

  test("truncates English on word boundaries and CJK at character limit", () => {
    const longEn =
      "This is a reasonably long paragraph written to verify that word boundary truncation appends an ellipsis cleanly.";
    const cutEn = markdownToExcerpt(longEn, 40);
    expect(cutEn.length).toBeLessThanOrEqual(40);
    expect(cutEn.endsWith("…")).toBe(true);
    expect(cutEn).toBe("This is a reasonably long paragraph…");

    const longZh =
      "这是一段用于验证中文简介截断逻辑的较长文本，没有空格分隔时应按字符上限截断并添加省略号。";
    const cutZh = markdownToExcerpt(longZh, 20);
    expect(cutZh.length).toBeLessThanOrEqual(20);
    expect(cutZh.endsWith("…")).toBe(true);
  });

  test("handles self-closing tags and stays linear on 64 KiB adversarial inputs", () => {
    expect(markdownToExcerpt("<svg />Keep this prose<svg><path /></svg>")).toBe(
      "Keep this prose",
    );

    const adversarial = [
      "\n".repeat(60_000),
      " \t\n".repeat(20_000),
      "![".repeat(30_000),
      "[a".repeat(30_000),
      "![a](".repeat(12_000),
      "<a".repeat(30_000),
      "<!--".repeat(15_000),
      "<svg ".repeat(12_000),
    ];
    const start = performance.now();
    for (const sample of adversarial) {
      expect(markdownToExcerpt(sample)).toBeTypeOf("string");
    }
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe("command palette search index", () => {
  test("indexes /admin/settings/general cards including searchIndexing", () => {
    const appRoot = join(import.meta.dir, "..");
    const general = buildSearchIndex(appRoot).find(
      (page) => page.path === "/admin/settings/general",
    );
    expect(general).toBeDefined();
    const siteCard = general?.cards.find((c) => c.id === "admin.cardSite");
    expect(siteCard?.keywords).toContain("admin.searchIndexing");
    expect(general?.cards.some((c) => c.id === "admin.cardAdvanced")).toBe(
      true,
    );
  });
});

describe("SSR SEO metadata and HTTP statuses", () => {
  test("unauthenticated root redirects cleanly to /login without ?redirect=%2F", async () => {
    const res = await render(new Request("https://prism.example/"), {
      template: TEMPLATE,
      canonicalOrigin: "https://prism.example",
      prefetched: [{ queryKey: ["site"], data: BASE_SITE }],
      fetcher: makeFetcher({}),
    });
    expect(res.status).toBe(302);
    expect(res.headers.Location).toBe("/login");

    const protectedRes = await render(
      new Request("https://prism.example/apps"),
      {
        template: TEMPLATE,
        canonicalOrigin: "https://prism.example",
        prefetched: [{ queryKey: ["site"], data: BASE_SITE }],
        fetcher: makeFetcher({}),
      },
    );
    expect(protectedRes.status).toBe(302);
    expect(protectedRes.headers.Location).toBe("/login?redirect=%2Fapps");
  });

  test("/login emits dynamic site metadata, canonical URL, WebSite JSON-LD, and custom favicon without duplicates", async () => {
    const res = await render(new Request("https://prism.example/login"), {
      template: TEMPLATE,
      canonicalOrigin: "https://prism.example",
      prefetched: [{ queryKey: ["site"], data: BASE_SITE }],
      fetcher: makeFetcher({}),
    });
    expect(res.status).toBe(200);
    expect(res.body.match(/<title>/g)?.length).toBe(1);
    expect(res.body.match(/name="description"/g)?.length).toBe(1);
    expect(res.body).toContain("<title>Sign in · Acme Identity</title>");
    expect(res.body).toContain(
      '<meta name="description" content="Single sign-on for Acme services" />',
    );
    expect(res.body).toContain(
      '<meta name="robots" content="index, follow" />',
    );
    expect(res.body).toContain(
      '<link rel="canonical" href="https://prism.example/login" />',
    );
    expect(res.body).toContain(
      `<meta property="og:image" content="${BASE_SITE.site_icon_url}" />`,
    );
    expect(res.body).toContain(
      '<meta name="twitter:card" content="summary" />',
    );
    // Custom site icon drops type="image/svg+xml".
    expect(res.body).toContain(
      `<link rel="icon" href="${BASE_SITE.site_icon_url}" />`,
    );
    expect(res.body).not.toContain('type="image/svg+xml"');

    const ld = extractJsonLd(res.body);
    expect(ld).toEqual({
      "@context": "https://schema.org",
      "@type": "WebSite",
      name: "Acme Identity",
      alternateName: "prism.example",
      url: "https://prism.example/",
      description: "Single sign-on for Acme services",
    });
    // Form labels and OAuth provider buttons are excluded from search snippets.
    expect(res.body).toContain('data-nosnippet=""');
  });

  test("/login with redirect/error query is noindex with canonical pointing to /login", async () => {
    const res = await render(
      new Request("https://prism.example/login?redirect=%2Fapps"),
      {
        template: TEMPLATE,
        canonicalOrigin: "https://prism.example",
        prefetched: [{ queryKey: ["site"], data: BASE_SITE }],
        fetcher: makeFetcher({}),
      },
    );
    expect(res.status).toBe(200);
    expect(res.body).toContain(
      '<meta name="robots" content="noindex, follow" />',
    );
    expect(res.body).toContain(
      '<link rel="canonical" href="https://prism.example/login" />',
    );
    expect(extractJsonLd(res.body)).toBeNull();
  });

  test("/register has distinct description, data-nosnippet on form controls, and is noindex when invite-only or carrying an invite token", async () => {
    const openRegister = await render(
      new Request("https://prism.example/register"),
      {
        template: TEMPLATE,
        canonicalOrigin: "https://prism.example",
        prefetched: [{ queryKey: ["site"], data: BASE_SITE }],
        fetcher: makeFetcher({}),
      },
    );
    expect(openRegister.body).toContain(
      "<title>Create account · Acme Identity</title>",
    );
    expect(openRegister.body).toContain(
      '<meta name="description" content="Create an account on Acme Identity. Single sign-on for Acme services" />',
    );
    expect(openRegister.body).toContain('data-nosnippet=""');
    expect(extractAllJsonLd(openRegister.body)).toEqual([
      {
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        itemListElement: [
          {
            "@type": "ListItem",
            position: 1,
            name: "Acme Identity",
            item: "https://prism.example/",
          },
          {
            "@type": "ListItem",
            position: 2,
            name: "Create account",
            item: "https://prism.example/register",
          },
        ],
      },
    ]);

    const withInvite = await render(
      new Request("https://prism.example/register?invite=secret-token"),
      {
        template: TEMPLATE,
        canonicalOrigin: "https://prism.example",
        prefetched: [{ queryKey: ["site"], data: BASE_SITE }],
        fetcher: makeFetcher({}),
      },
    );
    expect(withInvite.body).toContain(
      '<meta name="robots" content="noindex, nofollow" />',
    );
    expect(withInvite.body).not.toContain("secret-token");
    expect(extractAllJsonLd(withInvite.body)).toEqual([]);

    const inviteOnly = await render(
      new Request("https://prism.example/register"),
      {
        template: TEMPLATE,
        canonicalOrigin: "https://prism.example",
        prefetched: [
          { queryKey: ["site"], data: { ...BASE_SITE, invite_only: true } },
        ],
        fetcher: makeFetcher({}),
      },
    );
    expect(inviteOnly.body).toContain(
      '<meta name="robots" content="noindex, nofollow" />',
    );
    expect(inviteOnly.body).not.toContain('rel="canonical"');
  });

  test("/u/:username emits profile OG, lowercase canonical, ProfilePage JSON-LD, and escapes dangerous text", async () => {
    const res = await render(new Request("https://prism.example/u/Alice"), {
      template: TEMPLATE,
      canonicalOrigin: "https://prism.example",
      prefetched: [{ queryKey: ["site"], data: BASE_SITE }],
      fetcher: makeFetcher({
        "/api/users/Alice": {
          body: {
            profile: {
              username: "alice",
              display_name: "Alice </script>",
              avatar_url: "https://prism.example/api/proxy/image/aaaa",
              unproxied_avatar_url: "https://cdn.example/alice.png",
              email: null,
              joined_at: 1700000000,
              gpg_keys: null,
              authorized_apps: null,
              owned_apps: [],
              domains: [{ domain: "alice.example", verified_at: 1700000100 }],
              joined_teams: [
                {
                  id: "team_1",
                  name: "Core",
                  avatar_url: null,
                  role: "owner",
                },
              ],
              readme: "# Hi\n\nBuilding **distributed** systems.",
              readme_updated_at: 1710000000,
              readme_source: "manual",
            },
          },
        },
      }),
    });

    expect(res.status).toBe(200);
    expect(res.body).toContain(
      "<title>Alice &lt;/script&gt; (@alice) · Acme Identity</title>",
    );
    expect(res.body).toContain(
      '<link rel="canonical" href="https://prism.example/u/alice" />',
    );
    expect(res.body).toContain('<meta property="og:type" content="profile" />');
    expect(res.body).toContain(
      '<meta property="profile:username" content="alice" />',
    );
    expect(res.body).toContain(
      '<meta property="og:image" content="https://prism.example/api/proxy/image/aaaa" />',
    );
    expect(res.body).toContain(
      '<meta name="description" content="Hi Building distributed systems." />',
    );
    // Raw </script> must never break out of JSON-LD.
    expect(res.body).not.toContain("Alice </script>");

    const ld = extractJsonLd(res.body);
    expect(ld).toMatchObject({
      "@type": "ProfilePage",
      url: "https://prism.example/u/alice",
      mainEntity: {
        "@type": "Person",
        name: "Alice </script>",
        alternateName: "@alice",
        identifier: "alice",
        image: "https://prism.example/api/proxy/image/aaaa",
        sameAs: ["https://alice.example"],
        memberOf: [
          {
            "@type": "Organization",
            name: "Core",
            url: "https://prism.example/t/team_1",
          },
        ],
      },
    });
    expect((ld?.mainEntity as Record<string, unknown>).email).toBeUndefined();
    expect(extractAllJsonLd(res.body)[1]).toEqual({
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        {
          "@type": "ListItem",
          position: 1,
          name: "Acme Identity",
          item: "https://prism.example/",
        },
        {
          "@type": "ListItem",
          position: 2,
          name: "Alice </script> (@alice)",
          item: "https://prism.example/u/alice",
        },
      ],
    });
  });

  test("missing or private /u/:username and /t/:id return real HTTP 404 (not soft 404)", async () => {
    const userRes = await render(
      new Request("https://prism.example/u/nobody"),
      {
        template: TEMPLATE,
        canonicalOrigin: "https://prism.example",
        prefetched: [{ queryKey: ["site"], data: BASE_SITE }],
        fetcher: makeFetcher({}),
      },
    );
    expect(userRes.status).toBe(404);
    expect(userRes.body).toContain(
      '<meta name="robots" content="noindex, nofollow" />',
    );
    expect(userRes.body).not.toContain('rel="canonical"');
    expect(extractJsonLd(userRes.body)).toBeNull();

    const teamRes = await render(
      new Request("https://prism.example/t/missing"),
      {
        template: TEMPLATE,
        canonicalOrigin: "https://prism.example",
        prefetched: [{ queryKey: ["site"], data: BASE_SITE }],
        fetcher: makeFetcher({}),
      },
    );
    expect(teamRes.status).toBe(404);
    expect(teamRes.body).toContain(
      '<meta name="robots" content="noindex, nofollow" />',
    );
    expect(teamRes.body).not.toContain('rel="canonical"');
  });

  test("/t/:id emits ProfilePage Organization JSON-LD and team metadata", async () => {
    const res = await render(new Request("https://prism.example/t/team_42"), {
      template: TEMPLATE,
      canonicalOrigin: "https://prism.example",
      prefetched: [{ queryKey: ["site"], data: BASE_SITE }],
      fetcher: makeFetcher({
        "/api/public/teams/team_42": {
          body: {
            team: {
              id: "team_42",
              name: "Acme Core",
              description: "Platform engineering team",
              avatar_url: "https://prism.example/api/proxy/image/bbbb",
              unproxied_avatar_url: "https://cdn.example/team.png",
              created_at: 1700000000,
              owner: null,
              member_count: 5,
              apps: [],
              domains: [
                { domain: "core.acme.example", verified_at: 1700000000 },
              ],
              members: null,
              sub_teams: null,
              parent_team: {
                id: "team_root",
                name: "Acme Engineering",
                avatar_url: null,
              },
            },
          },
        },
      }),
    });

    expect(res.status).toBe(200);
    expect(res.body).toContain("<title>Acme Core · Acme Identity</title>");
    expect(res.body).toContain(
      '<link rel="canonical" href="https://prism.example/t/team_42" />',
    );
    expect(res.body).toContain(
      '<meta name="description" content="Platform engineering team" />',
    );
    const allLd = extractAllJsonLd(res.body);
    expect(allLd[0]).toMatchObject({
      "@type": "ProfilePage",
      url: "https://prism.example/t/team_42",
      mainEntity: {
        "@type": "Organization",
        name: "Acme Core",
        description: "Platform engineering team",
        logo: "https://prism.example/api/proxy/image/bbbb",
        sameAs: ["https://core.acme.example"],
        parentOrganization: {
          "@type": "Organization",
          name: "Acme Engineering",
          url: "https://prism.example/t/team_root",
        },
      },
    });
    expect(allLd[1]).toEqual({
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        {
          "@type": "ListItem",
          position: 1,
          name: "Acme Identity",
          item: "https://prism.example/",
        },
        {
          "@type": "ListItem",
          position: 2,
          name: "Acme Engineering",
          item: "https://prism.example/t/team_root",
        },
        {
          "@type": "ListItem",
          position: 3,
          name: "Acme Core",
          item: "https://prism.example/t/team_42",
        },
      ],
    });
  });

  test("/privacy published is indexable with WebPage JSON-LD; unpublished /terms is noindex", async () => {
    const privacyRes = await render(
      new Request("https://prism.example/privacy"),
      {
        template: TEMPLATE,
        canonicalOrigin: "https://prism.example",
        prefetched: [{ queryKey: ["site"], data: BASE_SITE }],
        fetcher: makeFetcher({
          "/api/legal/privacy": {
            body: {
              doc: "privacy",
              content: "## Data handling\n\nWe collect only what is needed.",
              updated_at: 1720000000,
            },
          },
        }),
      },
    );
    expect(privacyRes.status).toBe(200);
    expect(privacyRes.body).toContain(
      '<meta name="robots" content="index, follow" />',
    );
    expect(privacyRes.body).toContain(
      '<link rel="canonical" href="https://prism.example/privacy" />',
    );
    expect(privacyRes.body).toContain(
      '<meta name="description" content="Data handling We collect only what is needed." />',
    );
    const privacyLd = extractAllJsonLd(privacyRes.body);
    expect(privacyLd[0]).toMatchObject({
      "@type": "WebPage",
      name: "Privacy Policy",
      url: "https://prism.example/privacy",
    });
    expect(privacyLd[1]).toEqual({
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        {
          "@type": "ListItem",
          position: 1,
          name: "Acme Identity",
          item: "https://prism.example/",
        },
        {
          "@type": "ListItem",
          position: 2,
          name: "Privacy Policy",
          item: "https://prism.example/privacy",
        },
      ],
    });

    const termsRes = await render(new Request("https://prism.example/terms"), {
      template: TEMPLATE,
      canonicalOrigin: "https://prism.example",
      prefetched: [{ queryKey: ["site"], data: BASE_SITE }],
      fetcher: makeFetcher({
        "/api/legal/terms": {
          body: { doc: "terms", content: "", updated_at: null },
        },
      }),
    });
    expect(termsRes.status).toBe(200);
    expect(termsRes.body).toContain(
      '<meta name="robots" content="noindex, nofollow" />',
    );
    expect(termsRes.body).not.toContain('rel="canonical"');
    expect(extractJsonLd(termsRes.body)).toBeNull();
  });

  test("noIndex option and runtime disable_search_indexing force noindex and omit JSON-LD, and zh locale sets zh_CN metadata", async () => {
    const noIndexRes = await render(
      new Request("https://preview.prism.example/login"),
      {
        template: TEMPLATE,
        canonicalOrigin: "https://preview.prism.example",
        noIndex: true,
        prefetched: [{ queryKey: ["site"], data: BASE_SITE }],
        fetcher: makeFetcher({}),
      },
    );
    expect(noIndexRes.body).toContain(
      '<meta name="robots" content="noindex, nofollow" />',
    );
    expect(noIndexRes.body).not.toContain('rel="canonical"');
    expect(extractJsonLd(noIndexRes.body)).toBeNull();

    const runtimeNoIndexRes = await render(
      new Request("https://prism.example/login"),
      {
        template: TEMPLATE,
        canonicalOrigin: "https://prism.example",
        prefetched: [
          {
            queryKey: ["site"],
            data: { ...BASE_SITE, disable_search_indexing: true },
          },
        ],
        fetcher: makeFetcher({}),
      },
    );
    expect(runtimeNoIndexRes.body).toContain(
      '<meta name="robots" content="noindex, nofollow" />',
    );
    expect(runtimeNoIndexRes.body).not.toContain('rel="canonical"');
    expect(extractAllJsonLd(runtimeNoIndexRes.body)).toEqual([]);

    // Protocol-relative site icons must be rejected instead of producing //host URLs.
    const badIconRes = await render(
      new Request("https://prism.example/login"),
      {
        template: TEMPLATE,
        canonicalOrigin: "https://prism.example",
        prefetched: [
          {
            queryKey: ["site"],
            data: { ...BASE_SITE, site_icon_url: "//evil.example/icon.png" },
          },
        ],
        fetcher: makeFetcher({}),
      },
    );
    const badIconHead = badIconRes.body.slice(
      0,
      badIconRes.body.indexOf("</head>"),
    );
    expect(badIconHead).not.toContain("evil.example");
    expect(badIconHead).toContain(
      '<link rel="icon" type="image/svg+xml" href="/ic_fluent_lock_shield_48_color.svg" />',
    );

    const zhRes = await render(new Request("https://prism.example/login"), {
      template: TEMPLATE,
      canonicalOrigin: "https://prism.example",
      locale: "zh",
      prefetched: [
        { queryKey: ["site"], data: { ...BASE_SITE, site_description: "" } },
      ],
      fetcher: makeFetcher({}),
    });
    expect(zhRes.body).toContain('<html lang="zh">');
    expect(zhRes.body).toContain("<title>登录 · Acme Identity</title>");
    expect(zhRes.body).toContain(
      '<meta property="og:locale" content="zh_CN" />',
    );
    expect(zhRes.body).toContain(
      '<meta property="og:locale:alternate" content="en_US" />',
    );
  });

  test("private profile previews and dissolving teams are marked noindex without canonical or JSON-LD", async () => {
    const privateUserRes = await render(
      new Request("https://prism.example/u/alice"),
      {
        template: TEMPLATE,
        canonicalOrigin: "https://prism.example",
        prefetched: [{ queryKey: ["site"], data: BASE_SITE }],
        fetcher: makeFetcher({
          "/api/users/alice": {
            body: {
              profile: {
                is_public: false,
                username: "alice",
                display_name: "Alice",
                avatar_url: null,
                unproxied_avatar_url: null,
                email: null,
                joined_at: 1700000000,
                gpg_keys: null,
                authorized_apps: null,
                owned_apps: [],
                domains: [],
                joined_teams: null,
                readme: null,
                readme_updated_at: null,
                readme_source: "manual",
              },
            },
          },
        }),
      },
    );
    expect(privateUserRes.status).toBe(200);
    expect(privateUserRes.body).toContain(
      '<meta name="robots" content="noindex, nofollow" />',
    );
    expect(privateUserRes.body).not.toContain('rel="canonical"');
    expect(extractJsonLd(privateUserRes.body)).toBeNull();

    const dissolvingTeamRes = await render(
      new Request("https://prism.example/t/team_42"),
      {
        template: TEMPLATE,
        canonicalOrigin: "https://prism.example",
        prefetched: [{ queryKey: ["site"], data: BASE_SITE }],
        fetcher: makeFetcher({
          "/api/public/teams/team_42": {
            body: {
              team: {
                is_public: false,
                id: "team_42",
                name: "Dissolving Core",
                description: null,
                avatar_url: null,
                unproxied_avatar_url: null,
                created_at: 1700000000,
                owner: null,
                member_count: 1,
                apps: [],
                domains: [],
                members: null,
                sub_teams: null,
                parent_team: null,
              },
            },
          },
        }),
      },
    );
    expect(dissolvingTeamRes.status).toBe(200);
    expect(dissolvingTeamRes.body).toContain(
      '<meta name="robots" content="noindex, nofollow" />',
    );
    expect(dissolvingTeamRes.body).not.toContain('rel="canonical"');
    expect(extractJsonLd(dissolvingTeamRes.body)).toBeNull();
  });
});
