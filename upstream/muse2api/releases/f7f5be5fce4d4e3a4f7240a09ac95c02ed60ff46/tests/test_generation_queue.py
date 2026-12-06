"""Offline scheduling, budget, persistence and provenance regressions."""
import json
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import replace
import hashlib
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from test_async_images import Client

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
HOME = tempfile.TemporaryDirectory(prefix='muse-scheduler-test-')
os.environ.update(MUSE2API_HOME=HOME.name, MUSE2API_PROFILE_ROOT=HOME.name,
                  MUSE2API_KEY='scheduler-test', MUSE2API_AUTO_UPDATE='0')
import app
from generation_timing import QueuePolicy, QueueSettings, TaskTiming



class GenerationQueueTests(unittest.TestCase):
    def setUp(self):
        app.store.accounts=[];app.store.tasks={}
        self.accounts=[app.store.add_account({"hatch_sess":n},n) for n in ["a","b","c"]]
        policy=QueuePolicy(str(Path(HOME.name)/"queue-test.json"));policy.save(QueueSettings())
        self.patches=[patch.object(app,"QUEUE_POLICY",policy),patch.object(app,"GEN_LOCK",app.ConcurrencyLock(2)),
          patch.object(app,"ACCOUNT_POOL",app.AccountPoolManager(app.store)),patch.object(app,"_renew_and_persist",return_value=None),
          patch.object(app,"_sync_cookies"),patch.object(app.engine,"start"),patch.object(app.engine,"close_current_page"),patch.object(app.engine,"reset_thread")]
        for p in self.patches:p.start()
        self.addCleanup(lambda:[p.stop() for p in reversed(self.patches)])

    def test_queue_wait_does_not_consume_generation_budget(self):
        clock=[0.0];seen={};real_pool=app.ACCOUNT_POOL
        class QueuedLock:
            def acquire(self,timeout):clock[0]+=515;return True
            def release(self):seen['released']=True
        def lease(**kwargs):clock[0]+=20;return real_pool.acquire(**kwargs)
        def generate(*args,**kwargs):seen['timeout']=kwargs['timeout'];return {'filename':'x.mp4'}
        queues=[]
        with patch.object(app,'time',SimpleNamespace(monotonic=lambda:clock[0],time=time.time)), \
             patch.object(app,'GEN_LOCK',QueuedLock()),patch.object(real_pool,'acquire',wraps=real_pool.acquire) as acquire, \
             patch.object(app.engine,'generate',side_effect=generate):
            original=acquire._mock_wraps
            def delayed(**kwargs):clock[0]+=20;return original(**kwargs)
            acquire.side_effect=delayed
            app._run_generation('x','video',600,on_queue=queues.append)
        self.assertEqual(seen['timeout'],600)
        self.assertEqual(queues[-1],535)
        self.assertTrue(seen['released']);self.assertFalse(real_pool.busy_accounts)

    def test_retry_account_wait_does_not_consume_generation_budget(self):
        clock=[0.0];timeouts=[];real_acquire=app.ACCOUNT_POOL.acquire
        def lease(**kwargs):clock[0]+=50 if not timeouts else 90;return real_acquire(**kwargs)
        def generate(*args,**kwargs):
            timeouts.append(kwargs['timeout'])
            if len(timeouts)==1:clock[0]+=30;raise app.MuseAuthError('expired login')
            return {'filename':'x.mp4'}
        with patch.object(app,'time',SimpleNamespace(monotonic=lambda:clock[0],time=time.time)), \
             patch.object(app.ACCOUNT_POOL,'acquire',side_effect=lease),patch.object(app.engine,'generate',side_effect=generate):
            app._run_generation('x','video',600)
        self.assertEqual(timeouts,[600,570])

    def test_original_timeout_is_not_overwritten(self):
        clock=[0.0];calls=[]
        def generate(*args,**kwargs):clock[0]+=605;calls.append(1);raise app.MuseGenerationError('original upstream timeout')
        with patch.object(app,'time',SimpleNamespace(monotonic=lambda:clock[0],time=time.time)),patch.object(app.engine,'generate',side_effect=generate):
            with self.assertRaisesRegex(app.MuseGenerationError,'original upstream timeout'):
                app._run_generation('x','video',600)
        self.assertEqual(calls,[1]);self.assertFalse(app.GEN_LOCK.locked());self.assertFalse(app.ACCOUNT_POOL.busy_accounts)

    def test_queue_failure_never_generates(self):
        with patch.object(app.GEN_LOCK,'acquire',return_value=False),patch.object(app.engine,'generate') as generate:
            with self.assertRaisesRegex(app.MuseGenerationError,'排队时限'):app._run_generation('x','video',1)
        generate.assert_not_called()

    def test_failed_job_keeps_account_and_durations(self):
        with patch.object(app.engine,'generate',side_effect=app.MuseModelRefusalError('只有文字，无媒体')):
            result=asyncio.run(app.create_video(app.VideoRequest(prompt='x')))
            until=time.monotonic()+2
            while app.store.get_task(result['id'])['status'] in ['queued','processing'] and time.monotonic()<until:time.sleep(.01)
        task=app.store.get_task(result['id'])
        self.assertEqual(task['status'],'failed');self.assertIn(task['account'],[a['id'] for a in self.accounts])
        self.assertIn('只有文字',task['last_error']);self.assertEqual(task['attempt'],1)
        self.assertGreaterEqual(task['total_elapsed'],task['elapsed']);self.assertIn('queue_elapsed',task)

