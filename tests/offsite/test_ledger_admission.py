"""No real credentials, sockets, Docker, backup volumes or restic required."""
from contextlib import redirect_stdout, redirect_stderr
from datetime import timedelta
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch, Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts/backup"))
import ledger_capacity_probe as probe
import muledger_offsite as ledger
import r2_capacity as cap


def sha(value):
    return hashlib.sha256(value.encode()).hexdigest()


def page(total, more=False):
    return dict(Name="books", Contents=[{"Size": total}], KeyCount=1,
                IsTruncated=more, NextContinuationToken="next" if more else None)


class LedgerAdmission(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.shared = Path(work.name)
        self.state = self.shared / "site"
        self.state.mkdir(mode=0o700)
        self.payload = self.state / "verified"
        self.payload.mkdir(mode=0o700)
        self.config = dict(endpoint="https://" + "a"*32 + ".r2.cloudflarestorage.com",
                           bucket="books", repository_id="b"*64, state_dir=str(self.state))
        self.connection = dict(self.config, access_key_id="local-fixture", secret_access_key="local-fixture")
        self.account = sha("a"*32)
        self.script = self.shared / "probe-cont"
        self.peer_output = dict(version=1, account_sha256=self.account, buckets={sha("one"):200,sha("two"):310})
        self.policy = dict(inventory_complete=True,bucket_ids=["books","one","two"],capacity_probes_v1={
            "account_sha256":self.account,"ledger":{"buckets":["books"],"sha256":"0"*64},
            "cont":{"buckets":["one","two"],"sha256":""}})
        self.register()
        self.repo = object.__new__(ledger.Repository)
        self.repo.bucket = "books"
        self.repo.cfg = self.config
        self.repo.measure = Mock(return_value=450)
        self.repo.call = self.remote
        self.visible = False
        self.interrupt = False
        self.repo.points = lambda tag: [dict(id="1"*64, tags=[tag,"source-"+sha("content")],time=cap.utc().isoformat())] if self.visible else []

    def register(self):
        entry = "#!/bin/sh\nset -eu\ntest $# = 0 && test -z \"$" + "{NOT_FOR_PEER:-}\"\necho '" + json.dumps(self.peer_output) + "'\n"
        self.script.write_text(entry)
        self.script.chmod(0o700)
        self.policy["capacity_probes_v1"]["cont"]["sha256"]=sha(entry)
        cap.write_private(self.shared/"policy.json", self.policy)

    def remote(self, cmd, *args, **kwargs):
        # A peer can take the account lock during every remote operation.
        with cap.locked(self.shared):
            if cmd=="cat": return json.dumps({"id":self.config["repository_id"]})
            if cmd=="snapshots": return "[]"
            if cmd=="tag":
                self.visible = True
                return ""
            self.assertEqual(cmd,"backup")
            # Both the estimate and upload must read the staged files, never the account lock directory.
            self.assertEqual(kwargs["cwd"], self.payload)
            if "--dry-run" in args: return '{"data_added_packed":100}'
            self.assertTrue(cap.bucket_file(self.shared,"books","reservation").exists())
            if self.interrupt: raise OSError("lost_response")
            return '{"snapshot_id":"synthetic"}'

    def send(self):
        with patch.dict(os.environ, NOT_FOR_PEER="synthetic"), ledger.site_guard(self.state):
            return self.repo.push(self.shared,"snapshots/2027/01/02/muledger-20270102-030000",
                                  self.payload,sha("content"))

    def test_first_upload_without_peer_backup_and_idempotent_retry(self):
        result = self.send()
        self.assertEqual(result["capacity"]["peer_refresh"],"measured")
        self.assertEqual(result["capacity"]["measured_bytes"],960)
        self.assertEqual(self.send()["result"],"ALREADY_PRESENT")

    def test_refresh_preserves_peer_and_interrupt_reservations(self):
        then=cap.utc()-timedelta(days=3)
        for name in ("one","two"): cap.publish_sample(self.shared,name,9,then)
        other=cap.bucket_file(self.shared,"two","reservation")
        cap.write_private(other,dict(bucket_id="two",bytes=1234))
        self.interrupt=True
        with self.assertRaises(OSError): self.send()
        own=cap.bucket_file(self.shared,"books","reservation")
        self.assertTrue(own.is_file())
        self.interrupt=False
        self.assertEqual(self.send()["capacity"]["pending_bytes"],1234)
        self.assertTrue(other.is_file())
        self.assertFalse(own.exists())

    def test_does_not_replace_newer_measurement_or_relax_stop(self):
        self.policy.update(warn_bytes=5_000_000,stop_bytes=18_000_000)
        self.register()
        peer=cap.prepare_peer(self.shared,"ledger",self.account,cap.utc())
        with cap.locked(self.shared):
            cap.publish_sample(self.shared,"two",18_000_000,cap.utc())
            gate=cap.admit(self.shared,"ledger",{"books":450},"books",100,cap.utc(),peer)
        self.assertEqual(gate["decision"],"paused")
        self.assertEqual(self.send()["result"],"PAUSED_CAPACITY")
        self.assertFalse(self.visible)

    def test_no_stale_bypass_or_untrusted_probe(self):
        self.script.write_text("#!/bin/sh\nexit 0\n")
        with self.assertRaises(cap.CapacityUnknown): self.send()
        self.peer_output["account_sha256"]="0"*64
        self.register()
        with self.assertRaises(cap.CapacityUnknown): self.send()
        self.assertFalse(self.visible)

    def test_post_upload_recheck_cannot_release_foreign_reservation(self):
        other = cap.bucket_file(self.shared, "two", "reservation")
        cap.write_private(other, dict(bucket_id="two", bytes=32))
        self.repo.bucket = "two"
        with self.assertRaises(cap.CapacityUnknown):
            self.repo.refresh(self.shared)
        self.assertTrue(other.exists())

    def test_legacy_policy_still_requires_all_fresh(self):
        self.policy.pop("capacity_probes_v1")
        cap.write_private(self.shared/"policy.json", self.policy)
        with self.assertRaises(cap.CapacityUnknown): self.send()
        for bucket in ("one","two"):cap.publish_sample(self.shared,bucket,10,cap.utc())
        self.assertEqual(self.send()["result"],"SUCCESS")

    def test_inherited_site_lock_covers_orphaned_uploader(self):
        with ledger.site_guard(self.state) as fd:
            child=subprocess.Popen([sys.executable,"-c","import sys;sys.stdin.read()"],
                                   stdin=subprocess.PIPE,pass_fds=(fd,))
        try:
            with self.assertRaises(cap.CapacityUnknown):
                with cap.locked(self.state): self.fail("orphan not guarded")
        finally:
            child.communicate(timeout=3)
        with cap.locked(self.state): pass

    def test_probe_only_counts_own_bucket(self):
        client=Mock()
        client.get_paginator.return_value.paginate.return_value=[page(11,True),page(22)]
        self.assertEqual(probe.sample(self.config,self.connection,lambda _:client),
                         dict(version=1,account_sha256=self.account,buckets={sha("books"):33}))
        client.get_paginator.assert_called_once_with("list_objects_v2")
        client.get_paginator.return_value.paginate.assert_called_once_with(Bucket="books")
        client.close.assert_called_once()
        for key in ("bucket","endpoint","repository_id"):
            with self.assertRaises(ValueError):
                probe.sample(self.config,{**self.connection,key:"other"},self.fail)

    def test_invalid_pages_or_service_exception_return_no_data(self):
        client=Mock()
        pages=[[],[page(1,True)],[dict(page(1),Contents=[{}])],[page(True)],[page(-2)],
               [dict(page(1),Name="other")],[dict(page(1),KeyCount=0)],[page(4),page(5)]]
        with patch.object(sys,"argv",["probe-ledger"]), patch.object(ledger,"s3_client",return_value=client):
            for invalid in pages:
                client.get_paginator.return_value.paginate.return_value=invalid
                log=io.StringIO()
                with redirect_stdout(log),redirect_stderr(log):
                    self.assertNotEqual(probe.main(self.config,self.connection),0)
                self.assertEqual(log.getvalue(),"")
