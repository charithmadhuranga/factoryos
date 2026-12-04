import importlib.util
import os
import subprocess
from pathlib import Path

import pytest


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "bootstrap-env.py"
SPEC = importlib.util.spec_from_file_location("bootstrap_env", SCRIPT)
bootstrap_env = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bootstrap_env)


BCRYPT_HASH = "$2b$12$012345678901234567890uABCDEFGHijklmNOPQRSTuvwxyzabcdefg"


@pytest.fixture
def local_paths(tmp_path, monkeypatch):
    template = tmp_path / ".env.example"
    template.write_text(
        "\n".join(
            [
                "POSTGRES_PASSWORD=",
                "EDGEX_POSTGRES_PASSWORD=",
                "MQTT_SIMULATOR_PASSWORD=",
                "MQTT_EDGEX_INGRESS_PASSWORD=",
                "MQTT_EDGEX_DEVICE_PASSWORD=",
                "MQTT_EDGEX_EXPORT_PASSWORD=",
                "MQTT_EDGEX_NORMALIZER_PASSWORD=",
                "MQTT_APP_PASSWORD=",
                "SESSION_SECRET=",
                "NODERED_CREDENTIAL_SECRET=",
                "NODERED_ADMIN_HASH=",
                "NODERED_ADMIN_USER=admin",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    env_file = tmp_path / ".env"
    password_file = tmp_path / ".nodered-admin-password"
    monkeypatch.setattr(bootstrap_env, "ROOT", tmp_path)
    monkeypatch.setattr(bootstrap_env, "TEMPLATE", template)
    monkeypatch.setattr(bootstrap_env, "ENV_FILE", env_file)
    monkeypatch.setattr(bootstrap_env, "ADMIN_PASSWORD_FILE", password_file)
    return env_file, password_file


def test_bootstrap_creates_private_secrets_and_local_demo_credentials(
    local_paths, monkeypatch
):
    env_file, password_file = local_paths
    captured_input = []

    def fake_run(*args, **kwargs):
        captured_input.append(kwargs["input"])
        return subprocess.CompletedProcess(args[0], 0, stdout=f"Password:\n{BCRYPT_HASH}\n")

    monkeypatch.setattr(bootstrap_env.subprocess, "run", fake_run)

    assert bootstrap_env.main() == 0
    env = dict(
        line.split("=", 1)
        for line in env_file.read_text(encoding="utf-8").splitlines()
        if "=" in line
    )
    password = password_file.read_text(encoding="utf-8").strip()

    assert env["NODERED_ADMIN_HASH"] == BCRYPT_HASH
    assert env["NODERED_ADMIN_USER"] == "admin"
    assert captured_input == ["admin\n"]
    assert password == "admin"
    assert all(
        env[key]
        for key in (
            "POSTGRES_PASSWORD",
            "EDGEX_POSTGRES_PASSWORD",
            "MQTT_SIMULATOR_PASSWORD",
            "MQTT_EDGEX_INGRESS_PASSWORD",
            "MQTT_EDGEX_DEVICE_PASSWORD",
            "MQTT_EDGEX_EXPORT_PASSWORD",
            "MQTT_EDGEX_NORMALIZER_PASSWORD",
            "MQTT_APP_PASSWORD",
            "SESSION_SECRET",
            "NODERED_CREDENTIAL_SECRET",
        )
    )
    assert len({env[key] for key in env if key.endswith("PASSWORD")}) == 8
    assert os.stat(env_file).st_mode & 0o777 == 0o600
    assert os.stat(password_file).st_mode & 0o777 == 0o600


@pytest.mark.parametrize("existing", ["env", "password"])
def test_bootstrap_refuses_to_overwrite_existing_secrets(
    local_paths, monkeypatch, existing, capsys
):
    env_file, password_file = local_paths
    target = env_file if existing == "env" else password_file
    target.write_text("keep-me\n", encoding="utf-8")
    monkeypatch.setattr(
        bootstrap_env.subprocess,
        "run",
        lambda *args, **kwargs: pytest.fail("Docker must not run when files exist"),
    )

    assert bootstrap_env.main() == 1
    assert target.read_text(encoding="utf-8") == "keep-me\n"
    assert "refusing to overwrite" in capsys.readouterr().err


def test_bootstrap_does_not_create_partial_files_when_hashing_fails(
    local_paths, monkeypatch, capsys
):
    env_file, password_file = local_paths

    def fail_run(*args, **kwargs):
        raise subprocess.CalledProcessError(1, args[0], stderr="Docker unavailable")

    monkeypatch.setattr(bootstrap_env.subprocess, "run", fail_run)

    assert bootstrap_env.main() == 1
    assert not env_file.exists()
    assert not password_file.exists()
    assert "Docker unavailable" in capsys.readouterr().err


def test_bootstrap_rejects_non_bcrypt_hash(local_paths, monkeypatch, capsys):
    env_file, password_file = local_paths
    monkeypatch.setattr(
        bootstrap_env.subprocess,
        "run",
        lambda *args, **kwargs: subprocess.CompletedProcess(args[0], 0, stdout="not-a-hash"),
    )

    assert bootstrap_env.main() == 1
    assert not env_file.exists()
    assert not password_file.exists()
    assert "valid bcrypt hash" in capsys.readouterr().err


def test_bootstrap_generates_policy_compliant_logins_and_private_credentials(local_paths, monkeypatch):
    env_file, _ = local_paths
    template = bootstrap_env.TEMPLATE
    template.write_text(
        template.read_text(encoding="utf-8")
        + "FACTORYOS_DB_APP_PASSWORD=\nFACTORYOS_ADMIN_USERNAME=admin\nFACTORYOS_ADMIN_PASSWORD=\n"
        + "FACTORYOS_SEED_DEMO_USERS=true\nFACTORYOS_ENGINEER_PASSWORD=\nFACTORYOS_OPERATOR_PASSWORD=\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(
        bootstrap_env.subprocess,
        "run",
        lambda *args, **kwargs: subprocess.CompletedProcess(args[0], 0, stdout=BCRYPT_HASH),
    )
    assert bootstrap_env.main() == 0
    env = bootstrap_env.parse_env(env_file.read_text(encoding="utf-8"))
    for key in ("FACTORYOS_ADMIN_PASSWORD", "FACTORYOS_ENGINEER_PASSWORD", "FACTORYOS_OPERATOR_PASSWORD"):
        value = env[key]
        assert len(value) >= 12 and any(c.isdigit() for c in value) and any(c.isalpha() for c in value)
    assert env["FACTORYOS_DB_APP_PASSWORD"]
    credentials = env_file.parent / ".demo-credentials"
    assert os.stat(credentials).st_mode & 0o777 == 0o600
    text = credentials.read_text(encoding="utf-8")
    assert f"admin / {env['FACTORYOS_ADMIN_PASSWORD']}" in text
    assert f"operator / {env['FACTORYOS_OPERATOR_PASSWORD']}" in text


def test_upgrade_adds_missing_keys_without_touching_existing_secrets(local_paths):
    env_file, _ = local_paths
    env_file.write_text("POSTGRES_PASSWORD=keep-me\nMQTT_APP_PASSWORD=\n", encoding="utf-8")
    template = bootstrap_env.TEMPLATE
    template.write_text(
        template.read_text(encoding="utf-8") + "# app login\nFACTORYOS_DB_APP_PASSWORD=\nCOMPOSE_PROFILES=simulator\n",
        encoding="utf-8",
    )
    assert bootstrap_env.main(["--upgrade"]) == 0
    env = bootstrap_env.parse_env(env_file.read_text(encoding="utf-8"))
    assert env["POSTGRES_PASSWORD"] == "keep-me"
    assert env["MQTT_APP_PASSWORD"], "empty secrets are filled"
    assert env["FACTORYOS_DB_APP_PASSWORD"]
    assert env["COMPOSE_PROFILES"] == "simulator"
    assert os.stat(env_file).st_mode & 0o777 == 0o600
    assert bootstrap_env.main(["--upgrade"]) == 0
    assert bootstrap_env.parse_env(env_file.read_text(encoding="utf-8")) == env, "upgrade is idempotent"