class VideoSubmissionTests(unittest.TestCase):
    def setUp(self):
        home = self.enterContext(tempfile.TemporaryDirectory(prefix="muse-video-submission-test-"))
        self.cfg = replace(app.CFG, base_dir=home, profile_root=home)
        self.cfg.ensure_dirs()
        self.engine_store = self.enterContext(patch.object(app, "store", app.Store(self.cfg)))
        self.worker = Mock()
        self.enterContext(patch.object(app, "threading", SimpleNamespace(Thread=self.worker)))
        self.db_path = Path(self.cfg.data_dir) / "video-submissions.sqlite3"
        self.client = Client(app.app, {"Authorization": f"Bearer {app.CFG.api_key}"})

    def submit(self, key=None, payload=None, path="/v1/videos"):
        headers = {} if key is None else {"Idempotency-Key": key}
        return asyncio.run(self.client.post(
            path, json={"prompt": "test video"} if payload is None else payload, headers=headers,
        ))

    def restart(self):
        self.engine_store = self.enterContext(patch.object(app, "store", app.Store(self.cfg)))
        with patch.object(app, "_keepalive_loop"):
            asyncio.run(app._startup())

    def test_concurrent_replay_across_both_routes_launches_one_worker(self):
        barrier = threading.Barrier(2)
        same_request = {"prompt": "test video", "duration": 6}

        def prepare(references):
            barrier.wait(timeout=5)
            return references

        with patch.object(app, "_prepare_reference_images", side_effect=prepare), \
             ThreadPoolExecutor(max_workers=2) as executor:
            first = executor.submit(self.submit, "shared:key", same_request)
            second = executor.submit(self.submit, "shared:key", dict(reversed(list(same_request.items()))),
                                     "/v1/videos/generations")
            first_response = first.result(timeout=10)
            second_response = second.result(timeout=10)
        self.assertEqual((first_response.status_code, second_response.status_code), (200, 200))
        self.assertEqual(first_response.json(), second_response.json())
        self.assertEqual(len(self.engine_store.tasks), 1)
        self.worker.return_value.start.assert_called_once()

    def test_replay_skips_reference_preparation_and_changed_reference_conflicts(self):
        reference = "data:image/png;base64,YQ=="
        payload = {"prompt": "test video", "images": [reference]}
        with patch.object(app, "_prepare_reference_images", return_value=[reference]) as prepare:
            first = self.submit("request.ref", payload)
            duplicate = self.submit("request.ref", payload, "/v1/videos/generations")
            conflict = self.submit("request.ref", {**payload, "images": ["data:image/png;base64,Yg=="]})
        self.assertEqual(first.status_code, 200)
        self.assertEqual(duplicate.json(), first.json())
        self.assertEqual(conflict.status_code, 409)
        self.assertIn("different request", conflict.json()["error"]["message"])
        prepare.assert_called_once_with([reference])
        self.worker.return_value.start.assert_called_once()
        with closing(sqlite3.connect(self.db_path)) as db:
            rows = db.execute("SELECT * FROM submissions").fetchall()
        self.assertEqual(len(rows), 1)
        key_hash, request_hash, task_id = rows[0]
        self.assertEqual(key_hash, hashlib.sha256(b"request.ref").hexdigest())
        self.assertRegex(request_hash, r"^[0-9a-f]{64}$")
        self.assertEqual(task_id, first.json()["id"])
        self.assertNotIn(reference, Path(self.cfg.tasks_file).read_text(encoding="utf-8"))

    def test_restart_between_reservation_and_task_persistence_returns_conflict(self):
        with patch.object(app, "write_store", side_effect=OSError("task write interrupted")):
            with self.assertRaisesRegex(OSError, "task write interrupted"):
                self.submit("interrupted")
        with closing(sqlite3.connect(self.db_path)) as db:
            task_id, = db.execute("SELECT task_id FROM submissions").fetchone()
        self.restart()
        replay = self.submit("interrupted")
        self.assertEqual(replay.status_code, 409)
        self.assertIn(task_id, replay.json()["error"]["message"])
        self.assertEqual(self.submit("interrupted", {"prompt": "other"}).status_code, 409)
        self.assertEqual(self.engine_store.tasks, {})
        self.worker.assert_not_called()

    def test_restart_after_acceptance_returns_original_task_without_restarting_worker(self):
        response = self.submit("accepted")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["status"], "queued")
        task_id = response.json()["id"]
        self.restart()
        replay = self.submit("accepted", path="/v1/videos/generations")
        self.assertEqual(replay.status_code, 200)
        self.assertEqual(replay.json()["id"], task_id)
        self.assertEqual(replay.json()["status"], "failed")
        queried = asyncio.run(self.client.get(f"/v1/videos/{task_id}"))
        self.assertEqual(queried.status_code, 200)
        self.assertIn("服务重启", queried.json()["error"])
        self.worker.return_value.start.assert_called_once()

    def test_missing_header_preserves_submissions_and_invalid_keys_are_rejected(self):
        for key in ("", "a" * 181, "contains space", "contains/slash"):
            with self.subTest(key=key):
                self.assertEqual(self.submit(key).status_code, 400)
        first = self.submit()
        second = self.submit()
        self.assertEqual((first.status_code, second.status_code), (200, 200))
        self.assertNotEqual(first.json()["id"], second.json()["id"])
        self.assertFalse(self.db_path.exists())
        self.assertEqual(self.submit("a" * 180).status_code, 200)
        self.assertEqual(self.worker.return_value.start.call_count, 3)


if __name__=="__main__":unittest.main(verbosity=2)
