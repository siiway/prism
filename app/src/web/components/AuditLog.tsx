// Reusable audit-log panel (Transparent Control).
//
// One component powers every scope; the `base` prop selects the API scope
// ("me", `team/<id>`, `user/<id>` or "platform"). A toolbar filters by search
// text, time range, action (including wildcards), actor, resource, auth method,
// and admin-override flag; each row opens a structured inspector with diff and
// captcha summaries plus raw JSON. "Webhooks" swaps to the webhook manager.

import {
  Badge,
  Button,
  Combobox,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Dropdown,
  Input,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  MessageBar,
  Option,
  OptionGroup,
  Skeleton,
  SkeletonItem,
  Spinner,
  Text,
  Tooltip,
  makeStyles,
  mergeClasses,
  tokens,
} from "@fluentui/react-components";
import {
  ArrowDownRegular,
  ArrowDownloadRegular,
  ArrowUpRegular,
  CheckmarkRegular,
  ChevronRightRegular,
  CopyRegular,
  DismissRegular,
  PlugConnectedRegular,
  SearchRegular,
} from "@fluentui/react-icons";
import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { type AuditEvent, type AuditQuery } from "../lib/api";
import { apiErrorText } from "../lib/apiError";
import { useApi } from "../lib/api-context";
import { maskIp, parseClient } from "../lib/auditFormat";
import { formatIpGeo } from "../lib/geo";
import { AuditWebhooks } from "./AuditWebhooks";
import { Pagination } from "@siiway/ui-react";

const NARROW = "@media (max-width: 768px)";
const PAGE_SIZES = [25, 50, 100] as const;
const PAGE_SIZE_STORAGE_KEY = "prism_audit_page_size";
const ALL_ACTIONS_VALUE = "__all__";

const pageSizeListeners = new Set<() => void>();

function subscribePageSize(cb: () => void): () => void {
  pageSizeListeners.add(cb);
  return () => {
    pageSizeListeners.delete(cb);
  };
}

function getClientPageSize(): number {
  try {
    const stored = Number(localStorage.getItem(PAGE_SIZE_STORAGE_KEY));
    return (PAGE_SIZES as readonly number[]).includes(stored) ? stored : 50;
  } catch {
    return 50;
  }
}

function getServerPageSize(): number {
  return 50;
}

function persistPageSize(next: number): void {
  try {
    localStorage.setItem(PAGE_SIZE_STORAGE_KEY, String(next));
  } catch {
    /* ignore unavailable storage */
  }
  for (const listener of pageSizeListeners) listener();
}

const KNOWN_AUTH_VIA = new Set([
  "session",
  "pat",
  "oauth_jwt",
  "oauth_opaque",
  "app_self",
  "registration_access_token",
] as const);

type KnownAuthVia =
  | "session"
  | "pat"
  | "oauth_jwt"
  | "oauth_opaque"
  | "app_self"
  | "registration_access_token";

function isKnownAuthVia(v: string): v is KnownAuthVia {
  return (KNOWN_AUTH_VIA as ReadonlySet<string>).has(v);
}

