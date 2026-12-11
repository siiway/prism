// The signed-in app's frame, after the Cloudflare dashboard: the library's
// AppShell, with a flat sidebar (brand, search, nav, and the account menu at
// its bottom) beside the page. On phones the sidebar is a drawer opened from
// a slim top bar.

import {
  Avatar,
  Button,
  Popover,
  PopoverTrigger,
  Spinner,
  Text,
  makeStyles,
  mergeClasses,
  tokens,
} from "@fluentui/react-components";
import {
  AlertRegular,
  AppsRegular,
  ArrowLeftRegular,
  ChevronUpDownRegular,
  DesktopRegular,
  GlobeRegular,
  HomeRegular,
  KeyRegular,
  LinkRegular,
  LockClosedRegular,
  PeopleRegular,
  PersonAccountsRegular,
  PersonRegular,
  SearchRegular,
  SettingsRegular,
  ShieldPersonRegular,
  ShieldTaskRegular,
  SignOutRegular,
  type FluentIcon,
} from "@fluentui/react-icons";
import {
  AppShell,
  AppShellClose,
  BrandMark,
  MenuPanel,
  MenuPanelButton,
  MenuPanelDivider,
  MenuPanelHeader,
  MenuPanelRow,
  SearchButton,
  Segmented,
  SideNav,
  ThemeSwitch,
  TOP_BAR_HEIGHT,
  UiLink,
  TopBar,
  useSearchShortcut,
  type SideNavGroup,
  type SideNavItem,
} from "@siiway/ui-react";
import { useEffect, useState } from "react";
import { Outlet, useLocation, useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useApi } from "../lib/api-context";
import { useAuthStore } from "../store/auth";
import { useLanguageStore, type LanguageMode } from "../store/language";
import { NoticeBoard } from "./NoticeBoard";
import { LegalFooter } from "./LegalFooter";
import { SearchPalette } from "./SearchPalette";
import { useAdminNav } from "../pages/admin/adminNav";

// Where the sidebar becomes a drawer, for AppShell and TopBar alike.
const DRAWER_BELOW = 768;

const useStyles = makeStyles({
  logo: {
    height: `${TOP_BAR_HEIGHT}px`,
    flexShrink: 0,
    padding: "0 12px 0 18px",
    display: "flex",
    alignItems: "center",
    gap: "10px",
    borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
  },
  brandRow: {
    display: "flex",
    alignItems: "center",
    gap: "10px",
    flex: 1,
    minWidth: 0,
  },
  searchWrap: {
    padding: "10px 10px 0",
  },
  searchBtn: { width: "100%" },
  // Scrolls the nav; the Admin Panel link sits at its bottom.
  nav: {
    flex: 1,
    overflowY: "auto",
    display: "flex",
    flexDirection: "column",
  },
  // At least as tall as the column, so the group placed at the end sits at
  // its bottom, and taller when the nav scrolls.
  navFill: { flexGrow: 1 },
  // Admin mode: a muted way back out, fixed above the scrolling admin nav
  // so it stays reachable however far down the list you are. Which mode you
  // are in is shown by modeTag in the brand row, not by a heading here. A
  // plain link drawn as a muted SideNav item: one link is no navigation
  // landmark of its own.
  backWrap: {
    flexShrink: 0,
    display: "flex",
    flexDirection: "column",
    padding: "10px",
    borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
  },
  backLink: {
    display: "flex",
    alignItems: "center",
    gap: "10px",
    minHeight: "32px",
    padding: "6px 10px",
    boxSizing: "border-box",
    borderRadius: tokens.borderRadiusMedium,
    color: tokens.colorNeutralForeground3,
    textDecoration: "none",
    fontSize: "13px",
    lineHeight: "18px",
    ":hover": {
      backgroundColor: tokens.colorNeutralBackground3,
      color: tokens.colorNeutralForeground1,
      textDecoration: "none",
    },
    ":focus-visible": {
      outline: `2px solid ${tokens.colorStrokeFocus2}`,
      outlineOffset: "-2px",
    },
  },
  backIcon: {
    flexShrink: 0,
    fontSize: "16px",
    color: tokens.colorNeutralForeground3,
  },
  modeTag: {
    flexShrink: 0,
    padding: "0 6px",
    lineHeight: "18px",
    fontSize: "11px",
    fontWeight: tokens.fontWeightMedium,
    color: tokens.colorNeutralForeground3,
    border: `1px solid ${tokens.colorNeutralStroke1}`,
    borderRadius: tokens.borderRadiusMedium,
  },
  // Account menu pinned to the sidebar's bottom edge.
  userArea: {
    flexShrink: 0,
    padding: "10px",
    borderTop: `1px solid ${tokens.colorNeutralStroke2}`,
  },
  userButton: {
    width: "100%",
    minWidth: 0,
    justifyContent: "flex-start",
    gap: "10px",
    padding: "6px 8px",
    fontWeight: tokens.fontWeightRegular,
  },
  userText: {
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    flex: 1,
    minWidth: 0,
    textAlign: "left",
  },
  userName: {
    maxWidth: "100%",
  },
  userChevron: {
    flexShrink: 0,
    fontSize: "16px",
    color: tokens.colorNeutralForeground3,
  },
  muted: {
    color: tokens.colorNeutralForeground3,
  },
  content: {
    flex: 1,
    display: "flex",
    flexDirection: "column",
    width: "100%",
    maxWidth: "1200px",
    margin: "0 auto",
    padding: "32px 40px 48px",
    boxSizing: "border-box",
    "@media (max-width: 1024px)": {
      padding: "24px",
    },
    "@media (max-width: 768px)": {
      padding: "16px 12px 32px",
    },
  },
  // Full-viewport scrim shown while sign-out is in flight. The Fluent Menu
  // closes immediately, so this gives durable feedback and blocks interaction
  // until the cookie revocation and cache reset finish.
  switchOverlay: {
    position: "fixed",
    inset: 0,
    zIndex: 1000,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    background: "rgba(0,0,0,0.35)",
  },
  switchCard: {
    background: tokens.colorNeutralBackground1,
    padding: "20px 28px",
    borderRadius: tokens.borderRadiusLarge,
    boxShadow: tokens.shadow16,
  },
});

