/** Prisma uses PostgreSQL ILIKE for case-insensitive contains. Escape its
 * wildcards and escape character so the search box matches literal text. */
export function literalSearchFilter(raw: string | null) {
  const query = raw?.trim();
  if (!query) return null;
  return { contains: query.replace(/[\\%_]/g, "\\$&"), mode: "insensitive" as const };
}
