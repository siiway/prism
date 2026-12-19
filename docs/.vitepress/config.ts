import { defineConfig } from "vitepress";
import { withMermaid } from "vitepress-plugin-mermaid";

const AI_REVIEW_NOTICE =
  "> This document was written by AI and has been manually reviewed.";

function injectAiReviewNotice(markdown: string): string {
  if (markdown.includes(AI_REVIEW_NOTICE)) {
    return markdown;
  }

  const frontmatterMatch = markdown.match(/^---\n[\s\S]*?\n---(?:\n|$)/);
  if (!frontmatterMatch) {
    return `${AI_REVIEW_NOTICE}\n\n${markdown}`;
  }

  const frontmatterBlock = frontmatterMatch[0];
  const body = markdown.slice(frontmatterBlock.length);
  return `${frontmatterBlock}\n${AI_REVIEW_NOTICE}\n\n${body}`;
}

export default withMermaid(
  defineConfig({
    cleanUrls: true,
    ignoreDeadLinks: true,
    lastUpdated: true,

    vite: {
      plugins: [
        {
          name: "prism-docs-ai-review-notice",
          apply: "build",
          enforce: "pre",
          transform(code, id) {
            const cleanId = id.split("?")[0];
            if (!cleanId.endsWith(".md")) {
              return null;
            }

            const isDocsPage = cleanId.includes("/docs/");
            const isHomePage = /\/docs\/(zh\/)?index\.md$/.test(cleanId);
            if (!isDocsPage || isHomePage) {
              return null;
            }

            return injectAiReviewNotice(code);
          },
        },
      ],
    },

    sitemap: {
      hostname: "https://docs.siiway.org/prism/",
    },

    head: [
      ["meta", { name: "theme-color", content: "#0078d4" }],
      [
        "link",
        {
          rel: "icon",
          type: "image/svg+xml",
          href: "https://icons.siiway.org/prism/icon.svg",
        },
      ],
    ],

    locales: {
      root: {
        label: "English",
        lang: "en",

        title: "Prism",
        description:
          "Self-hosted OAuth 2.0, OpenID Connect and SAML 2.0 identity platform on Cloudflare Workers.",

        themeConfig: {
          nav: [
            {
              text: "Guide",
              link: "/getting-started",
              activeMatch:
                "^/(getting-started|configuration|admin|social-login)",
            },
            { text: "API", link: "/api", activeMatch: "^/api" },
            { text: "OAuth / OIDC", link: "/oauth", activeMatch: "^/oauth" },
            { text: "SAML", link: "/saml", activeMatch: "^/saml" },
            {
              text: "Links",
              items: [
                { text: "GitHub", link: "https://github.com/siiway/prism" },
                {
                  text: "Changelog",
                  link: "https://github.com/siiway/prism/releases",
                },
              ],
            },
          ],

          sidebar: [
            {
              text: "Guide",
              items: [
                { text: "Getting Started", link: "/getting-started" },
                { text: "Configuration", link: "/configuration" },
                { text: "Social Login Setup", link: "/social-login" },

                { text: "Admin Guide", link: "/admin" },
              ],
            },
            {
              text: "Reference",
              items: [
                { text: "API Reference", link: "/api" },
                { text: "OAuth / OIDC Guide", link: "/oauth" },
                { text: "SAML Guide", link: "/saml" },
                { text: "Teams", link: "/teams" },
                { text: "Notifications", link: "/notifications" },
                { text: "Audit Logs", link: "/audit-logs" },
                { text: "App Notifications", link: "/app-notifications" },
                { text: "Cross-App Permissions", link: "/app-permissions" },
                { text: "App Access Whitelist", link: "/app-access-whitelist" },
                {
                  text: "Personal Access Tokens",
                  link: "/personal-access-tokens",
                },
                { text: "Public Profiles", link: "/public-profile" },
              ],
            },
          ],

          editLink: {
            pattern: "https://github.com/siiway/prism/edit/main/docs/:path",
            text: "Edit this page on GitHub",
          },
        },
      },

      zh: {
        label: "中文",
        lang: "zh-CN",

        title: "Prism",
        description:
          "基于 Cloudflare Workers 的自托管 OAuth 2.0、OpenID Connect 与 SAML 2.0 身份平台。",

        themeConfig: {
          nav: [
            {
              text: "指南",
              link: "/zh/getting-started",
              activeMatch:
                "^/zh/(getting-started|configuration|admin|social-login)",
            },
            { text: "API", link: "/zh/api", activeMatch: "^/zh/api" },
            {
              text: "OAuth / OIDC",
              link: "/zh/oauth",
              activeMatch: "^/zh/oauth",
            },
            { text: "SAML", link: "/zh/saml", activeMatch: "^/zh/saml" },
            {
              text: "链接",
              items: [
                { text: "GitHub", link: "https://github.com/siiway/prism" },
                {
                  text: "更新日志",
                  link: "https://github.com/siiway/prism/releases",
                },
              ],
            },
          ],

          sidebar: [
            {
              text: "指南",
              items: [
                { text: "快速开始", link: "/zh/getting-started" },
                { text: "配置", link: "/zh/configuration" },
                { text: "社交登录配置", link: "/zh/social-login" },

                { text: "管理员指南", link: "/zh/admin" },
              ],
            },
            {
              text: "参考",
              items: [
                { text: "API 参考", link: "/zh/api" },
                { text: "OAuth / OIDC 指南", link: "/zh/oauth" },
                { text: "SAML 指南", link: "/zh/saml" },
                { text: "团队", link: "/zh/teams" },
                { text: "通知", link: "/zh/notifications" },
                { text: "审核日志", link: "/zh/audit-logs" },
                { text: "应用通知", link: "/zh/app-notifications" },
                { text: "跨应用权限", link: "/zh/app-permissions" },
                { text: "应用访问白名单", link: "/zh/app-access-whitelist" },
                { text: "个人访问令牌", link: "/zh/personal-access-tokens" },
                { text: "公开资料", link: "/zh/public-profile" },
              ],
            },
          ],

          editLink: {
            pattern: "https://github.com/siiway/prism/edit/main/docs/:path",
            text: "在 GitHub 上编辑此页",
          },

          footer: {
            message: "在 GPL-3.0 许可协议下发布.",
            copyright: "版权所有 © 2026 SiiWay & 项目贡献者",
          },

          lastUpdatedText: "最后更新",
          docFooter: {
            prev: "上一页",
            next: "下一页",
          },
          outline: {
            label: "目录",
          },
          returnToTopLabel: "返回顶部",
          sidebarMenuLabel: "菜单",
          darkModeSwitchLabel: "外观",
        },
      },
    },

    themeConfig: {
      logo: {
        light: "https://icons.siiway.org/prism/icon.svg",
        dark: "https://icons.siiway.org/prism/icon.svg",
        alt: "Prism",
      },
      siteTitle: "Prism",

      socialLinks: [
        { icon: "github", link: "https://github.com/siiway/prism" },
      ],

      footer: {
        message: "Released under the GPL-3.0 License.",
        copyright: "Copyright © 2026 SiiWay & project contributors",
      },

      search: {
        provider: "local",
      },
    },
  }),
);
