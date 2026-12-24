"""Assertions shared by the migration and live ClickHouse public-view tests."""

import sqlglot
import sqlglot.expressions as exp
from sqlglot.optimizer.scope import traverse_scope

# The scope every project-bound scan in a public view starts with.
PROJECT_SCOPE = "project_id = {project_id:String}"

# The conjunct 020 appends to every project scope: the view argument must be the tenant
# in the query id that tenant_query_id() in rest/services/sql/service.py builds.
TENANT_CHECK = (
    "{project_id:String} = if("
    "match(initialQueryID(), '^.+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),"
    " substring(initialQueryID(), 1, length(initialQueryID()) - 37),"
    " NULL)"
)


def where_conjuncts(select: exp.Select) -> list[exp.Expression]:
    where = select.args.get("where")
    if where is None:
        return []
    return list(where.this.flatten()) if isinstance(where.this, exp.And) else [where.this]


def parse_predicate(text: str) -> exp.Expression:
    return sqlglot.parse_one(f"SELECT 1 WHERE {text}", read="clickhouse").args["where"].this


def table_scans(view: str, body: exp.Expression) -> list[exp.Select]:
    """Enumerate table reads before inspecting their WHERE predicates.

    A direct table read must have its own SELECT. Joins can combine subqueries
    after each input has applied the project filter and query-ID check.
    """
    scans = []
    for scope in traverse_scope(body):
        for table in scope.tables:
            if not table.db and table.name in scope.cte_sources:
                continue  # The CTE definition is checked in its own scope.
            select = scope.expression
            source = table.parent
            assert isinstance(select, exp.Select) and isinstance(source, exp.From), (
                f"{view}: read {table.name} in a separately scoped SELECT"
            )
            assert source.parent is select and not select.args.get("joins"), (
                f"{view}: scope {table.name} before joining it"
            )
            scans.append(select)
    assert scans, f"{view} has no table reads"
    return scans


def assert_scans_guarded(view: str, body: exp.Expression) -> None:
    project = parse_predicate(PROJECT_SCOPE)
    tenant = parse_predicate(TENANT_CHECK)
    scans = table_scans(view, body)
    for scan in scans:
        table = scan.args["from"].this.name
        conjuncts = where_conjuncts(scan)
        assert conjuncts and conjuncts[0] == project, f"{view}: missing project filter on {table}"
        assert conjuncts[-1] == tenant, f"{view}: missing tenant check on {table}"

    # Each read binds the project once for pruning and once in the tenant check.
    project_args = [p for p in body.find_all(exp.Placeholder) if p == project.expression]
    assert len(project_args) == 2 * len(scans), f"{view}: unexpected project argument usage"
