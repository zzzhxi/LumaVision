//! Stateless Muse protocol executor with live and loopback-mock modes.
mod codec;
mod deletion;
mod history;
pub(crate) mod noise;
mod parsing;
#[cfg(feature = "phase0b")]
pub(crate) mod probe;
pub(crate) use parsing::resolve_noise_ws_url;
#[cfg(test)]
mod tests;

use crate::{
  approval,
  cookie_jar::Jar,
  output::Output,
  protocol_client::{Client, DEFAULT_SUB_ACTION},
  types::*,
};
use base64::Engine as _;
#[cfg(test)]
use codec::*;
use history::*;
use noise::Noise;
use parsing::*;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const PARKED_NOISE_TTL: Duration = Duration::from_secs(30);
const PARKED_NOISE_MAX: usize = 16;

#[derive(Default)]
pub(crate) struct NoisePool {
  entries: Mutex<HashMap<[u8; 32], (Noise, Instant)>>,
}

impl NoisePool {
  pub(crate) fn new() -> Arc<Self> {
    let pool = Arc::new(Self::default());
    // Expire parked sockets even when no more requests arrive. The timer
    // must not keep the router (or its idle connections) alive.
    let weak = Arc::downgrade(&pool);
    tokio::spawn(async move {
      loop {
        tokio::time::sleep(Duration::from_secs(5)).await;
        let Some(pool) = weak.upgrade() else { return };
        let mut map = pool.entries.lock().unwrap_or_else(|e| e.into_inner());
        Self::sweep(&mut map, Instant::now());
      }
    });
    pool
  }

  fn sweep(map: &mut HashMap<[u8; 32], (Noise, Instant)>, now: Instant) {
    map.retain(|_, (_, ts)| now.saturating_duration_since(*ts) <= PARKED_NOISE_TTL);
  }

  pub(crate) fn take(&self, key: &[u8; 32]) -> Option<Noise> {
    let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    Self::sweep(&mut map, now);
    map.remove(key).map(|(conn, _)| conn)
  }

  pub(crate) fn put(&self, key: [u8; 32], conn: Noise) {
    let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    Self::sweep(&mut map, now);
    if map.len() >= PARKED_NOISE_MAX
      && let Some(oldest_key) = map.iter().min_by_key(|(_, (_, ts))| *ts).map(|(k, _)| *k)
    {
      map.remove(&oldest_key);
    }
    map.insert(key, (conn, now));
  }
}

fn noise_pool_key(session_id: &str, cookie_fp: &[u8; 32], proxy: Option<&str>) -> Option<[u8; 32]> {
  if !valid_id(session_id) {
    return None;
  }
  let mut hasher = Sha256::new();
  hasher.update(session_id.as_bytes());
  hasher.update([0]);
  hasher.update(proxy.unwrap_or("").as_bytes());
  hasher.update([0]);
  hasher.update(cookie_fp);
  Some(hasher.finalize().into())
}

fn clean_download_name(raw: &str) -> Option<String> {
  let base = raw.trim().rsplit(['/', '\\']).next().unwrap_or("").trim();
  let clean: String = base
    .chars()
    .filter(|c| !c.is_control() && !matches!(c, '/' | '\\' | '\0'))
    .take(160)
    .collect();
  let trimmed = clean.trim_matches(['.', ' ']);
  if trimmed.is_empty() {
    None
  } else {
    Some(trimmed.to_owned())
  }
}

pub(crate) fn extract_sub_action_id(js: &str) -> Option<String> {
  extract_muse_sub_action_id_from_script(js)
}

fn sanitize_upload_name(raw: &str, fallback: &str) -> String {
  let clean: String = raw
    .trim()
    .rsplit(['/', '\\'])
    .next()
    .unwrap_or("")
    .chars()
    .map(|c| {
      if c.is_alphanumeric() || matches!(c, '.' | '-' | '_') {
        c
      } else {
        '_'
      }
    })
    .collect();
  let name = clean.trim_matches(['.', ' ', '_']);
  if !name.chars().any(char::is_alphanumeric) {
    return fallback.to_owned();
  }
  let (stem, ext) = match name.rfind('.') {
    Some(i) if i > 0 && name.len() - i <= 20 => (&name[..i], &name[i..]),
    _ => (name, ""),
  };
  format!(
    "{}{ext}",
    &stem[..stem.floor_char_boundary((200 - ext.len()).min(stem.len()))]
  )
}

// Limit peak in-flight JSON/base64 buffers across all sessions, independent of chat concurrency.
static UPLOAD_SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
static WHOLE_FILE_SLOT: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
const MAX_WHOLE_FILE_BYTES: u64 = 8 * 1024 * 1024;

fn upload_body(path: &str, bytes: &[u8], append: bool) -> Value {
  let mut body = json!({
    "path": path,
    "overwrite": !append,
    "append": append,
    "create_parent": !append
  });
  body["data_base64"] = Value::String(base64::engine::general_purpose::STANDARD.encode(bytes));
  body
}