const useStyles = makeStyles({
  root: { display: "flex", flexDirection: "column", gap: "12px", flex: 1 },
  // Filters wrap among themselves; Export and Webhooks stay top-right.
  toolbar: {
    display: "flex",
    alignItems: "flex-start",
    gap: "8px 16px",
    flexWrap: "wrap",
  },
  filterGroup: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    flexWrap: "wrap",
    flex: "1 1 360px",
    minWidth: 0,
  },
  toolGroup: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    flexShrink: 0,
  },
  searchInput: { minWidth: "160px", width: "210px" },
  range: { minWidth: "0", width: "155px" },
  actionFilter: { minWidth: "0", width: "230px" },
  dateInput: { width: "210px" },
  chip: {
    fontWeight: tokens.fontWeightRegular,
    maxWidth: "260px",
  },
  chipText: {
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  card: {
    border: `1px solid ${tokens.colorNeutralStroke1}`,
    borderRadius: tokens.borderRadiusXLarge,
    background: tokens.colorNeutralBackground1,
    overflowX: "auto",
  },
  table: {
    width: "100%",
    borderCollapse: "collapse",
    fontSize: tokens.fontSizeBase300,
  },
  th: {
    textAlign: "left",
    padding: "10px 16px",
    borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
    color: tokens.colorNeutralForeground3,
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightRegular,
    whiteSpace: "nowrap",
  },
  sortButton: {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    padding: 0,
    border: "none",
    background: "transparent",
    color: "inherit",
    font: "inherit",
    cursor: "pointer",
    ":hover": { color: tokens.colorNeutralForeground1 },
    ":focus-visible": {
      outline: `2px solid ${tokens.colorStrokeFocus2}`,
      borderRadius: tokens.borderRadiusSmall,
    },
  },
  row: {
    cursor: "pointer",
    ":hover": { background: tokens.colorNeutralBackground1Hover },
    ":focus-visible": {
      outline: `2px solid ${tokens.colorStrokeFocus2}`,
      outlineOffset: "-2px",
    },
    ":not(:last-child) > td": {
      borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
    },
  },
  td: {
    padding: "10px 16px",
    verticalAlign: "middle",
  },
  skeletonRow: {
    height: "43px",
    ":not(:last-child) > td": {
      borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
    },
  },
  time: {
    whiteSpace: "nowrap",
    color: tokens.colorNeutralForeground3,
    fontVariantNumeric: "tabular-nums",
  },
  actionCell: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    flexWrap: "wrap",
  },
  action: {
    display: "inline-block",
    padding: "1px 6px",
    borderRadius: tokens.borderRadiusSmall,
    background: tokens.colorNeutralBackground3,
    color: tokens.colorNeutralForeground1,
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: tokens.fontSizeBase200,
    whiteSpace: "nowrap",
  },
  actionDanger: {
    background: tokens.colorStatusDangerBackground1,
    color: tokens.colorStatusDangerForeground1,
  },
  actionWarning: {
    background: tokens.colorStatusWarningBackground1,
    color: tokens.colorStatusWarningForeground1,
  },
  truncate: {
    display: "block",
    maxWidth: "240px",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  muted: { color: tokens.colorNeutralForeground3 },
  hideNarrow: { [NARROW]: { display: "none" } },
  chevronCell: {
    width: "32px",
    padding: "10px 12px 10px 0",
    color: tokens.colorNeutralForeground3,
    fontSize: "12px",
  },
  message: {
    padding: "28px 16px",
    textAlign: "center",
    color: tokens.colorNeutralForeground3,
  },
  footer: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "12px",
    flexWrap: "wrap",
  },
  footerLeft: {
    display: "flex",
    alignItems: "center",
    gap: "10px",
  },
  pageSize: { minWidth: "0", width: "86px" },
  inspectGrid: {
    display: "grid",
    gridTemplateColumns: "max-content minmax(0, 1fr)",
    columnGap: "16px",
    rowGap: "8px",
    alignItems: "start",
  },
  inspectValue: {
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: tokens.fontSizeBase200,
    overflowWrap: "anywhere",
  },
  inlineRow: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    flexWrap: "wrap",
  },
  sectionHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
  },
  diffTable: {
    width: "100%",
    borderCollapse: "collapse",
    fontSize: tokens.fontSizeBase200,
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusMedium,
    overflow: "hidden",
  },
  diffTh: {
    textAlign: "left",
    padding: "6px 10px",
    background: tokens.colorNeutralBackground3,
    color: tokens.colorNeutralForeground3,
    fontWeight: tokens.fontWeightSemibold,
    borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
  },
  diffTd: {
    padding: "6px 10px",
    borderTop: `1px solid ${tokens.colorNeutralStroke2}`,
    fontFamily: tokens.fontFamilyMonospace,
    verticalAlign: "top",
    overflowWrap: "anywhere",
  },
  captchaBox: {
    display: "flex",
    flexDirection: "column",
    gap: "6px",
    padding: "10px 12px",
    borderRadius: tokens.borderRadiusMedium,
    background: tokens.colorNeutralBackground3,
  },
  captchaTags: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    flexWrap: "wrap",
  },
  metadata: {
    margin: 0,
    padding: "12px",
    background: tokens.colorNeutralBackground3,
    borderRadius: tokens.borderRadiusMedium,
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: tokens.fontSizeBase200,
    overflowX: "auto",
    whiteSpace: "pre-wrap",
    wordBreak: "break-all",
    maxHeight: "280px",
    overflowY: "auto",
  },
  sameRow: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: "6px",
  },
});

// datetime-local string <-> unix seconds
function toUnix(local: string): number | undefined {
  if (!local) return undefined;
  const ms = new Date(local).getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
}

type Range = "all" | "24h" | "7d" | "30d" | "custom";
const RANGE_SECONDS: Partial<Record<Range, number>> = {
  "24h": 86_400,
  "7d": 7 * 86_400,
  "30d": 30 * 86_400,
};
const RANGES: Range[] = ["all", "24h", "7d", "30d", "custom"];

interface Filters {
  from: string;
  to: string;
  /** Preset ranges resolve against "now" when the query runs. Absent
   *  means all time, so the default filters stay `{ from: "", to: "" }`
   *  and share their cache entry with the admin overview. */
  range?: Exclude<Range, "all">;
  q?: string;
  action?: string;
  actorId?: string;
  actor?: string;
  actorLabel?: string;
  resourceType?: string;
  resourceId?: string;
  resource?: string;
  resourceLabel?: string;
  authVia?: string;
  siteAdmin?: boolean;
  sort?: "asc";
  limit?: number;
}

