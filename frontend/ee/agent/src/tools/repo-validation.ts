/**
 * GitHub owner/repo: both segments allow only letters, digits, `.`, `_`, `-`.
 */
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/**
 * Validate a GitHub `owner/repo` identifier and reject `.` / `..` path segments.
 */
export function isValidRepo(repo: string): boolean {
  if (!REPO_RE.test(repo)) return false;
  const [owner, name] = repo.split("/");
  return owner !== "." && owner !== ".." && name !== "." && name !== "..";
}

export function invalidRepoMessage(repo: string): string {
  return `Invalid repository "${repo}". Expected 'owner/repo' using letters, digits, '.', '_' or '-' ('.' and '..' are not valid as a whole owner or repo name).`;
}
