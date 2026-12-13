// The app's UiProvider: the SiiWay theme in the site's accent colour and the
// scheme the person chose, plus the site's custom CSS, icon and tab title.

import {
  ToastProvider,
  UiProvider,
  type Scheme,
  type UiRouter,
} from "@siiway/ui-react";
import { useEffect, useRef, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Link, useMatch, useNavigate } from "react-router-dom";
import { useApi } from "../lib/api-context";
import {
  setDocumentPageTitle,
  setDocumentSiteName,
} from "../lib/documentTitle";
import { THEME_OPTIONS } from "../lib/theme";

// Library links, navigation and the sidebar's current page go through React
// Router. This provider sits outside <RouterProvider>; the components that
// use them render inside it.
const ROUTER: UiRouter = {
  Link,
  useNavigate,
  useMatch: (to, end) => useMatch({ path: to, end }) !== null,
};

interface ThemeProviderProps {
  children: ReactNode;
  /** The scheme the server rendered in (schemeFromRequest); null for none. */
  initialColorScheme?: Scheme | null;
}

export function ThemeProvider({
  children,
  initialColorScheme,
}: ThemeProviderProps) {
  const api = useApi();
  const { i18n } = useTranslation();
  const { data: siteConfig } = useQuery({
    queryKey: ["site"],
    queryFn: api.site,
    staleTime: 60_000,
  });
  const styleRef = useRef<HTMLStyleElement | null>(null);

  // Inject custom CSS, set document title and icon.
  useEffect(() => {
    if (!siteConfig) return;

    setDocumentSiteName(siteConfig.site_name);

    if (siteConfig.site_icon_url) {
      let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
      if (!link) {
        link = document.createElement("link");
        link.rel = "icon";
        document.head.appendChild(link);
      }
      link.href = siteConfig.site_icon_url;
    }

    if (siteConfig.custom_css) {
      if (!styleRef.current) {
        styleRef.current = document.createElement("style");
        document.head.appendChild(styleRef.current);
      }
      styleRef.current.textContent = siteConfig.custom_css;
    } else if (styleRef.current) {
      styleRef.current.textContent = "";
    }
  }, [siteConfig]);

  return (
    // The provider keeps the person's light/dark choice, drawn in the scheme
    // the server rendered until hydration ends, then the choice, or the OS
    // setting for "system". It keeps the scheme cookie the server reads in
    // step, and draws <html> and the theme-color meta.
    <UiProvider
      page
      themeMode={{ ...THEME_OPTIONS, initialScheme: initialColorScheme }}
      accent={siteConfig?.accent_color}
      locale={i18n.language}
      router={ROUTER}
      onPageTitle={setDocumentPageTitle}
      style={{ minHeight: "100vh" }}
    >
      {/* One toaster for the whole app: pages send notices with useToast()
          instead of keeping a banner of their own. */}
      <ToastProvider>{children}</ToastProvider>
    </UiProvider>
  );
}