async fn upload_attachments(
  conn: &mut Noise,
  out: &mut Output,
  req: &Request,
  events: &Events,
) -> Result<(Vec<Value>, HashSet<String>)> {
  const UPLOAD_CHUNK_BYTES: usize = 128 * 1024;
  out.reset_inputs();
  if req.attachments.len() > 10 {
    return Err("invalid_request");
  }
  let mut items = Vec::new();
  let mut uploaded_paths = HashSet::new();
  let prefix: String = req
    .turn_id
    .chars()
    .filter(|c| c.is_ascii_alphanumeric())
    .rev()
    .take(8)
    .collect();
  let mut last_progress = Instant::now();
  let emit_uploading = |last: &mut Instant, force: bool| {
    if force || last.elapsed() >= Duration::from_secs(5) {
      let _ = events.try_send(Ok(
        "{\"type\":\"progress\",\"stage\":\"uploading\",\"submissionState\":\"not_submitted\"}\n"
          .into(),
      ));
      *last = Instant::now();
    }
  };
  for (idx, att) in req.attachments.iter().enumerate() {
    emit_uploading(&mut last_progress, true);
    let (mut input, size) = out.open_input(&att.file)?;
    let _permit = UPLOAD_SLOTS.acquire().await.map_err(|_| "protocol_busy")?;
    let mut bytes = vec![0; UPLOAD_CHUNK_BYTES.min(size as usize)];
    input
      .read_exact(&mut bytes)
      .map_err(|_| "input_unavailable")?;
    let fallback = format!("ref-{idx}.bin");
    let display = sanitize_upload_name(
      if att.name.trim().is_empty() {
        &att.file
      } else {
        &att.name
      },
      &fallback,
    );
    let (stem, ext) = match display.rfind('.') {
      Some(dot) if dot > 0 => (&display[..dot], &display[dot..]),
      _ => (display.as_str(), ""),
    };
    let remote_path = format!("workspace/user/files/{stem}_{idx}_{prefix}{ext}");
    let mime = if !att.mime.trim().is_empty() {
      att.mime.trim().to_owned()
    } else {
      detect_mime_from_magic(&bytes)
        .or_else(|| infer_mime_from_ext(&display))
        .unwrap_or("application/octet-stream")
        .to_owned()
    };
    let mut confirmed_path = remote_path.clone();
    let mut remaining = size as usize;
    for chunk_idx in 0..remaining.div_ceil(UPLOAD_CHUNK_BYTES) {
      let len = remaining.min(UPLOAD_CHUNK_BYTES);
      if chunk_idx > 0 {
        emit_uploading(&mut last_progress, false);
        input
          .read_exact(&mut bytes[..len])
          .map_err(|_| "input_unavailable")?;
      }
      remaining -= len;
      let body = upload_body(&remote_path, &bytes[..len], chunk_idx > 0);
      let reply = match conn.json(0, "/fs/write", Some(body)).await {
        Err("append_rejected") if chunk_idx > 0 && size <= MAX_WHOLE_FILE_BYTES => {
          let _whole = WHOLE_FILE_SLOT
            .acquire()
            .await
            .map_err(|_| "protocol_busy")?;
          input.rewind().map_err(|_| "input_unavailable")?;
          let mut whole = vec![0; size as usize];
          input
            .read_exact(&mut whole)
            .map_err(|_| "input_unavailable")?;
          let body = upload_body(&remote_path, &whole, false);
          drop(whole);
          remaining = 0;
          confirmed_path = remote_path.clone();
          conn
            .json(0, "/fs/write", Some(body))
            .await
            .map_err(|e| if e == GATEWAY { "upload_failed" } else { e })?
        }
        Err("append_rejected") => return Err("upload_limit"),
        other => other?,
      };
      if let Some(p) = reply["path"]
        .as_str()
        .or_else(|| reply["result"]["path"].as_str())
        .or_else(|| reply["data"]["path"].as_str())
        .and_then(normalize_muse_daemon_rel_path)
      {
        confirmed_path = p;
      }
      if remaining == 0 {
        break;
      }
    }
    if input.read(&mut [0u8; 1]).map_err(|_| "input_unavailable")? != 0 {
      return Err("upload_limit");
    }
    uploaded_paths.insert(remote_path);
    uploaded_paths.insert(confirmed_path.clone());
    items.push(json!({
      "type": "file_ref",
      "mime_type": mime,
      "path": confirmed_path,
      "filename": display
    }));
  }
  Ok((items, uploaded_paths))
}

