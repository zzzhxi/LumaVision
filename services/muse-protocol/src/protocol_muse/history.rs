// History matching and completion derived from protocol_muse.rs @3541764
// (Apache-2.0). No latest-turn fallback or cross-session recovery.
use super::parsing::*;
use crate::types::Result;
use serde_json::Value;
use std::collections::HashSet;

#[derive(Default)]
pub(super) struct MuseStreamState {
  pub reply_text: String,
  pub active_subagent_count: u64,
  pub last_activity_code: String,
  pub saw_message_done: bool,
  pub last_status_sig: Option<(Option<String>, String, u64)>,
  pub appended_msg_ids: HashSet<String>,
}

impl MuseStreamState {
  pub fn new_bubble(&mut self) {
    if self.saw_message_done {
      self.active_subagent_count = 0;
      if is_muse_waiting_activity(&self.last_activity_code) {
        self.last_activity_code = "responding".into()
      }
    }
    self.saw_message_done = false;
  }
}
pub(super) fn append_muse_bubble_text(
  state: &mut MuseStreamState,
  id: Option<&str>,
  text: &str,
) -> bool {
  if text.trim().is_empty() || id.is_some_and(|s| !state.appended_msg_ids.insert(s.to_owned())) {
    return false;
  }
  if !state.reply_text.is_empty() {
    state.reply_text.push_str("\n\n")
  }
  state.reply_text.push_str(text.trim());
  true
}
pub(super) fn apply_root_agent_status_update(state: &mut MuseStreamState, p: &Value) -> String {
  let code = p["activity_code"]
    .as_str()
    .or_else(|| p["status"].as_str())
    .unwrap_or_default()
    .to_ascii_lowercase();
  state.active_subagent_count = p["count"]
    .as_u64()
    .or_else(|| p["subagent_count"].as_u64())
    .unwrap_or(0);
  state.last_activity_code = code.clone();
  state.last_status_sig = Some((
    p["agent_id"].as_str().map(String::from),
    code.clone(),
    state.active_subagent_count,
  ));
  code
}
pub(super) fn muse_turn_still_working(p: &Value, state: &MuseStreamState) -> bool {
  muse_message_done_has_pending_work(p)
    || state.active_subagent_count > 0
    || is_muse_waiting_activity(&state.last_activity_code)
}
fn execution(v: &Value) -> Option<&str> {
  muse_execution_id(v).or_else(|| muse_field(v, "execution_id"))
}
fn origin(v: &Value) -> Option<&str> {
  muse_field(v, "origin_id")
}
fn request(v: &Value) -> Option<&str> {
  muse_field(v, "request_node_id")
}
fn anchor(v: &Value) -> Option<&str> {
  request(v)
    .or_else(|| muse_field(v, "node_id"))
    .or_else(|| muse_field(v, "client_node_id"))
    .or_else(|| muse_meta_str(v, "/metadata/node_id"))
    .or_else(|| muse_meta_str(v, "/metadata/client_node_id"))
}

pub(super) fn legacy_node(hist: &Value, hash: &str, limit: usize) -> Result<String> {
  use sha2::{Digest, Sha256};
  let data = hist
    .get("data")
    .or_else(|| hist.get("result"))
    .unwrap_or(hist);
  let entries = muse_history_entries_sorted(data);
  if data["has_more"] == true || entries.len() >= limit || !data["next_cursor"].is_null() {
    return Err("unmatched");
  }
  let mut matched = None;
  for e in entries {
    if history_entry_role(e) != "user" {
      continue;
    }
    let payload = e.get("payload").unwrap_or(e);
    let text = muse_field(e, "display_text")
      .map(String::from)
      .or_else(|| payload.get("content").and_then(extract_muse_value_text))
      .unwrap_or_default();
    if !text.trim().is_empty() && format!("{:x}", Sha256::digest(text.trim())) == hash {
      if matched.is_some() {
        return Err("unmatched");
      }
      matched = Some(
        anchor(e)
          .filter(|id| crate::types::valid_id(id))
          .ok_or("unmatched")?
          .to_owned(),
      );
    }
  }
  matched.ok_or("unmatched")
}

