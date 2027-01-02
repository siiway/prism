// Structured query filtering for Transparent Control audit logs.
//
// Keeps all SQL predicates parameterized with `ESCAPE '!'` so user input
// (including wildcards `*` / `?` or literal `%` / `_`) can never inject SQL
// or accidentally broaden LIKE patterns. IP filters are clamped through
// `ipFilterPrefix` so legacy unredacted rows cannot be probed via suffix
// matching.

import { ipFilterPrefix, ipQueryPrefix } from "../../shared/ip";

export type AuditFilterField =
  "actor" | "resource" | "action" | "resource_type" | "ip";

export type AuditFilterOperator =
  | "eq"
  | "ne"
  | "contains"
  | "notContains"
  | "prefix"
  | "wildcard"
  | "in"
  | "notIn"
  | "empty"
  | "notEmpty";

export interface AuditFilter {
  field: AuditFilterField;
  operator: AuditFilterOperator;
  values: string[];
}

const FIELD_COLUMNS: Record<AuditFilterField, readonly string[]> = {
  actor: ["actor_id", "actor_name"],
  resource: ["resource_id", "resource_name"],
  action: ["action"],
  resource_type: ["resource_type"],
  ip: ["ip"],
};

const OPERATORS = new Set<string>([
  "eq",
  "ne",
  "contains",
  "notContains",
  "prefix",
  "wildcard",
  "in",
  "notIn",
  "empty",
  "notEmpty",
]);

const IP_OPERATORS = new Set<string>(["prefix", "empty", "notEmpty"]);

export const MAX_AUDIT_FILTERS = 10;
export const MAX_AUDIT_IN_VALUES = 25;
export const MAX_AUDIT_VALUE_LENGTH = 200;
export const MAX_AUDIT_WILDCARDS = 6;
export const MAX_AUDIT_SQL_ARGS = 80;

export function escapeLike(value: string): string {
  return value.replace(/[!%_]/g, "!$&");
}

export function collapseGlobs(pattern: string): string {
  return pattern.replace(/\*+/g, "*");
}

export function countWildcards(pattern: string): number {
  let count = 0;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*" || ch === "?") count++;
  }
  return count;
}

export function isValidAuditPattern(value: string): boolean {
  if (value.length > MAX_AUDIT_VALUE_LENGTH) return false;
  return countWildcards(collapseGlobs(value)) <= MAX_AUDIT_WILDCARDS;
}

export function globToLike(pattern: string): string {
  return escapeLike(collapseGlobs(pattern))
    .replace(/\*/g, "%")
    .replace(/\?/g, "_");
}

export function hasGlobWildcard(value: string): boolean {
  return value.includes("*") || value.includes("?");
}

/** Match a single column against an exact value or a `*`/`?` wildcard glob. */
export function exactOrGlobClause(
  column: string,
  value: string,
): { clause: string; args: string[] } {
  if (!hasGlobWildcard(value)) {
    return { clause: `${column} = ?`, args: [value] };
  }
  return {
    clause: `LOWER(${column}) LIKE LOWER(?) ESCAPE '!'`,
    args: [globToLike(value)],
  };
}

/** Match one of several columns against an exact value or a `*`/`?` glob. */
export function multiExactOrGlobClause(
  columns: readonly string[],
  value: string,
): { clause: string; args: string[] } {
  const parts: string[] = [];
  const args: string[] = [];
  for (const col of columns) {
    const sub = exactOrGlobClause(col, value);
    parts.push(sub.clause);
    args.push(...sub.args);
  }
  return {
    clause: parts.length === 1 ? parts[0]! : `(${parts.join(" OR ")})`,
    args,
  };
}

/** Free-text search across the human-meaningful columns of an audit row.
 *  Never runs raw substring matching against `ip` (to prevent probing hidden
 *  octets on legacy rows); instead clamps IP-shaped queries to their redacted
 *  prefix. When `q` looks like a full IP with hidden octets/groups, also clamp
 *  the `metadata` LIKE pattern so legacy nested IP fields cannot be probed. */
export function auditSearchClause(q: string): {
  clause: string;
  args: string[];
} {
  const pattern = `%${escapeLike(q)}%`;
  const ipPrefix = ipQueryPrefix(q);
  const trimmedQ = q.trim();
  const isClampedIp = !!ipPrefix && ipPrefix !== trimmedQ;
  const cols = [
    "action",
    "actor_name",
    "actor_id",
    "resource_name",
    "resource_id",
    "resource_type",
    "user_agent",
  ];
  const parts = cols.map((col) => `LOWER(${col}) LIKE LOWER(?) ESCAPE '!'`);
  const args = cols.map(() => pattern);

  parts.push(
    "CASE WHEN json_valid(metadata) THEN LOWER(json_remove(metadata, '$.ip', '$.ip_address', '$.operator_ip')) ELSE '' END LIKE LOWER(?) ESCAPE '!'",
  );
  args.push(isClampedIp ? `%${escapeLike(ipPrefix)}%` : pattern);

  if (ipPrefix) {
    parts.push("ip LIKE ? ESCAPE '!'");
    args.push(`${escapeLike(ipPrefix)}%`);
  }

  return {
    clause: `(${parts.join(" OR ")})`,
    args,
  };
}

