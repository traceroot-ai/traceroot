// A migration waiting for an exclusive lock can queue application traffic behind it.
// Explicit operator options come last and retain precedence in PostgreSQL.
const url = URL.parse(process.env.DATABASE_URL);
if (url) {
  const options = url.searchParams.get("options");
  url.searchParams.set("options", ["-c lock_timeout=5s", options].filter(Boolean).join(" "));
  process.env.DATABASE_URL = url.href;
}
