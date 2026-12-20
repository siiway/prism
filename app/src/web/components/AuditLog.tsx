// Reusable audit-log panel (Transparent Control).
//
// One component powers every scope; the `base` prop selects the API scope
// ("me", `team/<id>`, `user/<id>` or "platform"). A toolbar filters by time
// range and action; each row opens the full event, where it can also narrow
// the log to the same action, actor or resource. "Webhooks" swaps to the
// webhook manager.
//
// The platform log is the trial of the shared list pieces: a FilterBuilder
// for any number of conditions, sortable columns whose order, visibility and
// widths are the reader's own (kept in localStorage), the full pagination
// bar, and the event details in a right-hand FormOverlay drawer. The user,
// team and per-user logs keep the simpler range/action filter and the dialog
// they have always had.

import {
  Button,
  Dropdown,
  Input,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  MessageBar,
  Option,
  Spinner,
  Text,
  makeStyles,
  mergeClasses,
  tokens,
} from "@fluentui/react-components";
import {
  ArrowDownloadRegular,
  ArrowSortDownRegular,
  ArrowSortUpRegular,
  ChevronRightRegular,
  DismissRegular,
  PlugConnectedRegular,
} from "@fluentui/react-icons";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { AuditEvent, AuditQuery } from "../../shared/api";
import { apiErrorText } from "../lib/apiError";
import { useApi } from "../lib/api-context";
import { maskIp, parseClient } from "../lib/auditFormat";
import {
  DEFAULT_PREFS,
  PAGE_SIZES,
  readPrefs,
  writePrefs,
  type TablePrefs,
} from "../lib/auditTablePrefs";
import { formatIpGeo } from "../lib/geo";
import { AuditWebhooks } from "./AuditWebhooks";
import {
  ColumnOptions,
  ColumnResizeHandle,
  useColumnReorder,
  columnTableStyle,
  FilterBuilder,
  FormOverlay,
  Pagination,
  usePageClamp,
  nextSort,
  visibleColumns,
  type ColumnLayout,
  type FilterCondition,
  type FilterField,
  type LayoutColumn,
} from "@siiway/ui-react";

