"""Host-local, same-account backup admission. All sizes are decimal bytes.

With independent probes, lock only to commit measurements and reserve bytes.
A reservation survives a crash. Only the owner may retire it after checking
there is no previous upload and remeasuring. No credentials cross sites.
"""

from __future__ import annotations

import fcntl
import hashlib
import json
import os
import re
import stat
import subprocess
import tempfile
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_WARN = 9_500_000_000
DEFAULT_STOP = 9_800_000_000


class CapacityUnknown(ValueError):
    pass


def utc():
    return datetime.now(timezone.utc)


def integer(value, name):
    if type(value) is not int or value < 0:
        raise CapacityUnknown(name)
    return value


def write_private(path, value):
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as stream:
        tmp = Path(stream.name)
        try:
            json.dump(value, stream, sort_keys=True)
            stream.flush()
            os.fsync(stream.fileno())
            os.replace(tmp, path)
            folder = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(folder)
            finally:
                os.close(folder)
        finally:
            tmp.unlink(missing_ok=True)


def read_private(path):
    if (
        path.is_symlink()
        or not path.is_file()
        or path.stat().st_uid != os.getuid()
        or stat.S_IMODE(path.stat().st_mode) != 0o600
    ):
        raise CapacityUnknown("missing_or_non_private_" + path.name)
    data = json.loads(path.read_text())
    if not isinstance(data, dict):
        raise CapacityUnknown("invalid_record_" + path.name)
    return data


@contextmanager
def locked(directory, *, timeout=0):
    directory = Path(directory).expanduser()
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    if directory.is_symlink() or stat.S_IMODE(directory.stat().st_mode) != 0o700:
        raise CapacityUnknown("usage_directory_permissions")
    fd = os.open(
        directory / "capacity.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600
    )
    with os.fdopen(fd, "r+") as stream:
        if stat.S_IMODE(os.fstat(fd).st_mode) != 0o600:
            raise CapacityUnknown("capacity_lock_permissions")
        deadline = time.monotonic() + timeout
        while True:
            try:
                fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError as exc:
                if time.monotonic() >= deadline:
                    raise CapacityUnknown("capacity_check_busy") from exc
                time.sleep(0.05)
        yield directory


def bucket_file(directory, bucket_id, kind):
    digest = hashlib.sha256(bucket_id.encode()).hexdigest()
    return directory / f"{kind}-{digest}.json"


def _record_sample(directory, bucket_id, byte_count, now):
    record = {
        "bucket_id": bucket_id,
        "bytes": integer(byte_count, "sample_bytes"),
        "sampled_at": now.astimezone(timezone.utc).isoformat(),
    }
    write_private(bucket_file(directory, bucket_id, "usage"), record)


def publish_sample(directory, bucket_id, byte_count, now):
    """Owner only. Caller holds capacity.lock and has excluded outstanding uploads."""
    _record_sample(directory, bucket_id, byte_count, now)
    bucket_file(directory, bucket_id, "reservation").unlink(missing_ok=True)


def evaluate(directory, upload_bucket, estimate, now):
    policy = read_private(directory / "policy.json")
    if policy.get("inventory_complete") is not True:
        raise CapacityUnknown("account_inventory_incomplete")
    buckets = policy.get("bucket_ids")
    if (
        not isinstance(buckets, list)
        or not all(isinstance(b, str) and b for b in buckets)
        or upload_bucket not in buckets
    ):
        raise CapacityUnknown("expected_bucket_inventory")
    warn = integer(policy.get("warn_bytes", DEFAULT_WARN), "warn_bytes")
    stop = integer(policy.get("stop_bytes", DEFAULT_STOP), "stop_bytes")
    ttl = integer(policy.get("max_sample_age_seconds", 86400), "max_sample_age_seconds")
    if not 0 < warn < stop or not ttl:
        raise CapacityUnknown("thresholds_or_sample_age")
    reserve = integer(policy.get("extra_reserved_bytes", 0), "extra_reserved_bytes")
    known_samples = {bucket_file(directory, b, "usage") for b in buckets}
    if set(directory.glob("usage-*.json")) - known_samples:
        raise CapacityUnknown("unlisted_sampled_bucket")
    expected = {bucket_file(directory, b, "reservation") for b in buckets}
    if set(directory.glob("reservation-*.json")) - expected:
        raise CapacityUnknown("unlisted_reserved_bucket")
    total = pending = 0
    for bucket in sorted(set(buckets)):
        sample = read_private(bucket_file(directory, bucket, "usage"))
        timestamp = datetime.fromisoformat(sample["sampled_at"])
        if (
            timestamp.tzinfo is None
            or sample["bucket_id"] != bucket
            or not 0 <= (now - timestamp).total_seconds() <= ttl
        ):
            raise CapacityUnknown("stale_or_invalid_sample")
        total += integer(sample["bytes"], "sample_bytes")
        path = bucket_file(directory, bucket, "reservation")
        if path.exists() or path.is_symlink():
            item = read_private(path)
            if item["bucket_id"] != bucket:
                raise CapacityUnknown("invalid_reservation")
            pending += integer(item["bytes"], "reservation_bytes")
    projected = total + reserve + pending + integer(estimate, "upload_estimate_bytes")
    decision = (
        "paused" if projected >= stop else "warning" if projected >= warn else "allow"
    )
    return {
        "decision": decision,
        "measured_bytes": total,
        "extra_reserved_bytes": reserve,
        "pending_bytes": pending,
        "estimated_upload_bytes": estimate,
        "projected_bytes": projected,
    }


