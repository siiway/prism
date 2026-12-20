// Per-route SEO metadata, Open Graph, Twitter Cards, canonical URLs,
// JSON-LD structured data, and HTTP status resolution for SSR.

import type { QueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import type { StaticHandlerContext } from "react-router";
import {
  ApiError,
  type JoinPageInfo,
  type LegalDoc,
  type PublicTeamProfile,
  type PublicUserProfile,
  type SitePublicConfig,
  type TeamInviteInfo,
} from "./api";

const DEFAULT_SITE_NAME = "Prism";
const DEFAULT_ICON_PATH = "/ic_fluent_lock_shield_48_color.svg";
const DEFAULT_EXCERPT_LEN = 160;
const HTML_ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  "#39": "'",
};

/** Returned by public resource route loaders so SSR can emit real 404/410
 *  status codes and the client can hydrate the same fallback without a flash
 *  or hydration mismatch. */
export interface PublicLoaderResult {
  errorStatus: number | null;
  errorCode: string | null;
  errorMessage: string | null;
}

export function loaderErrorFromResult(
  result: PublicLoaderResult | undefined,
): ApiError | null {
  if (!result || result.errorStatus == null) return null;
  const code =
    result.errorCode ??
    (result.errorStatus === 404 ? "not_found" : "http_error");
  return new ApiError(
    result.errorStatus,
    result.errorMessage ?? "",
    undefined,
    code,
  );
}

/** Browser/OG display title for a public user profile (without the site suffix). */
export function formatProfileTitle(
  displayName: string | null | undefined,
  username: string,
): string {
  const cleanName = displayName?.trim();
  if (cleanName && cleanName.toLowerCase() !== username.toLowerCase()) {
    return `${cleanName} (@${username})`;
  }
  return `@${username}`;
}

/** Collapse whitespace and truncate on a word boundary when possible. */
export function truncateText(
  text: string,
  maxLength = DEFAULT_EXCERPT_LEN,
): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  const slice = normalized.slice(0, maxLength - 1);
  const lastSpace = slice.lastIndexOf(" ");
  // Cut at a word boundary for spaced scripts; CJK text has no spaces and
  // truncates cleanly at the character limit.
  const cut =
    lastSpace >= Math.floor(maxLength * 0.6) ? lastSpace : slice.length;
  return `${slice.slice(0, cut).trimEnd()}…`;
}

/** Remove all pairs of `open`..`close` delimiters in linear time. If an opener
 *  has no matching closer, stops immediately so repeated openers never rescan. */
function stripDelimited(input: string, open: string, close: string): string {
  let out = "";
  let pos = 0;
  while (pos < input.length) {
    const start = input.indexOf(open, pos);
    if (start === -1) {
      out += input.slice(pos);
      break;
    }
    out += input.slice(pos, start);
    const end = input.indexOf(close, start + open.length);
    if (end === -1) {
      out += input.slice(start);
      break;
    }
    out += " ";
    pos = end + close.length;
  }
  return out;
}

/** Remove `<tag ...>...</tag>` blocks case-insensitively in linear time. */
function stripHtmlTagBlock(input: string, tag: string): string {
  const lower = input.toLowerCase();
  const openPrefix = `<${tag}`;
  const closePrefix = `</${tag}`;
  let out = "";
  let pos = 0;
  while (pos < input.length) {
    const start = lower.indexOf(openPrefix, pos);
    if (start === -1) {
      out += input.slice(pos);
      break;
    }
    const boundary = lower[start + openPrefix.length];
    if (
      boundary !== undefined &&
      boundary !== ">" &&
      boundary !== "/" &&
      !/\s/.test(boundary)
    ) {
      out += input.slice(pos, start + openPrefix.length);
      pos = start + openPrefix.length;
      continue;
    }
    const openEnd = lower.indexOf(">", start + openPrefix.length);
    if (openEnd === -1) {
      out += input.slice(pos);
      break;
    }
    if (lower[openEnd - 1] === "/") {
      out += input.slice(pos, start) + " ";
      pos = openEnd + 1;
      continue;
    }
    const closeStart = lower.indexOf(closePrefix, openEnd + 1);
    if (closeStart === -1) {
      out += input.slice(pos);
      break;
    }
    const closeEnd = lower.indexOf(">", closeStart + closePrefix.length);
    if (closeEnd === -1) {
      out += input.slice(pos);
      break;
    }
    out += input.slice(pos, start) + " ";
    pos = closeEnd + 1;
  }
  return out;
}

