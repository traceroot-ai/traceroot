"""Produce the standalone Compose file and a matching guarded installer."""

import argparse
import re
import tarfile
from pathlib import Path
from tempfile import TemporaryDirectory

import yaml

COMPOSE = "docker-compose.selfhost.yml"
IMAGE = "ghcr.io/traceroot-ai/traceroot-{}:${{TRACEROOT_VERSION:-{}}}"


def compose(version: str) -> str:
    """Derive deployment settings from source Compose without resolving secrets."""
    model = yaml.safe_load(Path("docker-compose.prod.yml").read_text())
    services = model["services"]
    del services["billing"]
    for name, service in services.items():
        if "build" in service:
            del service["build"]
            image = "migrate-postgres" if name in {"migrate", "rotate-encryption-key"} else name
            service["image"] = IMAGE.format(image, version)
        env = service.get("environment", {})
        if "ENABLE_BILLING" in env:
            env["ENABLE_BILLING"] = "${ENABLE_BILLING:-false}"
    services["rest"]["environment"]["CORS_ORIGINS"] = (
        '${CORS_ORIGINS:-["${NEXT_PUBLIC_APP_URL:-http://localhost:3000}"]}'
    )
    services["agent"]["profiles"] = ["agent"]
    model["volumes"].update({"bootstrap": {}, "users": {}})
    services["bootstrap-files"] = {
        "image": services["migrate-clickhouse"]["image"],
        "volumes": ["bootstrap:/files", "users:/users"],
        "entrypoint": [
            "sh",
            "-ec",
            "cp /bootstrap/*.xml /users/ && cp /bootstrap/*.sql /bootstrap/*.json /files/",
        ],
    }
    for name in ("clickhouse", "clickhouse-init", "minio-init"):
        service = services[name]
        service["depends_on"]["bootstrap-files"] = {"condition": "service_completed_successfully"}
        mounts = [v for v in service["volumes"] if not v.startswith("./")]
        mounts.append(
            "users:/etc/clickhouse-server/users.d"
            if name == "clickhouse"
            else "bootstrap:/bootstrap:ro"
        )
        service["volumes"] = mounts
    return (
        "# The optional agent profile mounts the root-equivalent Docker socket.\n"
        "# For remote SANDBOX_PROVIDER backends remove the socket mount.\n"
        + yaml.safe_dump(model, sort_keys=False, width=4096)
    )


def package() -> None:
    """Bundle the same key management recipes used in the source installation."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--version", default="latest", help="Release image tag without the leading v"
    )
    version = parser.parse_args().version
    if not re.fullmatch(r"latest|[0-9]+\.[0-9]+\.[0-9]+(?:-rc\.[0-9]+)?", version):
        parser.error("expected X.Y.Z or X.Y.Z-rc.N")
    Path(COMPOSE).write_text(compose(version))
    make = Path("Makefile").read_text()
    definitions = make[make.index("REQUIRED_SECRETS :=") : make.index("# Only vX.Y.Z")]
    recipes = make[make.index("env-secrets:\n") : make.index("## Self-hosting on")]
    with TemporaryDirectory() as tmp, tarfile.open("selfhost.tar.gz", "w:gz") as archive:
        root = Path(tmp)
        (root / "Makefile").write_text(
            "export ROTATE_INSTALL := image\n"
            ".PHONY: env-secrets env-secrets-unlocked rotate-encryption-key prod-lite\n"
            + definitions
            + recipes
            + "prod-lite: env-secrets\n"
            + "\t@sh scripts/with-key-lock.sh docker compose -f "
            + COMPOSE
            + " up -d\n"
        )
        (root / ".env.example").write_text("ENABLE_BILLING=false\n")
        for name in ("Makefile", ".env.example"):
            archive.add(root / name, arcname=name)
        archive.add(COMPOSE)
        for script in ("rotate-encryption-key", "key-state", "with-key-lock", "env-value"):
            archive.add(f"scripts/{script}.sh")


if __name__ == "__main__":
    package()
