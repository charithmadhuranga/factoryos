import os
import shutil
import subprocess
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parents[1]
NODE = shutil.which("node")


@pytest.mark.skipif(NODE is None, reason="Node.js is not installed")
def test_settings_file_has_valid_javascript_syntax():
    subprocess.run(
        [NODE, "--check", "nodered/settings.js"],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
    )


@pytest.mark.skipif(NODE is None, reason="Node.js is not installed")
def test_settings_fail_fast_if_editor_secrets_are_missing():
    result = subprocess.run(
        [NODE, "-e", "require('./nodered/settings.js')"],
        cwd=ROOT,
        env={"PATH": os.environ.get("PATH", "")},
        capture_output=True,
        text=True,
    )
    assert result.returncode != 0
    assert "Missing required Node-RED settings" in result.stderr


@pytest.mark.skipif(NODE is None, reason="Node.js is not installed")
def test_settings_enable_separate_node_red_editor_authentication():
    env = {
        **os.environ,
        "NODERED_ADMIN_USER": "factory_admin",
        "NODERED_ADMIN_HASH": "$2b$12$012345678901234567890uABCDEFGHijklmNOPQRSTuvwxyzabcdefg",
        "NODERED_CREDENTIAL_SECRET": "test-only-credential-secret",
    }
    script = """
        const settings = require('./nodered/settings.js');
        if (settings.adminAuth.type !== 'credentials') process.exit(1);
        if (settings.adminAuth.users[0].username !== 'factory_admin') process.exit(2);
        if (settings.adminAuth.users[0].permissions[0] !== '*') process.exit(3);
        if (!settings.credentialSecret) process.exit(4);
    """
    subprocess.run(
        [NODE, "-e", script],
        cwd=ROOT,
        env=env,
        check=True,
        capture_output=True,
        text=True,
    )
