"""Two copies of the server may start together on an empty database, as a hosting service starts them."""

from __future__ import annotations

import threading

from mortgage.db import Database, all_rows
from mortgage.policy import rule_pack


def test_two_copies_can_load_the_rules_at_the_same_moment(database_url, monkeypatch):
    first, second = Database(database_url), Database(database_url)
    first.migrate()
    real, waiting = rule_pack.insert, threading.Event()

    def slow_insert(conn, table, row):  # hold the first copy between its check and its commit
        if threading.current_thread().name == "first":
            waiting.set()
            finished.wait(1)
        real(conn, table, row)

    monkeypatch.setattr(rule_pack, "insert", slow_insert)
    finished, errors = threading.Event(), []

    def load(db: Database) -> None:
        try:
            with db.tx() as conn:
                rule_pack.load_packs(conn)
        except Exception as error:
            errors.append(error)

    one = threading.Thread(target=load, args=(first,), name="first")
    one.start()
    assert waiting.wait(5)
    two = threading.Thread(target=lambda: (load(second), finished.set()), name="second")
    two.start()
    one.join(20), two.join(20)
    with first.read() as conn:
        assert len(all_rows(conn, "SELECT rule_pack_id FROM rule_pack")) == len(list(rule_pack.PACK_DIR.glob("*.json")))
    assert errors == []
    first.engine.dispose(), second.engine.dispose()