/** Strip Markdown and inline HTML down to a plain-text meta description excerpt. */
export function markdownToExcerpt(
  markdown: string,
  maxLength = DEFAULT_EXCERPT_LEN,
): string {
  // Strip block delimiters via linear indexOf passes (avoids O(n^2) regex
  // backtracking on untrusted READMEs with unclosed openers).
  let text = stripDelimited(markdown, "<!--", "-->");
  for (const tag of ["script", "style", "svg"]) {
    text = stripHtmlTagBlock(text, tag);
  }
  text = stripDelimited(text, "```", "```");
  text = stripDelimited(text, "~~~", "~~~");

  text = text
    // Drop images (often badges or banners) before links so ![alt](url) doesn't
    // turn into a dangling "!alt". Negated classes exclude nesting openers and
    // newlines so unclosed tokens never trigger quadratic scans.
    .replace(/!\[[^\]\n[]*\]\([^)\n(]*\)/g, " ")
    .replace(/!\[[^\]\n[]*\]\[[^\]\n[]*\]/g, " ")
    // Keep link text, drop URLs.
    .replace(/\[([^\]\n[]+)\]\([^)\n(]*\)/g, "$1")
    .replace(/\[([^\]\n[]+)\]\[[^\]\n[]*\]/g, "$1")
    // Drop reference-style link definitions.
    .replace(/^[ \t]*\[[^\]\n[]+\]:[ \t]+\S[^\n]*$/gm, " ")
    // Strip remaining HTML tags.
    .replace(/<[^<>]+>/g, " ")
    // Strip Markdown heading/quote/list/table/rule markers and inline emphasis.
    // Use [ \t] instead of \s on line-anchored patterns so matching never
    // crosses newlines.
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]{0,3}>[ \t]?/gm, "")
    .replace(/^[ \t]*([-*_])\1{2,}[ \t]*$/gm, " ")
    .replace(/^[ \t]*[-*+][ \t]+/gm, "")
    .replace(/^[ \t]*\d+\.[ \t]+/gm, "")
    .replace(/[`*_~|]/g, "")
    // Decode the few HTML entities commonly found in Markdown prose in a
    // single pass so sequences like `&amp;lt;` are never double-unescaped.
    .replace(
      /&(nbsp|amp|lt|gt|quot|apos|#39);/gi,
      (match, entity: string) => HTML_ENTITIES[entity.toLowerCase()] ?? match,
    );

  return truncateText(text, maxLength);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeAttr(value: string): string {
  return escapeHtml(value).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function serializeJsonLd(data: Record<string, unknown>): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function buildBreadcrumbList(
  items: ReadonlyArray<{ name: string; item: string }>,
): Record<string, unknown> {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map((entry, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: entry.name,
      item: entry.item,
    })),
  };
}

function normalizeOrigin(raw: string | undefined, fallback: string): string {
  for (const candidate of [raw, fallback]) {
    if (!candidate) continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.origin;
      }
    } catch {
      // try next candidate
    }
  }
  return "";
}

function absolutizeUrl(
  raw: string | null | undefined,
  origin: string,
): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return origin ? `${origin}${trimmed}` : trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
  } catch {
    // reject invalid URLs
  }
  return null;
}

function toIsoDate(unixSeconds: number | null | undefined): string | null {
  if (
    typeof unixSeconds !== "number" ||
    !Number.isFinite(unixSeconds) ||
    unixSeconds <= 0
  ) {
    return null;
  }
  const d = new Date(unixSeconds * 1000);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function ogLocaleFor(locale: string): { current: string; alternate: string } {
  if (locale.toLowerCase().startsWith("zh")) {
    return { current: "zh_CN", alternate: "en_US" };
  }
  return { current: "en_US", alternate: "zh_CN" };
}

function errorStatusFromQuery(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  loaderResult: PublicLoaderResult | undefined,
): number | null {
  if (loaderResult?.errorStatus != null) return loaderResult.errorStatus;
  const state = queryClient.getQueryState(queryKey);
  if (state?.status !== "error") return null;
  return state.error instanceof ApiError ? state.error.status : 500;
}

function httpStatusForError(errorStatus: number): number {
  if (errorStatus === 404 || errorStatus === 410) return errorStatus;
  return 503;
}

export interface SsrSeoInput {
  requestUrl: URL;
  canonicalOrigin?: string;
  noIndexSite?: boolean;
  locale: string;
  t: TFunction;
  context: StaticHandlerContext;
  queryClient: QueryClient;
}

export interface SsrSeoResult {
  status: number;
  headHtml: string;
}

export function resolveSsrSeo(input: SsrSeoInput): SsrSeoResult {
  const { requestUrl, locale, t, context, queryClient } = input;
  const origin = normalizeOrigin(input.canonicalOrigin, requestUrl.origin);
  const site = queryClient.getQueryData<SitePublicConfig>(["site"]);
  const noIndexSite = !!input.noIndexSite || !!site?.disable_search_indexing;
  const siteName = site?.site_name?.trim() || DEFAULT_SITE_NAME;
  const siteDescription = site?.site_description?.trim() || "";
  const customIconUrl = absolutizeUrl(site?.site_icon_url, origin);
  const defaultIconUrl = absolutizeUrl(DEFAULT_ICON_PATH, origin);
  const siteImageUrl = customIconUrl ?? defaultIconUrl;

  const leaf = context.matches[context.matches.length - 1];
  const routeId = leaf?.route.id;
  const params = leaf?.params ?? {};
  const loaderResult = routeId
    ? (context.loaderData[routeId] as PublicLoaderResult | undefined)
    : undefined;

  let status = 200;
  let pageTitle: string | null = null;
  let description = siteDescription || t("seo.loginDesc", { siteName });
  let robots: "index, follow" | "noindex, follow" | "noindex, nofollow" =
    "noindex, nofollow";
  let canonical: string | null = null;
  let ogType: "website" | "profile" = "website";
  let ogUrl: string | null = null;
  let ogImage: string | null = siteImageUrl;
  let ogImageAlt = siteName;
  let profileUsername: string | null = null;
  const jsonLdList: Record<string, unknown>[] = [];
  const rootUrl = origin ? `${origin}/` : null;

  switch (routeId) {
    case "not-found": {
      status = 404;
      pageTitle = t("notFound.title");
      description = t("notFound.description");
      robots = "noindex, nofollow";
      break;
    }

    case "login": {
      pageTitle = t("auth.signIn");
      description = siteDescription || t("seo.loginDesc", { siteName });
      canonical = origin ? `${origin}/login` : null;
      ogUrl = canonical;
      const hasTransientQuery =
        requestUrl.searchParams.has("redirect") ||
        requestUrl.searchParams.has("error") ||
        requestUrl.searchParams.has("reauth");
      robots = hasTransientQuery ? "noindex, follow" : "index, follow";
      if (origin && !hasTransientQuery) {
        const host = new URL(origin).hostname;
        jsonLdList.push({
          "@context": "https://schema.org",
          "@type": "WebSite",
          name: siteName,
          ...(host && host.toLowerCase() !== siteName.toLowerCase()
            ? { alternateName: host }
            : {}),
          url: `${origin}/`,
          ...(siteDescription ? { description: siteDescription } : {}),
        });
      }
      break;
    }

    case "register": {
      const canRegister = !!site?.allow_registration;
      const inviteOnly = !!site?.invite_only;
      const hasInviteQuery = requestUrl.searchParams.has("invite");
      pageTitle = canRegister
        ? t("auth.createAccount")
        : t("auth.registrationDisabled");
      if (canRegister) {
        const registerBase = t("seo.registerDesc", { siteName });
        description = siteDescription
          ? truncateText(
              `${registerBase} ${siteDescription}`,
              DEFAULT_EXCERPT_LEN,
            )
          : registerBase;
      } else {
        description = t("auth.registrationDisabledText");
      }
      if (canRegister && !inviteOnly) {
        canonical = origin ? `${origin}/register` : null;
        ogUrl = canonical;
        robots = hasInviteQuery ? "noindex, nofollow" : "index, follow";
        if (!hasInviteQuery && rootUrl && canonical) {
          jsonLdList.push(
            buildBreadcrumbList([
              { name: siteName, item: rootUrl },
              { name: pageTitle, item: canonical },
            ]),
          );
        }
      } else {
        robots = "noindex, nofollow";
      }
      break;
    }

    case "public-profile": {
      const username = params.username ?? "";
      const queryKey = ["public-profile", username];
      const data = queryClient.getQueryData<{ profile: PublicUserProfile }>(
        queryKey,
      );
      const errStatus = data
        ? null
        : errorStatusFromQuery(queryClient, queryKey, loaderResult);
      if (data?.profile) {
        const p = data.profile;
        const isPublic = p.is_public !== false;
        const label = formatProfileTitle(p.display_name, p.username);
        const readmeExcerpt = p.readme
          ? markdownToExcerpt(p.readme, DEFAULT_EXCERPT_LEN)
          : "";
        pageTitle = label;
        description =
          readmeExcerpt ||
          (p.display_name
            ? t("seo.userProfileDescWithName", {
                name: p.display_name,
                username: p.username,
                siteName,
              })
            : t("seo.userProfileDesc", {
                username: p.username,
                siteName,
              }));
        const profileUrl = origin
          ? `${origin}/u/${encodeURIComponent(p.username)}`
          : null;
        canonical = isPublic ? profileUrl : null;
        ogUrl = canonical;
        ogType = "profile";
        profileUsername = p.username;
        const avatarAbs = absolutizeUrl(p.avatar_url, origin);
        ogImage = avatarAbs ?? siteImageUrl;
        ogImageAlt = p.display_name || `@${p.username}`;
        robots = isPublic ? "index, follow" : "noindex, nofollow";

        if (isPublic && canonical) {
          const sameAs = (p.domains ?? []).map((d) => `https://${d.domain}`);
          const memberOf = (p.joined_teams ?? []).map((team) => ({
            "@type": "Organization",
            name: team.name,
            url: `${origin}/t/${encodeURIComponent(team.id)}`,
          }));
          const dateCreated = toIsoDate(p.joined_at);
          const dateModified = toIsoDate(p.readme_updated_at);
          jsonLdList.push({
            "@context": "https://schema.org",
            "@type": "ProfilePage",
            url: canonical,
            name: label,
            ...(dateCreated ? { dateCreated } : {}),
            ...(dateModified ? { dateModified } : {}),
            mainEntity: {
              "@type": "Person",
              name: p.display_name || `@${p.username}`,
              alternateName: `@${p.username}`,
              identifier: p.username,
              url: canonical,
              ...(avatarAbs ? { image: avatarAbs } : {}),
              ...(readmeExcerpt ? { description: readmeExcerpt } : {}),
              ...(p.email ? { email: `mailto:${p.email}` } : {}),
              ...(sameAs.length > 0 ? { sameAs } : {}),
              ...(memberOf.length > 0 ? { memberOf } : {}),
            },
          });
          if (rootUrl) {
            jsonLdList.push(
              buildBreadcrumbList([
                { name: siteName, item: rootUrl },
                { name: label, item: canonical },
              ]),
            );
          }
        }
      } else if (errStatus != null) {
        status = httpStatusForError(errStatus);
        pageTitle =
          errStatus === 404
            ? t("publicProfile.notFoundTitle")
            : t("publicProfile.errorTitle");
        description =
          errStatus === 404
            ? t("publicProfile.notFoundDesc")
            : t("publicProfile.errorDesc");
        robots = "noindex, nofollow";
      }
      break;
    }

    case "public-team": {
      const id = params.id ?? "";
      const queryKey = ["public-team", id];
      const data = queryClient.getQueryData<{ team: PublicTeamProfile }>(
        queryKey,
      );
      const errStatus = data
        ? null
        : errorStatusFromQuery(queryClient, queryKey, loaderResult);
      if (data?.team) {
        const team = data.team;
        const isPublic = team.is_public !== false;
        const teamDesc = team.description?.trim()
          ? truncateText(team.description, DEFAULT_EXCERPT_LEN)
          : "";
        pageTitle = team.name;
        description =
          teamDesc || t("seo.teamProfileDesc", { name: team.name, siteName });
        const teamUrl = origin
          ? `${origin}/t/${encodeURIComponent(team.id)}`
          : null;
        canonical = isPublic ? teamUrl : null;
        ogUrl = canonical;
        const avatarAbs = absolutizeUrl(team.avatar_url, origin);
        ogImage = avatarAbs ?? siteImageUrl;
        ogImageAlt = team.name;
        robots = isPublic ? "index, follow" : "noindex, nofollow";

        if (isPublic && canonical) {
          const sameAs = (team.domains ?? []).map((d) => `https://${d.domain}`);
          const subOrganization = (team.sub_teams ?? []).map((sub) => ({
            "@type": "Organization",
            name: sub.name,
            url: `${origin}/t/${encodeURIComponent(sub.id)}`,
          }));
          const dateCreated = toIsoDate(team.created_at);
          jsonLdList.push({
            "@context": "https://schema.org",
            "@type": "ProfilePage",
            url: canonical,
            name: team.name,
            ...(dateCreated ? { dateCreated } : {}),
            mainEntity: {
              "@type": "Organization",
              name: team.name,
              url: canonical,
              ...(teamDesc ? { description: teamDesc } : {}),
              ...(avatarAbs ? { logo: avatarAbs, image: avatarAbs } : {}),
              ...(sameAs.length > 0 ? { sameAs } : {}),
              ...(team.parent_team
                ? {
                    parentOrganization: {
                      "@type": "Organization",
                      name: team.parent_team.name,
                      url: `${origin}/t/${encodeURIComponent(team.parent_team.id)}`,
                    },
                  }
                : {}),
              ...(subOrganization.length > 0 ? { subOrganization } : {}),
            },
          });
          if (rootUrl) {
            const crumbs = [{ name: siteName, item: rootUrl }];
            if (team.parent_team) {
              crumbs.push({
                name: team.parent_team.name,
                item: `${origin}/t/${encodeURIComponent(team.parent_team.id)}`,
              });
            }
            crumbs.push({ name: team.name, item: canonical });
            jsonLdList.push(buildBreadcrumbList(crumbs));
          }
        }
      } else if (errStatus != null) {
        status = httpStatusForError(errStatus);
        pageTitle =
          errStatus === 404
            ? t("publicTeam.notFoundTitle")
            : t("publicTeam.errorTitle");
        description =
          errStatus === 404
            ? t("publicTeam.notFoundDesc")
            : t("publicTeam.errorDesc");
        robots = "noindex, nofollow";
      }
      break;
    }

    case "privacy":
    case "terms": {
      const doc = routeId;
      const legal = queryClient.getQueryData<LegalDoc>(["legal", doc]);
      const isPublished = !!legal?.content?.trim();
      pageTitle =
        doc === "privacy" ? t("legal.privacyTitle") : t("legal.termsTitle");
      if (isPublished && legal) {
        const excerpt = markdownToExcerpt(legal.content, DEFAULT_EXCERPT_LEN);
        description =
          excerpt ||
          (doc === "privacy"
            ? t("seo.privacyDesc", { siteName })
            : t("seo.termsDesc", { siteName }));
        canonical = origin ? `${origin}/${doc}` : null;
        ogUrl = canonical;
        robots = "index, follow";
        if (canonical) {
          const dateModified = toIsoDate(legal.updated_at);
          jsonLdList.push({
            "@context": "https://schema.org",
            "@type": "WebPage",
            name: pageTitle,
            url: canonical,
            ...(dateModified ? { dateModified } : {}),
            isPartOf: {
              "@type": "WebSite",
              name: siteName,
              url: `${origin}/`,
            },
          });
          if (rootUrl) {
            jsonLdList.push(
              buildBreadcrumbList([
                { name: siteName, item: rootUrl },
                { name: pageTitle, item: canonical },
              ]),
            );
          }
        }
      } else {
        description = t("legal.notPublished");
        robots = "noindex, nofollow";
      }
      break;
    }

    case "join-team-register": {
      const teamId = params.teamId ?? "";
      const queryKey = ["join-page", teamId];
      const info = queryClient.getQueryData<JoinPageInfo>(queryKey);
      const errStatus = info
        ? null
        : errorStatusFromQuery(queryClient, queryKey, loaderResult);
      robots = "noindex, nofollow";
      if (info?.team) {
        pageTitle = info.team.name;
        description = info.team.description?.trim()
          ? truncateText(info.team.description, DEFAULT_EXCERPT_LEN)
          : t("join.intro", { siteName });
        ogImage = absolutizeUrl(info.team.avatar_url, origin) ?? siteImageUrl;
        ogImageAlt = info.team.name;
      } else if (errStatus != null) {
        status = httpStatusForError(errStatus);
        pageTitle = t("join.unavailableTitle");
        description = t("join.unavailableDesc");
      }
      break;
    }

    case "team-invite": {
      const token = params.token ?? "";
      const queryKey = ["team-invite", token];
      const info = queryClient.getQueryData<TeamInviteInfo>(queryKey);
      const errStatus = info
        ? null
        : errorStatusFromQuery(queryClient, queryKey, loaderResult);
      robots = "noindex, nofollow";
      if (info?.team) {
        pageTitle = info.team.name;
        description = info.team.description?.trim()
          ? truncateText(info.team.description, DEFAULT_EXCERPT_LEN)
          : t("teams.invitedToJoinAs");
        ogImage = absolutizeUrl(info.team.avatar_url, origin) ?? siteImageUrl;
        ogImageAlt = info.team.name;
      } else if (errStatus != null) {
        status = httpStatusForError(errStatus);
        pageTitle = t("teams.invalidInvite");
        description = t("teams.invalidInviteDesc");
      }
      break;
    }

    case "init": {
      pageTitle = t("init.firstRunSetup");
      description = t("init.createAdminDesc");
      robots = "noindex, nofollow";
      break;
    }

    case "unauthorized": {
      pageTitle = t("unauthorized.title");
      description = t("unauthorized.description");
      robots = "noindex, nofollow";
      break;
    }

    case "logged-out": {
      pageTitle = t("oauth.loggedOut.title");
      description = t("oauth.loggedOut.body");
      robots = "noindex, nofollow";
      break;
    }

    case "logout": {
      pageTitle = t("logout.signOut");
      robots = "noindex, nofollow";
      break;
    }

    default: {
      // Protected dashboard/admin routes and transient auth/protocol flows.
      robots = "noindex, nofollow";
      break;
    }
  }

  if (noIndexSite) {
    robots = "noindex, nofollow";
    canonical = null;
  }

  const fullTitle = pageTitle ? `${pageTitle} · ${siteName}` : siteName;
  const ogLoc = ogLocaleFor(locale);
  const lines: string[] = [
    `<title>${escapeHtml(fullTitle)}</title>`,
    `<meta name="description" content="${escapeAttr(description)}" />`,
    `<meta name="application-name" content="${escapeAttr(siteName)}" />`,
    `<meta name="robots" content="${robots}" />`,
  ];

  if (canonical) {
    lines.push(`<link rel="canonical" href="${escapeAttr(canonical)}" />`);
  }

  lines.push(
    `<meta property="og:site_name" content="${escapeAttr(siteName)}" />`,
    `<meta property="og:type" content="${ogType}" />`,
    `<meta property="og:title" content="${escapeAttr(fullTitle)}" />`,
    `<meta property="og:description" content="${escapeAttr(description)}" />`,
    `<meta property="og:locale" content="${ogLoc.current}" />`,
    `<meta property="og:locale:alternate" content="${ogLoc.alternate}" />`,
  );
  if (ogUrl) {
    lines.push(`<meta property="og:url" content="${escapeAttr(ogUrl)}" />`);
  }
  if (profileUsername) {
    lines.push(
      `<meta property="profile:username" content="${escapeAttr(profileUsername)}" />`,
    );
  }
  if (ogImage) {
    lines.push(`<meta property="og:image" content="${escapeAttr(ogImage)}" />`);
    lines.push(
      `<meta property="og:image:alt" content="${escapeAttr(ogImageAlt)}" />`,
    );
  }

  lines.push(
    `<meta name="twitter:card" content="summary" />`,
    `<meta name="twitter:title" content="${escapeAttr(fullTitle)}" />`,
    `<meta name="twitter:description" content="${escapeAttr(description)}" />`,
  );
  if (ogImage) {
    lines.push(
      `<meta name="twitter:image" content="${escapeAttr(ogImage)}" />`,
    );
    lines.push(
      `<meta name="twitter:image:alt" content="${escapeAttr(ogImageAlt)}" />`,
    );
  }

  if (customIconUrl) {
    lines.push(`<link rel="icon" href="${escapeAttr(customIconUrl)}" />`);
  } else {
    lines.push(
      `<link rel="icon" type="image/svg+xml" href="${DEFAULT_ICON_PATH}" />`,
    );
  }

  if (!noIndexSite) {
    for (const item of jsonLdList) {
      lines.push(
        `<script type="application/ld+json">${serializeJsonLd(item)}</script>`,
      );
    }
  }

  return { status, headHtml: lines.join("\n    ") };
}
