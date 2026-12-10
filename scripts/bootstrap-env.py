#!/usr/bin/env python3
"""Create (or upgrade) a private local .env populated with unique secrets.

    python3 scripts/bootstrap-env.py            # first run: create .env
    python3 scripts/bootstrap-env.py --upgrade  # add keys introduced since .env was created

Generated dashboard logins are written to .demo-credentials (mode 0600, gitignored),
never printed to logs.
"""

from __future__ import annotations

import os
import re
import secrets
import string
import subprocess
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
TEMPLATE = ROOT / ".env.example"
ENV_FILE = ROOT / ".env"
ADMIN_PASSWORD_FILE = ROOT / ".nodered-admin-password"

# Infrastructure secrets: random tokens.
TOKEN_KEYS = {
    "POSTGRES_PASSWORD": 32,
    "EDGEX_POSTGRES_PASSWORD": 32,
    "MQTT_SIMULATOR_PASSWORD": 32,
    "MQTT_EDGEX_INGRESS_PASSWORD": 32,
    "MQTT_EDGEX_DEVICE_PASSWORD": 32,
    "MQTT_EDGEX_EXPORT_PASSWORD": 32,
    "MQTT_EDGEX_NORMALIZER_PASSWORD": 32,
    "MQTT_APP_PASSWORD": 32,
    "FACTORYOS_DB_APP_PASSWORD": 32,
    "SESSION_SECRET": 48,
    "NODERED_CREDENTIAL_SECRET": 48,
    # External device simulators (compose.esp32.yaml); unused unless that overlay is on.
    "MQTT_DEVICE_PASSWORD": 32,
}
# Dashboard logins: typeable passwords that satisfy the application policy.
LOGIN_KEYS = {
    "FACTORYOS_ADMIN_PASSWORD": ("FACTORYOS_ADMIN_USERNAME", "admin", "Administrator"),
    "FACTORYOS_ENGINEER_PASSWORD": (None, "engineer", "Engineer"),
    "FACTORYOS_OPERATOR_PASSWORD": (None, "operator", "Operator"),
}
REQUIRED_KEYS = tuple(list(TOKEN_KEYS)[:8]) + ("SESSION_SECRET", "NODERED_CREDENTIAL_SECRET", "NODERED_ADMIN_HASH")


def login_password() -> str:
    alphabet = string.ascii_letters + string.digits
    while True:
        value = "-".join("".join(secrets.choice(alphabet) for _ in range(5)) for _ in range(3))
        if re.search(r"[A-Za-z]", value) and re.search(r"\d", value):
            return value


def parse_env(text: str) -> dict[str, str]:
    values = {}
    for line in text.splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            key, value = line.split("=", 1)
            values[key.strip()] = value
    return values


def set_key(content: str, key: str, value: str) -> tuple[str, int]:
    return re.subn(rf"^{re.escape(key)}=.*$", lambda _: f"{key}={value}", content, count=1, flags=re.MULTILINE)


