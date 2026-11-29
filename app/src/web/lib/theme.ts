// Where Prism keeps the light/dark choice: the person's mode in localStorage,
// and the scheme it resolves to in a cookie, for the server to render the
// next request in. useThemeMode (client), schemeBootScript (vite.config.ts)
// and schemeFromRequest (worker/ssr.ts) all take these.

export const THEME_OPTIONS = {
  storageKey: "prism_theme_mode",
  cookie: "prism_color_scheme",
} as const;
