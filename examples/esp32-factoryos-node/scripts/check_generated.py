# PlatformIO pre-build check: the firmware needs headers generated from the
# FactoryOS machine registry and the private .env.
Import("env")  # noqa: F821  (provided by PlatformIO)

import os

include_dir = os.path.join(env.subst("$PROJECT_DIR"), "include")  # noqa: F821
missing = [
    name
    for name in ("device_config.h", "device_secrets.h")
    if not os.path.exists(os.path.join(include_dir, name))
]
if missing:
    raise SystemExit(
        "Missing generated header(s): "
        + ", ".join(missing)
        + ". Build with `make esp32-build` from the repository root "
        "(or run: python3 scripts/generate_config.py)."
    )
