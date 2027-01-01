#!/usr/bin/env python3
"""Ship an existing MuLedger recovery point. This program never init/prunes a repository."""

import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit

from published_input import read_source, timestamp
from r2_capacity import (
    CapacityUnknown,
    admit,
    finish_upload,
    locked,
    prepare_peer,
    probes_enabled,
    publish_sample,
    read_private,
    utc,
    write_private,
)

TAG = "muledger-complete"
HOST = "muledger-offsite-v1"


class Failure(Exception):
    pass


@contextmanager
def site_guard(state):
    # Same flock as older runners. Restic inherits it so a killed parent cannot
    # let the next owner clear an in-flight reservation while its child uploads.
    fd = os.open(state / "capacity.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "r+") as stream:
        if os.fstat(fd).st_mode & 0o777 != 0o600:
            raise CapacityUnknown("capacity_lock_permissions")
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise CapacityUnknown("site_upload_busy") from None
        yield fd


def bucket_bytes(client, bucket):
    total = 0
    complete = False
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=bucket):
        objects = page.get("Contents", [])
        if (complete or page.get("Name") != bucket or not isinstance(objects, list)
                or type(page.get("KeyCount")) is not int or page["KeyCount"] != len(objects)
                or type(page.get("IsTruncated")) is not bool
                or (page["IsTruncated"] and not page.get("NextContinuationToken"))):
            raise CapacityUnknown("invalid_bucket_page")
        for obj in objects:
            size = obj.get("Size")
            if type(size) is not int or size < 0:
                raise CapacityUnknown("invalid_object_size")
            total += size
        complete = not page["IsTruncated"]
    if not complete:
        raise CapacityUnknown("incomplete_bucket_listing")
    return total


def account_hash(endpoint):
    account = urlsplit(endpoint).hostname.split(".")[0]
    return hashlib.sha256(account.encode("ascii")).hexdigest()


def s3_client(cfg):
    from boto3 import client
    from botocore.config import Config

    return client(
        "s3",
        endpoint_url=cfg["endpoint"],
        region_name="auto",
        aws_access_key_id=cfg["access_key_id"],
        aws_secret_access_key=cfg["secret_access_key"],
        config=Config(connect_timeout=8, read_timeout=30, retries={"total_max_attempts": 2}),
    )