const NARROW = "@media (max-width: 768px)";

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
    flex: "1 1 320px",
    minWidth: 0,
  },
  toolGroup: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    flexShrink: 0,
  },
  range: { minWidth: "0", width: "170px" },
  actionFilter: { minWidth: "0", width: "220px" },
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
  // The platform trial fixes column widths (so a dragged width sticks) and
  // clips cells. The user, team and per-user logs keep the auto table they
  // have always had, so this is a separate style and not a change to `table`.
  platformTable: {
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
  platformTh: {
    position: "relative",
    textAlign: "left",
    padding: "10px 16px",
    borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
    color: tokens.colorNeutralForeground3,
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightRegular,
    whiteSpace: "nowrap",
    overflow: "hidden",
  },
  sortButton: {
    fontWeight: tokens.fontWeightRegular,
    color: "inherit",
    minWidth: 0,
    maxWidth: "100%",
  },
  sortLabel: {
    fontWeight: tokens.fontWeightRegular,
    color: "inherit",
  },
  sortIcon: { fontSize: "12px" },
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
  platformTd: {
    padding: "10px 16px",
    verticalAlign: "middle",
    overflow: "hidden",
  },
  time: {
    whiteSpace: "nowrap",
    color: tokens.colorNeutralForeground3,
    fontVariantNumeric: "tabular-nums",
  },
  action: {
    display: "inline-block",
    padding: "1px 6px",
    borderRadius: tokens.borderRadiusSmall,
    background: tokens.colorNeutralBackground3,
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: tokens.fontSizeBase200,
    whiteSpace: "nowrap",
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

/** What narrows the log beyond the simple filter (platform only). */
interface Narrowing {
  conditions?: FilterCondition[];
  /** Start and end for the time column, either left open. */
  time: [string, string] | null;
  /** Event name from the action column. */
  action: string | null;
  /** Actor id, typed or taken from a row. */
  actor: string | null;
  /** Resource id. */
  resource: string | null;
}

const NOT_NARROWED: Narrowing = {
  time: null,
  action: null,
  actor: null,
  resource: null,
};

interface Filters {
  from: string;
  to: string;
  /** Preset ranges resolve against "now" when the query runs. Absent
   *  means all time, so the default filters stay `{ from: "", to: "" }`
   *  and share their cache entry with the admin overview. */
  range?: Exclude<Range, "all">;
  action?: string;
  actorId?: string;
  actorLabel?: string;
  resourceType?: string;
  resourceId?: string;
  resourceLabel?: string;
  narrow?: Narrowing;
}

function queryBounds(f: Filters): { from?: number; to?: number } {
  if (f.narrow?.time) {
    const [start, end] = f.narrow.time;
    return { from: toUnix(start), to: toUnix(end) };
  }
  const preset = f.range ? RANGE_SECONDS[f.range] : undefined;
  if (preset) return { from: Math.floor(Date.now() / 1000) - preset };
  if (f.range === "custom") return { from: toUnix(f.from), to: toUnix(f.to) };
  return {};
}

function queryParams(
  f: Filters,
  page: number,
  extra: AuditQuery = {},
): AuditQuery {
  const narrow = f.narrow ?? NOT_NARROWED;
  return {
    ...queryBounds(f),
    filters: narrow.conditions?.length
      ? JSON.stringify(narrow.conditions)
      : undefined,
    action: f.action ?? narrow.action ?? undefined,
    actor_id: f.actorId ?? narrow.actor ?? undefined,
    resource_type: f.resourceType,
    resource_id: filtersResourceId(f),
    page,
    ...extra,
  };
}

function filtersResourceId(f: Filters): string | undefined {
  return (f.narrow ?? NOT_NARROWED).resource ?? f.resourceId;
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

export function AuditLog({ base }: { base: string }) {
  return base === "platform" ? (
    <PlatformAuditLog />
  ) : (
    <ScopedAuditLog base={base} />
  );
}

// ─── Platform: the shared filter, columns, paging and drawer ─────────────────

/** The platform table's columns, in their default order. Identification
 *  (time, action) and the row chevron's room can't be turned off; the rest
 *  the reader arranges. */
function platformColumns(t: (key: string) => string): LayoutColumn[] {
  return [
    { id: "time", label: t("audit.colTime"), width: 170, required: true },
    { id: "action", label: t("audit.colAction"), width: 220, required: true },
    { id: "actor", label: t("audit.colActor"), width: 180 },
    { id: "resource", label: t("audit.colResource"), width: 280 },
    { id: "source", label: t("audit.colSource"), width: 240 },
  ];
}

/** The endpoint only orders by the time column, so only that heading sorts.
 *  Offering a sort on another column would flip its arrow while the rows
 *  stayed in time order — a lie the server can't back up. */
const SORTABLE_COLUMNS = new Set(["time"]);
function sortable(id: string): boolean {
  return SORTABLE_COLUMNS.has(id);
}

function PlatformAuditLog() {
  const api = useApi();
  const styles = useStyles();
  const { t } = useTranslation();
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState<Filters>({ from: "", to: "" });
  const [conditions, setConditions] = useState<FilterCondition[]>([]);
  const [ignored, setIgnored] = useState<string[]>([]);
  const [layoutState, setLayoutState] = useState<TablePrefs>(DEFAULT_PREFS);
  const [inspect, setInspect] = useState<AuditEvent | null>(null);
  const [showWebhooks, setShowWebhooks] = useState(false);

  const columns = useMemo(() => platformColumns(t), [t]);
  // Read once, after the first paint: localStorage is the browser's, and the
  // first render must match the server's HTML.
  const loaded = useRef(false);
  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    setLayoutState(readPrefs(columns));
  }, [columns]);

  const update = (next: TablePrefs) => {
    setLayoutState(next);
    writePrefs(next);
  };

  // A stored sort may name a column this build no longer offers, or one the
  // endpoint can't order by; ignore it rather than showing a direction that
  // doesn't match the rows.
  const sort =
    layoutState.sort && sortable(layoutState.sort.id)
      ? layoutState.sort
      : undefined;

  const { data, isLoading, isFetching } = useQuery({
    queryKey: [
      "audit-events",
      "platform",
      page,
      filters,
      layoutState.pageSize,
      sort,
    ],
    queryFn: () =>
      api.auditEvents(
        "platform",
        queryParams(filters, page, {
          limit: layoutState.pageSize,
          sort: sort?.direction,
        }),
      ),
  });

  const events = data?.events ?? [];
  const pageSize = data?.page_size ?? layoutState.pageSize;
  usePageClamp(page, data?.total, pageSize, setPage);

  const actions = data?.actions ?? [];
  // What the platform endpoint can narrow by. IP, client and metadata are
  // read in a row's details rather than filtered on here.
  const fields: FilterField[] = [
    {
      id: "time",
      label: t("audit.colTime"),
      type: "time",
      defaultOperator: "between",
    },
    {
      id: "action",
      label: t("audit.colAction"),
      type: "choice",
      options: actions.map((a) => ({ value: a, label: a })),
    },
    {
      id: "actor",
      allowEmpty: true,
      label: t("audit.colActor"),
      type: "text",
      defaultOperator: "eq",
    },
    {
      id: "resource",
      allowEmpty: true,
      label: t("audit.colResource"),
      type: "text",
      defaultOperator: "eq",
    },
  ];

  const applyConditions = (next: FilterCondition[]) => {
    const narrow: Narrowing = { ...NOT_NARROWED };
    const ignored: string[] = [];
    for (const c of next) {
      const [start = "", end = ""] = c.values;
      if (c.field === "time") {
        if (c.operator === "between") narrow.time = [start, end];
        else if (c.operator === "after") narrow.time = [start, ""];
        else if (c.operator === "before") narrow.time = ["", start];
        else ignored.push("time");
      } else if (c.field === "action") {
        if (c.operator === "eq") narrow.action = start;
        else (narrow.conditions ??= []).push(c);
      } else if (c.field === "actor") {
        if (c.operator === "eq") narrow.actor = start;
        else (narrow.conditions ??= []).push(c);
      } else if (c.field === "resource") {
        if (c.operator === "eq") narrow.resource = start;
        else (narrow.conditions ??= []).push(c);
      }
    }
    setIgnored(ignored.filter((id) => fields.some((f) => f.id === id)));
    setConditions(next);
    setFilters((f) => ({ ...f, range: undefined, from: "", to: "", narrow }));
    setPage(1);
  };

  const clearFilters = () => {
    setFilters({ from: "", to: "" });
    setConditions([]);
    setIgnored([]);
    setPage(1);
  };

  const range: Range = filters.range ?? "all";
  const narrowed = filters.narrow ?? NOT_NARROWED;
  const hasFilters =
    conditions.length > 0 ||
    range !== "all" ||
    !!filters.action ||
    !!filters.actorId ||
    !!filters.resourceType ||
    !!filters.resourceId ||
    !!narrowed.time ||
    !!narrowed.action ||
    !!narrowed.actor ||
    !!narrowed.resource;

  const setRange = (next: Range) => {
    setConditions((c) => c.filter((cond) => cond.field !== "time"));
    setFilters((f) => ({
      ...f,
      range: next === "all" ? undefined : next,
      ...(next === "custom" ? {} : { from: "", to: "" }),
      narrow: { ...(f.narrow ?? NOT_NARROWED), time: null },
    }));
    setPage(1);
  };

  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const runExport = async (format: "csv" | "json") => {
    setExporting(true);
    setExportError(null);
    try {
      await api.auditExport("platform", format, queryParams(filters, page));
    } catch (err) {
      setExportError(apiErrorText(err, t("audit.exportFailed")));
    } finally {
      setExporting(false);
    }
  };

  const reorderColumn = useColumnReorder(columns, layoutState.columns, (next) =>
    update({ ...layoutState, columns: next }),
  );

  if (showWebhooks) {
    return (
      <AuditWebhooks base="platform" onBack={() => setShowWebhooks(false)} />
    );
  }

  const rangeLabel = (r: Range) => t(`audit.range.${r}`);
  const tableColumns = visible(columns, layoutState.columns);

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

  const setSort = (id: string) => {
    if (!sortable(id)) return;
    update({ ...layoutState, sort: nextSort(sort, id) });
    setPage(1);
  };

  const filterSame = (ev: AuditEvent, by: "action" | "actor" | "resource") => {
    setConditions([]);
    setIgnored([]);
    if (by === "action") setFilters((f) => ({ ...f, action: ev.action }));
    if (by === "actor" && ev.actor_id)
      setFilters((f) => ({
        ...f,
        narrow: { ...NOT_NARROWED, actor: ev.actor_id },
      }));
    if (by === "resource" && ev.resource_id)
      setFilters((f) => ({
        ...f,
        resourceType: ev.resource_type ?? undefined,
        narrow: { ...NOT_NARROWED, resource: ev.resource_id },
      }));
    setPage(1);
    setInspect(null);
  };

  return (
    <div className={styles.root}>
      <div className={styles.toolbar}>
        <div className={styles.filterGroup}>
          <FilterBuilder
            fields={fields}
            value={conditions}
            onChange={applyConditions}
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
                onChange={(e) => {
                  setFilters((f) => ({ ...f, from: e.target.value }));
                  setPage(1);
                }}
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
                onChange={(e) => {
                  setFilters((f) => ({ ...f, to: e.target.value }));
                  setPage(1);
                }}
              />
            </>
          )}
          <Dropdown
            size="small"
            className={styles.actionFilter}
            aria-label={t("audit.action")}
            value={filters.action ?? t("audit.allActions")}
            selectedOptions={filters.action ? [filters.action] : [""]}
            onOptionSelect={(_, d) => {
              setFilters((f) => ({
                ...f,
                action: d.optionValue || undefined,
                narrow: { ...(f.narrow ?? NOT_NARROWED), action: null },
              }));
              setConditions((c) => c.filter((cond) => cond.field !== "action"));
              setPage(1);
            }}
          >
            <Option value="">{t("audit.allActions")}</Option>
            {actions.map((a) => (
              <Option key={a} value={a}>
                {a}
              </Option>
            ))}
          </Dropdown>
          {narrowed.action &&
            chip(`${t("audit.colAction")}: ${narrowed.action}`, () => {
              setFilters((f) => ({
                ...f,
                narrow: { ...narrowed, action: null },
              }));
              setConditions((c) => c.filter((cond) => cond.field !== "action"));
              setPage(1);
            })}
          {narrowed.actor &&
            chip(`${t("audit.actor")}: ${narrowed.actor}`, () => {
              setFilters((f) => ({
                ...f,
                narrow: { ...narrowed, actor: null },
              }));
              setConditions((c) => c.filter((cond) => cond.field !== "actor"));
              setPage(1);
            })}
          {narrowed.resource &&
            chip(
              `${t("audit.resource")}: ${narrowed.resource.slice(0, 12)}`,
              () => {
                setFilters((f) => ({
                  ...f,
                  narrow: { ...narrowed, resource: null },
                }));
                setConditions((c) =>
                  c.filter((cond) => cond.field !== "resource"),
                );
                setPage(1);
              },
            )}
          {filters.actorId &&
            chip(
              `${t("audit.actor")}: ${filters.actorLabel ?? filters.actorId.slice(0, 8)}`,
              () => {
                setFilters((f) => ({
                  ...f,
                  actorId: undefined,
                  actorLabel: undefined,
                }));
                setPage(1);
              },
            )}
          {(filters.resourceId || filters.resourceType) &&
            chip(
              `${t("audit.resource")}: ${filters.resourceLabel ?? filters.resourceType ?? ""}`,
              () => {
                setFilters((f) => ({
                  ...f,
                  resourceType: undefined,
                  resourceId: undefined,
                  resourceLabel: undefined,
                }));
                setPage(1);
              },
            )}
          {hasFilters && (
            <Button size="small" appearance="subtle" onClick={clearFilters}>
              {t("audit.clearFilters")}
            </Button>
          )}
        </div>
        <div className={styles.toolGroup}>
          <ColumnOptions
            columns={columns}
            value={layoutState.columns}
            onChange={(next) => update({ ...layoutState, columns: next })}
          />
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
      {ignored.length > 0 && (
        <MessageBar intent="warning">
          {t("audit.filterUnsupported", {
            fields: ignored
              .map((id) => fields.find((f) => f.id === id)?.label ?? id)
              .join(", "),
          })}
        </MessageBar>
      )}
      {exportError && <MessageBar intent="error">{exportError}</MessageBar>}

      <div className={styles.card}>
        <table
          className={styles.platformTable}
          style={columnTableStyle(tableColumns, 32)}
        >
          <colgroup>
            {tableColumns.map((c) => (
              <col key={c.id} style={{ width: c.width }} />
            ))}
            <col style={{ width: 32 }} />
          </colgroup>
          <thead>
            <tr>
              {tableColumns.map((c) => {
                const sorted = sort?.id === c.id;
                const sortableCol = sortable(c.id);
                return (
                  <th
                    key={c.id}
                    {...reorderColumn(c.id)}
                    className={styles.platformTh}
                    aria-sort={
                      sorted
                        ? sort?.direction === "asc"
                          ? "ascending"
                          : "descending"
                        : undefined
                    }
                  >
                    {sortableCol ? (
                      <Button
                        size="small"
                        appearance="transparent"
                        className={styles.sortButton}
                        icon={
                          sorted ? (
                            sort?.direction === "asc" ? (
                              <ArrowSortUpRegular className={styles.sortIcon} />
                            ) : (
                              <ArrowSortDownRegular
                                className={styles.sortIcon}
                              />
                            )
                          ) : undefined
                        }
                        iconPosition="after"
                        onClick={() => setSort(c.id)}
                      >
                        {c.label}
                      </Button>
                    ) : (
                      <span className={styles.sortLabel}>{c.label}</span>
                    )}
                    <ColumnResizeHandle
                      label={c.label}
                      width={c.width}
                      onChange={(width) => {
                        const widths = { ...layoutState.columns.widths };
                        if (width === undefined) delete widths[c.id];
                        else widths[c.id] = width;
                        update({
                          ...layoutState,
                          columns: { ...layoutState.columns, widths },
                        });
                      }}
                    />
                  </th>
                );
              })}
              <th className={styles.chevronCell} aria-hidden />
            </tr>
          </thead>
          <tbody>
            {isLoading ? (
              Array.from({ length: 8 }).map((_, i) => (
                <tr key={i} aria-hidden>
                  {tableColumns.map((c, j) => (
                    <td key={c.id} className={styles.platformTd}>
                      <div
                        className={styles.muted}
                        style={{
                          height: 12,
                          borderRadius: 3,
                          width: `${40 + ((i * 7 + j * 3) % 5) * 10}%`,
                          background: tokens.colorNeutralBackground3,
                        }}
                      />
                    </td>
                  ))}
                  <td className={styles.chevronCell} />
                </tr>
              ))
            ) : events.length === 0 ? (
              <tr>
                <td
                  colSpan={tableColumns.length + 1}
                  className={styles.message}
                >
                  {hasFilters ? t("audit.noEvents") : t("audit.noEventsYet")}
                </td>
              </tr>
            ) : (
              events.map((ev) => {
                const resource = resourceText(ev);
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
                    {tableColumns.map((c) => (
                      <td
                        key={c.id}
                        className={mergeClasses(
                          styles.platformTd,
                          c.id === "time" && styles.time,
                          c.id === "source" && styles.muted,
                        )}
                        title={cellTitle(ev, c.id)}
                      >
                        {renderCell(styles.action, ev, c.id, resource)}
                      </td>
                    ))}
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
        <Pagination
          page={page}
          total={data.total}
          pageSize={layoutState.pageSize}
          pageSizes={PAGE_SIZES}
          onChange={setPage}
          onPageSizeChange={(size) =>
            update({ ...layoutState, pageSize: size })
          }
          disabled={isFetching}
        />
      )}

      <FormOverlay
        open={!!inspect}
        onClose={() => setInspect(null)}
        title={t("audit.inspectTitle")}
        mode="drawer"
        actions={(cancel) => (
          <Button onClick={cancel}>{t("common.close")}</Button>
        )}
      >
        {inspect && (
          <InspectBody
            event={inspect}
            onFilter={(by) => filterSame(inspect, by)}
          />
        )}
      </FormOverlay>
    </div>
  );
}

/** Columns the reader hasn't hidden, in their order and with their widths. */
function visible(
  columns: LayoutColumn[],
  layout: ColumnLayout,
): LayoutColumn[] {
  return visibleColumns(columns, layout);
}

function cellTitle(ev: AuditEvent, id: string): string | undefined {
  switch (id) {
    case "time":
      return new Date(ev.created_at * 1000).toLocaleString();
    case "actor":
      return ev.actor_id ?? undefined;
    case "resource":
      return ev.resource_type || ev.resource_id
        ? `${ev.resource_type ?? "?"} / ${ev.resource_id ?? "?"}`
        : undefined;
    case "source":
      return formatIpGeo(ev.ip_geo)
        ? `${ev.ip ?? "—"} · ${formatIpGeo(ev.ip_geo)}`
        : (ev.ip ?? undefined);
    default:
      return undefined;
  }
}

/** One cell of the platform table, by column. */
function renderCell(
  actionClass: string,
  ev: AuditEvent,
  id: string,
  resource: string | null,
) {
  switch (id) {
    case "time":
      return shortDateTime(ev.created_at);
    case "action":
      return <span className={actionClass}>{ev.action}</span>;
    case "actor":
      return ev.actor_name ?? ev.actor_id?.slice(0, 8) ?? "—";
    case "resource":
      return resource ?? "—";
    default:
      return (
        [parseClient(ev.user_agent), maskIp(ev.ip)]
          .filter((s) => s && s !== "—")
          .join(" · ") || "—"
      );
  }
}

// ─── User, team and per-user scopes: the original panel ─────────────────────

function ScopedAuditLog({ base }: { base: string }) {
  const api = useApi();
  const styles = useStyles();
  const { t } = useTranslation();
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState<Filters>({ from: "", to: "" });
  const [inspect, setInspect] = useState<AuditEvent | null>(null);
  const [showWebhooks, setShowWebhooks] = useState(false);

  const { data, isLoading } = useQuery({
    queryKey: ["audit-events", base, page, filters],
    queryFn: () => api.auditEvents(base, queryParams(filters, page)),
  });

  const events = data?.events ?? [];
  const range: Range = filters.range ?? "all";
  const hasFilters =
    range !== "all" ||
    !!filters.action ||
    !!filters.actorId ||
    !!filters.resourceType ||
    !!filters.resourceId;

  const setFilter = (patch: Partial<Filters>) => {
    setFilters((f) => ({ ...f, ...patch }));
    setPage(1);
  };
  const clearFilters = () => {
    setFilters({ from: "", to: "" });
    setPage(1);
  };
  const setRange = (next: Range) =>
    setFilter({
      range: next === "all" ? undefined : next,
      ...(next === "custom" ? {} : { from: "", to: "" }),
    });

  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const runExport = async (format: "csv" | "json") => {
    setExporting(true);
    setExportError(null);
    try {
      await api.auditExport(base, format, queryParams(filters, page));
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

  const filterSame = (ev: AuditEvent, by: "action" | "actor" | "resource") => {
    if (by === "action") setFilter({ action: ev.action });
    if (by === "actor")
      setFilter({
        actorId: ev.actor_id ?? undefined,
        actorLabel: ev.actor_name ?? ev.actor_id?.slice(0, 8),
      });
    if (by === "resource")
      setFilter({
        resourceType: ev.resource_type ?? undefined,
        resourceId: ev.resource_id ?? undefined,
        resourceLabel: resourceText(ev) ?? undefined,
      });
    setInspect(null);
  };

  return (
    <div className={styles.root}>
      <div className={styles.toolbar}>
        <div className={styles.filterGroup}>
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
          <Dropdown
            size="small"
            className={styles.actionFilter}
            aria-label={t("audit.action")}
            value={filters.action ?? t("audit.allActions")}
            selectedOptions={filters.action ? [filters.action] : [""]}
            onOptionSelect={(_, d) =>
              setFilter({ action: d.optionValue || undefined })
            }
          >
            <Option value="">{t("audit.allActions")}</Option>
            {(data?.actions ?? []).map((a) => (
              <Option key={a} value={a}>
                {a}
              </Option>
            ))}
          </Dropdown>
          {filters.actorId &&
            chip(
              `${t("audit.actor")}: ${filters.actorLabel ?? filters.actorId.slice(0, 8)}`,
              () => setFilter({ actorId: undefined, actorLabel: undefined }),
            )}
          {(filters.resourceId || filters.resourceType) &&
            chip(
              `${t("audit.resource")}: ${filters.resourceLabel ?? filters.resourceType ?? ""}`,
              () =>
                setFilter({
                  resourceType: undefined,
                  resourceId: undefined,
                  resourceLabel: undefined,
                }),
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

      <div className={styles.card}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th className={styles.th}>{t("audit.colTime")}</th>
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
                <tr key={i} aria-hidden>
                  {[20, 26, 16, 30, 22].map((w, j) => (
                    <td
                      key={j}
                      className={mergeClasses(
                        styles.td,
                        (j === 2 || j === 4) && styles.hideNarrow,
                      )}
                    >
                      <div
                        className={styles.muted}
                        style={{
                          height: 12,
                          borderRadius: 3,
                          width: `${w + ((i * 7 + j * 3) % 5) * 6}%`,
                          background: tokens.colorNeutralBackground3,
                        }}
                      />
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
                      <span className={styles.action}>{ev.action}</span>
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
                          ? `${ev.ip ?? "—"} · ${location}`
                          : (ev.ip ?? undefined)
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
        <Pagination
          page={page}
          total={data.total}
          pageSize={data.page_size ?? 50}
          onChange={setPage}
          disabled={isLoading}
        />
      )}

      <FormOverlay
        open={!!inspect}
        onClose={() => setInspect(null)}
        title={t("audit.inspectTitle")}
        actions={(cancel) => (
          <Button onClick={cancel}>{t("common.close")}</Button>
        )}
      >
        {inspect && (
          <InspectBody
            event={inspect}
            onFilter={(by) => filterSame(inspect, by)}
          />
        )}
      </FormOverlay>
    </div>
  );
}

function InspectBody({
  event,
  onFilter,
}: {
  event: AuditEvent;
  onFilter: (by: "action" | "actor" | "resource") => void;
}) {
  const styles = useStyles();
  const { t } = useTranslation();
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
        : "—",
    ],
    [t("audit.colIp"), event.ip ?? "—"],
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
        {rows.map(([k, v]) => (
          <Fragment key={k}>
            <Text size={200} className={styles.muted}>
              {k}
            </Text>
            <span className={styles.inspectValue}>{v}</span>
          </Fragment>
        ))}
      </div>
      <Text size={200} className={styles.muted}>
        {t("audit.metadata")}
      </Text>
      <pre className={styles.metadata}>{metadata}</pre>
      <div className={styles.sameRow}>
        <Text size={200} className={styles.muted}>
          {t("audit.filterSame")}
        </Text>
        <Button size="small" onClick={() => onFilter("action")}>
          {t("audit.colAction")}
        </Button>
        {event.actor_id && (
          <Button size="small" onClick={() => onFilter("actor")}>
            {t("audit.colActor")}
          </Button>
        )}
        {(event.resource_id || event.resource_type) && (
          <Button size="small" onClick={() => onFilter("resource")}>
            {t("audit.colResource")}
          </Button>
        )}
      </div>
    </div>
  );
}