pub(super) fn history(hist: &Value, node: &str) -> Result<(String, Vec<MuseMediaCandidate>)> {
  let entries = muse_history_entries_sorted(hist);
  let mut seqs = HashSet::new();
  if entries.iter().any(|v| v.get("seq").is_some())
    && !entries
      .iter()
      .all(|v| v["seq"].as_i64().is_some_and(|id| seqs.insert(id)))
  {
    return Err("unmatched");
  }
  let mut matches = entries.iter().enumerate().filter(|(_, e)| {
    history_entry_role(e) == "user"
      && anchor(e).map_or_else(|| muse_user_matches(e, node), |id| id == node)
  });
  let (idx, user) = matches.next().ok_or("unmatched")?;
  if node.is_empty() || matches.next().is_some() {
    return Err("unmatched");
  }
  let mut other_ids = HashSet::new();
  let mut other_execs = HashSet::new();
  for (i, e) in entries.iter().enumerate() {
    if i != idx && history_entry_role(e) == "user" {
      other_ids.extend(anchor(e));
      other_ids.extend(origin(e));
      other_execs.extend(execution(e));
    }
  }
  let mut linked = Vec::new();
  let mut past = false;
  let mut state = MuseStreamState::default();
  let mut busy = false;
  let mut tools = HashSet::new();
  let mut seen_messages = HashSet::new();
  for e in &entries[idx + 1..] {
    let role = history_entry_role(e);
    if role == "user" {
      past = true;
      continue;
    }
    if request(e).is_some_and(|r| r != node) {
      continue;
    }
    let strong = request(e) == Some(node)
      || origin(e) == Some(node)
      || execution(user).is_some_and(|id| execution(e) == Some(id))
      || origin(user).is_some_and(|id| origin(e) == Some(id));
    let other = origin(e).is_some_and(|id| other_ids.contains(id))
      || execution(e).is_some_and(|id| other_execs.contains(id));
    if strong && other {
      return Err("unmatched");
    }
    if other {
      continue;
    }
    if past && !strong {
      continue;
    }
    if !strong
      && (execution(e).is_some() || origin(e).is_some())
      && (execution(user).is_some() || origin(user).is_some())
      && !(muse_field(e, "origin") == Some("background-job") && idx == 0)
    {
      continue;
    }
    let payload = e.get("payload").unwrap_or(e);
    if is_muse_subagent_event(e, payload) {
      continue;
    }
    if role == "agent.status" {
      apply_root_agent_status_update(&mut state, payload);
      continue;
    }
    if role.starts_with("tool.") {
      let id = muse_field(e, "call_id").unwrap_or("");
      if is_muse_terminal_tool_event(&role) {
        tools.remove(id);
      } else {
        tools.insert(id);
      }
    }
    if role == "assistant" || role == "delta.message_done" {
      let id = muse_field(e, "message_id");
      let pending =
        muse_message_done_has_pending_work(payload) || muse_message_done_has_pending_work(e);
      // A replay can add media or pending evidence, but cannot start another
      // bubble and clear a later root activity or an unfinished tool call.
      if id.is_some_and(|id| !seen_messages.insert(id)) {
        busy |= pending;
      } else {
        state.new_bubble();
        busy = pending;
      }
      let text = muse_field(e, "display_text")
        .map(String::from)
        .or_else(|| payload.get("content").and_then(extract_muse_value_text))
        .unwrap_or_default();
      append_muse_bubble_text(
        &mut state,
        id,
        &strip_muse_sandbox_markdown_placeholders(&text),
      );
      state.saw_message_done = true;
    }
    linked.push(*e);
  }
  if busy
    || !tools.is_empty()
    || muse_turn_still_working(hist, &state)
    || is_muse_active_activity(&state.last_activity_code)
      && state.last_activity_code != "responding"
  {
    return Err("pending_verification");
  }
  Ok((state.reply_text, extract_muse_media_from_entries(&linked)))
}

pub(super) fn snapshot(
  hist: &Value,
  sid: &str,
  node: &str,
) -> Result<(String, Vec<MuseMediaCandidate>)> {
  let data = hist
    .get("data")
    .or_else(|| hist.get("result"))
    .unwrap_or(hist);
  let entries = muse_history_entries_sorted(data);
  let top_session_matches = data["session_id"] == sid;
  let event_sessions_confirmed = !entries.is_empty()
    && data["chat_events"].is_array()
    && entries
      .iter()
      .all(|e| muse_field(e, "session_id") == Some(sid));
  if (!top_session_matches && !event_sessions_confirmed)
    || hist.get("session_id").is_some_and(|v| v != sid)
    || data.get("session_id").is_some_and(|v| v != sid)
    || entries
      .iter()
      .any(|e| muse_field(e, "session_id").is_some_and(|s| s != sid))
  {
    return Err("unmatched");
  }
  if data.get("active_execution").is_some_and(|v| v != false)
    || data.get("active_subagents").is_some_and(|v| v != 0)
    || data.get("completed").is_some_and(|v| v != true)
  {
    return Err("pending_verification");
  }
  let (text, media) = history(data, node)?;
  if text.is_empty() && media.is_empty()
    || (media.is_empty()
      && muse_text_promises_async_media(text.rsplit("\n\n").next().unwrap_or_default()))
  {
    return Err("pending_verification");
  }
  Ok((text, media))
}