async fn stream(
  conn: &mut Noise,
  items: &[Value],
  req: &Request,
  state: &mut Submission,
  decisions: &mut approval::Decisions,
  events: &Events,
) -> Result<Option<String>> {
  let sid = &req.session_id;
  let debug = std::env::var_os("MUSE_PROTOCOL_DEBUG").is_some();
  // Pending approvals predate this request and cannot be authorized by this turn.
  approval::check(conn, req, false, decisions).await?;
  let (sub_ack, sub_open) = conn
    .open_subscription(
      "/chat/subscribe",
      json!({"session_id":sid,"capabilities":["delta_stream"]}),
    )
    .await?;
  if let Some(sub_sid) = sub_ack
    .as_ref()
    .and_then(|v| v.get("session_id"))
    .and_then(Value::as_str)
    .filter(|s| !s.is_empty())
    && sub_sid != sid
  {
    return Err("unmatched");
  }
  let body = json!({
    "items": items,
    "node_id": req.request_node_id,
    "session_id": sid,
    "capabilities": ["delta_stream"]
  });
  let mut chat_line = Vec::new();
  let mut sub_line = Vec::new();
  let mut done = false;
  let mut last_done_pending = false;
  let mut stream_state = MuseStreamState::default();
  let mut ack_message_id: Option<String> = None;
  let handle_line = |raw_bytes: &[u8],
                     is_sub: bool,
                     done: &mut bool,
                     last_done_pending: &mut bool,
                     stream_state: &mut MuseStreamState,
                     ack_msg_id: &mut Option<String>|
   -> Result<()> {
    let raw = std::str::from_utf8(raw_bytes).map_err(|_| GATEWAY)?.trim();
    let raw = raw.strip_prefix("data:").unwrap_or(raw).trim();
    if raw.is_empty() || raw == "[DONE]" || raw.starts_with(':') || raw.starts_with("event:") {
      return Ok(());
    }
    let msg: Value = serde_json::from_str(raw).map_err(|_| GATEWAY)?;
    let payload = msg.get("payload").unwrap_or(&msg);
    let ev = msg["event"]
      .as_str()
      .or_else(|| msg["event_name"].as_str())
      .or_else(|| msg["type"].as_str())
      .unwrap_or("");
    if debug {
      let keys: Vec<&str> = msg
        .as_object()
        .map(|o| o.keys().map(String::as_str).collect())
        .unwrap_or_default();
      eprintln!(
        "[muse-proto-diag] sse src={} event={ev:?} keys={keys:?}",
        if is_sub { "sub" } else { "chat" }
      );
    }
    if let Some(ev_sid) = msg["session_id"]
      .as_str()
      .or_else(|| payload["session_id"].as_str())
      .filter(|s| !s.is_empty())
      && ev_sid != sid
    {
      if is_sub {
        return Ok(());
      }
      return Err("unmatched");
    }
    if let Some(ev_node) = msg["request_node_id"]
      .as_str()
      .or_else(|| payload["request_node_id"].as_str())
      .filter(|s| !s.is_empty())
      && ev_node != req.request_node_id
    {
      if is_sub {
        return Ok(());
      }
      return Err("unmatched");
    }
    if let Some(code) = msg["error"]
      .as_str()
      .or_else(|| msg["error"]["code"].as_str())
    {
      if let Some(reason) = crate::protocol_client::video_restriction(code).or_else(|| {
        msg["error"]["message"]
          .as_str()
          .and_then(crate::protocol_client::video_restriction)
      }) {
        return Err(reason);
      }
      return Err(match code {
        "cvm_required" => "cvm_required",
        "waf_blocked" => "waf_blocked",
        "auth_expired" => "auth_expired",
        "quota_exhausted" => "quota_exhausted",
        "rate_limited" => "rate_limited",
        _ => GATEWAY,
      });
    }
    if matches!(ev, "heartbeat" | "ping") {
      let _ = events.try_send(Ok(
        "{\"type\":\"progress\",\"stage\":\"working\",\"submissionState\":\"submitted\"}\n".into(),
      ));
      return Ok(());
    }
    if matches!(ev, "review.requested" | "task_review_required") {
      return Err("pending_review");
    }
    if !is_sub
      && ack_msg_id.is_none()
      && !is_muse_subagent_event(&msg, payload)
      && (matches!(ev, "" | "ack" | "chat.ack" | "message_ack") || msg["ack"] == true)
      && let Some(mid) = msg["message_id"].as_str().filter(|s| valid_id(s))
    {
      *ack_msg_id = Some(mid.to_owned());
      let event = json!({"type":"progress","stage":"working","submissionState":"submitted","ackMessageId":mid});
      events
        .try_send(Ok(format!("{event}\n")))
        .map_err(|_| "pending_verification")?;
    }
    let subagent = is_muse_subagent_event(&msg, payload);
    if ev == "agent.status" {
      if !subagent {
        let code = apply_root_agent_status_update(stream_state, payload);
        if is_review_pending(&code) {
          return Err("pending_review");
        }
        if debug {
          eprintln!(
            "[muse-proto-diag] root agent.status code={code:?} subagents={} saw_done={}",
            stream_state.active_subagent_count, stream_state.saw_message_done
          );
        }
        if stream_state.saw_message_done {
          *done = !*last_done_pending
            && is_muse_idle_activity(&code)
            && !code.is_empty()
            && stream_state.active_subagent_count == 0;
        }
      }
      let _ = events.try_send(Ok(
        "{\"type\":\"progress\",\"stage\":\"working\",\"submissionState\":\"submitted\"}\n".into(),
      ));
    } else if ev == "delta.message_start" {
      if !subagent {
        stream_state.new_bubble();
        *done = false;
        *last_done_pending = false;
      }
      let _ = events.try_send(Ok(
        "{\"type\":\"progress\",\"stage\":\"working\",\"submissionState\":\"submitted\"}\n".into(),
      ));
    } else if ev == "delta.message_done" {
      if subagent {
        let _ = events.try_send(Ok(
          "{\"type\":\"progress\",\"stage\":\"working\",\"submissionState\":\"submitted\"}\n"
            .into(),
        ));
        return Ok(());
      }
      stream_state.saw_message_done = true;
      // Only explicit unfinished work survives a subsequent root idle event.
      *last_done_pending =
        muse_message_done_has_pending_work(&msg) || muse_message_done_has_pending_work(payload);
      let pending_work = *last_done_pending
        || stream_state.active_subagent_count > 0
        || is_muse_waiting_activity(&stream_state.last_activity_code);
      let active_on_sub = is_sub && is_muse_active_activity(&stream_state.last_activity_code);
      if pending_work || active_on_sub {
        *done = false;
        let _ = events.try_send(Ok(
          "{\"type\":\"progress\",\"stage\":\"working\",\"submissionState\":\"submitted\"}\n"
            .into(),
        ));
      } else {
        *done = true;
      }
    } else if ev == "delta.text_append" && !subagent {
      if stream_state.saw_message_done {
        stream_state.new_bubble();
        *done = false;
        *last_done_pending = false;
      }
      let _ = events.try_send(Ok(
        "{\"type\":\"progress\",\"stage\":\"streaming\",\"submissionState\":\"submitted\"}\n"
          .into(),
      ));
    } else if ev.starts_with("tool.") || ev.starts_with("subagent.") {
      let _ = events.try_send(Ok(
        "{\"type\":\"progress\",\"stage\":\"working\",\"submissionState\":\"submitted\"}\n".into(),
      ));
    }
    Ok(())
  };
  conn
    .stream_chat(
      body,
      state,
      req,
      decisions,
      events,
      |is_sub, chunk, ended| {
        let buf = if is_sub {
          &mut sub_line
        } else {
          &mut chat_line
        };
        for &byte in chunk {
          if byte != b'\n' {
            if buf.len() >= 1024 * 1024 {
              return Err(GATEWAY);
            }
            buf.push(byte);
            continue;
          }
          handle_line(
            buf,
            is_sub,
            &mut done,
            &mut last_done_pending,
            &mut stream_state,
            &mut ack_message_id,
          )?;
          buf.clear();
        }
        if ended && !buf.is_empty() && !is_sub && sub_open {
          // Live /chat/stream may return a single non-newline-terminated JSON ACK while events stream on /chat/subscribe.
          if serde_json::from_slice::<Value>(buf).is_ok() {
            handle_line(
              buf,
              is_sub,
              &mut done,
              &mut last_done_pending,
              &mut stream_state,
              &mut ack_message_id,
            )?;
            buf.clear();
          }
        }
        Ok(done)
      },
    )
    .await?;
  if !chat_line.is_empty() || !done {
    return Err("pending_verification");
  }
  Ok(ack_message_id)
}

