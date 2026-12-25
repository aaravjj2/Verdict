#!/usr/bin/env python3
"""Operator provisioning for the integrated workspace: one organization and its first administrator.

This is the same call the CLI makes (`python -m mortgage.organizations`). Everything after it — enrolling the
administrator, inviting staff, accepting invitations — happens through the product's own screens.

Usage: python tools/provision_workspace.py ["Synthetic closing office"]
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

from serve import load_dotenv

from mortgage.db import ROOT, Database, Settings
from mortgage.organizations import initialize
from mortgage.services import accounts


def main() -> None:
    name = sys.argv[1] if len(sys.argv) > 1 else "Synthetic closing office"
    # The same settings tools/serve.py starts with, so both open the same database.
    load_dotenv(Path(os.environ.get("ENV_FILE", ROOT / ".env")))
    os.environ.setdefault("DEMO_MODE", "false")
    settings = Settings.from_env()
    if settings.demo_mode:
        sys.exit("provisioning requires DEMO_MODE=false")
    db = Database(settings.database_url)
    db.migrate()
    org = initialize(db, name)
    admin = accounts.bootstrap_admin(db, org["tenant_id"], "admin", "Synthetic Administrator")
    print(json.dumps({"organization": org, "administrator_invitation": admin["invitation_code"],
                      "principal_id": admin["principal_id"]}, indent=2))
    db.engine.dispose()


if __name__ == "__main__":
    main()