export function parseAuditFilters(raw?: string): AuditFilter[] | null {
  if (!raw) return [];
  try {
    const data: unknown = JSON.parse(raw);
    if (!Array.isArray(data) || data.length > MAX_AUDIT_FILTERS) return null;
    const out: AuditFilter[] = [];
    for (const item of data) {
      if (!item || typeof item !== "object") return null;
      const rawField = (item as { field?: unknown }).field;
      const rawOp = (item as { operator?: unknown }).operator;
      const values = (item as { values?: unknown }).values;
      if (
        typeof rawField !== "string" ||
        typeof rawOp !== "string" ||
        !Object.hasOwn(FIELD_COLUMNS, rawField) ||
        !OPERATORS.has(rawOp) ||
        !Array.isArray(values)
      ) {
        return null;
      }
      const field = rawField as AuditFilterField;
      const operator = rawOp as AuditFilterOperator;
      if (field === "ip" && !IP_OPERATORS.has(operator)) return null;
      const unary = operator === "empty" || operator === "notEmpty";
      const multi = operator === "in" || operator === "notIn";
      if (unary) {
        if (values.length !== 0) return null;
        out.push({ field, operator, values: [] });
        continue;
      }
      if (
        !values.length ||
        values.length > MAX_AUDIT_IN_VALUES ||
        (!multi && values.length !== 1)
      ) {
        return null;
      }
      const trimmedValues: string[] = [];
      for (const v of values) {
        if (typeof v !== "string" || v.length > MAX_AUDIT_VALUE_LENGTH)
          return null;
        const trimmed = v.trim();
        if (!trimmed.length || trimmed.length > MAX_AUDIT_VALUE_LENGTH)
          return null;
        trimmedValues.push(trimmed);
      }
      if (operator === "wildcard" && !isValidAuditPattern(trimmedValues[0]!))
        return null;
      if (field === "ip" && operator === "prefix") {
        if (!ipFilterPrefix(trimmedValues[0]!)) return null;
      }
      out.push({ field, operator, values: trimmedValues });
    }
    return out;
  } catch {
    return null;
  }
}

export function auditFilterWhere(filters: AuditFilter[]): {
  clauses: string[];
  args: string[];
} {
  const clauses: string[] = [];
  const args: string[] = [];

  for (const { field, operator, values } of filters) {
    const cols = FIELD_COLUMNS[field];
    if (operator === "empty") {
      clauses.push(
        `(${cols.map((c) => `(${c} IS NULL OR ${c} = '')`).join(" AND ")})`,
      );
      continue;
    }
    if (operator === "notEmpty") {
      clauses.push(
        `(${cols.map((c) => `(${c} IS NOT NULL AND ${c} <> '')`).join(" OR ")})`,
      );
      continue;
    }

    if (field === "ip" && operator === "prefix") {
      const clamped = ipFilterPrefix(values[0]!);
      if (clamped) {
        clauses.push("ip LIKE ? ESCAPE '!'");
        args.push(`${escapeLike(clamped)}%`);
      }
      continue;
    }

    if (operator === "in" || operator === "notIn") {
      // Pass the value list as a single JSON array per column so bound
      // parameter counts stay well under Cloudflare D1's 100-variable cap.
      const jsonValues = JSON.stringify(values);
      if (operator === "in") {
        clauses.push(
          `(${cols.map((c) => `${c} IN (SELECT value FROM json_each(?))`).join(" OR ")})`,
        );
        for (let i = 0; i < cols.length; i++) args.push(jsonValues);
      } else {
        clauses.push(
          `(${cols
            .map(
              (c) =>
                `(${c} IS NULL OR ${c} NOT IN (SELECT value FROM json_each(?)))`,
            )
            .join(" AND ")})`,
        );
        for (let i = 0; i < cols.length; i++) args.push(jsonValues);
      }
      continue;
    }

    if (operator === "eq" || operator === "ne") {
      const val = values[0]!;
      if (operator === "eq") {
        clauses.push(`(${cols.map((c) => `${c} = ?`).join(" OR ")})`);
        for (let i = 0; i < cols.length; i++) args.push(val);
      } else {
        clauses.push(
          `(${cols.map((c) => `(${c} IS NULL OR ${c} <> ?)`).join(" AND ")})`,
        );
        for (let i = 0; i < cols.length; i++) args.push(val);
      }
      continue;
    }

    const pattern =
      operator === "wildcard"
        ? globToLike(values[0]!)
        : `${operator === "prefix" ? "" : "%"}${escapeLike(values[0]!)}%`;

    if (operator === "notContains") {
      clauses.push(
        `(${cols
          .map(
            (c) => `(${c} IS NULL OR LOWER(${c}) NOT LIKE LOWER(?) ESCAPE '!')`,
          )
          .join(" AND ")})`,
      );
      for (let i = 0; i < cols.length; i++) args.push(pattern);
    } else {
      clauses.push(
        `(${cols.map((c) => `LOWER(${c}) LIKE LOWER(?) ESCAPE '!'`).join(" OR ")})`,
      );
      for (let i = 0; i < cols.length; i++) args.push(pattern);
    }
  }

  return { clauses, args };
}
