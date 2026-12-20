// The sign-in pages' frame (login, register, init, OAuth consent, step-up
// 2FA): the library's AuthShell with the site's name and icon, the public
// notices above the form, and the legal links at the foot.

import { AuthShell as UiAuthShell } from "@siiway/ui-react";
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useApi } from "../lib/api-context";
import { NoticeBoard } from "./NoticeBoard";
import { LegalFooter } from "./LegalFooter";

interface AuthShellProps {
  children: ReactNode;
  /** Column max width in px. Defaults to 400 (forms); consent screens use 440. */
  maxWidth?: number;
  /** Vertical gap between column children in px. Defaults to 20. */
  gap?: number;
  /** Hide the brand header (e.g. while branding is unknown). */
  hideBrand?: boolean;
}

export function AuthShell({
  children,
  maxWidth,
  gap,
  hideBrand,
}: AuthShellProps) {
  const api = useApi();
  const { data: site } = useQuery({
    queryKey: ["site"],
    queryFn: api.site,
    staleTime: 60_000,
  });

  const hasFooter = !!(
    site?.has_privacy_policy ||
    site?.has_terms_of_service ||
    site?.show_powered_by
  );

  return (
    <UiAuthShell
      brand={
        !hideBrand && site
          ? { name: site.site_name, iconUrl: site.site_icon_url ?? undefined }
          : undefined
      }
      // "Maintenance at 02:00" matters most to the person who can't sign in,
      // so the notices show here, not only behind the login.
      above={<NoticeBoard />}
      footer={
        hasFooter ? (
          <div data-nosnippet="">
            <LegalFooter as="div" />
          </div>
        ) : undefined
      }
      maxWidth={maxWidth}
      gap={gap}
    >
      {children}
    </UiAuthShell>
  );
}
