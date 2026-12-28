"""Repairs can be switched on, and their worker tuned, on the prod compose stack.

docker-compose.prod.yml passes a container only the variables it lists. The web app,
the detector worker and the agent service each read the repair rollout switch and
project allowlist, so all three get both, off by default. The detector worker also
reads the dispatch tick, the reproduction and verification timeouts and their
concurrency; .env.example documents those with the worker's defaults
(frontend/worker/src/repairs/config.ts). The agent service also reads this deployment's
id, its Daytona organisation's tier, the model that writes candidates and the synthetic
fixture repositories, all empty by default. The web app asks the agent service which
repair stages it supports and reads retained evidence through the backend, so it gets
both addresses.
"""

from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]

WORKER_SETTINGS = {
    "REPAIR_DISPATCH_CRON": "*/15 * * * * *",
    "REPAIR_REPRODUCE_TIMEOUT_MS": "1200000",
    "REPAIR_REPRODUCE_CONCURRENCY": "2",
    "REPAIR_VERIFY_TIMEOUT_MS": "3000000",
    "REPAIR_VERIFY_CONCURRENCY": "1",
}

AGENT_SETTINGS = [
    "REPAIR_DEPLOYMENT_ID",
    "DAYTONA_ORGANIZATION_TIER",
    "REPAIR_CONTROLLER_MODEL",
    "REPAIR_FIXTURE_REPOSITORY_IDS",
]


@pytest.mark.parametrize("service", ["web", "detector", "agent"])
def test_repair_services_get_the_rollout_switch_off_by_default(compose_environment, service):
    env = compose_environment(service)
    assert env["REPAIR_ATTEMPTS_ENABLED"] == "${REPAIR_ATTEMPTS_ENABLED:-false}"
    assert env["REPAIR_ATTEMPTS_PROJECT_IDS"] == "${REPAIR_ATTEMPTS_PROJECT_IDS:-}"


@pytest.mark.parametrize("name", sorted(WORKER_SETTINGS))
def test_detector_gets_the_repair_worker_settings_with_their_defaults(compose_environment, name):
    assert compose_environment("detector")[name] == f"${{{name}:-{WORKER_SETTINGS[name]}}}"


@pytest.mark.parametrize("name", AGENT_SETTINGS)
def test_agent_gets_the_repair_sandbox_settings_env_example_documents(compose_environment, name):
    assert compose_environment("agent")[name] == f"${{{name}:-}}"
    lines = (ROOT / ".env.example").read_text().splitlines()
    assert any(line.startswith((f"# {name}=", f"{name}=")) for line in lines)


def test_fixture_repositories_default_to_none():
    # Empty means no repository gets a candidate while the sandbox can reach GitHub.
    lines = (ROOT / ".env.example").read_text().splitlines()
    assert any(line.startswith("# REPAIR_FIXTURE_REPOSITORY_IDS= ") for line in lines)


def test_web_reaches_the_agent_service_and_the_backend_for_repairs(compose_environment):
    env = compose_environment("web")
    assert env["AGENT_SERVICE_URL"] == "http://agent:8100"
    assert env["BACKEND_INTERNAL_URL"] == "http://rest:8000"
    assert "INTERNAL_API_SECRET" in env


def test_env_example_turns_repairs_off_and_allows_no_project():
    example = (ROOT / ".env.example").read_text()
    assert "\nREPAIR_ATTEMPTS_ENABLED=false\n" in example
    assert "\nREPAIR_ATTEMPTS_PROJECT_IDS=\n" in example


@pytest.mark.parametrize("name", sorted(WORKER_SETTINGS))
def test_env_example_lists_the_repair_worker_setting_with_its_default(name):
    value = WORKER_SETTINGS[name]
    shown = f'"{value}"' if " " in value else value
    lines = (ROOT / ".env.example").read_text().splitlines()
    assert any(line.startswith(f"# {name}={shown} ") for line in lines)


def test_repair_comments_describe_the_whole_attempt_not_only_reproduction():
    example = (ROOT / ".env.example").read_text()
    repairs = example[example.index("# --- Repairs ---") :]
    repairs = repairs[: repairs.index("REPAIR_ATTEMPTS_ENABLED=")]
    for stage in ("reproducing", "verifying", "approving", "pull"):
        assert stage in repairs
    compose = (ROOT / "docker-compose.prod.yml").read_text()
    detector = compose[compose.index("REPAIR_EVIDENCE_SCHEDULER_ENABLED: ") :]
    detector = detector[: detector.index("REPAIR_ATTEMPTS_ENABLED")]
    for stage in ("reproduces", "verifies", "approval", "pull request"):
        assert stage in detector


def test_self_hosted_repairs_are_documented_as_unsupported_and_docker_as_refused():
    example = (ROOT / ".env.example").read_text()
    repairs = example[example.index("# --- Repairs ---") :]
    assert "Self-hosted repairs are not supported yet" in repairs
    assert "refuses Docker for real" in repairs
    compose = (ROOT / "docker-compose.prod.yml").read_text()
    agent = compose[compose.index("SMOL_CLOUD_TOKEN") :]
    agent = agent[: agent.index("REPAIR_ATTEMPTS_PROJECT_IDS")]
    assert "Self-hosted repairs are not supported yet" in agent
    assert "refuses for real" in agent