#[allow(clippy::too_many_arguments)]
async fn deliver(
  conn: &mut Noise,
  client: &mut Client<'_>,
  out: &mut Output,
  req: &Request,
  node: &str,
  fallback_node: Option<&str>,
  decisions: &mut approval::Decisions,
  settle: bool,
  is_mock: bool,
  events: &Events,
  uploaded_paths: &HashSet<String>,
) -> Result<Value> {
  let debug = std::env::var_os("MUSE_PROTOCOL_DEBUG").is_some();
  let sid = &req.session_id;
  let mut limit = 100;
  let mut path = format!("/chat/history?limit={limit}&session_id={sid}");
  let pending_entry = req
    .pending_requests
    .iter()
    .find(|p| p.request_node_id == node);
  let legacy = pending_entry.and_then(|p| p.legacy_anchor.as_deref());
  let legacy_fallbacks = pending_entry
    .map(|p| p.legacy_anchor_fallbacks.as_slice())
    .unwrap_or(&[]);
  let settle_delays: &[u64] = if !settle {
    &[]
  } else if is_mock {
    &[5, 5]
  } else {
    &[1000, 2000, 3000]
  };

  let mut downloaded: HashMap<String, Value> = HashMap::new();
  let max_verify_passes = if settle { 2 } else { 1 };
  let mut last_hb = Instant::now();
  let emit_working = |last: &mut Instant| {
    if settle && last.elapsed() >= Duration::from_secs(15) {
      let _ = events.try_send(Ok(
        "{\"type\":\"progress\",\"stage\":\"working\",\"submissionState\":\"submitted\"}\n".into(),
      ));
      *last = Instant::now();
    }
  };
  let emit_downloading = |last: &mut Instant| {
    if settle && last.elapsed() >= Duration::from_secs(15) {
      let _ = events.try_send(Ok(
        "{\"type\":\"progress\",\"stage\":\"downloading\",\"submissionState\":\"submitted\"}\n"
          .into(),
      ));
      *last = Instant::now();
    }
  };

  for pass in 0..max_verify_passes {
    let mut initial_snap = None;
    let mut matched_legacy_hash: Option<&str> = None;
    for attempt in 0..=settle_delays.len() {
      emit_working(&mut last_hb);
      approval::check(conn, req, settle && pass == 0, decisions).await?;
      let mut hist = conn.json(0, &path, None).await?;
      // Grow the bounded history window only when the requested identity is outside it.
      loop {
        let data = hist
          .get("data")
          .or_else(|| hist.get("result"))
          .unwrap_or(&hist);
        let entries = muse_history_entries_sorted(data);
        if limit >= 1600
          || (entries.len() < limit && data["has_more"] != true)
          || (legacy.is_none()
            && legacy_fallbacks.is_empty()
            && entries
              .iter()
              .any(|e| history_entry_role(e) == "user" && muse_user_matches(e, node)))
        {
          break;
        }
        limit *= 2;
        path = format!("/chat/history?limit={limit}&session_id={sid}");
        emit_working(&mut last_hb);
        hist = conn.json(0, &path, None).await?;
      }
      let target = if legacy.is_some() || !legacy_fallbacks.is_empty() {
        let mut found = None;
        let candidates_hash = legacy
          .into_iter()
          .chain(legacy_fallbacks.iter().map(String::as_str));
        for hash in candidates_hash {
          match legacy_node(&hist, hash, limit) {
            Ok(id) => {
              matched_legacy_hash = Some(hash);
              found = Some(id);
              break;
            }
            Err("unmatched") => continue,
            Err(code) => return Err(code),
          }
        }
        found.ok_or("unmatched")?
      } else {
        node.to_owned()
      };
      let snap_res = match snapshot(&hist, sid, &target) {
        Ok((t, c)) => Ok((target, t, c)),
        Err("unmatched") if fallback_node.is_some_and(|fb| !fb.is_empty() && fb != node) => {
          let fb = fallback_node.unwrap();
          snapshot(&hist, sid, fb).map(|(t, c)| {
            if debug {
              eprintln!("[muse-proto-diag] snapshot matched via stream ack message_id");
            }
            (fb.to_owned(), t, c)
          })
        }
        Err(code) => Err(code),
      };
      match snap_res {
        Ok(ok) => {
          initial_snap = Some(ok);
          break;
        }
        Err("pending_verification") if attempt < settle_delays.len() => {
          if debug {
            eprintln!(
              "[muse-proto-diag] deliver settle retry {} after {}ms",
              attempt + 1,
              settle_delays[attempt]
            );
          }
          tokio::time::sleep(Duration::from_millis(settle_delays[attempt])).await;
        }
        Err(code) => {
          if debug {
            let root = hist
              .get("data")
              .or_else(|| hist.get("result"))
              .unwrap_or(&hist);
            let keys: Vec<&str> = root
              .as_object()
              .map(|o| o.keys().map(String::as_str).collect())
              .unwrap_or_default();
            let evs = muse_history_entries_sorted(root);
            let roles: Vec<String> = evs.iter().map(|e| history_entry_role(e)).collect();
            eprintln!(
              "[muse-proto-diag] snapshot_err={code} root_keys={keys:?} ev_len={} roles={roles:?}",
              evs.len()
            );
          }
          return Err(code);
        }
      }
    }

    let (matched_node, text, raw_candidates) = initial_snap.ok_or("pending_verification")?;
    let candidates = filter_out_muse_uploaded_candidates(raw_candidates, uploaded_paths);
    if debug {
      let kinds: Vec<&str> = candidates.iter().map(|c| c.kind.as_str()).collect();
      eprintln!(
        "[muse-proto-diag] deliver pass={} text_len={} candidates={kinds:?}",
        pass,
        text.len()
      );
    }

    // Automatic catch-up can skip a previously delivered, unchanged list of media.
    // Manual sync and pending turns always download and validate the files again.
    let mut digest = Sha256::new();
    for candidate in &candidates {
      digest.update((candidate.dedup_key.len() as u64).to_be_bytes());
      digest.update(candidate.dedup_key.as_bytes());
      digest.update(candidate.kind.as_bytes());
    }
    let media_key = format!("{:x}", digest.finalize());
    let unchanged = !settle
      && req
        .pending_requests
        .iter()
        .any(|p| p.request_node_id == node && p.known_media.as_ref() == Some(&media_key));
    let mut media = vec![];
    let mut missing = 0;
    let mut missing_video = 0;
    let mut seen = HashSet::new();
    if !candidates.is_empty() && settle {
      let _ = events.try_send(Ok(
        "{\"type\":\"progress\",\"stage\":\"downloading\",\"submissionState\":\"submitted\"}\n"
          .into(),
      ));
      last_hb = Instant::now();
    }
    for candidate in candidates.iter().filter(|_| !unchanged) {
      let delivered_kind = match candidate.kind.as_str() {
        "image" => "image",
        "video" => "video",
        "audio" => "audio",
        "document" | "file" => "document",
        _ => return Err("unsupported_media"),
      };
      if !seen.insert(&candidate.dedup_key) {
        continue;
      }
      if let Some(existing) = downloaded.get(&candidate.dedup_key) {
        media.push(existing.clone());
        continue;
      }
      emit_downloading(&mut last_hb);
      let mut file = out.file()?;
      let read = match &candidate.source {
        MuseMediaSource::DaemonPath(p) => {
          if !p.starts_with("workspace/") || p.contains('%') || is_muse_user_uploaded_path(p) {
            return Err("unsafe_path");
          }
          let enc_path = p
            .split('/')
            .map(percent_encode_path_segment)
            .collect::<Vec<_>>()
            .join("/");
          let primary = conn
            .request(0, &format!("/fs/raw/{enc_path}"), None, None, |bytes| {
              emit_downloading(&mut last_hb);
              file.write(bytes)
            })
            .await;
          if matches!(primary, Err("missing_media"))
            && let Some(fb_url) = candidate.fallback_http_url.as_deref()
          {
            drop(file);
            file = out.file()?;
            match client
              .download_with_progress(fb_url, &mut file, || emit_downloading(&mut last_hb))
              .await
            {
              Err("unsafe_url") => Err("missing_media"),
              other => other,
            }
          } else {
            primary
          }
        }
        MuseMediaSource::HttpUrl(url) => {
          client
            .download_with_progress(url, &mut file, || emit_downloading(&mut last_hb))
            .await
        }
        MuseMediaSource::DataUrl(url) => {
          let (_, encoded) = url.split_once(',').ok_or("invalid_media")?;
          if encoded.len() > 3 * 1024 * 1024 {
            return Err("media_limit");
          }
          let body = json!({"data_base64":encoded}).to_string();
          let (bytes, mime) = extract_muse_daemon_payload_bytes(body.into_bytes(), 2 * 1024 * 1024)
            .ok_or("invalid_media")?;
          if delivered_kind != "document"
            && !mime.is_some_and(|m| m.starts_with(&format!("{delivered_kind}/")))
          {
            return Err("invalid_media");
          }
          file.write(&bytes)
        }
      };
      if matches!(read, Err("missing_media")) {
        missing += 1;
        missing_video += usize::from(delivered_kind == "video");
        continue;
      }
      read?;
      let mut meta = file.finish(delivered_kind)?;
      let raw_name = candidate
        .name
        .as_deref()
        .or_else(|| match &candidate.source {
          MuseMediaSource::DaemonPath(p) => p.rsplit('/').next(),
          MuseMediaSource::HttpUrl(u) => u
            .split(['?', '#'])
            .next()
            .and_then(|s| s.rsplit('/').next()),
          MuseMediaSource::DataUrl(_) => None,
        });
      if let Some(clean_name) = raw_name.and_then(clean_download_name) {
        meta["name"] = json!(clean_name);
      }
      downloaded.insert(candidate.dedup_key.clone(), meta.clone());
      media.push(meta);
    }

    let verify = conn.json(0, &path, None).await?;
    if let Some(hash) = matched_legacy_hash
      && legacy_node(&verify, hash, limit)? != matched_node
    {
      return Err("unmatched");
    }
    let (verify_text, verify_raw_candidates) = snapshot(&verify, sid, &matched_node)?;
    let verify_candidates =
      filter_out_muse_uploaded_candidates(verify_raw_candidates, uploaded_paths);
    let same_media = verify_candidates.len() == candidates.len()
      && verify_candidates
        .iter()
        .zip(candidates.iter())
        .all(|(a, b)| a.kind == b.kind && a.dedup_key == b.dedup_key);
    if verify_text != text || !same_media {
      if debug {
        eprintln!(
          "[muse-proto-diag] verify_mismatch pass={} text_same={} media_same={}",
          pass,
          verify_text == text,
          same_media
        );
      }
      if pass + 1 < max_verify_passes {
        let wait_ms = if is_mock { 5 } else { 1000 };
        tokio::time::sleep(Duration::from_millis(wait_ms)).await;
        continue;
      }
      return Err("pending_verification");
    }
    approval::check(conn, req, false, decisions).await?;
    return Ok(
      json!({"requestNodeId":node,"matchedNodeId":matched_node,"ackMessageId":fallback_node,"text":text,"media":media,"mediaKey":media_key,"missing":missing,"missingVideo":missing_video}),
    );
  }
  Err("pending_verification")
}

