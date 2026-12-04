import os
import subprocess
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parents[1]
RUN_INTEGRATION = os.environ.get("FACTORYOS_RUN_INTEGRATION") == "1"


@pytest.mark.integration
@pytest.mark.skipif(
    not RUN_INTEGRATION,
    reason="set FACTORYOS_RUN_INTEGRATION=1 to start Docker services",
)
def test_infrastructure_stack_smoke():
    subprocess.run(
        [str(ROOT / "scripts" / "smoke-test.sh")],
        cwd=ROOT,
        check=True,
        timeout=600,
    )