/** A sidebar link, current on its own page and (unless `end`) the pages
 *  under it: SideNav asks the router. */
function navItem(
  to: string,
  Icon: FluentIcon,
  label: string,
  end = false,
): SideNavItem {
  return { to, label, icon: <Icon />, end };
}

/**
 * Sidebar contents while inside /admin: like a Cloudflare zone, the section
 * takes over the sidebar with its own grouped nav and a way back out.
 * Its own component so the admin-only queries in useAdminNav never run for
 * everyone else.
 */
function AdminSidebarNav() {
  const { t } = useTranslation();
  const groups = useAdminNav().map((group): SideNavGroup => ({
    label: group.label,
    items: group.items.map((item) =>
      navItem(item.to, item.icon, item.label, item.to === "/admin"),
    ),
  }));
  return <SideNav label={t("nav.admin")} groups={groups} />;
}

export function Layout() {
  const api = useApi();
  const styles = useStyles();
  const navigate = useNavigate();
  const location = useLocation();
  const qc = useQueryClient();
  const { user, clearAuth } = useAuthStore();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const { t } = useTranslation();

  // Close sidebar on navigation (mobile), including same-page hash jumps.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- syncing UI state to route changes; rerender cost is negligible vs. tracking with refs
    setSidebarOpen(false);
  }, [location.pathname, location.hash, location.key]);
  const { data: site } = useQuery({
    queryKey: ["site"],
    queryFn: api.site,
    staleTime: 60_000,
  });

  // Restricted accounts have most developer features denied server-side.
  // Resolves to "unrestricted" for everyone else, so the nav is unchanged
  // for the overwhelming majority.
  const { data: restriction } = useQuery({
    queryKey: ["my-restriction"],
    queryFn: api.myRestriction,
    staleTime: 60_000,
    retry: false,
  });
  const restrictedCaps = restriction?.restricted
    ? restriction.capabilities
    : null;
  const showDeveloperNav =
    !restrictedCaps ||
    restrictedCaps["app:create"] ||
    restrictedCaps["domain:create"] ||
    restrictedCaps["pat:create"];

  const handleSignOut = async () => {
    if (busy) return;
    setBusy(t("account.signingOut"));
    // SAML apps signed in with this session are signed out on the way,
    // through the browser, when the server says so.
    let next = "/login";
    try {
      next = (await api.logout()).next;
    } catch {
      /* best effort: local state must still be cleared */
    }
    clearAuth();
    await qc.clear();
    setBusy(null);
    navigate(next, { replace: true });
  };

  const closeSidebar = () => setSidebarOpen(false);

  // Command palette: Ctrl/⌘ K anywhere, or the search field in the sidebar.
  const [searchOpen, setSearchOpen] = useState(false);
  useSearchShortcut(setSearchOpen);

  // Search results link to cards as /page#card-id. The router doesn't scroll
  // to hashes, and the target may render only after its data loads, so look
  // for it for a few seconds.
  useEffect(() => {
    const id = decodeURIComponent(location.hash.slice(1));
    if (!id) return;
    let tries = 0;
    const timer = window.setInterval(() => {
      const el = document.getElementById(id);
      if (el) {
        el.scrollIntoView({ block: "start", behavior: "smooth" });
        window.clearInterval(timer);
      } else if (++tries > 100) window.clearInterval(timer); // ~5 s
    }, 50);
    return () => window.clearInterval(timer);
  }, [location.pathname, location.hash, location.key]);

  const [accountOpen, setAccountOpen] = useState(false);
  const languageMode = useLanguageStore((s) => s.mode);
  const setLanguageMode = useLanguageStore((s) => s.setMode);

  const siteName = site?.site_name ?? "Prism";
  const inAdmin =
    user?.role === "admin" &&
    (location.pathname === "/admin" || location.pathname.startsWith("/admin/"));

  // Developer features are hidden for restricted accounts, whose server-side
  // capability set denies all of them. Hiding is presentation only — the
  // refusal lives in the API, this just avoids offering dead ends. Teams
  // stays visible because a restricted account still belongs to one.
  const showDeveloperHeading =
    showDeveloperNav || !!restrictedCaps?.["team:create"];
  const developerItems = [
    showDeveloperNav && navItem("/apps", AppsRegular, t("nav.myApps")),
    navItem("/teams", PeopleRegular, t("nav.teams")),
    showDeveloperNav && navItem("/domains", GlobeRegular, t("nav.domains")),
    showDeveloperNav && navItem("/tokens", KeyRegular, t("nav.tokens")),
  ].filter((i) => i !== false);
  const accountNav: SideNavGroup[] = [
    {
      items: [
        navItem("/", HomeRegular, t("nav.dashboard"), true),
        navItem("/profile", PersonRegular, t("nav.profile")),
        navItem("/security", ShieldPersonRegular, t("nav.security")),
        navItem("/notifications", AlertRegular, t("nav.notifications")),
        navItem("/audit-log", ShieldTaskRegular, t("nav.auditLog")),
        ...(!showDeveloperHeading ? developerItems : []),
      ],
    },
    ...(showDeveloperHeading
      ? [
          {
            label: t("nav.developer"),
            items: developerItems,
          },
        ]
      : []),
    {
      label: t("nav.connections"),
      items: [
        navItem("/connections", LinkRegular, t("nav.linkedAccounts")),
        navItem("/connected-apps", LockClosedRegular, t("nav.connectedApps")),
        navItem("/saml-profiles", PersonAccountsRegular, t("nav.samlProfiles")),
      ],
    },
    ...(user?.role === "admin"
      ? [
          {
            placement: "end" as const,
            items: [navItem("/admin", SettingsRegular, t("nav.adminPanel"))],
          },
        ]
      : []),
  ];

  const sidebar = (
    <>
      <div className={styles.logo}>
        <div className={styles.brandRow}>
          <BrandMark iconUrl={site?.site_icon_url} size={24} />
          <Text weight="semibold" size={300} truncate wrap={false}>
            {siteName}
          </Text>
          {inAdmin && <span className={styles.modeTag}>{t("nav.admin")}</span>}
        </div>
        <AppShellClose label={t("nav.closeMenu")} />
      </div>

      <div className={styles.searchWrap}>
        <SearchButton
          label={t("search.button")}
          className={styles.searchBtn}
          onClick={() => {
            closeSidebar();
            setSearchOpen(true);
          }}
        />
      </div>

      {inAdmin && (
        <div className={styles.backWrap}>
          <UiLink to="/" className={styles.backLink}>
            <ArrowLeftRegular className={styles.backIcon} />
            {t("admin.backToAccount")}
          </UiLink>
        </div>
      )}

      <div className={styles.nav}>
        {inAdmin ? (
          <AdminSidebarNav />
        ) : (
          <SideNav
            label={t("nav.primary")}
            groups={accountNav}
            className={styles.navFill}
          />
        )}
      </div>

      {/* Account menu: who you are, appearance (language + theme), and
          sign-out. Profile and Security already live in the nav above.
          Fluent's Popover calls preventDefault() (not stopPropagation()) on
          Escape, so stop a handled Escape here before it bubbles to AppShell
          and closes the mobile drawer too. */}
      <div
        className={styles.userArea}
        onKeyDown={(e) => {
          if (e.key === "Escape" && e.defaultPrevented) e.stopPropagation();
        }}
      >
        <Popover
          open={accountOpen}
          onOpenChange={(_, data) => setAccountOpen(data.open)}
          positioning={{
            position: "above",
            align: "start",
            matchTargetSize: "width",
            offset: 6,
          }}
          trapFocus
        >
          <PopoverTrigger disableButtonEnhancement>
            <Button appearance="subtle" className={styles.userButton}>
              <Avatar
                name={user?.display_name}
                image={user?.avatar_url ? { src: user.avatar_url } : undefined}
                size={28}
              />
              <span className={styles.userText}>
                <Text
                  size={200}
                  weight="semibold"
                  truncate
                  wrap={false}
                  className={styles.userName}
                >
                  {user?.display_name}
                </Text>
                <Text
                  size={100}
                  truncate
                  wrap={false}
                  className={mergeClasses(styles.userName, styles.muted)}
                >
                  @{user?.username}
                </Text>
              </span>
              <ChevronUpDownRegular className={styles.userChevron} />
            </Button>
          </PopoverTrigger>
          <MenuPanel>
            <MenuPanelHeader
              title={user?.display_name}
              subtitle={user?.email}
            />
            <MenuPanelDivider />
            <MenuPanelRow label={t("theme.label")}>
              <ThemeSwitch label={t("theme.label")} />
            </MenuPanelRow>
            <MenuPanelRow label={t("language.label")}>
              <Segmented<LanguageMode>
                label={t("language.label")}
                value={languageMode}
                onChange={setLanguageMode}
                options={[
                  {
                    value: "system",
                    label: t("language.system"),
                    content: <DesktopRegular />,
                  },
                  { value: "en", label: "English", content: "EN" },
                  { value: "zh", label: "中文", content: "中文" },
                ]}
              />
            </MenuPanelRow>
            <MenuPanelDivider />
            <MenuPanelButton
              icon={<SignOutRegular />}
              onClick={() => {
                setAccountOpen(false);
                void handleSignOut();
              }}
              disabled={busy !== null}
            >
              {t("nav.signOut")}
            </MenuPanelButton>
          </MenuPanel>
        </Popover>
      </div>
    </>
  );

  return (
    <>
      <AppShell
        sidebar={sidebar}
        open={sidebarOpen}
        onOpenChange={setSidebarOpen}
        drawerBelow={DRAWER_BELOW}
        headerOnlyWithDrawer
        header={
          <TopBar
            brand={{
              label: siteName,
              to: "/",
              logo: site?.site_icon_url ?? undefined,
            }}
            onMenu={() => setSidebarOpen(true)}
            menuPosition="start"
            menuBelow={DRAWER_BELOW}
            menuLabel={t("nav.openMenu")}
          >
            <Button
              appearance="subtle"
              icon={<SearchRegular />}
              onClick={() => setSearchOpen(true)}
              aria-label={t("search.button")}
            />
          </TopBar>
        }
      >
        <div className={styles.content}>
          {/* Above the page, not inside it — a notice about the instance is
              not part of whatever the user came here to do. */}
          <NoticeBoard />
          <Outlet />
        </div>
        <LegalFooter />
      </AppShell>

      {searchOpen && <SearchPalette onClose={() => setSearchOpen(false)} />}

      {/* Blocking feedback while sign-out is in flight. */}
      {busy && (
        <div className={styles.switchOverlay} role="status" aria-live="polite">
          <div className={styles.switchCard}>
            <Spinner size="large" label={busy} />
          </div>
        </div>
      )}
    </>
  );
}
