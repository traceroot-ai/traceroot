/** Prisma uses PostgreSQL ILIKE for case-insensitive contains. Escape its
 * wildcards and escape character so the search box matches literal text. */
export function literalSearchFilter(query: string) {
  return { contains: query.replace(/[\\%_]/g, "\\$&"), mode: "insensitive" as const };
}
