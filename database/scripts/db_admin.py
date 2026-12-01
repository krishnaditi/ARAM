#!/usr/bin/env python3
"""ARAM database admin: check, migrate and wipe the hosted (Supabase) database.

Reads DATABASE_URL from the environment or backend/.env. Run it with the backend's
virtualenv, which already has psycopg:

    backend/.venv/bin/python database/scripts/db_admin.py status
    backend/.venv/bin/python database/scripts/db_admin.py migrate
    backend/.venv/bin/python database/scripts/db_admin.py wipe-users          # asks you to type WIPE
    backend/.venv/bin/python database/scripts/db_admin.py wipe-users --yes    # no prompt
    backend/.venv/bin/python database/scripts/db_admin.py keepalive https://aram-api-5g3z.onrender.com/health
    backend/.venv/bin/python database/scripts/db_admin.py keepalive --off

Applied migrations are recorded in supabase_migrations.schema_migrations, the same table
the Supabase CLI uses, so `supabase migration list` agrees with this script.

If a database already has the schema but nothing recorded (it was set up by pasting SQL
into the dashboard), `migrate --baseline 0011` marks 0001-0011 as applied without running
them, then applies anything newer.
"""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path
from urllib.parse import urlsplit

import psycopg
from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
MIGRATIONS = ROOT / "supabase" / "migrations"


def connect() -> psycopg.Connection:
    load_dotenv(ROOT.parent / "backend" / ".env")
    url = os.getenv("DATABASE_URL", "").strip()
    if not url:
        sys.exit("DATABASE_URL is not set (environment or backend/.env).")
    parts = urlsplit(url)
    print(f"Database: {parts.hostname}:{parts.port or 5432}{parts.path}  (user {parts.username})")
    return psycopg.connect(url, connect_timeout=15, prepare_threshold=None, autocommit=True)


def migration_files() -> list[tuple[str, str, Path]]:
    out = []
    for path in sorted(MIGRATIONS.glob("*.sql")):
        version, _, name = path.stem.partition("_")
        out.append((version, name, path))
    return out


def ensure_tracking(conn: psycopg.Connection) -> None:
    conn.execute("create schema if not exists supabase_migrations")
    conn.execute(
        "create table if not exists supabase_migrations.schema_migrations "
        "(version text primary key, statements text[], name text)"
    )


def applied_versions(conn: psycopg.Connection) -> set[str]:
    exists = conn.execute("select to_regclass('supabase_migrations.schema_migrations')").fetchone()[0]
    if not exists:
        return set()
    return {r[0] for r in conn.execute("select version from supabase_migrations.schema_migrations")}


def table_exists(conn: psycopg.Connection, name: str) -> bool:
    return conn.execute("select to_regclass(%s)", (f"public.{name}",)).fetchone()[0] is not None


def counts(conn: psycopg.Connection) -> dict[str, int]:
    out = {}
    if table_exists(conn, "child"):
        out["students (child)"] = conn.execute("select count(*) from child").fetchone()[0]
    if table_exists(conn, "app_user"):
        for role, n in conn.execute("select role::text, count(*) from app_user group by role order by role"):
            out[f"app_user role={role}"] = n
    if table_exists(conn, "session"):
        out["sessions"] = conn.execute("select count(*) from session").fetchone()[0]
    return out


def cmd_status(_args: argparse.Namespace) -> None:
    with connect() as conn:
        print("Postgres:", conn.execute("show server_version").fetchone()[0])
        applied = applied_versions(conn)
        print("\nMigrations:")
        for version, name, _ in migration_files():
            print(f"  [{'x' if version in applied else ' '}] {version}_{name}")
        if not applied and table_exists(conn, "child"):
            print("\n  NOTE: schema exists but no migrations are recorded. See `migrate --baseline`.")
        print("\nRows:")
        for k, v in counts(conn).items() or [("(no ARAM tables yet)", "")]:
            print(f"  {k}: {v}")


