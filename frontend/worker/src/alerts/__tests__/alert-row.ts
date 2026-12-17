type Fields = Record<string, unknown>;

/** Prisma predicates used by the emission compare-and-set tests. */
export function matchesAlertWhere(row: Fields, where: Fields): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === "AND" && Array.isArray(value))
      return value.every((part) => matchesAlertWhere(row, part));
    if (key === "OR" && Array.isArray(value))
      return value.some((part) => matchesAlertWhere(row, part));
    const stored = row[key] ?? null;
    if (value instanceof Date)
      return stored instanceof Date && stored.getTime() === value.getTime();
    if (value && typeof value === "object") {
      if ("not" in value) return stored !== null && !matchesAlertWhere(row, { [key]: value.not });
      if ("lt" in value && value.lt instanceof Date)
        return stored instanceof Date && stored < value.lt;
    }
    return stored === value;
  });
}
