"""The prod compose worker can reach the web app, as the API service does.

The ingest worker reports to the web app that a project received traces
(worker/trace_activity.py). docker-compose.prod.yml passes a container only the
variables it lists, so the worker lists the web app's internal address and the
shared internal secret, with the values the API service gets.
"""

import pytest


@pytest.mark.parametrize("name", ["TRACEROOT_UI_URL", "INTERNAL_API_SECRET"])
def test_worker_gets_the_web_app_settings_the_api_gets(compose_environment, name):
    assert compose_environment("worker")[name] == compose_environment("rest")[name]


def test_worker_reaches_the_web_app_on_the_compose_network(compose_environment):
    assert compose_environment("worker")["TRACEROOT_UI_URL"] == "http://web:3000"


def test_worker_waits_until_postgres_migrations_finish(prod_services):
    # The worker selects regional_premium. On an upgrade it can dequeue spans
    # before that column exists, and those spans are stored with no cost.
    migrate = prod_services["worker"]["depends_on"]["migrate"]
    assert migrate["condition"] == "service_completed_successfully"
