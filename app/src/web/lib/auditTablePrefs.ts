// Local table preferences for the platform audit log: column order, hidden
// columns and widths, and rows per page. Kept in localStorage under this
// browser, so the log opens the way its reader left it. Anything stored is
// only a hint: unknown columns and impossible sizes are dropped on read, and
// a version bump retires old shapes without a migration.

import type { ColumnLayout, LayoutColumn, ListSort } from "@siiway/ui-react";

const KEY = "prism_audit_platform_table";
const VERSION = 1;

export const PAGE_SIZES = [25, 50, 100];

export interface TablePrefs {
  columns: ColumnLayout;
  pageSize: number;
  sort?: ListSort;
}

export const DEFAULT_PREFS: TablePrefs = {
  columns: {},
  pageSize: 50,
  sort: undefined,
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];

/** Keep a stored layout to the columns this build has. */
export function cleanLayout(
  columns: LayoutColumn[],
  layout: ColumnLayout,
): ColumnLayout {
  const known = new Set(columns.map((c) => c.id));
  const widths: Record<string, number> = {};
  for (const [id, w] of Object.entries(layout.widths ?? {})) {
    if (known.has(id) && typeof w === "number" && Number.isFinite(w))
      widths[id] = Math.min(1200, Math.max(32, Math.round(w)));
  }
  return {
    order: strings(layout.order).filter((id) => known.has(id)),
    hidden: strings(layout.hidden).filter((id) => known.has(id)),
    widths,
  };
}

/** What was stored, or the defaults; never a throw. */
export function readPrefs(columns: LayoutColumn[]): TablePrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null") as unknown;
    if (!isRecord(raw) || raw.version !== VERSION) return DEFAULT_PREFS;
    const pageSize = PAGE_SIZES.includes(Number(raw.pageSize))
      ? Number(raw.pageSize)
      : DEFAULT_PREFS.pageSize;
    const sortField =
      isRecord(raw.sort) && typeof raw.sort.id === "string"
        ? raw.sort.id
        : undefined;
    const sort =
      sortField &&
      columns.some((c) => c.id === sortField) &&
      (raw.sort as ListSort).direction === "asc"
        ? { id: sortField, direction: "asc" as const }
        : undefined;
    return {
      columns: cleanLayout(columns, isRecord(raw.columns) ? raw.columns : {}),
      pageSize,
      sort,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function writePrefs(prefs: TablePrefs): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ version: VERSION, ...prefs }));
  } catch {
    /* a full or disabled storage only costs the preference */
  }
}