class Repository:
    def __init__(self, cfg):
        u = urlsplit(cfg["endpoint"])
        valid_site = u.scheme == "https" and re.fullmatch(
            r"[0-9a-f]{32}(?:\.[a-z0-9-]+)?\.r2\.cloudflarestorage\.com",
            u.hostname or "",
        )
        lab = (
            cfg.get("isolated") is True
            and u.scheme == "http"
            and u.hostname == "127.0.0.1"
        )
        if (
            (not valid_site and not lab)
            or u.username
            or u.password
            or u.query
            or u.fragment
            or u.path not in ("", "/")
        ):
            raise Failure("invalid_s3_endpoint")
        bucket = cfg["bucket"]
        if not re.fullmatch(
            r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]", bucket
        ) or not re.fullmatch(r"[0-9a-f]{64}", cfg["repository_id"]):
            raise Failure("invalid_repository_identity")
        key_file = Path(cfg["password_file"])
        if (
            not key_file.is_absolute()
            or key_file.is_symlink()
            or not key_file.is_file()
            or key_file.stat().st_mode & 0o777 != 0o600
        ):
            raise Failure("password_file_permissions")
        self.cfg, self.bucket = cfg, bucket
        self.env = {
            k: os.environ[k]
            for k in ("PATH", "HOME", "TMPDIR", "SSL_CERT_FILE")
            if k in os.environ
        }
        self.env.update(
            {
                "RESTIC_REPOSITORY": f"s3:{cfg['endpoint'].rstrip('/')}/{bucket}/muledger-restic-v1",
                "RESTIC_PASSWORD_FILE": str(key_file),
                "AWS_ACCESS_KEY_ID": cfg["access_key_id"],
                "AWS_SECRET_ACCESS_KEY": cfg["secret_access_key"],
                "AWS_DEFAULT_REGION": "auto",
                "AWS_EC2_METADATA_DISABLED": "true",
                "GOMAXPROCS": "2",
            }
        )
        self.s3 = s3_client(cfg)

    def measure(self):
        try:
            return bucket_bytes(self.s3, self.bucket)
        except Exception as err:
            raise CapacityUnknown("bucket_measurement_unavailable") from err

    def sample(self):
        status = Path(self.cfg["state_dir"]).expanduser() / "sample-status.json"
        try:
            count = self.measure()
        except CapacityUnknown:
            write_private(status, {"ok": False, "checkedAt": utc().isoformat()})
            raise
        write_private(status, {"ok": True, "checkedAt": utc().isoformat()})
        return count

    def refresh(self, directory):
        count = self.sample()
        with locked(directory, timeout=5) as shared:
            if probes_enabled(shared):
                finish_upload(shared, "ledger", account_hash(self.cfg["endpoint"]), self.bucket, count, utc())
            else:
                publish_sample(shared, self.bucket, count, utc())
        return count

    def call(self, cmd, *args, cwd=None, readonly=False):
        argv = [
            self.cfg.get("restic_bin", "restic"),
            "--no-cache",
            *(["--no-lock"] if readonly else []),
            cmd,
            *args,
        ]
        run = subprocess.run(
            argv,
            pass_fds=getattr(self, "guard_fds", ()),
            env=self.env,
            cwd=cwd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        if run.returncode:
            raise Failure(f"restic_{cmd}_exit_{run.returncode}")
        return run.stdout

    def points(self, point):
        return json.loads(
            self.call(
                "snapshots",
                "--json",
                "--host",
                HOST,
                "--tag",
                TAG + "," + point,
                readonly=True,
            )
        )

    def push(self, shared, point, directory, checksum):
        identity = json.loads(self.call("cat", "config", readonly=True))
        if identity["id"] != self.cfg["repository_id"]:
            raise Failure("wrong_repository")
        point_tag = "point-" + timestamp(point)
        existing = self.points(point_tag)
        hash_tag = "source-" + checksum
        if existing:
            if len(existing) != 1 or hash_tag not in existing[0]["tags"]:
                raise Failure("conflicting_cloud_publication")
            self.refresh(shared)
            return {
                "result": "ALREADY_PRESENT",
                "snapshot": existing[0]["id"],
                "snapshot_time": existing[0]["time"],
            }
        previous = json.loads(
            self.call(
                "snapshots", "--json", "--host", HOST, "--tag", TAG, readonly=True
            )
        )
        args = [
            "--json",
            "--force",
            "--host",
            HOST,
            "--tag",
            point_tag,
            "--tag",
            hash_tag,
        ]
        preview = json.loads(
            self.call(
                "backup", "--dry-run", *args, ".", cwd=directory, readonly=True
            ).splitlines()[-1]
        )
        packed = preview.get("data_added_packed")
        basis = "restic_dry_run_packed"
        if type(packed) is not int or packed < 0:
            packed = sum(p.stat().st_size for p in directory.iterdir())
            basis = "conservative_all_input_bytes"
        # Indexes, locks, snapshots and pack framing are not all in the packed-data estimate.
        estimate = packed + (packed + 49) // 50 + 16 * 1024**2
        before = self.sample()
        peer = prepare_peer(shared, "ledger", account_hash(self.cfg["endpoint"]), utc())
        with locked(shared, timeout=5) as account_dir:
            gate = admit(account_dir, "ledger", {self.bucket: before}, self.bucket, estimate, utc(), peer)
        gate.update(
            {"estimate_basis": basis, "phase": "incremental" if previous else "first"}
        )
        if gate["decision"] == "paused":
            return {"result": "PAUSED_CAPACITY", "capacity": gate}
        summary = json.loads(
            self.call("backup", *args, ".", cwd=directory).splitlines()[-1]
        )
        # A partial/failed backup is never treated as a successful publication on retry.
        self.call("tag", "--add", TAG, summary["snapshot_id"])
        visible = self.points(point_tag)
        if len(visible) != 1 or hash_tag not in visible[0]["tags"]:
            raise Failure("cloud_publication_unconfirmed")
        after = self.refresh(shared)
        return {
            "result": "SUCCESS",
            "snapshot": visible[0]["id"],
            "snapshot_time": visible[0]["time"],
            "observed_bucket_delta_bytes": after - before,
            "capacity": gate,
        }


def safe_reason(err):
    return (
        str(err)
        if isinstance(err, (CapacityUnknown, Failure))
        and re.fullmatch(r"[a-zA-Z0-9_\-.]+", str(err))
        else type(err).__name__
    )


def main(argv=None):
    os.umask(0o077)
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--config", required=True, type=Path)
    sub = p.add_subparsers(dest="action", required=True)
    sub.add_parser("submit").add_argument("point")
    sub.add_parser("retry")
    sub.add_parser("sample")
    sub.add_parser("status")
    a = p.parse_args(argv)
    cfg = read_private(a.config)
    state = Path(cfg["state_dir"]).expanduser()
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    if state.is_symlink() or state.stat().st_mode & 0o777 != 0o700:
        raise Failure("state_directory_permissions")
    queue = state / "pending"
    queue.mkdir(mode=0o700, exist_ok=True)
    status = state / "cloud-status.json"
    if a.action == "status":
        result = (
            read_private(status)
            if status.exists()
            else {"result": "NOT_RUN", "last_success": None}
        )
        print(json.dumps({**result, "pending_points": len(list(queue.glob("*.json")))}))
        return 0
    if a.action == "submit":
        stamp = timestamp(a.point)
        write_private(queue / (stamp + ".json"), {"point": a.point})
    with site_guard(state) as guard:
        shared = Path(cfg["capacity_dir"]).expanduser()
        report = read_private(status) if status.exists() else {"last_success": None}
        if a.action == "sample":
            repo = Repository(cfg)
            try:
                count = repo.refresh(shared)
                print(json.dumps({"sampled": True, "bytes": count}))
                return 0
            finally:
                repo.s3.close()
        failed = False
        # The newest publication gets a chance even if an old NAS point is no longer readable.
        for marker in sorted(queue.glob("*.json"), reverse=True):
            point = read_private(marker)["point"]
            try:
                with tempfile.TemporaryDirectory(prefix="prepare-", dir=state) as temp:
                    stage, checksum = read_source(cfg, point, Path(temp))
                    repo = Repository(cfg)
                    repo.guard_fds = (guard,)
                    try:
                        outcome = repo.push(shared, point, stage, checksum)
                        outcome["source_manifest_sha256"] = checksum
                    finally:
                        repo.s3.close()
            except Exception as err:
                outcome = {
                    "result": "CAPACITY_UNKNOWN"
                    if isinstance(err, CapacityUnknown)
                    else "FAILED",
                    "reason": safe_reason(err),
                }
            ok = outcome["result"] in ("SUCCESS", "ALREADY_PRESENT")
            report = {
                **outcome,
                "point": point,
                "checked_at": utc().isoformat(),
                "last_success": report.get("last_success"),
                "latest_recovery_point": report.get("latest_recovery_point"),
            }
            if ok:
                ack = {
                    "point": point,
                    "snapshot": outcome["snapshot"],
                    "snapshot_time": outcome["snapshot_time"],
                }
                if (
                    not report["last_success"]
                    or ack["snapshot_time"] >= report["last_success"]["snapshot_time"]
                ):
                    report["last_success"] = ack
                if (
                    not report["latest_recovery_point"]
                    or ack["point"] >= report["latest_recovery_point"]["point"]
                ):
                    report["latest_recovery_point"] = ack
            if outcome.get("capacity", {}).get("decision") == "warning":
                print(
                    "WARN: projected shared storage reached the warning threshold",
                    file=sys.stderr,
                )
            if ok:
                receipts = state / "receipts"
                receipts.mkdir(mode=0o700, exist_ok=True)
                saved = receipts / marker.name
                if outcome["result"] == "SUCCESS" or not saved.exists():
                    write_private(saved, report)
                write_private(status, report)
                marker.unlink(missing_ok=True)
            else:
                write_private(
                    marker,
                    {
                        "point": point,
                        "result": outcome["result"],
                        "reason": outcome.get("reason"),
                    },
                )
                write_private(status, report)
                failed = True
            print(json.dumps(report))
            if outcome["result"] in ("CAPACITY_UNKNOWN", "PAUSED_CAPACITY"):
                break
        return 1 if failed else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:
        print("Offsite job not completed: " + safe_reason(e), file=sys.stderr)
        sys.exit(1)