function queryBounds(f: Filters): { from?: number; to?: number } {
  const preset = f.range ? RANGE_SECONDS[f.range] : undefined;
  if (preset) return { from: Math.floor(Date.now() / 1000) - preset };
  if (f.range === "custom") return { from: toUnix(f.from), to: toUnix(f.to) };
  return {};
}

function buildAuditQuery(f: Filters, page?: number): AuditQuery {
  return {
    ...queryBounds(f),
    q: f.q,
    action: f.action,
    actor_id: f.actorId,
    actor: f.actor,
    resource_type: f.resourceType,
    resource_id: f.resourceId,
    resource: f.resource,
    auth_via: f.authVia,
    site_admin: f.siteAdmin || undefined,
    sort: f.sort,
    limit: f.limit && f.limit !== 50 ? f.limit : undefined,
    ...(page !== undefined ? { page } : {}),
  };
}

function shortDateTime(ts: number): string {
  return new Date(ts * 1000).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function resourceText(ev: AuditEvent): string | null {
  if (ev.resource_name) return ev.resource_name;
  if (!ev.resource_type && !ev.resource_id) return null;
  return `${ev.resource_type ?? ""}${ev.resource_id ? ` ${ev.resource_id.slice(0, 8)}` : ""}`.trim();
}

type ActionTone = "neutral" | "warning" | "danger";

function actionTone(action: string): ActionTone {
  if (
    action === "admin.reset.confirm" ||
    /(?:^|\.)(failed|deny|error|replay_detected|delete_failed|change_failed|verify_failed|reverify_failed|add_failed|remove_failed|backup_codes_failed|refresh_failed)$/.test(
      action,
    )
  ) {
    return "danger";
  }
  if (
    /(?:^|\.)(delete|deleted|remove|removed|revoke|revoked|terminate|dissolve|reset|unverify|unpublish|2fa_reset|password_set|transfer)/.test(
      action,
    )
  ) {
    return "warning";
  }
  return "neutral";
}

function parseMetadataObj(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function actionGroupWildcard(action: string): string | null {
  const parts = action.split(".");
  if (parts.length < 2) return null;
  return parts.length >= 3 ? `${parts[0]}.${parts[1]}.*` : `${parts[0]}.*`;
}

function formatDiffValue(v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export function AuditLog({ base }: { base: string }) {
  return <AuditLogInner key={base} base={base} />;
}

function AuditLogInner({ base }: { base: string }) {
  const api = useApi();
  const styles = useStyles();
  const { t } = useTranslation();
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState<Filters>({ from: "", to: "" });
  const savedPageSize = useSyncExternalStore(
    subscribePageSize,
    getClientPageSize,
    getServerPageSize,
  );
  const [searchInput, setSearchInput] = useState("");
  const [actionInput, setActionInput] = useState("");
  const optionSelectedRef = useRef(false);
  const [inspect, setInspect] = useState<AuditEvent | null>(null);
  const [showWebhooks, setShowWebhooks] = useState(false);

  const effectiveFilters = useMemo<Filters>(
    () =>
      savedPageSize === 50 ? filters : { ...filters, limit: savedPageSize },
    [filters, savedPageSize],
  );

  // Debounce free-text search so rapid typing doesn't spam D1 queries.
  useEffect(() => {
    const next = searchInput.trim() || undefined;
    if (next === filters.q) return;
    const handle = window.setTimeout(() => {
      setFilters((f) => ({ ...f, q: next }));
      setPage(1);
    }, 250);
    return () => window.clearTimeout(handle);
  }, [searchInput, filters.q]);

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["audit-events", base, page, effectiveFilters],
    queryFn: () =>
      api.auditEvents(base, buildAuditQuery(effectiveFilters, page)),
  });

  const events = data?.events ?? [];
  const pageSize = data?.page_size ?? savedPageSize;
  const range: Range = filters.range ?? "all";
  const hasFilters =
    range !== "all" ||
    !!filters.q ||
    !!filters.action ||
    !!filters.actorId ||
    !!filters.actor ||
    !!filters.resourceType ||
    !!filters.resourceId ||
    !!filters.resource ||
    !!filters.authVia ||
    !!filters.siteAdmin;

  const setFilter = (patch: Partial<Filters>) => {
    setFilters((f) => ({ ...f, ...patch }));
    setPage(1);
  };
  const clearFilters = () => {
    setSearchInput("");
    setActionInput("");
    setFilters((f) => ({
      from: "",
      to: "",
      ...(f.sort ? { sort: f.sort } : {}),
    }));
    setPage(1);
  };
  const setRange = (next: Range) =>
    setFilter({
      range: next === "all" ? undefined : next,
      ...(next === "custom" ? {} : { from: "", to: "" }),
    });

  const setPageSize = (next: number) => {
    persistPageSize(next);
    setPage(1);
  };

  const toggleSort = () =>
    setFilter({ sort: filters.sort === "asc" ? undefined : "asc" });

  // Build searchable action suggestions: prefix groups (`oauth.*`) + concrete actions.
  const { actionGroups, filteredGroups, filteredActions } = useMemo(() => {
    const actions = data?.actions ?? [];
    const prefixes = new Set<string>();
    for (const a of actions) {
      const dot = a.indexOf(".");
      if (dot > 0) prefixes.add(`${a.slice(0, dot)}.*`);
    }
    const groups = [...prefixes].sort();
    const rawNeedle = actionInput.trim();
    const needle =
      rawNeedle === (filters.action ?? "") ? "" : rawNeedle.toLowerCase();
    const match = (s: string) => !needle || s.toLowerCase().includes(needle);
    return {
      actionGroups: groups,
      filteredGroups: groups.filter(match),
      filteredActions: actions.filter(match),
    };
  }, [data?.actions, actionInput, filters.action]);

  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const runExport = async (format: "csv" | "json") => {
    setExporting(true);
    setExportError(null);
    try {
      await api.auditExport(base, format, buildAuditQuery(filters));
    } catch (err) {
      setExportError(apiErrorText(err, t("audit.exportFailed")));
    } finally {
      setExporting(false);
    }
  };

  if (showWebhooks) {
    return <AuditWebhooks base={base} onBack={() => setShowWebhooks(false)} />;
  }

  const rangeLabel = (r: Range) => t(`audit.range.${r}`);
  const authViaText = (via: string) =>
    isKnownAuthVia(via) ? t(`audit.authViaLabel.${via}`) : via;

  const chip = (label: string, onDismiss: () => void) => (
    <Button
      size="small"
      shape="circular"
      className={styles.chip}
      icon={<DismissRegular />}
      iconPosition="after"
      onClick={onDismiss}
      title={label}
    >
      <span className={styles.chipText}>{label}</span>
    </Button>
  );

  const filterSame = (
    ev: AuditEvent,
    by:
      "action" | "actionGroup" | "actor" | "resource" | "authVia" | "siteAdmin",
  ) => {
    if (by === "action") {
      setActionInput(ev.action);
      setFilter({ action: ev.action });
    }
    if (by === "actionGroup") {
      const group = actionGroupWildcard(ev.action);
      if (group) {
        setActionInput(group);
        setFilter({ action: group });
      }
    }
    if (by === "actor") {
      if (ev.actor_id) {
        setFilter({
          actorId: ev.actor_id,
          actor: undefined,
          actorLabel: ev.actor_name ?? ev.actor_id.slice(0, 8),
        });
      } else if (ev.actor_name) {
        setFilter({
          actorId: undefined,
          actor: ev.actor_name,
          actorLabel: ev.actor_name,
        });
      }
    }
    if (by === "resource") {
      if (ev.resource_id || ev.resource_type) {
        setFilter({
          resourceType: ev.resource_type ?? undefined,
          resourceId: ev.resource_id ?? undefined,
          resource: undefined,
          resourceLabel: resourceText(ev) ?? undefined,
        });
      } else if (ev.resource_name) {
        setFilter({
          resourceType: undefined,
          resourceId: undefined,
          resource: ev.resource_name,
          resourceLabel: ev.resource_name,
        });
      }
    }
    if (by === "authVia") {
      const meta = parseMetadataObj(ev.metadata);
      if (typeof meta?.auth_via === "string" && meta.auth_via) {
        setFilter({ authVia: meta.auth_via });
      }
    }
    if (by === "siteAdmin") {
      setFilter({ siteAdmin: true });
    }
    setInspect(null);
  };

  return (
    <div className={styles.root}>
      <div className={styles.toolbar}>
        <div className={styles.filterGroup}>
          <Input
            size="small"
            className={styles.searchInput}
            aria-label={t("audit.searchLabel")}
            placeholder={t("audit.searchPlaceholder")}
            contentBefore={<SearchRegular />}
            contentAfter={
              searchInput ? (
                <Button
                  size="small"
                  appearance="transparent"
                  icon={<DismissRegular />}
                  aria-label={t("audit.clearSearch")}
                  onClick={() => {
                    setSearchInput("");
                    setFilter({ q: undefined });
                  }}
                />
              ) : undefined
            }
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                setFilter({ q: searchInput.trim() || undefined });
              }
            }}
          />
          <Dropdown
            size="small"
            className={styles.range}
            aria-label={t("audit.rangeLabel")}
            value={rangeLabel(range)}
            selectedOptions={[range]}
            onOptionSelect={(_, d) =>
              setRange((d.optionValue ?? "all") as Range)
            }
          >
            {RANGES.map((r) => (
              <Option key={r} value={r}>
                {rangeLabel(r)}
              </Option>
            ))}
          </Dropdown>
          {range === "custom" && (
            <>
              <Input
                size="small"
                type="datetime-local"
                className={styles.dateInput}
                aria-label={t("audit.from")}
                value={filters.from}
                onChange={(e) => setFilter({ from: e.target.value })}
              />
              <Text size={200} className={styles.muted}>
                –
              </Text>
              <Input
                size="small"
                type="datetime-local"
                className={styles.dateInput}
                aria-label={t("audit.to")}
                value={filters.to}
                onChange={(e) => setFilter({ to: e.target.value })}
              />
            </>
          )}
          <Combobox
            size="small"
            freeform
            className={styles.actionFilter}
            aria-label={t("audit.action")}
            placeholder={t("audit.actionPlaceholder")}
            value={actionInput}
            selectedOptions={filters.action ? [filters.action] : []}
            onChange={(e) => {
              const v = e.target.value;
              setActionInput(v);
              if (!v.trim()) setFilter({ action: undefined });
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                if (optionSelectedRef.current) {
                  optionSelectedRef.current = false;
                  return;
                }
                const v = e.currentTarget.value.trim();
                setActionInput(v);
                setFilter({ action: v || undefined });
              } else {
                optionSelectedRef.current = false;
              }
            }}
            onBlur={() => {
              const v = actionInput.trim();
              if ((v || undefined) !== filters.action) {
                setActionInput(v);
                setFilter({ action: v || undefined });
              }
            }}
            onOptionSelect={(_, d) => {
              if (d.optionValue === undefined) return;
              optionSelectedRef.current = true;
              queueMicrotask(() => {
                optionSelectedRef.current = false;
              });
              const val =
                d.optionValue === ALL_ACTIONS_VALUE ? "" : d.optionValue;
              setActionInput(val);
              setFilter({ action: val || undefined });
            }}
          >
            <Option value={ALL_ACTIONS_VALUE}>{t("audit.allActions")}</Option>
            {actionGroups.length > 0 && filteredGroups.length > 0 && (
              <OptionGroup label={t("audit.actionGroup")}>
                {filteredGroups.map((g) => (
                  <Option key={g} value={g}>
                    {g}
                  </Option>
                ))}
              </OptionGroup>
            )}
            {filteredActions.length > 0 && (
              <OptionGroup label={t("audit.action")}>
                {filteredActions.map((a) => (
                  <Option key={a} value={a}>
                    {a}
                  </Option>
                ))}
              </OptionGroup>
            )}
          </Combobox>
          {base !== "platform" && (
            <Button
              size="small"
              appearance={filters.siteAdmin ? "primary" : "subtle"}
              aria-pressed={!!filters.siteAdmin}
              onClick={() =>
                setFilter({ siteAdmin: filters.siteAdmin ? undefined : true })
              }
            >
              {t("audit.siteAdminOnly")}
            </Button>
          )}
          {(filters.actorId || filters.actor) &&
            chip(
              `${t("audit.actor")}: ${filters.actorLabel ?? filters.actor ?? filters.actorId?.slice(0, 8)}`,
              () =>
                setFilter({
                  actorId: undefined,
                  actor: undefined,
                  actorLabel: undefined,
                }),
            )}
          {(filters.resourceId || filters.resourceType || filters.resource) &&
            chip(
              `${t("audit.resource")}: ${filters.resourceLabel ?? filters.resource ?? filters.resourceType ?? ""}`,
              () =>
                setFilter({
                  resourceType: undefined,
                  resourceId: undefined,
                  resource: undefined,
                  resourceLabel: undefined,
                }),
            )}
          {filters.authVia &&
            chip(`${t("audit.authVia")}: ${authViaText(filters.authVia)}`, () =>
              setFilter({ authVia: undefined }),
            )}
          {hasFilters && (
            <Button size="small" appearance="subtle" onClick={clearFilters}>
              {t("audit.clearFilters")}
            </Button>
          )}
        </div>
        <div className={styles.toolGroup}>
          {/* Exports what the filters currently select, not the whole log —
            otherwise the file and the table on screen disagree. */}
          <Menu>
            <MenuTrigger disableButtonEnhancement>
              <Button
                size="small"
                icon={
                  exporting ? <Spinner size="tiny" /> : <ArrowDownloadRegular />
                }
                disabled={exporting}
              >
                {t("audit.export")}
              </Button>
            </MenuTrigger>
            <MenuPopover>
              <MenuList>
                <MenuItem onClick={() => runExport("csv")}>CSV</MenuItem>
                <MenuItem onClick={() => runExport("json")}>JSON</MenuItem>
              </MenuList>
            </MenuPopover>
          </Menu>
          <Button
            size="small"
            icon={<PlugConnectedRegular />}
            onClick={() => setShowWebhooks(true)}
          >
            {t("audit.webhooksTitle")}
          </Button>
        </div>
      </div>
      {exportError && <MessageBar intent="error">{exportError}</MessageBar>}
      {isError && (
        <MessageBar intent="error">
          {apiErrorText(error, t("audit.loadFailed"))}
        </MessageBar>
      )}

      <div className={styles.card}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th
                className={styles.th}
                aria-sort={filters.sort === "asc" ? "ascending" : "descending"}
              >
                <Tooltip
                  content={
                    filters.sort === "asc"
                      ? t("audit.sortOldest")
                      : t("audit.sortNewest")
                  }
                  relationship="description"
                >
                  <button
                    type="button"
                    className={styles.sortButton}
                    aria-label={t("audit.sortLabel")}
                    onClick={toggleSort}
                  >
                    <span>{t("audit.colTime")}</span>
                    {filters.sort === "asc" ? (
                      <ArrowUpRegular fontSize={12} />
                    ) : (
                      <ArrowDownRegular fontSize={12} />
                    )}
                  </button>
                </Tooltip>
              </th>
              <th className={styles.th}>{t("audit.colAction")}</th>
              <th className={mergeClasses(styles.th, styles.hideNarrow)}>
                {t("audit.colActor")}
              </th>
              <th className={styles.th}>{t("audit.colResource")}</th>
              <th className={mergeClasses(styles.th, styles.hideNarrow)}>
                {t("audit.colSource")}
              </th>
              <th className={styles.th} aria-hidden />
            </tr>
          </thead>
          <tbody>
            {isLoading ? (
              Array.from({ length: 8 }).map((_, i) => (
                <tr key={i} className={styles.skeletonRow} aria-hidden>
                  {[20, 26, 16, 30, 22].map((w, j) => (
                    <td
                      key={j}
                      className={mergeClasses(
                        styles.td,
                        (j === 2 || j === 4) && styles.hideNarrow,
                      )}
                    >
                      <Skeleton>
                        <SkeletonItem
                          size={12}
                          style={{ width: `${w + ((i * 7 + j * 3) % 5) * 6}%` }}
                        />
                      </Skeleton>
                    </td>
                  ))}
                  <td className={styles.chevronCell} />
                </tr>
              ))
            ) : events.length === 0 ? (
              <tr>
                <td colSpan={6} className={styles.message}>
                  {hasFilters ? t("audit.noEvents") : t("audit.noEventsYet")}
                </td>
              </tr>
            ) : (
              events.map((ev) => {
                const resource = resourceText(ev);
                const location = formatIpGeo(ev.ip_geo);
                const meta = parseMetadataObj(ev.metadata);
                const tone = actionTone(ev.action);
                const isSiteAdmin = meta?.site_admin === true;
                const authVia =
                  typeof meta?.auth_via === "string" &&
                  meta.auth_via !== "session"
                    ? meta.auth_via
                    : null;
                return (
                  <tr
                    key={ev.id}
                    className={styles.row}
                    tabIndex={0}
                    aria-label={`${ev.action}, ${shortDateTime(ev.created_at)}`}
                    onClick={() => setInspect(ev)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setInspect(ev);
                      }
                    }}
                  >
                    <td
                      className={mergeClasses(styles.td, styles.time)}
                      title={new Date(ev.created_at * 1000).toLocaleString()}
                    >
                      {shortDateTime(ev.created_at)}
                    </td>
                    <td className={styles.td}>
                      <div className={styles.actionCell}>
                        <span
                          className={mergeClasses(
                            styles.action,
                            tone === "danger" && styles.actionDanger,
                            tone === "warning" && styles.actionWarning,
                          )}
                        >
                          {ev.action}
                        </span>
                        {isSiteAdmin && base !== "platform" && (
                          <Badge appearance="tint" color="warning" size="small">
                            {t("audit.siteAdminBadge")}
                          </Badge>
                        )}
                        {authVia && (
                          <Badge appearance="outline" size="small">
                            {authViaText(authVia)}
                          </Badge>
                        )}
                      </div>
                    </td>
                    <td className={mergeClasses(styles.td, styles.hideNarrow)}>
                      <span
                        className={styles.truncate}
                        title={ev.actor_id ?? undefined}
                      >
                        {ev.actor_name ?? ev.actor_id?.slice(0, 8) ?? "—"}
                      </span>
                    </td>
                    <td className={styles.td}>
                      <span
                        className={styles.truncate}
                        title={
                          ev.resource_type || ev.resource_id
                            ? `${ev.resource_type ?? "?"} / ${ev.resource_id ?? "?"}`
                            : undefined
                        }
                      >
                        {resource ?? <span className={styles.muted}>—</span>}
                      </span>
                    </td>
                    <td
                      className={mergeClasses(
                        styles.td,
                        styles.muted,
                        styles.hideNarrow,
                      )}
                      title={
                        location
                          ? `${maskIp(ev.ip)} · ${location}`
                          : ev.ip
                            ? maskIp(ev.ip)
                            : undefined
                      }
                    >
                      <span className={styles.truncate}>
                        {[parseClient(ev.user_agent), maskIp(ev.ip)]
                          .filter((s) => s && s !== "—")
                          .join(" · ") || "—"}
                      </span>
                    </td>
                    <td className={styles.chevronCell}>
                      <ChevronRightRegular />
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {data && (
        <div className={styles.footer}>
          <div className={styles.footerLeft}>
            <Text size={200} className={styles.muted}>
              {t("audit.totalCount", { count: data.total })}
            </Text>
            <Dropdown
              size="small"
              className={styles.pageSize}
              aria-label={t("audit.pageSizeLabel")}
              value={String(pageSize)}
              selectedOptions={[String(pageSize)]}
              onOptionSelect={(_, d) => {
                const n = Number(d.optionValue);
                if (Number.isFinite(n)) setPageSize(n);
              }}
            >
              {PAGE_SIZES.map((n) => (
                <Option key={n} value={String(n)}>
                  {String(n)}
                </Option>
              ))}
            </Dropdown>
          </div>
          <Pagination
            page={page}
            total={data.total}
            pageSize={pageSize}
            onChange={setPage}
            disabled={isLoading}
          />
        </div>
      )}

      <Dialog
        open={!!inspect}
        onOpenChange={(_, d) => !d.open && setInspect(null)}
      >
        <DialogSurface style={{ maxWidth: 680, width: "92vw" }}>
          <DialogBody>
            <DialogTitle>{t("audit.inspectTitle")}</DialogTitle>
            <DialogContent>
              {inspect && (
                <InspectBody
                  event={inspect}
                  isPlatform={base === "platform"}
                  onFilter={(by) => filterSame(inspect, by)}
                />
              )}
            </DialogContent>
            <DialogActions>
              <Button onClick={() => setInspect(null)}>
                {t("common.close")}
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </div>
  );
}

function InspectBody({
  event,
  isPlatform,
  onFilter,
}: {
  event: AuditEvent;
  isPlatform: boolean;
  onFilter: (
    by:
      "action" | "actionGroup" | "actor" | "resource" | "authVia" | "siteAdmin",
  ) => void;
}) {
  const styles = useStyles();
  const { t } = useTranslation();
  const [copiedField, setCopiedField] = useState<"id" | "json" | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  const copyText = (field: "id" | "json", text: string) => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => {
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        setCopiedField(field);
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedField((cur) => (cur === field ? null : cur));
        }, 1500);
      })
      .catch(() => {});
  };

  const parsedMeta = parseMetadataObj(event.metadata);
  const authVia =
    typeof parsedMeta?.auth_via === "string" && parsedMeta.auth_via
      ? parsedMeta.auth_via
      : null;
  const authViaLabel = (via: string) =>
    isKnownAuthVia(via) ? t(`audit.authViaLabel.${via}`) : via;
  const isSiteAdmin = !isPlatform && parsedMeta?.site_admin === true;
  const groupPattern = actionGroupWildcard(event.action);

  const changes =
    parsedMeta?.changes &&
    typeof parsedMeta.changes === "object" &&
    !Array.isArray(parsedMeta.changes)
      ? Object.entries(parsedMeta.changes as Record<string, unknown>).filter(
          (entry): entry is [string, { from?: unknown; to?: unknown }] =>
            entry[1] !== null &&
            typeof entry[1] === "object" &&
            !Array.isArray(entry[1]) &&
            ("from" in entry[1] || "to" in entry[1]),
        )
      : [];

  const captcha =
    parsedMeta?.captcha &&
    typeof parsedMeta.captcha === "object" &&
    !Array.isArray(parsedMeta.captcha)
      ? (parsedMeta.captcha as Record<string, unknown>)
      : null;

  const rows: [string, string][] = [
    [t("audit.colTime"), new Date(event.created_at * 1000).toLocaleString()],
    [t("audit.colAction"), event.action],
    [
      t("audit.colActor"),
      event.actor_name
        ? `${event.actor_name} (${event.actor_id ?? "—"})`
        : (event.actor_id ?? "—"),
    ],
    [
      t("audit.colResource"),
      event.resource_id || event.resource_type
        ? `${event.resource_name ?? ""} (${event.resource_type ?? "?"} / ${
            event.resource_id ?? "?"
          })`
        : (event.resource_name ?? "—"),
    ],
    [t("audit.colIp"), maskIp(event.ip)],
    [t("audit.colLocation"), formatIpGeo(event.ip_geo) || "—"],
    [t("audit.colClient"), event.user_agent ?? "—"],
  ];

  let metadata = event.metadata;
  try {
    metadata = JSON.stringify(JSON.parse(event.metadata), null, 2);
  } catch {
    /* leave as-is */
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div className={styles.inspectGrid}>
        <Text size={200} className={styles.muted}>
          {t("audit.eventId")}
        </Text>
        <div className={styles.inlineRow}>
          <span className={styles.inspectValue}>{event.id}</span>
          <Button
            size="small"
            appearance="subtle"
            icon={copiedField === "id" ? <CheckmarkRegular /> : <CopyRegular />}
            onClick={() => copyText("id", event.id)}
          >
            {copiedField === "id" ? t("audit.copied") : t("audit.copyId")}
          </Button>
        </div>
        {(authVia || isSiteAdmin) && (
          <>
            <Text size={200} className={styles.muted}>
              {t("audit.authVia")}
            </Text>
            <div className={styles.inlineRow}>
              {authVia && (
                <Badge appearance="outline" size="small">
                  {authViaLabel(authVia)}
                </Badge>
              )}
              {isSiteAdmin && (
                <Badge appearance="tint" color="warning" size="small">
                  {t("audit.siteAdminBadge")}
                </Badge>
              )}
              {typeof parsedMeta?.pat_name === "string" && (
                <span className={styles.inspectValue}>
                  {parsedMeta.pat_name}
                </span>
              )}
              {typeof parsedMeta?.actor_client_id === "string" && (
                <span className={styles.inspectValue}>
                  {parsedMeta.actor_client_id}
                </span>
              )}
              {typeof parsedMeta?.oauth_client_id === "string" && (
                <span className={styles.inspectValue}>
                  {parsedMeta.oauth_client_id}
                </span>
              )}
            </div>
          </>
        )}
        {rows.map(([k, v]) => (
          <Fragment key={k}>
            <Text size={200} className={styles.muted}>
              {k}
            </Text>
            <span className={styles.inspectValue}>{v}</span>
          </Fragment>
        ))}
      </div>

      {captcha && (
        <div className={styles.captchaBox}>
          <div className={styles.captchaTags}>
            <Text size={200} weight="semibold">
              {t("audit.captchaTitle")}
            </Text>
            {typeof captcha.provider === "string" && (
              <Badge appearance="outline" size="small">
                {captcha.provider}
              </Badge>
            )}
            <Badge
              appearance="tint"
              size="small"
              color={
                captcha.enabled === false
                  ? "informative"
                  : captcha.passed === false
                    ? "danger"
                    : "success"
              }
            >
              {captcha.enabled === false
                ? t("audit.captchaDisabled")
                : captcha.passed === false
                  ? t("audit.captchaFailed")
                  : t("audit.captchaPassed")}
            </Badge>
            {typeof captcha.variant === "string" && (
              <Badge appearance="outline" size="small">
                {captcha.variant}
              </Badge>
            )}
            {typeof captcha.mode === "string" && (
              <Badge appearance="outline" size="small">
                {captcha.mode}
              </Badge>
            )}
            {typeof captcha.protocol === "string" && (
              <Badge appearance="outline" size="small">
                {captcha.protocol}
              </Badge>
            )}
          </div>
          {Array.isArray(captcha.error_codes) &&
            captcha.error_codes.length > 0 && (
              <span className={styles.inspectValue}>
                {captcha.error_codes.map(String).join(", ")}
              </span>
            )}
        </div>
      )}

      {changes.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <Text size={200} className={styles.muted}>
            {t("audit.changesTitle")}
          </Text>
          <table className={styles.diffTable}>
            <thead>
              <tr>
                <th className={styles.diffTh}>{t("audit.changeField")}</th>
                <th className={styles.diffTh}>{t("audit.changeBefore")}</th>
                <th className={styles.diffTh}>{t("audit.changeAfter")}</th>
              </tr>
            </thead>
            <tbody>
              {changes.map(([field, delta]) => (
                <tr key={field}>
                  <td className={styles.diffTd}>{field}</td>
                  <td className={styles.diffTd}>
                    {formatDiffValue(delta.from)}
                  </td>
                  <td className={styles.diffTd}>{formatDiffValue(delta.to)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className={styles.sectionHeader}>
        <Text size={200} className={styles.muted}>
          {t("audit.metadata")}
        </Text>
        <Button
          size="small"
          appearance="subtle"
          icon={copiedField === "json" ? <CheckmarkRegular /> : <CopyRegular />}
          onClick={() => copyText("json", metadata)}
        >
          {copiedField === "json" ? t("audit.copied") : t("audit.copyJson")}
        </Button>
      </div>
      <pre className={styles.metadata}>{metadata}</pre>

      <div className={styles.sameRow}>
        <Text size={200} className={styles.muted}>
          {t("audit.filterSame")}
        </Text>
        <Button size="small" onClick={() => onFilter("action")}>
          {t("audit.colAction")}
        </Button>
        {groupPattern && (
          <Button size="small" onClick={() => onFilter("actionGroup")}>
            {groupPattern}
          </Button>
        )}
        {(event.actor_id || event.actor_name) && (
          <Button size="small" onClick={() => onFilter("actor")}>
            {t("audit.colActor")}
          </Button>
        )}
        {(event.resource_id || event.resource_type || event.resource_name) && (
          <Button size="small" onClick={() => onFilter("resource")}>
            {t("audit.colResource")}
          </Button>
        )}
        {authVia && (
          <Button size="small" onClick={() => onFilter("authVia")}>
            {t("audit.authVia")}
          </Button>
        )}
        {isSiteAdmin && (
          <Button size="small" onClick={() => onFilter("siteAdmin")}>
            {t("audit.siteAdminOnly")}
          </Button>
        )}
      </div>
    </div>
  );
}
