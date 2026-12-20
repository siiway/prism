export interface AuditFilter {
  field: "actor" | "resource" | "action";
  operator: string;
  values: string[];
}

const columns = {
  actor: "actor_id",
  resource: "resource_id",
  action: "action",
};
const operators = new Set([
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

export function parseAuditFilters(raw?: string): AuditFilter[] | null {
  if (!raw) return [];
  try {
    const data: unknown = JSON.parse(raw);
    if (!Array.isArray(data)) return null;
    for (const item of data) {
      if (
        !item ||
        !Object.hasOwn(columns, item.field) ||
        !operators.has(item.operator) ||
        !Array.isArray(item.values)
      )
        return null;
      const unary = item.operator === "empty" || item.operator === "notEmpty";
      const multi = item.operator === "in" || item.operator === "notIn";
      if (
        unary
          ? item.values.length !== 0
          : !item.values.length ||
            (!multi && item.values.length !== 1) ||
            !item.values.every(
              (value: unknown) => typeof value === "string" && value.trim(),
            )
      )
        return null;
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
    const column = columns[field];
    if (operator === "empty" || operator === "notEmpty") {
      clauses.push(
        operator === "empty"
          ? `(${column} IS NULL OR ${column} = '')`
          : `(${column} IS NOT NULL AND ${column} <> '')`,
      );
    } else if (operator === "in" || operator === "notIn") {
      const match = `${column} ${operator === "in" ? "IN" : "NOT IN"} (${values.map(() => "?").join(", ")})`;
      clauses.push(
        operator === "in" ? match : `(${column} IS NULL OR ${match})`,
      );
      args.push(...values);
    } else if (operator === "eq" || operator === "ne") {
      clauses.push(
        operator === "eq"
          ? `${column} = ?`
          : `(${column} IS NULL OR ${column} <> ?)`,
      );
      args.push(values[0]!);
    } else {
      let pattern = values[0]!.replace(/[!%_]/g, "!$&");
      if (operator === "wildcard")
        pattern = pattern.replace(/\*/g, "%").replace(/\?/g, "_");
      else pattern = `${operator === "prefix" ? "" : "%"}${pattern}%`;
      const match = `LOWER(${column}) ${operator === "notContains" ? "NOT LIKE" : "LIKE"} LOWER(?) ESCAPE '!'`;
      clauses.push(
        operator === "notContains" ? `(${column} IS NULL OR ${match})` : match,
      );
      args.push(pattern);
    }
  }
  return { clauses, args };
}
