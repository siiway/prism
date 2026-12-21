// Structured query filtering for Transparent Control audit logs.
//
// Keeps all SQL predicates parameterized with `ESCAPE '!'` so user input
// (including wildcards `*` / `?` or literal `%` / `_`) can never inject SQL
// or accidentally broaden LIKE patterns.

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

const MAX_FILTERS = 20;
const MAX_IN_VALUES = 50;

export function escapeLike(value: string): string {
  return value.replace(/[!%_]/g, "!$&");
}

export function globToLike(pattern: string): string {
  return escapeLike(pattern).replace(/\*/g, "%").replace(/\?/g, "_");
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

/** Free-text search across the human-meaningful columns of an audit row. */
export function auditSearchClause(q: string): {
  clause: string;
  args: string[];
} {
  const pattern = `%${escapeLike(q)}%`;
  const cols = [
    "action",
    "actor_name",
    "actor_id",
    "resource_name",
    "resource_id",
    "resource_type",
    "ip",
    "user_agent",
    "metadata",
  ];
  const parts = cols.map((col) => `LOWER(${col}) LIKE LOWER(?) ESCAPE '!'`);
  return {
    clause: `(${parts.join(" OR ")})`,
    args: cols.map(() => pattern),
  };
}

export function parseAuditFilters(raw?: string): AuditFilter[] | null {
  if (!raw) return [];
  try {
    const data: unknown = JSON.parse(raw);
    if (!Array.isArray(data) || data.length > MAX_FILTERS) return null;
    for (const item of data) {
      if (
        !item ||
        typeof item !== "object" ||
        !Object.hasOwn(
          FIELD_COLUMNS,
          (item as { field?: unknown }).field as PropertyKey,
        ) ||
        !OPERATORS.has(String((item as { operator?: unknown }).operator)) ||
        !Array.isArray((item as { values?: unknown }).values)
      ) {
        return null;
      }
      const { operator, values } = item as {
        operator: string;
        values: unknown[];
      };
      const unary = operator === "empty" || operator === "notEmpty";
      const multi = operator === "in" || operator === "notIn";
      if (
        unary
          ? values.length !== 0
          : !values.length ||
            values.length > MAX_IN_VALUES ||
            (!multi && values.length !== 1) ||
            !values.every((v) => typeof v === "string" && v.trim().length > 0)
      ) {
        return null;
      }
    }
    return data as AuditFilter[];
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

    if (operator === "in" || operator === "notIn") {
      const placeholders = values.map(() => "?").join(", ");
      if (operator === "in") {
        clauses.push(
          `(${cols.map((c) => `${c} IN (${placeholders})`).join(" OR ")})`,
        );
        for (let i = 0; i < cols.length; i++) args.push(...values);
      } else {
        clauses.push(
          `(${cols
            .map((c) => `(${c} IS NULL OR ${c} NOT IN (${placeholders}))`)
            .join(" AND ")})`,
        );
        for (let i = 0; i < cols.length; i++) args.push(...values);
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