async fn query_quota(client: &mut Client<'_>, hint: Option<&str>) -> Result<Value> {
  let initial = hint
    .map(str::trim)
    .filter(|s| (32..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit()))
    .unwrap_or(DEFAULT_SUB_ACTION);
  let mut action_id = initial.to_owned();
  let parsed = match client.subscription(&action_id).await {
    Ok(raw) => parse_muse_subscription_response(&raw).ok_or("subscription_unrecognized"),
    Err(code) => Err(code),
  };
  let (_, remaining, quota) = match parsed {
    Ok(ok) => ok,
    Err("subscription_conflict" | "subscription_unrecognized") => {
      let fresh = client.discover_subscription_action().await?;
      action_id = fresh;
      let raw = client.subscription(&action_id).await?;
      parse_muse_subscription_response(&raw).ok_or("subscription_unrecognized")?
    }
    Err(code) => return Err(code),
  };
  Ok(json!({
    "remaining": remaining,
    "quota": quota,
    "actionId": action_id,
    "setCookies": client.jar.changes
  }))
}

#[allow(clippy::too_many_arguments)]
pub async fn run(
  route: &str,
  mut req: Request,
  cfg: &Config,
  pool: &NoisePool,
  timeout: std::time::Duration,
  events: &Events,
  state: &mut Submission,
  out: &mut Output,
  wal: std::fs::File,
) -> Result<Value> {
  let jar = Jar::new(
    std::mem::take(&mut req.cookies),
    wal,
    req.expected_cookie_rev,
  )?;
  let mut client = Client::new(cfg, jar, events, req.proxy.as_deref(), timeout)?;
  match route {
    "approvals/inspect" | "approvals/decide" => {
      if !valid_id(&req.session_id) || !valid_id(&req.request_node_id) {
        return Err("invalid_request");
      }
    }
    "sessions/delete" | "sessions/verify-delete" => {
      if !valid_id(&req.session_id) {
        return Err("invalid_request");
      }
    }
    "accounts/quota" => {
      return query_quota(&mut client, req.subscription_action_id.as_deref()).await;
    }
    "accounts/keepalive" => {
      let (assigned, vm_state, wake_ok) = client.keepalive(req.wake_vm).await?;
      let mut reply = if assigned {
        json!({
          "ok": true,
          "assigned": true,
          "vmState": vm_state,
          "wakeOk": wake_ok,
        })
      } else {
        json!({
          "ok": false,
          "assigned": false,
          "vmState": vm_state,
        })
      };
      reply["setCookies"] = Value::Array(client.jar.changes);
      return Ok(reply);
    }
    "turns/stream"
      if !valid_id(&req.session_id)
        || !valid_id(&req.request_node_id)
        || (req.text.trim().is_empty() && req.attachments.is_empty()) =>
    {
      return Err("invalid_request");
    }
    "turns/sync" => {
      let is_hex64 = |h: &str| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit());
      let mut seen = HashSet::new();
      if !valid_id(&req.session_id)
        || !(1..=32).contains(&req.pending_requests.len())
        || req.pending_requests.iter().any(|p| {
          p.session_id != req.session_id
            || !valid_id(&p.request_node_id)
            || p.ack_message_id.as_deref().is_some_and(|id| !valid_id(id))
            || p.known_media.as_deref().is_some_and(|h| !is_hex64(h))
            || p
              .legacy_anchor
              .as_deref()
              .is_some_and(|h| !is_hex64(h) || p.ack_message_id.is_some())
            || p.legacy_anchor_fallbacks.len() > 4
            || (!p.legacy_anchor_fallbacks.is_empty() && p.ack_message_id.is_some())
            || p.legacy_anchor_fallbacks.iter().any(|h| !is_hex64(h))
            || !seen.insert(&p.request_node_id)
        })
      {
        return Err("invalid_request");
      }
    }
    "sessions/create" | "accounts/test" | "turns/stream" => {}
    _ => return Err("unsupported_route"),
  }
  let reused_conn = if route == "turns/stream" {
    let fp = client.jar.session_fingerprint();
    noise_pool_key(&req.session_id, &fp, req.proxy.as_deref()).and_then(|k| pool.take(&k))
  } else {
    None
  };
  let was_reused = reused_conn.is_some();
  let mut conn = match reused_conn {
    Some(c) => c,
    None => Noise::handshake(client.connect().await?).await?,
  };
  let mut decisions = approval::Decisions::default();
  let empty_uploads = HashSet::new();
  let mut reply = match route {
    "accounts/test" => json!({"ok":true}),
    "sessions/create" => {
      let body =
        serde_json::from_str(&format_isolated_session_start_body()).map_err(|_| GATEWAY)?;
      let v = conn.json(0, "/session/start", Some(body)).await?;
      let id = extract_muse_session_id(&v)
        .filter(|s| valid_id(s))
        .ok_or(GATEWAY)?;
      let rename_ok = if !req.title.trim().is_empty() {
        match conn
          .json(
            0,
            "/session/rename",
            Some(json!({"session_id":id,"title":req.title})),
          )
          .await
        {
          Ok(_) => true,
          Err(code) => {
            if std::env::var_os("MUSE_PROTOCOL_DEBUG").is_some() {
              eprintln!("[muse-proto-diag] /session/rename failed: {code}");
            }
            false
          }
        }
      } else {
        true
      };
      if rename_ok {
        let fp = client.jar.session_fingerprint();
        if let Some(key) = noise_pool_key(&id, &fp, req.proxy.as_deref()) {
          pool.put(key, conn);
        }
      }
      json!({"sessionId":id,"threadUrlHint":format!("https://muse.ai/thread/{id}")})
    }
    "approvals/inspect" | "approvals/decide" => {
      approval::manual(&mut conn, &req, route == "approvals/decide").await?
    }
    "sessions/delete" => deletion::delete_and_verify(&mut conn, &req.session_id, state).await?,
    "sessions/verify-delete" => deletion::verify_absence(&mut conn, &req.session_id).await?,
    "turns/stream" => {
      let mut fresh = !was_reused;
      let mut backoff = [2, 3, 4, 5, 6].into_iter();
      // A stale pooled socket can fail during upload. Once prepared, reuse the
      // exact same file references and request identity across startup retries.
      let (mut items, uploaded) = match upload_attachments(&mut conn, out, &req, events).await {
        Err(GATEWAY) if !fresh => {
          fresh = true;
          conn = Noise::handshake(client.connect().await?).await?;
          upload_attachments(&mut conn, out, &req, events).await?
        }
        other => other?,
      };
      if !req.text.trim().is_empty() {
        items.insert(0, json!({"type":"text","text":req.text}));
      }
      let ack_message_id = loop {
        match stream(&mut conn, &items, &req, state, &mut decisions, events).await {
          Ok(ok) => break ok,
          Err("startup_not_ready") if matches!(*state, Submission::NotSubmitted) => {
            let delay = backoff.next().ok_or("startup_not_ready")?;
            emit(
              events,
              json!({"type":"progress","stage":"working","submissionState":"not_submitted"}),
            )
            .await?;
            tokio::time::sleep(if cfg.is_mock() {
              Duration::from_millis(delay)
            } else {
              Duration::from_secs(delay)
            })
            .await;
          }
          Err(GATEWAY) if !fresh && matches!(*state, Submission::NotSubmitted) => (),
          Err(code) => return Err(code),
        }
        fresh = true;
        conn = Noise::handshake(client.connect().await?).await?;
      };
      let result = deliver(
        &mut conn,
        &mut client,
        out,
        &req,
        &req.request_node_id,
        ack_message_id.as_deref(),
        &mut decisions,
        true,
        cfg.is_mock(),
        events,
        &uploaded,
      )
      .await?;
      let fp = client.jar.session_fingerprint();
      if let Some(key) = noise_pool_key(&req.session_id, &fp, req.proxy.as_deref()) {
        pool.put(key, conn);
      }
      result
    }
    "turns/sync" => {
      let mut replies = vec![];
      let mut reconnect = false;
      for p in &req.pending_requests {
        if reconnect {
          drop(conn);
          conn = Noise::handshake(client.connect().await?).await?;
          reconnect = false;
        }
        let result = deliver(
          &mut conn,
          &mut client,
          out,
          &req,
          &p.request_node_id,
          p.ack_message_id.as_deref(),
          &mut decisions,
          false,
          cfg.is_mock(),
          events,
          &empty_uploads,
        )
        .await;
        match result {
          Ok(reply) => replies.push(reply),
          Err(
            code @ ("pending_verification"
            | "unmatched"
            | "unsupported_media"
            | "invalid_media"
            | "media_limit"
            | "empty_media"),
          ) if req.pending_requests.len() > 1 => {
            // A size limit may have interrupted a multi-frame transfer.
            reconnect = code == "media_limit";
            replies.push(json!({"requestNodeId":p.request_node_id,"error":code}));
          }
          Err(code) => return Err(code),
        }
      }
      let fp = client.jar.session_fingerprint();
      if !reconnect && let Some(key) = noise_pool_key(&req.session_id, &fp, req.proxy.as_deref()) {
        pool.put(key, conn);
      }
      json!({"replies":replies})
    }
    _ => return Err("unsupported_route"),
  };
  reply["setCookies"] = Value::Array(client.jar.changes);
  Ok(reply)
}

#[cfg(test)]
mod mock;
