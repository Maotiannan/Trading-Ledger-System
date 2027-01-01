"""Read-only peer sampler. An operator-pinned launcher supplies the site identity in memory."""
import hashlib
import json
import re
import sys

from muledger_offsite import account_hash, bucket_bytes


def sample(config, connection, client):
    endpoint, bucket = config["endpoint"], config["bucket"]
    if (
        not re.fullmatch(r"https://[0-9a-f]{32}(?:\.[a-z0-9-]+)?\.r2\.cloudflarestorage\.com/?", endpoint)
        or not re.fullmatch(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]", bucket)
        or not re.fullmatch(r"[a-f0-9]{64}", config["repository_id"])
        or any(config[k] != connection[k] for k in ("endpoint", "bucket", "repository_id"))
        or not connection["access_key_id"]
        or not connection["secret_access_key"]
    ):
        raise ValueError("unexpected_site_identity")
    s3 = client(connection)
    try:
        total = bucket_bytes(s3, bucket)
    finally:
        s3.close()
    return {
        "version": 1,
        "account_sha256": account_hash(endpoint),
        "buckets": {hashlib.sha256(bucket.encode()).hexdigest(): total},
    }


def main(config, connection):
    if len(sys.argv) != 1:
        return 2
    try:
        from muledger_offsite import s3_client

        result = sample(config, connection, s3_client)
        print(json.dumps(result, separators=(",", ":")))
        return 0
    except Exception:
        return 1