def reserve_upload(directory, bucket, estimate, now):
    decision = evaluate(directory, bucket, estimate, now)
    if decision["decision"] != "paused":
        path = bucket_file(directory, bucket, "reservation")
        if path.exists() or path.is_symlink():
            raise CapacityUnknown("upload_bucket_needs_fresh_sample")
        write_private(
            path,
            {"bucket_id": bucket, "bytes": estimate, "reserved_at": now.isoformat()},
        )
    return decision


def _sha(value):
    return hashlib.sha256(value.encode()).hexdigest()


def _valid_hash(value):
    return isinstance(value, str) and re.fullmatch("[a-f0-9]{64}", value)


def _require_private_directory(directory):
    if (
        directory.is_symlink()
        or directory.resolve() != directory
        or directory.stat().st_uid != os.getuid()
        or stat.S_IMODE(directory.stat().st_mode) != 0o700
    ):
        raise CapacityUnknown("usage_directory_permissions")


def probes_enabled(directory):
    return "capacity_probes_v1" in read_private(Path(directory) / "policy.json")


def _registry(policy, site, account):
    config = policy.get("capacity_probes_v1")
    if config is None and "capacity_probes_v1" not in policy:
        return None
    if (
        site not in ("cont", "ledger")
        or not isinstance(config, dict)
        or set(config) != {"cont", "ledger", "account_sha256"}
        or not _valid_hash(account)
        or config["account_sha256"] != account
    ):
        raise CapacityUnknown("probe_account_mismatch")
    names = set()
    for owner in ("cont", "ledger"):
        entry = config[owner]
        if (
            not isinstance(entry, dict)
            or set(entry) != {"buckets", "sha256"}
            or not _valid_hash(entry["sha256"])
            or not isinstance(entry["buckets"], list)
            or len(entry["buckets"]) != (2 if owner == "cont" else 1)
            or not all(isinstance(k, str) and k for k in entry["buckets"])
        ):
            raise CapacityUnknown("invalid_probe_policy")
        names.update(entry["buckets"])
    buckets = policy.get("bucket_ids")
    if (
        len(names) != 3
        or policy.get("inventory_complete") is not True
        or not isinstance(buckets, list)
        or not all(isinstance(k, str) for k in buckets)
        or len(buckets) != len(names)
        or names != set(buckets)
    ):
        raise CapacityUnknown("probe_inventory_mismatch")
    return config


def _peer_sample_time(directory, bucket, now):
    path = bucket_file(directory, bucket, "usage")
    if not path.exists() and not path.is_symlink():
        return None
    item = read_private(path)
    at = datetime.fromisoformat(item["sampled_at"])
    if at.tzinfo is None or at > now or item.get("bucket_id") != bucket:
        raise CapacityUnknown("invalid_peer_sample")
    integer(item["bytes"], "invalid_peer_bytes")
    return at


def _unique_keys(pairs):
    if len(dict(pairs)) != len(pairs):
        raise CapacityUnknown("ambiguous_probe_output")
    return dict(pairs)


