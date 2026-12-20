import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  auditFilterWhere,
  parseAuditFilters,
} from "../src/worker/lib/auditFilters";

describe("audit filters", () => {
  test("validates fields, operators and values without accepting SQL identifiers", () => {
    for (const condition of [
      { field: "password", operator: "eq", values: ["x"] },
      { field: "actor", operator: "gte", values: ["x"] },
      { field: "actor", operator: "wildcard", values: [] },
      { field: "actor", operator: "wildcard", values: ["x", "y"] },
      { field: "actor", operator: "empty", values: ["x"] },
    ])
      expect(parseAuditFilters(JSON.stringify([condition]))).toBeNull();
    expect(parseAuditFilters("null")).toBeNull();
    expect(parseAuditFilters("{")).toBeNull();
    expect(parseAuditFilters()).toEqual([]);
  });

  test("wildcards match whole strings case-insensitively and escape SQL patterns", () => {
    const db = new Database(":memory:");
    try {
      db.exec(
        "CREATE TABLE events (actor_id TEXT, resource_id TEXT, action TEXT)",
      );
      for (const actor of [
        "Alice",
        "ALIce2",
        "a%_!\\.[x]",
        "aX_!\\.[x]",
        null,
      ]) {
        db.run("INSERT INTO events VALUES (?, 'r1', 'user.update')", [actor]);
      }
      for (const [pattern, count] of [
        ["ali*", 2],
        ["?LICE", 1],
        ["lic", 0],
        ["*", 4],
        ["a%_!\\.[x]", 1],
      ] as const) {
        const conditions = parseAuditFilters(
          JSON.stringify([
            { field: "actor", operator: "wildcard", values: [pattern] },
          ]),
        )!;
        const { clauses, args } = auditFilterWhere(conditions);
        const row = db
          .query(
            `SELECT COUNT(*) AS n FROM events WHERE ${clauses.join(" AND ")}`,
          )
          .get(...args) as { n: number };
        expect(row.n).toBe(count);
      }
      const { clauses, args } = auditFilterWhere([
        { field: "actor", operator: "empty", values: [] },
      ]);
      expect(
        db
          .query(
            `SELECT COUNT(*) AS n FROM events WHERE ${clauses.join(" AND ")}`,
          )
          .get(...args),
      ).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });
});
