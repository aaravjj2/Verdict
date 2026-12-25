#!/usr/bin/env python3
"""Upload a database dump to S3-compatible storage and prune old dumps.

Reads the dump from stdin (so it never touches the read-only container filesystem) and writes
  <BACKUP_STORE>/<UTC timestamp>.sql.gz
then deletes dumps older than --keep-days. Credentials come from the standard AWS environment variables.

Usage (see deploy/backup.sh):
  pg_dump ... | gzip | python tools/upload_backup.py [--keep-days 14]
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import os
import sys
from datetime import UTC, datetime, timedelta


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--store", default=os.environ.get("BACKUP_STORE"), help="s3://bucket/prefix")
    ap.add_argument("--endpoint", default=os.environ.get("S3_ENDPOINT_URL"))
    ap.add_argument("--region", default=os.environ.get("S3_REGION"))
    ap.add_argument("--keep-days", type=int, default=14)
    args = ap.parse_args()
    if not args.store or not args.store.startswith("s3://"):
        sys.exit("set BACKUP_STORE=s3://bucket/prefix")
    data = sys.stdin.buffer.read()
    try:
        complete = b"PostgreSQL database dump complete" in gzip.decompress(data)[-400:]
    except (EOFError, OSError):
        complete = False
    if not complete:  # pg_dump writes that line last, so a dump that stopped half way does not have it
        sys.exit("refusing to upload an empty or truncated dump")
    import boto3

    bucket, _, prefix = args.store[5:].partition("/")
    prefix = prefix.strip("/")
    s3 = boto3.client("s3", endpoint_url=args.endpoint, region_name=args.region)
    now = datetime.now(UTC)
    key = f"{prefix}/{now:%Y%m%dT%H%M%SZ}.sql.gz" if prefix else f"{now:%Y%m%dT%H%M%SZ}.sql.gz"
    digest = hashlib.sha256(data).hexdigest()
    s3.put_object(Bucket=bucket, Key=key, Body=data, Metadata={"sha256": digest})
    print(f"uploaded s3://{bucket}/{key} ({len(data)} bytes, sha256 {digest})")

    cutoff = now - timedelta(days=args.keep_days)
    pages = s3.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix=f"{prefix}/" if prefix else "")
    old = [o["Key"] for page in pages for o in page.get("Contents", []) if o["LastModified"] < cutoff and o["Key"].endswith(".sql.gz")]
    for k in old:
        s3.delete_object(Bucket=bucket, Key=k)
    print(f"pruned {len(old)} dumps older than {args.keep_days} days")


if __name__ == "__main__":
    main()
