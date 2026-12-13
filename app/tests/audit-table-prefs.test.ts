import { afterEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_PREFS,
  PAGE_SIZES,
  cleanLayout,
  readPrefs,
  writePrefs,
} from "../src/web/lib/auditTablePrefs";
import type { LayoutColumn } from "@siiway/ui-react";

const COLUMNS: LayoutColumn[] = [
  { id: "time", label: "Time", width: 170, required: true },
  { id: "action", label: "Action", width: 220, required: true },
  { id: "actor", label: "Actor", width: 180 },
  { id: "resource", label: "Resource", width: 280 },
  { id: "source", label: "Source", width: 240 },
];

const KEY = "prism_audit_platform_table";

/** The smallest localStorage a Bun test can hand the module. */
function storage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => void map.delete(k),
    setItem: (k: string, v: string) => void map.set(k, String(v)),
  } as Storage;
}

function installStorage(s: Storage | undefined) {
  Object.defineProperty(globalThis, "localStorage", {
    value: s,
    configurable: true,
    writable: true,
  });
}

installStorage(storage());

afterEach(() => installStorage(storage()));

describe("audit table preferences", () => {
  test("offers the documented page sizes", () => {
    expect(PAGE_SIZES).toEqual([25, 50, 100]);
  });

  test("falls back to the defaults when nothing is stored", () => {
    expect(readPrefs(COLUMNS)).toEqual(DEFAULT_PREFS);
  });

  test("round-trips a layout, page size and sort", () => {
    writePrefs({
      columns: {
        order: ["action", "time"],
        hidden: ["source"],
        widths: { actor: 240 },
      },
      pageSize: 100,
      sort: { id: "time", direction: "asc" },
    });
    expect(readPrefs(COLUMNS)).toEqual({
      columns: {
        order: ["action", "time"],
        hidden: ["source"],
        widths: { actor: 240 },
      },
      pageSize: 100,
      sort: { id: "time", direction: "asc" },
    });
  });

  test("drops columns this build doesn't have", () => {
    writePrefs({
      columns: {
        order: ["ghost", "time"],
        hidden: ["gone"],
        widths: { ghost: 90 },
      },
      pageSize: 25,
    });
    expect(readPrefs(COLUMNS).columns).toEqual({
      order: ["time"],
      hidden: [],
      widths: {},
    });
  });

  test("clamps widths and refuses an unknown page size or sort", () => {
    writePrefs({
      columns: { widths: { actor: 4, resource: 9_999 } },
      pageSize: 7,
      sort: { id: "ghost", direction: "asc" },
    });
    const prefs = readPrefs(COLUMNS);
    expect(prefs.columns.widths).toEqual({ actor: 32, resource: 1200 });
    expect(prefs.pageSize).toBe(50);
    expect(prefs.sort).toBeUndefined();
  });

  test("ignores a shape from another version", () => {
    localStorage.setItem(KEY, JSON.stringify({ version: 0, pageSize: 25 }));
    expect(readPrefs(COLUMNS)).toEqual(DEFAULT_PREFS);
  });

  test("never throws on corrupt storage", () => {
    localStorage.setItem(KEY, "{not json");
    expect(readPrefs(COLUMNS)).toEqual(DEFAULT_PREFS);
    localStorage.setItem(KEY, "[1,2,3]");
    expect(readPrefs(COLUMNS)).toEqual(DEFAULT_PREFS);
  });

  test("a browser without storage still reads and writes", () => {
    installStorage(undefined);
    expect(readPrefs(COLUMNS)).toEqual(DEFAULT_PREFS);
    expect(() => writePrefs({ ...DEFAULT_PREFS, pageSize: 25 })).not.toThrow();
  });

  test("cleanLayout keeps only numbers it can use", () => {
    expect(
      cleanLayout(COLUMNS, {
        order: ["actor", "actor"],
        hidden: ["actor"],
        widths: { actor: Number.NaN, time: 200 },
      }),
    ).toEqual({
      order: ["actor", "actor"],
      hidden: ["actor"],
      widths: { time: 200 },
    });
  });
});
