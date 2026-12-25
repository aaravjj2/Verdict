"""`tools/provision_workspace.py` as QUICKSTART describes it: with no settings, and with the shipped `.env` template."""
from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys

from mortgage.db import ROOT


def provision(tmp_path, **settings):
    env = {k: v for k, v in os.environ.items() if k not in ("DEMO_MODE", "DATABASE_URL", "ENV_FILE")}
    env |= {"PYTHONPATH": str(ROOT / "src"), "ENV_FILE": str(tmp_path / "none"), **settings}
    return subprocess.run([sys.executable, str(ROOT / "tools" / "provision_workspace.py"), "Office"], cwd=tmp_path,
                          env=env, capture_output=True, text=True, timeout=60)


def test_it_works_without_demo_mode_being_set(tmp_path):
    result = provision(tmp_path, DATABASE_URL=f"sqlite:///{tmp_path / 'v.db'}")
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["administrator_invitation"]


def test_it_opens_the_database_the_env_template_names(tmp_path):
    (tmp_path / ".env").write_text((ROOT / ".env.example").read_text(encoding="utf-8"), encoding="utf-8")
    (tmp_path / "var" / "data").mkdir(parents=True)
    result = provision(tmp_path, ENV_FILE=str(tmp_path / ".env"))
    assert result.returncode == 0, result.stderr
    with sqlite3.connect(tmp_path / "var" / "data" / "verdict.db") as db:
        assert db.execute("SELECT count(*) FROM tenant WHERE operation_mode = 'workspace'").fetchone() == (1,)


def test_every_line_of_the_env_template_is_a_setting_or_a_comment():
    for line in (ROOT / ".env.example").read_text(encoding="utf-8").splitlines():
        assert not line.strip() or line.startswith("#") or "=" in line, line


def test_demo_mode_is_still_refused(tmp_path):
    result = provision(tmp_path, DATABASE_URL=f"sqlite:///{tmp_path / 'v.db'}", DEMO_MODE="true")
    assert result.returncode != 0 and "requires DEMO_MODE=false" in result.stderr