def _probe(directory, other, entry, account):
    # Reject paths/argv from policy. Accept only a private, pinned, fixed-name executable.
    path = directory / ("probe-" + other)
    try:
        attrs = path.lstat()
        if (
            not stat.S_ISREG(attrs.st_mode)
            or attrs.st_uid != os.getuid()
            or stat.S_IMODE(attrs.st_mode) != 0o700
            or attrs.st_size > 65536
            or hashlib.sha256(path.read_bytes()).hexdigest() != entry["sha256"]
        ):
            raise CapacityUnknown("untrusted_capacity_probe")
        result = subprocess.run(
            [str(path)],
            cwd=directory,
            check=True,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=120,
            env={
                "HOME": str(Path.home()),
                "PATH": "/usr/bin:/bin",
                "PYTHONDONTWRITEBYTECODE": "1",
            },
        )
        if len(result.stdout) > 2048:
            raise CapacityUnknown("invalid_probe_output")
        raw = json.loads(result.stdout, object_pairs_hook=_unique_keys)
        expected = {_sha(name): name for name in entry["buckets"]}
        if (
            not isinstance(raw, dict)
            or set(raw) != {"version", "account_sha256", "buckets"}
            or type(raw["version"]) is not int
            or raw["version"] != 1
            or raw["account_sha256"] != account
            or not isinstance(raw["buckets"], dict)
            or set(raw["buckets"]) != set(expected)
        ):
            raise CapacityUnknown("probe_identity_mismatch")
        return {
            expected[k]: integer(v, "invalid_probe_bytes")
            for k, v in raw["buckets"].items()
        }
    except CapacityUnknown:
        raise
    except (OSError, ValueError, TypeError, subprocess.SubprocessError):
        raise CapacityUnknown("peer_measurement_unavailable") from None


def prepare_peer(directory, own_site, account_sha256, now):
    """Only totals. Run outside capacity.lock; never publish here."""
    directory = Path(directory)
    _require_private_directory(directory)
    policy = read_private(directory / "policy.json")
    config = _registry(policy, own_site, account_sha256)
    if config is None:
        return None
    other = "ledger" if own_site == "cont" else "cont"
    ttl = integer(policy.get("max_sample_age_seconds", 86400), "max_sample_age_seconds")
    entry = config[other]
    times = [_peer_sample_time(directory, b, now) for b in entry["buckets"]]
    refresh = any(
        t is None or (now - t).total_seconds() >= max(0, ttl - 300) for t in times
    )
    totals = _probe(directory, other, entry, account_sha256) if refresh else {}
    return (own_site, config, now, totals)


def finish_upload(directory, site, account_sha256, bucket, byte_count, now):
    """Registered mode only. Retire only our own reservation under the short lock."""
    _require_private_directory(directory)
    config = _registry(read_private(directory / "policy.json"), site, account_sha256)
    if not config or bucket != config[site]["buckets"][-1]:
        raise CapacityUnknown("unexpected_upload_bucket")
    publish_sample(directory, bucket, byte_count, now)


def admit(directory, own_site, own_samples, upload_bucket, estimate, now, peer):
    """Inside capacity.lock under own site's upload guard. No network calls here."""
    policy = read_private(directory / "policy.json")
    if peer is None:
        if "capacity_probes_v1" in policy:
            raise CapacityUnknown("probe_policy_changed")
    else:
        site, before, measured, totals = peer
        current = _registry(policy, own_site, before["account_sha256"])
        if (
            site != own_site
            or current != before
            or not 0 <= (now - measured).total_seconds() <= 300
        ):
            raise CapacityUnknown("probe_policy_changed")
        other = "ledger" if own_site == "cont" else "cont"
        if (
            set(own_samples) != set(current[own_site]["buckets"])
            or upload_bucket != current[own_site]["buckets"][-1]
            or (totals and set(totals) != set(current[other]["buckets"]))
        ):
            raise CapacityUnknown("unexpected_owned_buckets")
        for bucket, count in totals.items():
            saved = _peer_sample_time(directory, bucket, now)
            # A newer receipt or in-flight reservation always wins. In particular a
            # probe must never release storage reserved by an interrupted uploader.
            if saved is None or saved < measured:
                _record_sample(directory, bucket, count, measured)
    if upload_bucket not in own_samples:
        raise CapacityUnknown("missing_upload_bucket")
    for bucket, count in own_samples.items():
        publish_sample(directory, bucket, count, now)
    decision = reserve_upload(directory, upload_bucket, estimate, now)
    if peer is not None:
        decision["peer_refresh"] = "measured" if totals else "fresh"
    return decision
