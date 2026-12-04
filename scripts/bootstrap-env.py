#!/usr/bin/env python3
"""Create a private local .env populated with unique development secrets."""

from __future__ import annotations

import os
import re
import secrets
import subprocess
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
TEMPLATE = ROOT / ".env.example"
ENV_FILE = ROOT / ".env"
ADMIN_PASSWORD_FILE = ROOT / ".nodered-admin-password"


def main() -> int:
    if ENV_FILE.exists() or ADMIN_PASSWORD_FILE.exists():
        print(
            "A local environment or editor password file already exists; refusing to overwrite secrets.",
            file=sys.stderr,
        )
        return 1

    admin_password = "admin"
    try:
        result = subprocess.run(
            [
                "docker",
                "run",
                "--rm",
                "-i",
                "--entrypoint",
                "node",
                "nodered/node-red:4.0.9",
                "-e",
                "const bcrypt=require('bcryptjs');const fs=require('fs');process.stdout.write(bcrypt.hashSync(fs.readFileSync(0,'utf8').trim(),8));",
            ],
            input=f"{admin_password}\n",
            text=True,
            capture_output=True,
            check=True,
            timeout=30,
        )
    except (OSError, subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
        print(
            "Could not generate the Node-RED admin hash. Ensure Docker is running "
            "and the nodered/node-red:4.0.9 image can be pulled.",
            file=sys.stderr,
        )
        if isinstance(error, subprocess.CalledProcessError) and error.stderr:
            print(error.stderr.strip(), file=sys.stderr)
        return 1

    password_hash = result.stdout.strip().splitlines()[-1].strip()
    if not password_hash.startswith(("$2a$", "$2b$", "$2y$")):
        print("Node-RED did not return a valid bcrypt hash.", file=sys.stderr)
        return 1

    replacements = {
        "POSTGRES_PASSWORD": secrets.token_urlsafe(32),
        "EDGEX_POSTGRES_PASSWORD": secrets.token_urlsafe(32),
        "MQTT_SIMULATOR_PASSWORD": secrets.token_urlsafe(32),
        "MQTT_EDGEX_INGRESS_PASSWORD": secrets.token_urlsafe(32),
        "MQTT_EDGEX_DEVICE_PASSWORD": secrets.token_urlsafe(32),
        "MQTT_EDGEX_EXPORT_PASSWORD": secrets.token_urlsafe(32),
        "MQTT_EDGEX_NORMALIZER_PASSWORD": secrets.token_urlsafe(32),
        "MQTT_APP_PASSWORD": secrets.token_urlsafe(32),
        "SESSION_SECRET": secrets.token_urlsafe(48),
        "NODERED_CREDENTIAL_SECRET": secrets.token_urlsafe(48),
        "NODERED_ADMIN_HASH": password_hash,
    }
    content = TEMPLATE.read_text(encoding="utf-8")
    for key, value in replacements.items():
        content, count = re.subn(
            rf"^{re.escape(key)}=.*$",
            f"{key}={value}",
            content,
            count=1,
            flags=re.MULTILINE,
        )
        if count != 1:
            print(f"Expected exactly one {key} entry in .env.example.", file=sys.stderr)
            return 1

    descriptor = os.open(ENV_FILE, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as env_file:
        env_file.write(content)

    descriptor = os.open(
        ADMIN_PASSWORD_FILE, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600
    )
    with os.fdopen(descriptor, "w", encoding="utf-8") as password_file:
        password_file.write(f"{admin_password}\n")

    print("Created .env and .nodered-admin-password with mode 0600.")
    print("Local demo login for the Node-RED editor: admin / admin.")
    print("Do not use these demo credentials outside a loopback-only local setup.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
