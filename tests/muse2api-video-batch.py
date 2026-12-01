import asyncio
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from engine import MuseEngine, MuseGenerationError, MuseVideoBatchError


class LongVideoTest(unittest.TestCase):
    def test_new_engine_preserves_the_legacy_entry_for_unstructured_video_and_short_video(self):
        from app import VideoRequest, create_video

        for options in ({}, {"segmentCount": 2, "queueTimeout": 900}):
            with self.subTest(options=options), patch("app.store") as storage, patch("app.timeline_job") as timeline, \
                 patch("app.asyncio.to_thread", return_value=[]), patch("app.threading.Thread") as worker:
                storage.create_task.return_value = {"id": "task_legacy", "created_at": 100}
                result = asyncio.run(create_video(VideoRequest(prompt="一座安静的海岛", duration=10, **options)))
                self.assertEqual(result["id"], "task_legacy")
                self.assertNotIn("continuation", result)
                timeline.assert_not_called()
                worker.return_value.start.assert_called_once()

    def test_continuation_binds_new_user_and_filters_old_turns(self):
        from video_continuation import bind_turn

        old_user = {"id": "u1", "role": "user", "turn": "u1"}
        old_result = {"id": "late", "role": "assistant", "turn": "a1", "text": "安全审核未通过"}
        current = {"id": "u2", "role": "user", "turn": "u2", "text": "Scene\nLV-xyz"}
        current_result = {"id": "new", "role": "assistant", "turn": "a2", "video": {"name": "coast.mp4"}}
        attempt = {"marker": "LV-xyz", "baseline": ["u1", "a1"]}
        self.assertEqual(bind_turn([old_user, old_result], attempt), (None, None, []))
        self.assertEqual(bind_turn([old_user, current, old_result, current_result], attempt),
                         ("u2", "a2", [current_result]))
        self.assertEqual(bind_turn([old_user, current, old_result, current_result], {**attempt, "user": "optimistic-id"}),
                         ("u2", "a2", [current_result]))
        self.assertEqual(bind_turn([old_result, {**current_result, "video": None}],
                                   {**attempt, "user": "u2", "turn": "a2"}),
                         ("u2", "a2", [{**current_result, "video": None}]))

    def test_continuation_reuses_a_confirmed_clip_after_process_interruptions(self):
        from video_continuation import TimelineJob, TimelineStop

        with tempfile.TemporaryDirectory() as directory:
            media = Path(directory, "media")
            media.mkdir()
            store = Mock()
            job = TimelineJob(Path(directory, "task_hash.json"), media, store, str)
            job.create(["scene1", "scene2"], [], 900, 900)
            job.write(thread="/thread/c46eed3b-80ad-4634-aa3b-bf1302088fee", phase="executing",
                      deadline=time.time() + 900, account="first",
                      attempt={"index": 1, "marker": "LV-a", "baseline": [], "user": "u1", "turn": "a1"})
            child = subprocess.run([sys.executable, __file__, "--interrupt-after-file", str(job.path)],
                                   capture_output=True, timeout=10)
            self.assertEqual(child.returncode, 73, child.stderr.decode(errors="replace"))
            recovered = TimelineJob(job.path, media, store, str)
            recovered.load()
            recovered.recover_file()
            self.assertEqual([item["index"] for item in recovered.state["clips"]], [1])
            self.assertEqual(recovered.state["account"], "first")
            self.assertIsNone(recovered.state["attempt"])
            self.assertEqual(media.joinpath(recovered.state["clips"][0]["filename"]).read_bytes(),
                             (Path(__file__).parent / "fixtures/flower.webm").read_bytes())
            recovered.finish(TimelineStop("waiting_timeout", "等待超时"))
            self.assertTrue(recovered.resume("request-a", [2], 900))
            self.assertFalse(recovered.resume("request-a", [2], 900))
            with self.assertRaises(TimelineStop):
                recovered.resume("request-a", [1], 900)

    def test_timeline_recovers_unsaved_attachment_on_original_turn_without_resending(self):
        from video_continuation import TimelineJob

        video = (Path(__file__).parent / "fixtures/flower.webm").read_bytes()
        thread = "/thread/c46eed3b-80ad-4634-aa3b-bf1302088fee"
        for bound in (False, True):
            with self.subTest(bound=bound), tempfile.TemporaryDirectory() as directory:
                store, browser = Mock(), Mock()
                path = Path(directory, "task_receipt.json")
                first = {"index": 1, "id": "clip1", "name": "01-coast.webm", "hash": "old", "filename": "old.webm"}
                timeline = TimelineJob(path, Path(directory), store, str)
                timeline.create(["scene1", "scene2"], [], 900, 900)
                attempt = {"index": 2, "marker": "LV-xyz", "baseline": ["u1", "a1"], "uploads": []}
                if bound:
                    attempt.update(user="u2", turn="a2")
                timeline.write(thread=thread, account="a", phase="executing", clips=[first], attempt=attempt)
                browser.page.js.return_value = {"path": thread, "stop": False, "items": [
                    {"id": "u2", "role": "user", "turn": "u2", "text": "new prompt LV-xyz"},
                    {"id": "late", "role": "assistant", "turn": "a1", "text": "安全审核未通过"},
                    {"id": "clip2", "role": "assistant", "turn": "a2", "video": {"name": "02-coast.webm", "src": "blob:clip2"}},
                ]}
                browser.extract_bytes.return_value = (video, "video/webm", "")
                recovered = TimelineJob(path, Path(directory), store, str)
                recovered.load()
                recovered.generate(browser, {"id": "a", "cookies": {}})
                self.assertEqual(recovered.state["clips"][0], first)
                self.assertEqual(recovered.state["clips"][1]["turn"], "a2")
                browser.ensure_page.assert_called_once_with({}, None, "a", thread_path=thread)
                browser._send.assert_not_called()

    def test_timeline_classifies_only_the_current_turn_refusal_and_keeps_completed_clips(self):
        from video_continuation import TimelineJob, TimelineStop

        for reply, reason in (("安全审核未通过。", "content_rejected"),
                              ("这个版本我按原样做不出来。", "model_refused"),
                              ("未能生成第 02 段。", "generation_failed"),
                              ("第 02 段这次没能做出来。", "generation_failed")):
            with self.subTest(reason=reason), tempfile.TemporaryDirectory() as directory:
                reply += "\n\n建议修改服装后重新创建。"
                store, browser = Mock(), Mock()
                task = TimelineJob(Path(directory, "task_refusal.json"), Path(directory), store, str)
                task.create(["first", "second", "third"], [], 900, 900)
                thread = "/thread/example"
                task.write(thread=thread, clips=[{"index": 1, "filename": "original.mp4"}],
                           attempt={"index": 2, "user": "u2", "turn": "a2", "baseline": ["a1"]})
                browser.page.js.return_value = {"path": thread, "stop": False, "items": [
                    {"role": "assistant", "id": "a1", "turn": "a1", "text": "Old refusal"},
                    {"role": "assistant", "id": "a2", "turn": "a2", "text": reply},
                ]}
                with self.assertRaises(TimelineStop) as failure:
                    task.collect(browser, time.time() + 10)
                self.assertEqual(failure.exception.reason, reason)
                task.finish(failure.exception)
                self.assertEqual(store.update_task.call_args.kwargs["muse_reply"], reply)
                self.assertEqual(store.update_task.call_args.kwargs["result"], {
                    "clips": [{"index": 1, "url": "original.mp4"}],
                    "missing": [{"index": 2, "reason": reason}, {"index": 3, "reason": "not_attempted"}],
                })

    def test_timeline_inspects_each_virtualized_attachment_before_accepting_number(self):
        from video_continuation import TimelineJob, TimelineStop

        with tempfile.TemporaryDirectory() as directory:
            task = TimelineJob(Path(directory, "task_virtual.json"), Path(directory), Mock(), str)
            task.create(["one", "two"], [], 900, 900)
            thread = "/thread/example"
            task.write(thread=thread, attempt={"index": 1, "marker": "LV-test", "user": "u1", "turn": "a1", "baseline": []})
            browser = Mock()
            row = lambda id, mounted: {"id": id, "role": "assistant", "turn": "a1", "unmounted": not mounted,
                                       "video": {"src": "blob:" + id, "name": "01-" + id + ".mp4"} if mounted else None}
            browser.page.js.side_effect = [{"path": thread, "stop": False, "items": [row("first", True), row("second", False)]},
                                           {"path": thread, "stop": False, "items": [row("first", False), row("second", True)]}]
            with patch("video_continuation.time.sleep"), self.assertRaises(TimelineStop) as failure:
                task.collect(browser, time.time() + 10)
            self.assertEqual(failure.exception.reason, "submission_unknown")
            browser._show_batch_clip.assert_called_once_with("second")
            browser.extract_bytes.assert_not_called()

    def test_timeline_browser_disconnect_reopens_same_thread_and_reconciles_intent(self):
        from video_continuation import TimelineJob
        from websocket import WebSocketConnectionClosedException

        with tempfile.TemporaryDirectory() as directory:
            browser = Mock()
            task = TimelineJob(Path(directory, "task_reconnect.json"), Path(directory), Mock(), str)
            task.create(["one", "two"], [], 900, 900)
            thread = "/thread/reopen"
            task.write(thread=thread, account="a", clips=[{"index": 1, "filename": "one.mp4"}], attempt={"index": 2})
            attempts = iter([False, True])
            def finish_attempt(*_):
                if not next(attempts):
                    raise WebSocketConnectionClosedException()
                task.commit({"index": 2, "filename": "two.mp4"})
            with patch.object(task, "collect", side_effect=finish_attempt) as collect:
                task.generate(browser, {"id": "a", "cookies": {}})
                self.assertEqual(collect.call_count, 2)
            self.assertEqual(task.remaining(), [])
            self.assertTrue(all(call.kwargs["thread_path"] == thread for call in browser.ensure_page.call_args_list))
            browser.start.assert_called_once()
            browser._send.assert_not_called()

    def test_chromium_round_snapshot_keeps_message_ids_when_attachments_remount(self):
        from config import Config
        from video_continuation import DOM_STATE, TimelineStop, bind_turn, select_attachment

        directory = self.enterContext(tempfile.TemporaryDirectory())
        with socket.socket() as port:
            port.bind(("127.0.0.1", 0))
            config = Config(base_dir=directory, profile_root=directory, cdp_port=port.getsockname()[1])
            if not Path(config.chromium).is_file() and not shutil.which(config.chromium):
                self.skipTest("Chromium is not installed")
            port.close()
            browser = MuseEngine(config)
            def close_browser():
                browser.close_current_page()
                if browser.browser:
                    from cdp import CDPError

                    try:
                        browser.browser.send("Browser.close", {}, timeout=5)
                    except CDPError:
                        pass
                browser.stop()
                if browser._log:
                    browser._log.close()
            self.addCleanup(close_browser)
            log = self.enterContext(open(os.devnull, "ab"))
            with patch("engine.open", return_value=log, create=True):
                browser.start()
            page = browser._open_page()
            browser.page = page
            page.js("""document.body.innerHTML = `<main data-hatch-chat-column>
             <div data-message-item data-message-id="u1" data-message-role="user" data-message-turn-id="u1">old</div>
             <div data-message-item data-message-id="u2" data-message-role="user" data-message-turn-id="u2">
               <div>Scene LV-xyz</div><div class="hatch-agent-bubble-bg">👍</div></div>
             <div data-message-item data-message-id="old-attachment" data-message-role="assistant" data-message-turn-id="a1">
                <div class="hatch-agent-bubble-bg">安全审核未通过</div></div>
             <div data-message-item data-message-id="present" data-message-role="assistant" data-message-turn-id="a2">
               <div data-testid="hatch-chat-attachment-presentation-video"></div></div></main>`;""")
            attempt = {"marker": "LV-xyz", "baseline": ["u1", "a1"]}
            snapshot = lambda: page.js(DOM_STATE)["items"]
            user, turn, items = bind_turn(snapshot(), attempt)
            self.assertEqual((user, turn), ("u2", "a2"))
            self.assertIsNone(select_attachment(items, 2, False))
            page.js("""window.mount = (id, name) => {
                const el = document.querySelector(`[data-message-id="${id}"] > div`);
                el.innerHTML = `<div data-hatch-video-wrapper aria-label="${name}"><video></video></div>`;
                Object.defineProperties(el.querySelector('video'), {currentSrc: {value: 'blob:' + id}, readyState: {value: 2}});
            }; window.mount('present', 'coast.webm');""")
            attempt.update(user=user, turn=turn)
            self.assertEqual(select_attachment(bind_turn(snapshot(), attempt)[2], 2, False)["id"], "present")
            page.js("""const list = document.querySelector('main');
                const attachment = list.querySelector('[data-message-id=present]');
                list.style.cssText = 'height: 120px; overflow-y: auto';
                attachment.style.cssText = 'margin-top: 400px; min-height: 50px';
                list.addEventListener('scroll', () => {
                    if (list.scrollTop > 200) window.mount('present', 'coast.webm');
                    else attachment.firstElementChild.replaceChildren();
                });
                window.scrollFixture = offset => new Promise(resolve => {
                    list.scrollTop = offset;
                    requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
                });""")
            for offset, mounted in ((600, True), (0, False), (600, True)):
                page.js(f"window.scrollFixture({offset})", await_promise=True)
                scoped = bind_turn(snapshot(), attempt)[2]
                self.assertEqual(scoped[0]["id"], "present")
                self.assertEqual(bool(select_attachment(scoped, 2, False)), mounted)
            page.js("document.querySelector('[data-message-id=u2]').remove(); window.mount('present', '02-coast.webm');")
            self.assertEqual(select_attachment(bind_turn(snapshot(), attempt)[2], 2, False)["id"], "present")
            page.js("""const current = document.querySelector('[data-message-id=present]');
                const extra = current.cloneNode(true); extra.setAttribute('data-message-id', 'copy');
                current.after(extra); window.mount('copy', '02-copy.webm');""")
            with self.assertRaises(TimelineStop):
                select_attachment(bind_turn(snapshot(), attempt)[2], 2, False)

    def test_timeline_worker_waits_for_a_clip_before_dispatch_and_leases_once(self):
        from app import run_video_continuation
        from video_continuation import TimelineJob, TimelineStop

        with tempfile.TemporaryDirectory() as directory:
            store, browser, slots = Mock(), Mock(), Mock()
            accounts = Mock()
            accounts.acquire.side_effect = [{"id": "a", "cookies": {}}, {"id": "b", "cookies": {}}]
            sent = []
            def dispatch(job, _engine, index):
                self.assertEqual(len(job.state["clips"]), index - 1)
                job.write(thread=job.state["thread"] or "/thread/" + job.id,
                          attempt={"index": index, "turn": f"turn-{index}", "user": f"user-{index}"})
                sent.append((job.state["account"], job.state["thread"], index))
            def collect(job, _engine, _until):
                attempt = job.state["attempt"]
                index = attempt["index"]
                job.commit({**attempt, "filename": f"clip-{index}.mp4", "name": f"{index:02d}-scene.mp4"})

            with patch("app.engine", browser), patch("app.GEN_LOCK", slots), patch("app.ACCOUNT_POOL", accounts), \
                 patch("app.store", store), patch("app._sync_cookies"), patch("app._bind_account_proxy"), \
                 patch.object(TimelineJob, "dispatch", dispatch), patch.object(TimelineJob, "collect", collect):
                for count in (3, 2):
                    task = TimelineJob(Path(directory, f"task-{count}.json"), Path(directory), store, str)
                    task.create(["scene"] * count, [], 900, 900)
                    run_video_continuation(task)
                    self.assertEqual(task.remaining(), [])
            self.assertEqual(sent, [("a", "/thread/task-3", i) for i in (1, 2, 3)]
                             + [("b", "/thread/task-2", i) for i in (1, 2)])
            self.assertEqual(accounts.acquire.call_count, 2)
            self.assertEqual(accounts.release.call_count, 2)
            self.assertEqual(browser.ensure_page.call_count, 2)
            self.assertEqual(slots.release.call_count, 2)

    def test_timeline_generation_failure_never_redispatches(self):
        from video_continuation import TimelineJob, TimelineStop

        with tempfile.TemporaryDirectory() as directory:
            task = TimelineJob(Path(directory, 'task-failed.json'), Path(directory), Mock(), str)
            task.create(['first', 'second', 'third'], [], 900, 900)
            first = {'index': 1, 'filename': 'first.mp4'}
            task.write(thread='/thread/example', clips=[first])
            def dispatch(_engine, index):
                task.write(attempt={'index': index, 'turn': 'failed-turn'})
            with patch.object(task, 'dispatch', side_effect=dispatch) as sent, \
                 patch.object(task, 'collect', side_effect=TimelineStop('generation_failed', 'Muse failure')):
                with self.assertRaises(TimelineStop):
                    task.generate(Mock(), {'id': 'a', 'cookies': {}})
                self.assertEqual([call.args[1] for call in sent.call_args_list], [2])
            self.assertEqual(task.state['clips'], [first])

    def test_timeline_queue_expiration_after_acquiring_account_never_dispatches(self):
        from app import run_video_continuation, timeline_queue_timeout
        from video_continuation import TimelineJob

        with tempfile.TemporaryDirectory() as directory:
            store, browser, accounts, slots = Mock(), Mock(), Mock(), Mock()
            accounts.acquire.return_value = {"id": "a", "cookies": {}}
            task = TimelineJob(Path(directory, "task-time.json"), Path(directory), store, str)
            with patch("video_continuation.time.time", return_value=100):
                task.create(["one", "two"], [], 900, 3)
            with patch("app.engine", browser), patch("app.ACCOUNT_POOL", accounts), patch("app.GEN_LOCK", slots), \
                 patch("app.time.time", side_effect=[102, 102.5, 103]), patch("app._clear_account_proxy"):
                run_video_continuation(task)
            self.assertEqual(task.state["reason"], "queue_timeout")
            self.assertEqual(task.state["phase"], "terminal")
            browser.start.assert_not_called()
            accounts.release.assert_called_once_with("a")
            slots.release.assert_called_once()
        with patch("app.QUEUE_POLICY.settings", return_value={"queue_timeout": 1800}):
            self.assertEqual(timeline_queue_timeout(900), 900)
        with patch("app.QUEUE_POLICY.settings", return_value={"queue_timeout": 0}):
            self.assertEqual(timeline_queue_timeout(900), 900)
        with patch("app.QUEUE_POLICY.settings", return_value={"queue_timeout": 120}):
            self.assertEqual(timeline_queue_timeout(900), 120)

    def test_timeline_keeps_the_authors_reference_image_purpose(self):
        from app import VideoRequest, build_timeline_shots

        purpose = "参考图仅用于场景色调。"
        prompt = (f"{purpose}\n00:00-00:10\n镜头掠过海面。\n"
                  "00:10-00:20\n海浪拍打礁石。\n00:20-00:30\n镜头转向远处的灯塔。")
        request = VideoRequest(prompt=prompt, duration=10, segmentCount=3, image="reference")
        shots = build_timeline_shots(request)
        self.assertEqual(build_timeline_shots(request.model_copy(update={"image": None})), shots)
        self.assertTrue(all(purpose in shot for shot in shots))

    def test_timeline_is_partitioned_before_submission_and_keeps_shared_rules(self):
        from app import VideoRequest, build_timeline_shots

        request = VideoRequest(prompt="""时长29秒，横屏。
成年女主，参考图仅锁定身份。
SINGLE CONTINUOUS SHOT（00:00-00:29）
00:00-00:02.80
开场问候。
00:03.00-00:08.80
放下靠枕后离开。
00:08.80-00:11.50
蓝色造型重新出现。
00:11.70-00:19.00
换成酒红造型并问候。
00:19.50-00:20.50
男声回答。
00:20.50-00:29.00
坐回沙发并结束对白。
音频：说普通话。""", duration=10, segmentCount=3, image="reference")
        shots = build_timeline_shots(request)
        self.assertEqual(len(shots), 3)
        self.assertTrue(all("成年女主" in shot and "说普通话" in shot for shot in shots))
        self.assertNotIn("时长29秒", "\n".join(shots))
        for index, phrase in enumerate(("开场问候", "蓝色造型重新出现", "坐回沙发")):
            self.assertIn(phrase, shots[index])
            self.assertNotIn(phrase, "".join(shots[:index] + shots[index + 1:]))
            self.assertIn("00:00.00-", shots[index])
        self.assertIsNone(build_timeline_shots(request.model_copy(update={"prompt": "海岛三镜头"})))

    def test_scoped_shot_records_a_policy_rejection_without_dispatching_again(self):
        with tempfile.TemporaryDirectory() as directory:
            engine = MuseEngine.__new__(MuseEngine)
            engine.cfg = SimpleNamespace(media_dir=directory)
            engine._send = Mock(return_value="clicked")
            engine._video_batch_state = Mock(side_effect=[
                {"path": "/thread/new", "users": 0},
                {"path": "/thread/example", "users": 1, "turn": "t", "stop": False, "clips": [],
                 "reply": ["这段视频的安全审核未通过。"]},
            ])
            result = engine._generate_video_batch("clips", 3, time.monotonic() + 5, None, None, set(), [2])
            self.assertEqual(result["missing"], [{"index": 2, "reason": "content_rejected"}])
            self.assertTrue(result["muse_reply"])
            engine._send.assert_called_once()

    def test_refusal_without_a_policy_code_remains_a_separate_reason(self):
        with tempfile.TemporaryDirectory() as directory:
            engine = MuseEngine.__new__(MuseEngine)
            engine.cfg = SimpleNamespace(media_dir=directory)
            engine._send = Mock(return_value="clicked")
            engine._video_batch_state = Mock(side_effect=[
                {"path": "/thread/new", "users": 0},
                {"path": "/thread/example", "users": 1, "turn": "t", "stop": False, "clips": [],
                 "reply": ["这个版本我按原样做不出来。可以换成遮盖更完整的造型。"]},
            ])
            result = engine._generate_video_batch("clips", 3, time.monotonic() + 5, None, None, set(), [2])
            self.assertEqual(result["missing"], [{"index": 2, "reason": "model_refused"}])
            self.assertEqual(result["muse_reply"], "这个版本我按原样做不出来。可以换成遮盖更完整的造型。")
            engine._send.assert_called_once()

    def test_independent_shots_do_not_regenerate_failed_segments(self):
        from app import run_timeline_shots

        clip = lambda index: {"clips": [{"index": index, "filename": f"part{index}.mp4"}], "missing": []}
        issue = lambda index, reason: {"clips": [], "missing": [{"index": index, "reason": reason}]}
        generate = Mock(side_effect=[(clip(1), "account-a"), (issue(2, "generation_failed"), "account-a"),
                                     (issue(3, "content_rejected"), "account-a")])
        with patch("app._run_generation", generate):
            result, _ = run_timeline_shots(["scene1", "scene2", "scene3"], [1, 2, 3], 900, ["ref"])
        self.assertEqual([call.kwargs["segment_indices"] for call in generate.call_args_list], [[1], [2]])
        self.assertEqual([item["index"] for item in result["clips"]], [1])
        self.assertEqual(result["missing"][-1], {"index": 3, "reason": "not_attempted"})

    def test_settled_reply_reports_failed_indices_and_keeps_success(self):
        with tempfile.TemporaryDirectory() as directory:
            engine = MuseEngine.__new__(MuseEngine)
            engine.cfg = SimpleNamespace(media_dir=directory)
            engine._send = Mock(return_value="clicked")
            engine.extract_bytes = Mock(return_value=(b"second", "video/mp4", ""))
            engine._video_batch_state = Mock(side_effect=[
                {"path": "/thread/new", "users": 0, "clips": []},
                {"path": "/thread/example", "users": 1, "turn": "t", "stop": False,
                 "reply": ["01 和 03 这两段我没能生成出来。"],
                 "clips": [{"id": "second", "name": "media-generation-02-boat.mp4", "src": "blob:second"}]},
            ])
            result = engine._generate_video_batch("clips", 3, time.monotonic() + 5, None, None, set())
            self.assertEqual(result["missing"], [{"index": 1, "reason": "generation_failed"},
                                                {"index": 3, "reason": "generation_failed"}])
            self.assertEqual(result["clips"][0]["index"], 2)
            self.assertEqual(Path(result["clips"][0]["path"]).read_bytes(), b"second")
            engine._send.assert_called_once()

    def test_streaming_failure_text_does_not_end_collection_early(self):
        with tempfile.TemporaryDirectory() as directory:
            engine = MuseEngine.__new__(MuseEngine)
            engine.cfg = SimpleNamespace(media_dir=directory)
            engine._send = Mock(return_value="clicked")
            engine._video_batch_state = Mock(side_effect=[
                {"path": "/thread/new", "users": 0},
                {"path": "/thread/example", "users": 1, "turn": "t", "stop": True,
                 "clips": [], "reply": ["01 和 03 这两段我没能生成出来。"]},
            ])
            with patch("engine.time.monotonic", side_effect=[1, 1, 10]), patch("engine.time.sleep"):
                result = engine._generate_video_batch("clips", 3, 10, None, None, set(), [1, 3])
            self.assertEqual(result["missing"], [{"index": 1, "reason": "waiting_timeout"},
                                                {"index": 3, "reason": "waiting_timeout"}])

    def test_repair_preserves_numbering_and_reports_download_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            engine = MuseEngine.__new__(MuseEngine)
            engine.cfg = SimpleNamespace(media_dir=directory)
            engine._send = Mock(return_value="clicked")
            engine.extract_bytes = Mock(side_effect=[MuseGenerationError("read failed"), (b"third", "video/mp4", "")])
            engine._video_batch_state = Mock(side_effect=[
                {"path": "/thread/new", "users": 0},
                {"path": "/thread/example", "users": 1, "turn": "t", "stop": False, "clips": [
                    {"id": "a", "name": "media-generation-01-a.mp4", "src": "blob:a"},
                    {"id": "b", "name": "media-generation-02-b.mp4", "src": "blob:b"},
                    {"id": "c", "name": "media-generation-03-c.mp4", "src": "blob:c"},
                ]},
            ])
            result = engine._generate_video_batch("clips", 3, time.monotonic() + 5, None, None, set(), [1, 3])
            self.assertEqual(result["missing"], [{"index": 1, "reason": "download_failed"}])
            self.assertEqual([clip["index"] for clip in result["clips"]], [3])
            self.assertEqual([call.args[0] for call in engine.extract_bytes.call_args_list], ["blob:a", "blob:c"])
            self.assertTrue(all(call.kwargs["retries"] == 2 for call in engine.extract_bytes.call_args_list))

    def test_attachment_fetch_retries_the_same_source_after_timeout(self):
        engine = MuseEngine.__new__(MuseEngine)
        engine.page = Mock()
        engine.page.js.side_effect = [TimeoutError(), {"ok": True, "b64": "YQ==", "mime": "video/mp4"}]
        with patch("engine.time.sleep"):
            self.assertEqual(engine.extract_bytes("blob:original", expect="video", retries=2)[0], b"a")
        first, second = engine.page.js.call_args_list
        self.assertEqual(first, second)

    def test_send_does_not_click_again_after_an_unknown_result(self):
        engine = MuseEngine.__new__(MuseEngine)
        engine.page = Mock()
        engine.page.js.side_effect = [None, '{"x": 1, "y": 1}', 5]
        engine._click_send = Mock(side_effect=["error", "clicked"])
        with patch("engine.time.sleep"):
            self.assertEqual(engine._send("clips", key_fallback=False), "error")
        engine._click_send.assert_called_once()

    def test_virtualized_videos_are_saved_in_number_order(self):
        with tempfile.TemporaryDirectory() as directory:
            engine = MuseEngine.__new__(MuseEngine)
            engine.cfg = SimpleNamespace(media_dir=directory)
            engine._send = Mock(return_value="clicked")
            engine._video_batch_state = Mock(side_effect=[
                {"path": "/thread/new", "users": 0, "clips": []},
                {"path": "/thread/example", "users": 1, "turn": "t", "pending": ["first"],
                 "clips": [{"id": "second", "name": "media-generation-02-boat.mp4", "src": "blob:second"}]},
                {"path": "/thread/example", "users": 1, "turn": "t", "pending": [],
                 "clips": [{"id": "first", "name": "media-generation-01-wind.mp4", "src": "blob:first"}]},
            ])
            engine._show_batch_clip = Mock()
            engine.extract_bytes = Mock(side_effect=[(b"second", "video/mp4", ""), (b"first", "video/mp4", "")])
            result = engine._generate_video_batch("clips", 2, time.monotonic() + 5, None, None, set())
            self.assertEqual([Path(clip["path"]).read_bytes() for clip in result["clips"]], [b"first", b"second"])
            engine._send.assert_called_once_with("clips", key_fallback=False)
            engine._show_batch_clip.assert_called_once_with("first")

    def test_failure_after_sending_cleans_partial_files(self):
        with tempfile.TemporaryDirectory() as directory:
            engine = MuseEngine.__new__(MuseEngine)
            engine.cfg = SimpleNamespace(media_dir=directory)
            engine._send = Mock(return_value="clicked")
            engine._video_batch_state = Mock(side_effect=[
                {"path": "/thread/new", "users": 0, "clips": []},
                {"path": "/thread/example", "users": 1, "turn": "t", "clips": [
                    {"id": "a", "name": "media-generation-01-wind.mp4", "src": "blob:first"},
                    {"id": "b", "name": "media-generation-02-boat.mp4", "src": "blob:second"}]},
            ])
            engine.extract_bytes = Mock(side_effect=[(b"first", "video/mp4", ""), RuntimeError()])
            with self.assertRaises(MuseVideoBatchError):
                engine._generate_video_batch("clips", 2, time.monotonic() + 5, None, None, set())
            engine._send.assert_called_once_with("clips", key_fallback=False)
            self.assertEqual(list(Path(directory).iterdir()), [])

    def test_batch_failure_after_sending_does_not_retry_on_another_account(self):
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, {
            "MUSE2API_HOME": home, "MUSE2API_PROFILE_ROOT": home,
        }):
            import app

            account = {"id": "first", "cookies": {}}
            with patch.object(app.ACCOUNT_POOL, "acquire", return_value=account) as acquire, \
                 patch.object(app.ACCOUNT_POOL, "release"), patch.object(app, "_bind_account_proxy"), \
                 patch.object(app, "_renew_and_persist", return_value=None), \
                 patch.object(app.engine, "start"), patch.object(app.engine, "close_current_page"), \
                 patch.object(app.engine, "generate", side_effect=MuseVideoBatchError("只取得 2/6 段")) as generate:
                with self.assertRaisesRegex(MuseVideoBatchError, "2/6"):
                    app._run_generation_locked("six clips", "video", 15, segment_count=6, queue_timeout=0)
                acquire.assert_called_once()
                generate.assert_called_once()

    def test_successful_batch_is_returned_if_account_bookkeeping_fails(self):
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, {
            "MUSE2API_HOME": home, "MUSE2API_PROFILE_ROOT": home,
        }):
            import app

            account = {"id": "first", "cookies": {}}
            clips = {"clips": [{"index": 1}, {"index": 2}]}
            with patch.object(app.ACCOUNT_POOL, "acquire", return_value=account) as acquire, \
                 patch.object(app.ACCOUNT_POOL, "release"), patch.object(app, "_bind_account_proxy"), \
                 patch.object(app, "_renew_and_persist", return_value=None), \
                 patch.object(app.engine, "start"), patch.object(app.engine, "close_current_page"), \
                 patch.object(app.store, "mark", side_effect=OSError("disk write failed")), \
                 patch.object(app.engine, "generate", return_value=clips) as generate:
                self.assertEqual(app._run_generation_locked("clips", "video", 15, segment_count=2, queue_timeout=0),
                                 (clips, account["id"]))
                acquire.assert_called_once()
                generate.assert_called_once()


if __name__ == "__main__":
    if sys.argv[1:2] == ["--interrupt-after-file"]:
        from video_continuation import TimelineJob

        path = Path(sys.argv[2])
        job = TimelineJob(path, path.parent / "media", Mock(), str)
        job.load()
        engine = Mock()
        video = (Path(__file__).parent / "fixtures/flower.webm").read_bytes()
        engine.extract_bytes.return_value = (video, "video/webm", "")
        job.commit = lambda _: os._exit(73)
        job.save_clip(engine, {"id": "att", "video": {"name": "coast.webm", "src": "blob:clip"}}, set(), time.time() + 30)
    else:
        unittest.main()
