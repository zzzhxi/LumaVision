//! Stage 3 headless Linux resource peak & FD zero-leak benchmark against the
//! compiled `muse-protocol-service` binary. Run explicitly with:
//! `cargo test --release --locked --offline --test resource_baseline -- --ignored --nocapture`
use axum::{Json, Router, routing::post};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
  fs,
  net::SocketAddrV4,
  process::{Command, Stdio},
  sync::{
    Arc,
    atomic::{AtomicUsize, Ordering::SeqCst},
  },
  time::{Duration, Instant},
};
use tokio::net::TcpListener;
use tokio_tungstenite::{accept_async, tungstenite::Message};

const NOISE_PATTERN: &str = "Noise_XX_25519_AESGCM_SHA256";
const TOKEN: &str = "stage3-baseline-token-0123456789abcdef0123456789";

struct PbWriter(Vec<u8>);
impl PbWriter {
  fn new() -> Self {
    Self(Vec::new())
  }
  fn varint(&mut self, mut v: u64) {
    while v > 0x7f {
      self.0.push(((v & 0x7f) as u8) | 0x80);
      v >>= 7;
    }
    self.0.push(v as u8);
  }
  fn tag(&mut self, field: u32, wire: u32) {
    self.varint(((field << 3) | wire) as u64);
  }
  fn uint(mut self, field: u32, v: u64) -> Self {
    self.tag(field, 0);
    self.varint(v);
    self
  }
  fn bool(self, field: u32, v: bool) -> Self {
    self.uint(field, if v { 1 } else { 0 })
  }
  fn bytes(mut self, field: u32, v: &[u8]) -> Self {
    self.tag(field, 2);
    self.varint(v.len() as u64);
    self.0.extend_from_slice(v);
    self
  }
  fn finish(self) -> Vec<u8> {
    self.0
  }
}

struct PbField<'a> {
  field: u32,
  int: Option<u64>,
  bytes: Option<&'a [u8]>,
}

fn pb_decode(buf: &[u8]) -> Vec<PbField<'_>> {
  let mut out = Vec::new();
  let mut pos = 0;
  let read_varint = |p: &mut usize| -> u64 {
    let mut res = 0u64;
    let mut shift = 0u32;
    loop {
      let b = buf[*p];
      *p += 1;
      res |= ((b & 0x7f) as u64) << shift;
      if b & 0x80 == 0 {
        return res;
      }
      shift += 7;
    }
  };
  while pos < buf.len() {
    let key = read_varint(&mut pos) as u32;
    let field = key >> 3;
    match key & 7 {
      0 => out.push(PbField {
        field,
        int: Some(read_varint(&mut pos)),
        bytes: None,
      }),
      2 => {
        let len = read_varint(&mut pos) as usize;
        out.push(PbField {
          field,
          int: None,
          bytes: Some(&buf[pos..pos + len]),
        });
        pos += len;
      }
      1 => pos += 8,
      5 => pos += 4,
      _ => panic!("unexpected wire type"),
    }
  }
  out
}

