"""Two server processes start together on one new SQLite file (the container runs two)."""
import sqlite3
from threading import Timer

from mortgage.db import Database, one


def test_a_new_file_that_another_process_is_setting_up_is_waited_for(tmp_path):
    path = tmp_path / "new.db"
    other = sqlite3.connect(path, isolation_level=None, check_same_thread=False)
    other.execute("CREATE TABLE started (x)")
    other.execute("BEGIN IMMEDIATE")  # what switching the file to write-ahead logging does; SQLite does not wait for it
    release = Timer(0.3, other.rollback)
    release.start()
    db = Database(f"sqlite:///{path}")
    try:
        with db.read() as conn:
            assert one(conn, "PRAGMA journal_mode")["journal_mode"] == "wal"
    finally:
        release.join()
        other.close()
        db.engine.dispose()