def write_private(path: Path, text: str, *, exclusive: bool) -> None:
    flags = os.O_WRONLY | os.O_CREAT | (os.O_EXCL if exclusive else os.O_TRUNC)
    descriptor = os.open(path, flags, 0o600)
    os.fchmod(descriptor, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
        handle.write(text)


def editor_hash(password: str) -> str | None:
    try:
        result = subprocess.run(
            [
                "docker", "run", "--rm", "-i", "--entrypoint", "node", "nodered/node-red:4.0.9", "-e",
                "const bcrypt=require('bcryptjs');const fs=require('fs');process.stdout.write(bcrypt.hashSync(fs.readFileSync(0,'utf8').trim(),8));",
            ],
            input=f"{password}\n",
            text=True,
            capture_output=True,
            check=True,
            timeout=60,
        )
    except (OSError, subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
        print(
            "Could not generate the Node-RED admin hash. Ensure Docker is running "
            "and the nodered/node-red:4.0.9 image can be pulled.",
            file=sys.stderr,
        )
        if isinstance(error, subprocess.CalledProcessError) and error.stderr:
            print(error.stderr.strip(), file=sys.stderr)
        return None
    password_hash = result.stdout.strip().splitlines()[-1].strip() if result.stdout.strip() else ""
    if not password_hash.startswith(("$2a$", "$2b$", "$2y$")):
        print("Node-RED did not return a valid bcrypt hash.", file=sys.stderr)
        return None
    return password_hash


def credentials_text(env: dict[str, str], editor_password: str | None) -> str:
    lines = [
        "# FactoryOS local demo credentials (generated; keep private, never commit).",
        "# Dashboard: http://127.0.0.1:" + env.get("HTTP_PORT", "8080") + "/",
    ]
    for key, (user_key, default_user, role) in LOGIN_KEYS.items():
        if env.get(key):
            username = env.get(user_key, default_user) if user_key else default_user
            if key != "FACTORYOS_ADMIN_PASSWORD" and env.get("FACTORYOS_SEED_DEMO_USERS", "false") != "true":
                continue
            lines.append(f"{role:<14} {username} / {env[key]}")
    if editor_password:
        lines.append("# Node-RED editor (loopback only): http://127.0.0.1:" + env.get("NODERED_PORT", "1880") + "/")
        lines.append(f"{'Flow editor':<14} {env.get('NODERED_ADMIN_USER', 'admin')} / {editor_password}")
    return "\n".join(lines) + "\n"


def create() -> int:
    if ENV_FILE.exists() or ADMIN_PASSWORD_FILE.exists():
        print(
            "A local environment or editor password file already exists; refusing to overwrite secrets. "
            "Use --upgrade to add new keys.",
            file=sys.stderr,
        )
        return 1

    admin_password = "admin"
    password_hash = editor_hash(admin_password)
    if not password_hash:
        return 1

    content = TEMPLATE.read_text(encoding="utf-8")
    values = {key: secrets.token_urlsafe(size) for key, size in TOKEN_KEYS.items()}
    values.update({key: login_password() for key in LOGIN_KEYS})
    values["NODERED_ADMIN_HASH"] = password_hash
    for key, value in values.items():
        content, count = set_key(content, key, value)
        if count != 1 and key in REQUIRED_KEYS:
            print(f"Expected exactly one {key} entry in .env.example.", file=sys.stderr)
            return 1

    write_private(ENV_FILE, content, exclusive=True)
    write_private(ADMIN_PASSWORD_FILE, f"{admin_password}\n", exclusive=True)
    write_private(ENV_FILE.parent / ".demo-credentials", credentials_text(parse_env(content), admin_password), exclusive=False)

    print("Created .env, .nodered-admin-password, and .demo-credentials with mode 0600.")
    print("Dashboard and editor logins are in .demo-credentials (run: make credentials).")
    print("Do not use these demo credentials outside a loopback-only local setup.")
    return 0


def upgrade() -> int:
    if not ENV_FILE.exists():
        print("No .env to upgrade. Run without --upgrade first.", file=sys.stderr)
        return 1
    current = ENV_FILE.read_text(encoding="utf-8")
    existing = parse_env(current)
    template_lines = TEMPLATE.read_text(encoding="utf-8").splitlines()
    additions: list[str] = []
    added: list[str] = []
    pending_comments: list[str] = []
    for line in template_lines:
        if line.lstrip().startswith("#") or not line.strip():
            pending_comments.append(line)
            continue
        key, default = line.split("=", 1)
        if key in existing:
            pending_comments = []
            continue
        if key in TOKEN_KEYS:
            value = secrets.token_urlsafe(TOKEN_KEYS[key])
        elif key in LOGIN_KEYS:
            value = login_password()
        else:
            value = default
        additions.extend([c for c in pending_comments if c.strip()])
        additions.append(f"{key}={value}")
        added.append(key)
        pending_comments = []
    # Fill required secrets that exist but are empty.
    for key in list(TOKEN_KEYS) + list(LOGIN_KEYS):
        if key in existing and not existing[key]:
            value = secrets.token_urlsafe(TOKEN_KEYS[key]) if key in TOKEN_KEYS else login_password()
            current, _ = set_key(current, key, value)
            added.append(key)
    if not added:
        print(".env already has every key in .env.example.")
    else:
        if additions:
            current = current.rstrip("\n") + "\n\n# Added by bootstrap-env.py --upgrade\n" + "\n".join(additions) + "\n"
        write_private(ENV_FILE, current, exclusive=False)
        print(f"Added or filled {len(added)} key(s): {', '.join(sorted(set(added)))}")
    editor_password = ADMIN_PASSWORD_FILE.read_text(encoding="utf-8").strip() if ADMIN_PASSWORD_FILE.exists() else None
    write_private(ENV_FILE.parent / ".demo-credentials", credentials_text(parse_env(current), editor_password), exclusive=False)
    print("Updated .demo-credentials (mode 0600).")
    return 0


def main(argv: list[str] | tuple[str, ...] = ()) -> int:
    args = list(argv)
    if args == ["--upgrade"]:
        return upgrade()
    if args:
        print(__doc__, file=sys.stderr)
        return 2
    return create()


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