fn pb_bytes<'a>(fields: &[PbField<'a>], n: u32) -> &'a [u8] {
  fields.iter().find(|f| f.field == n).unwrap().bytes.unwrap()
}
fn pb_int(fields: &[PbField<'_>], n: u32) -> Option<u64> {
  fields.iter().find(|f| f.field == n).and_then(|f| f.int)
}

fn read_proc_metrics(pid: u32) -> (u64, u64, usize) {
  let status = fs::read_to_string(format!("/proc/{pid}/status")).unwrap();
  let mut rss_kib = 0;
  let mut hwm_kib = 0;
  for line in status.lines() {
    if let Some(rest) = line.strip_prefix("VmRSS:") {
      rss_kib = rest
        .split_whitespace()
        .next()
        .unwrap()
        .parse::<u64>()
        .unwrap();
    } else if let Some(rest) = line.strip_prefix("VmHWM:") {
      hwm_kib = rest
        .split_whitespace()
        .next()
        .unwrap()
        .parse::<u64>()
        .unwrap();
    }
  }
  let fd_count = fs::read_dir(format!("/proc/{pid}/fd")).unwrap().count();
  (rss_kib, hwm_kib, fd_count)
}

async fn handle_noise_peer(
  tcp: tokio::net::TcpStream,
  chunk_size: usize,
  total_blocks: usize,
  slow_cancel: bool,
  active_streams: Arc<AtomicUsize>,
) {
  let _ = tcp.set_nodelay(true);
  let mut socket = accept_async(tokio_tungstenite::MaybeTlsStream::Plain(tcp))
    .await
    .unwrap();
  let builder = snow::Builder::new(NOISE_PATTERN.parse().unwrap());
  let key = builder.generate_keypair().unwrap();
  let mut hs = builder
    .local_private_key(&key.private)
    .unwrap()
    .build_responder()
    .unwrap();
  let mut buf = vec![0u8; 65535];
  let one = socket.next().await.unwrap().unwrap().into_data();
  hs.read_message(&one, &mut buf).unwrap();
  let n = hs.write_message(b"", &mut buf).unwrap();
  socket
    .send(Message::binary(buf[..n].to_vec()))
    .await
    .unwrap();
  let three = socket.next().await.unwrap().unwrap().into_data();
  hs.read_message(&three, &mut buf).unwrap();
  let mut transport = hs.into_transport_mode().unwrap();

  let send_reply = |transport: &mut snow::TransportState,
                    id: u64,
                    status: Option<u64>,
                    data: &[u8],
                    end: bool|
   -> Vec<u8> {
    let (field, packet) = if let Some(code) = status {
      (
        3,
        PbWriter::new()
          .uint(1, code)
          .bytes(3, data)
          .bool(4, end)
          .finish(),
      )
    } else {
      (4, PbWriter::new().bytes(1, data).bool(2, end).finish())
    };
    let frame = PbWriter::new().uint(1, id).bytes(field, &packet).finish();
    let outer = PbWriter::new().bytes(1, &frame).finish();
    let plain = PbWriter::new()
      .uint(1, id)
      .uint(2, 0)
      .uint(3, 1)
      .bytes(4, &outer)
      .finish();
    let mut out = vec![0u8; plain.len() + 32];
    let n = transport.write_message(&plain, &mut out).unwrap();
    out.truncate(n);
    out
  };

  let mut current_sid = String::new();
  let mut current_node = String::new();
  let block = vec![0x5Au8; chunk_size];

  let mut joined = Vec::new();
  let mut uploaded = 0usize;
  let mut rejected_path = None;
  let mut replaced = false;
  while let Some(Ok(msg)) = socket.next().await {
    if !msg.is_binary() {
      continue;
    }
    let raw = msg.into_data();
    let n = transport.read_message(&raw, &mut buf).unwrap();
    let rec = pb_decode(&buf[..n]);
    if pb_int(&rec, 2).unwrap_or(0) == 0 {
      joined.clear();
    }
    joined.extend_from_slice(pb_bytes(&rec, 4));
    if pb_int(&rec, 2).unwrap_or(0) + 1 < pb_int(&rec, 3).unwrap_or(1) {
      continue;
    }
    let outer = pb_decode(&joined);
    let frame = pb_decode(pb_bytes(&outer, 2));
    let id = pb_int(&frame, 1).unwrap();
    let req = pb_decode(pb_bytes(&frame, 2));
    let path = std::str::from_utf8(pb_bytes(&req, 2)).unwrap().to_owned();
    let body: Value = req
      .iter()
      .find(|f| f.field == 4)
      .and_then(|f| f.bytes)
      .map(|b| serde_json::from_slice(b).unwrap())
      .unwrap_or(Value::Null);

    match path.as_str() {
      "/fs/write" => {
        use base64::Engine;
        let data = base64::engine::general_purpose::STANDARD
          .decode(body["data_base64"].as_str().unwrap())
          .unwrap();
        assert!(data.iter().all(|b| *b == 0));
        let mut status = 200;
        if let Some(expected) = rejected_path.take() {
          assert_eq!(body["path"], expected);
          assert_eq!(body["overwrite"], true);
          assert_eq!(body["append"], false);
          assert_eq!(data.len(), 8 * 1024 * 1024);
          assert!(!replaced);
          replaced = true;
          uploaded = data.len();
        } else {
          assert_eq!(body["append"], uploaded > 0);
          assert!(data.len() <= 128 * 1024);
          if uploaded > 0 && body["path"].as_str().unwrap().contains("/fallback_") {
            status = 400;
            rejected_path = Some(body["path"].clone());
          } else {
            uploaded += data.len();
          }
        }
        let bytes = send_reply(&mut transport, id, Some(status), b"{}", true);
        if socket.send(Message::binary(bytes)).await.is_err() {
          return;
        }
      }
      "/chat/subscribe" => {
        assert_eq!(replaced, body["session_id"] == "sess-98");
        if uploaded > 0 {
          assert!(rejected_path.is_none());
          let mb = if replaced { 8 } else { 40 };
          assert_eq!(uploaded, mb * 1024 * 1024);
          // A parked connection can carry the same session's next upload.
          uploaded = 0;
          replaced = false;
        }
        current_sid = body["session_id"].as_str().unwrap().to_owned();
        let bytes = send_reply(
          &mut transport,
          id,
          Some(200),
          json!({"session_id":current_sid}).to_string().as_bytes(),
          true,
        );
        if socket.send(Message::binary(bytes)).await.is_err() {
          return;
        }
      }
      "/chat/stream" => {
        current_node = body["node_id"].as_str().unwrap().to_owned();
        let line = format!(
          "data: {}\n",
          json!({"event":"delta.message_done","session_id":current_sid,"request_node_id":current_node})
        );
        let bytes = send_reply(&mut transport, id, Some(200), line.as_bytes(), true);
        if socket.send(Message::binary(bytes)).await.is_err() {
          return;
        }
      }
      "/approvals" => {
        let bytes = send_reply(
          &mut transport,
          id,
          Some(200),
          json!({"approvals":[]}).to_string().as_bytes(),
          true,
        );
        if socket.send(Message::binary(bytes)).await.is_err() {
          return;
        }
      }
      p if p.starts_with("/chat/history?") => {
        let data = json!({
          "session_id": current_sid,
          "active_execution": false,
          "active_subagents": 0,
          "completed": true,
          "messages": [
            {"role":"user","node_id":current_node,"execution_id":"ex1"},
            {"role":"assistant","execution_id":"ex1","content":"已完成","attachments":[{"type":"video","video_path":"workspace/video.mp4"}]}
          ]
        });
        let bytes = send_reply(
          &mut transport,
          id,
          Some(200),
          data.to_string().as_bytes(),
          true,
        );
        if socket.send(Message::binary(bytes)).await.is_err() {
          return;
        }
      }
      "/fs/raw/workspace/video.mp4" => {
        active_streams.fetch_add(1, SeqCst);
        for i in 0..total_blocks {
          let bytes = send_reply(
            &mut transport,
            id,
            (i == 0).then_some(200),
            &block,
            i + 1 == total_blocks,
          );
          if socket.send(Message::binary(bytes)).await.is_err() {
            break;
          }
          if slow_cancel && i == 16 {
            tokio::time::sleep(Duration::from_secs(10)).await;
          }
        }
        active_streams.fetch_sub(1, SeqCst);
      }
      _ => panic!("unexpected baseline path {path}"),
    }
  }
}

async fn bind_local() -> (TcpListener, SocketAddrV4) {
  let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let a = l.local_addr().unwrap().to_string().parse().unwrap();
  (l, a)
}

#[ignore]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stage3_resource_peak_and_fd_zero_leak_baseline() {
  let root = tempfile::tempdir().unwrap();
  let ipc_root = root.path().join("muse-ipc");
  fs::create_dir_all(&ipc_root).unwrap();

  let (http_listener, mock_http) = bind_local().await;
  let http_app = Router::new()
    .route(
      "/api/auth/check",
      post(|| async { Json(json!({"ok":true})) }),
    )
    .route(
      "/api/hatch/vm/wake",
      post(|| async { Json(json!({"ok":true})) }),
    )
    .route(
      "/api/hatch/lease-vm",
      post(|| async {
        Json(json!({"status":"assigned","vmName":"demo","vmId":"vm1","gatewayUrl":"https://hatch.metaaivm.com"}))
      }),
    )
    .route(
      "/api/hatch/token",
      post(|| async { Json(json!({"token":"t","notary_token":"nt"})) }),
    );
  tokio::spawn(async move { axum::serve(http_listener, http_app).await.unwrap() });

  let mode = Arc::new(AtomicUsize::new(0)); // 0 = 100 MiB single, 1 = 32 MiB x 4 concurrent, 2 = slow cancel
  let active_streams = Arc::new(AtomicUsize::new(0));
  let (noise_listener, mock_noise) = bind_local().await;
  let mode_srv = mode.clone();
  let streams_srv = active_streams.clone();
  tokio::spawn(async move {
    while let Ok((tcp, _)) = noise_listener.accept().await {
      let cur_mode = mode_srv.load(SeqCst);
      let (chunk_size, total_blocks, slow) = match cur_mode {
        0 => (32 * 1024, 3200, false), // 100 MiB
        1 => (32 * 1024, 1024, false), // 32 MiB each x 4 = 128 MiB concurrent
        3 => (32 * 1024, 1, false),
        _ => (32 * 1024, 3200, true), // slow cancel
      };
      let s = streams_srv.clone();
      tokio::spawn(async move { handle_noise_peer(tcp, chunk_size, total_blocks, slow, s).await });
    }
  });

  // Find a free port for the compiled binary
  let (probe_l, listen_addr) = bind_local().await;
  drop(probe_l);

  let mut child = Command::new(env!("CARGO_BIN_EXE_muse-protocol-service"))
    .env("MUSE_PROTOCOL_TOKEN", TOKEN)
    .args([
      "--listen",
      &listen_addr.to_string(),
      "--ipc-root",
      ipc_root.to_str().unwrap(),
      "--mock-http",
      &mock_http.to_string(),
      "--mock-noise",
      &mock_noise.to_string(),
      "--max-concurrent-turns",
      "8",
      "--group-readable",
    ])
    .stdout(Stdio::null())
    .stderr(Stdio::inherit())
    .spawn()
    .unwrap();
  let pid = child.id();

  let client = reqwest::Client::builder()
    .no_proxy()
    .http1_only()
    .timeout(Duration::from_secs(120))
    .build()
    .unwrap();
  let base_url = format!("http://{listen_addr}");

  for _ in 0..50 {
    if client
      .get(format!("{base_url}/healthz"))
      .send()
      .await
      .is_ok()
    {
      break;
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
  }

  let (idle_rss, idle_hwm, idle_fd) = read_proc_metrics(pid);

  let make_turn = |idx: u32| -> (String, Value) {
    let tid = format!("mturn-00000000-0000-4000-8000-{idx:012}");
    fs::create_dir_all(ipc_root.join(&tid).join("input")).unwrap();
    fs::create_dir_all(ipc_root.join(&tid).join("output")).unwrap();
    let body = json!({
      "turnId": tid,
      "cookies": [{"name":"hatch_sess","value":"bench","domain":"muse.ai","path":"/","hostOnly":true,"secure":true}],
      "expectedCookieRev": 1,
      "sessionId": format!("sess-{idx}"),
      "requestNodeId": format!("node-{idx}"),
      "text": "bench"
    });
    (tid, body)
  };

  // 1. Single 100 MiB streaming video
  mode.store(0, SeqCst);
  let (t1, b1) = make_turn(1);
  let t1_start = Instant::now();
  let r1 = client
    .post(format!("{base_url}/v1/turns/stream"))
    .bearer_auth(TOKEN)
    .json(&b1)
    .send()
    .await
    .unwrap();
  assert_eq!(r1.status(), 200);
  let txt1 = r1.text().await.unwrap();
  let t1_ms = t1_start.elapsed().as_millis();
  let last1: Value = serde_json::from_str(txt1.lines().last().unwrap()).unwrap();
  assert_eq!(last1["type"], "complete", "{last1}");
  assert_eq!(last1["media"][0]["bytes"], 100 * 1024 * 1024);
  let mut expected_hasher = Sha256::new();
  let block_ref = vec![0x5Au8; 32 * 1024];
  for _ in 0..3200 {
    expected_hasher.update(&block_ref);
  }
  assert_eq!(
    last1["media"][0]["sha256"],
    format!("{:x}", expected_hasher.finalize())
  );
  let (after_100m_rss, after_100m_hwm, after_100m_fd) = read_proc_metrics(pid);
  fs::remove_dir_all(ipc_root.join(&t1)).unwrap();

  // 2. 4-way concurrent 32 MiB videos (128 MiB aggregate streaming)
  mode.store(1, SeqCst);
  let c_start = Instant::now();
  let mut handles = Vec::new();
  let mut tids = Vec::new();
  for i in 2..=5 {
    let (tid, body) = make_turn(i);
    tids.push(tid);
    let c = client.clone();
    let u = format!("{base_url}/v1/turns/stream");
    handles.push(tokio::spawn(async move {
      let resp = c
        .post(&u)
        .bearer_auth(TOKEN)
        .json(&body)
        .send()
        .await
        .unwrap();
      assert_eq!(resp.status(), 200);
      let txt = resp.text().await.unwrap();
      let last: Value = serde_json::from_str(txt.lines().last().unwrap()).unwrap();
      assert_eq!(last["type"], "complete", "{last}");
      assert_eq!(last["media"][0]["bytes"], 32 * 1024 * 1024);
    }));
  }
  let mut peak_4c_rss = 0u64;
  let mut peak_4c_fd = 0usize;
  loop {
    let (r, _, f) = read_proc_metrics(pid);
    peak_4c_rss = peak_4c_rss.max(r);
    peak_4c_fd = peak_4c_fd.max(f);
    if handles.iter().all(|h| h.is_finished()) {
      break;
    }
    tokio::time::sleep(Duration::from_millis(20)).await;
  }
  for h in handles {
    h.await.unwrap();
  }
  let c4_ms = c_start.elapsed().as_millis();
  let (after_4c_rss, after_4c_hwm, after_4c_fd) = read_proc_metrics(pid);
  for tid in &tids {
    fs::remove_dir_all(ipc_root.join(tid)).unwrap();
  }

  for concurrency in [4, 8] {
    mode.store(3, SeqCst);
    let mut requests = Vec::new();
    for idx in 10..10 + concurrency {
      let (tid, mut body) = make_turn(idx);
      fs::File::create(ipc_root.join(&tid).join("input/ref.bin"))
        .unwrap()
        .set_len(40 * 1024 * 1024)
        .unwrap();
      body["attachments"] = json!([{"file":"ref.bin","name":"参考文件.bin"}]);
      let req = client
        .post(format!("{base_url}/v1/turns/stream"))
        .bearer_auth(TOKEN)
        .json(&body);
      requests.push(tokio::spawn(async move {
        let txt = req.send().await.unwrap().text().await.unwrap();
        let last: Value = serde_json::from_str(txt.lines().last().unwrap()).unwrap();
        assert_eq!(last["type"], "complete", "{last}");
        tid
      }));
    }
    for req in requests {
      fs::remove_dir_all(ipc_root.join(req.await.unwrap())).unwrap();
    }
    let (_, peak, _) = read_proc_metrics(pid);
    println!("uploads={concurrency} x 40 MiB, process HWM={peak} KiB");
    assert!(peak < 128 * 1024);
  }

  // Measure a real append rejection at the exact whole-file limit.
  let (fallback_id, mut fallback) = make_turn(98);
  fs::File::create(ipc_root.join(&fallback_id).join("input/fallback.bin"))
    .unwrap()
    .set_len(8 * 1024 * 1024)
    .unwrap();
  fallback["attachments"] = json!([{"file":"fallback.bin","name":"fallback.bin"}]);
  let reply = client
    .post(format!("{base_url}/v1/turns/stream"))
    .bearer_auth(TOKEN)
    .json(&fallback)
    .send()
    .await
    .unwrap()
    .text()
    .await
    .unwrap();
  let last: Value = serde_json::from_str(reply.lines().last().unwrap()).unwrap();
  assert_eq!(last["type"], "complete", "{last}");
  println!("8 MiB overwrite HWM={} KiB", read_proc_metrics(pid).1);
  fs::remove_dir_all(ipc_root.join(fallback_id)).unwrap();

  let (cancel_id, mut cancel_body) = make_turn(99);
  let upload_path = ipc_root.join(&cancel_id).join("input/cancel.bin");
  fs::File::create(&upload_path)
    .unwrap()
    .set_len(40 * 1024 * 1024)
    .unwrap();
  cancel_body["attachments"] = json!([{"file":"cancel.bin","name":"cancel.bin"}]);
  let response = client
    .post(format!("{base_url}/v1/turns/stream"))
    .bearer_auth(TOKEN)
    .json(&cancel_body)
    .send()
    .await
    .unwrap();
  assert_eq!(response.status(), 200);
  let is_open = || {
    fs::read_dir(format!("/proc/{pid}/fd"))
      .unwrap()
      .flatten()
      .any(|entry| fs::read_link(entry.path()).ok().as_ref() == Some(&upload_path))
  };
  for _ in 0..200 {
    if is_open() {
      break;
    }
    tokio::time::sleep(Duration::from_millis(5)).await;
  }
  assert!(is_open(), "wait for actual file read before cancelling");
  drop(response);
  for _ in 0..200 {
    if !is_open() {
      break;
    }
    tokio::time::sleep(Duration::from_millis(5)).await;
  }
  assert!(!is_open());
  assert_eq!(
    fs::read_dir(ipc_root.join(&cancel_id).join("output"))
      .unwrap()
      .count(),
    0
  );
  fs::remove_dir_all(ipc_root.join(cancel_id)).unwrap();

  // 3. Mid-stream cancel/disconnect: verify partial output cleaned, RSS recovers, FDs return to baseline
  mode.store(2, SeqCst);
  let (t6, b6) = make_turn(6);
  let resp6 = client
    .post(format!("{base_url}/v1/turns/stream"))
    .bearer_auth(TOKEN)
    .json(&b6)
    .send()
    .await
    .unwrap();
  assert_eq!(resp6.status(), 200);
  // Wait until partial file is created in output/
  for _ in 0..200 {
    if fs::read_dir(ipc_root.join(&t6).join("output"))
      .unwrap()
      .count()
      > 0
    {
      break;
    }
    tokio::time::sleep(Duration::from_millis(10)).await;
  }
  assert_eq!(
    fs::read_dir(ipc_root.join(&t6).join("output"))
      .unwrap()
      .count(),
    1
  );
  drop(resp6);
  for _ in 0..200 {
    if fs::read_dir(ipc_root.join(&t6).join("output"))
      .unwrap()
      .count()
      == 0
    {
      break;
    }
    tokio::time::sleep(Duration::from_millis(15)).await;
  }
  assert_eq!(
    fs::read_dir(ipc_root.join(&t6).join("output"))
      .unwrap()
      .count(),
    0,
    "cancelled partial output must be deleted"
  );
  fs::remove_dir_all(ipc_root.join(&t6)).unwrap();
  // Close the load generator's idle keep-alives before counting service-owned FDs.
  let (_, _, before_drop) = read_proc_metrics(pid);
  drop(client);
  println!("FDs before dropping HTTP load generator: {before_drop}");
  tokio::time::sleep(Duration::from_millis(300)).await;
  // Only completed sessions may still have parked sockets (1 + 4 downloads,
  // 8 distinct upload sessions and the overwrite). Neither cancellation may park.
  let after_drop = read_proc_metrics(pid).2;
  let completed_sessions = 1 + 4 + 8 + 1;
  // The service parks successful Noise sessions for 30 seconds. Require
  // expiry during true idle time, without another request to trigger cleanup.
  for _ in 0..400 {
    if read_proc_metrics(pid).2 <= idle_fd + 2 {
      break;
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
  }
  let (post_cancel_rss, post_cancel_hwm, post_cancel_fd) = read_proc_metrics(pid);
  let ipc_leftover = fs::read_dir(&ipc_root).unwrap().count();
  assert_eq!(ipc_leftover, 0, "muse-ipc must have zero leftover dirs");

  let _ = child.kill();
  let _ = child.wait();

  let report = json!({
    "idle": { "rssKiB": idle_rss, "hwmKiB": idle_hwm, "fd": idle_fd },
    "single100MiB": { "durationMs": t1_ms, "rssKiB": after_100m_rss, "hwmKiB": after_100m_hwm, "fd": after_100m_fd },
    "concurrent4x32MiB": { "durationMs": c4_ms, "sampledPeakRssKiB": peak_4c_rss, "afterRssKiB": after_4c_rss, "hwmKiB": after_4c_hwm, "sampledPeakFd": peak_4c_fd, "afterFd": after_4c_fd },
    "postCancel": { "rssKiB": post_cancel_rss, "hwmKiB": post_cancel_hwm, "fd": post_cancel_fd, "ipcLeftover": ipc_leftover }
  });
  println!("STAGE3_BASELINE_JSON={report}");
  assert!(
    after_drop <= idle_fd + completed_sessions,
    "unexpected open FDs after cancellation: idle={idle_fd}, after_drop={after_drop}"
  );
  // Assert no FD leak (allow <= 2 pooled idle keep-alive sockets tolerance)
  assert!(
    post_cancel_fd <= idle_fd + 2,
    "FD leak detected: idle={idle_fd}, post_cancel={post_cancel_fd}"
  );
  // Assert streaming memory stays far below payload size (< 64 MiB HWM for 100 MiB & 4x32 MiB!)
  assert!(
    post_cancel_hwm < 64 * 1024,
    "Peak RSS too high: {post_cancel_hwm} KiB"
  );
}