def cmd_migrate(args: argparse.Namespace) -> None:
    with connect() as conn:
        ensure_tracking(conn)
        applied = applied_versions(conn)
        if not applied and table_exists(conn, "child") and not args.baseline:
            sys.exit(
                "The schema already exists but no migrations are recorded, so it is unclear which "
                "ones ran. Re-run with --baseline <last version already applied> (e.g. 0011)."
            )
        for version, name, path in migration_files():
            if version in applied:
                continue
            if args.baseline and version <= args.baseline:
                conn.execute(
                    "insert into supabase_migrations.schema_migrations (version, name) values (%s, %s)",
                    (version, name),
                )
                print(f"  baselined {version}_{name} (not run)")
                continue
            sql = path.read_text()
            print(f"  applying  {version}_{name} ...", end=" ", flush=True)
            # One transaction per file: a failure leaves that migration unapplied, not half-applied.
            with conn.transaction():
                conn.execute(sql)
                conn.execute(
                    "insert into supabase_migrations.schema_migrations (version, name, statements) values (%s, %s, %s)",
                    (version, name, [sql]),
                )
            print("ok")
        print("Migrations up to date.")


def cmd_wipe_users(args: argparse.Namespace) -> None:
    """Deletes every student and every staff account, and everything tied to them
    (sessions, consents, flags, faces, audit log). Keeps the admin login and the schema."""
    with connect() as conn:
        if not table_exists(conn, "child"):
            sys.exit("No ARAM tables in this database. Run `migrate` first.")
        before = counts(conn)
        print("\nCurrently:")
        for k, v in before.items():
            print(f"  {k}: {v}")
        if not args.yes:
            if input("\nThis permanently deletes ALL students and staff. Type WIPE to continue: ").strip() != "WIPE":
                sys.exit("Cancelled. Nothing was changed.")
        with conn.transaction():
            # Every student table references child or app_user with ON DELETE CASCADE.
            conn.execute("delete from child")
            conn.execute("delete from app_user where role <> 'admin'")
            if table_exists(conn, "audit_log"):
                conn.execute("delete from audit_log")
        print("\nAfter:")
        for k, v in counts(conn).items():
            print(f"  {k}: {v}")
        print("Done. The admin login is kept.")


KEEPALIVE_JOB = "aram-keepalive"


def cmd_keepalive(args: argparse.Namespace) -> None:
    """Schedules (or removes) a job INSIDE Supabase that GETs the API every 10 minutes.

    Render's free plan sleeps after 15 idle minutes; a request every 10 keeps it awake.
    Pointing it at /health, which queries the database, also keeps the free Supabase
    project from pausing for inactivity. pg_cron + pg_net are built into Supabase, so no
    outside monitoring service is needed.
    """
    with connect() as conn:
        conn.execute("create extension if not exists pg_cron")
        conn.execute("create extension if not exists pg_net with schema extensions")
        if args.off:
            if conn.execute("select 1 from cron.job where jobname = %s", (KEEPALIVE_JOB,)).fetchone():
                conn.execute("select cron.unschedule(%s)", (KEEPALIVE_JOB,))
            print("Keep-alive ping removed.")
            return
        if not args.url or not args.url.startswith("https://"):
            sys.exit("Give the https URL to ping, e.g. https://aram-api-5g3z.onrender.com/health")
        # A cold start takes up to ~60 s; the long timeout lets the wake-up request finish.
        command = f"select net.http_get(url := '{args.url}', timeout_milliseconds := 90000)"
        conn.execute("select cron.schedule(%s, '*/10 * * * *', %s)", (KEEPALIVE_JOB, command))
        job = conn.execute("select jobid, schedule, active from cron.job where jobname = %s", (KEEPALIVE_JOB,)).fetchone()
        print(f"Keep-alive scheduled: job {job[0]}, every 10 minutes ({job[1]}), active={job[2]}, GET {args.url}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status", help="show migrations and row counts").set_defaults(fn=cmd_status)
    m = sub.add_parser("migrate", help="apply migrations not yet applied")
    m.add_argument("--baseline", help="mark migrations up to this version as already applied")
    m.set_defaults(fn=cmd_migrate)
    w = sub.add_parser("wipe-users", help="delete all students and staff (keeps admin)")
    w.add_argument("--yes", action="store_true", help="skip the confirmation prompt")
    w.set_defaults(fn=cmd_wipe_users)
    k = sub.add_parser("keepalive", help="ping the API every 10 min from inside Supabase (keeps Render awake)")
    k.add_argument("url", nargs="?", help="https URL to GET, normally <render-url>/health")
    k.add_argument("--off", action="store_true", help="remove the ping job")
    k.set_defaults(fn=cmd_keepalive)
    args = parser.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
