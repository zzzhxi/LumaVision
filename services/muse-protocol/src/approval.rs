use crate::{protocol_muse::noise::Noise, types::*};
use serde_json::{Value, json};
use std::{collections::HashSet, time::Duration};

const BLOCK: &str = "approval_unrecognized";
const PENDING: &str = "pending_approval";
const DANGER: &[&str] = &[
  "删除",
  "注销",
  "退出登录",
  "支付",
  "付款",
  "购买",
  "密码",
  "凭证",
  "导出全部",
  "rm-rf",
  "delete",
  "remove",
  "logout",
  "signout",
  "payment",
  "billing",
  "creditcard",
  "password",
  "credential",
  "token",
  "secret",
  "write_file",
  "edit_file",
  "exec",
  "bash",
  "shell",
];
const TOOLS: &[&str] = &[
  "web_search",
  "search_web",
  "read_file",
  "view_file",
  "list_files",
];

pub fn classify<'a>(item: &'a Value, sid: &str, extra: &[String]) -> Result<&'a str> {
  let sessions: Vec<_> = ["session_id", "conversation_id"]
    .iter()
    .filter_map(|k| item.get(k))
    .collect();
  if sessions.is_empty() || sessions.iter().any(|v| **v != sid) || !valid_id(sid) {
    return Err(BLOCK);
  }
  for key in ["approval_id", "call_id"] {
    if !item[key].as_str().is_some_and(valid_id) {
      return Err(BLOCK);
    }
  }
  let tool = item["tool_name"].as_str().ok_or(BLOCK)?;
  if !TOOLS.contains(&tool)
    || !item["message_revision"].is_u64()
    || ["tool", "tools", "tool_id", "toolName", "command", "scope"]
      .iter()
      .any(|key| item.get(key).is_some())
  {
    return Err(BLOCK);
  }
  let all = item.to_string().to_lowercase();
  let compact: String = all.chars().filter(|c| !c.is_whitespace()).collect();
  if DANGER.iter().any(|word| compact.contains(word))
    || extra
      .iter()
      .any(|w| !w.trim().is_empty() && all.contains(&w.to_lowercase()))
    || TOOLS.iter().any(|name| *name != tool && all.contains(name))
  {
    return Err(BLOCK);
  }
  let mut options = ["raw_options", "decision_options", "options"]
    .iter()
    .filter_map(|k| item.get(k));
  let raw = options.next().and_then(Value::as_array).ok_or(BLOCK)?;
  if options.next().is_some() {
    return Err(BLOCK);
  }
  let mut choice = None;
  for option in raw {
    let name = option
      .as_str()
      .or_else(|| option["kind"].as_str())
      .ok_or(BLOCK)?;
    if matches!(name, "deny" | "deny_once" | "deny_always" | "reject") {
      continue;
    }
    if !matches!(name, "approve_once" | "allow_once")
      || choice.is_some()
      || option.get("disabled").is_some_and(|d| d != false)
      || option.get("enabled").is_some_and(|d| d != true)
      || option.get("scope").is_some()
      || option.get("value").is_some_and(|x| x != name)
    {
      return Err(BLOCK);
    }
    choice = Some(name);
  }
  choice.ok_or(BLOCK)
}

pub(crate) fn is_terminal_status(status: &str) -> bool {
  matches!(
    status,
    "approved"
      | "denied"
      | "rejected"
      | "resolved"
      | "timed_out"
      | "timeout"
      | "cancelled"
      | "canceled"
      | "completed"
      | "expired"
      | "dismissed"
      | "closed"
      | "skipped"
      | "ignored"
      | "superseded"
      | "stale"
  )
}

// Muse v1 publishes the same network request as a raw entry and a scoped
// presentation. Recognize only the matching turn. Network access (including
// POST bodies) requires a separate manual decision.
fn network_review(v: &Value, req: &Request) -> Result<()> {
  let Some(views) = v["pending_approvals"].as_array() else {
    return Ok(());
  };
  let mut found = false;
  for view in views {
    let dest = &view["payload"]["network_payload"];
    if !dest.is_object() {
      continue;
    }
    let scope = &view["scope"];
    let trace = &scope["runtime_request_trace"];
    let node = &trace["device_id"];
    let id = &view["approval_id"];
    let call = &scope["tool_call_id"];
    let live = |item: &Value| {
      item.get("status").is_none_or(|s| s == "pending")
        && item.get("pending").is_none_or(|flag| flag == true)
        && (item["decided_at_ms"].is_null() || item["decided_at_ms"] == 0)
        && (item["decision"].is_null() || item["decision"] == "")
    };
    if view["payload"]["type"] != "network"
      || !live(view)
      || !id.as_str().is_some_and(valid_id)
      || !call.as_str().is_some_and(valid_id)
      || views
        .iter()
        .filter(|entry| entry["approval_id"] == *id)
        .count()
        != 1
      || ["recent", "recent_approvals"].iter().any(|k| {
        v[k]
          .as_array()
          .is_some_and(|rows| rows.iter().any(|row| row["approval_id"] == *id))
      })
    {
      eprintln!("muse approval network_invalid field=identity_or_state");
      return Err(BLOCK);
    }
    let raw: &[Value] = match v.get("pending") {
      Some(Value::Array(rows)) => rows,
      None => &[],
      _ => return Err(BLOCK),
    };
    let mut matching = raw.iter().filter(|entry| entry["approval_id"] == *id);
    if let Some(item) = matching.next()
      && (matching.next().is_some()
        || !live(item)
        || item["tool_call_id"] != *call
        || item["runtime_request_trace"]["device_id"] != *node
        || item["runtime_request_trace"]["thread_id"] != trace["thread_id"]
        || ["message_revision", "message_id", "request_expires_at_ms"]
          .iter()
          .any(|k| {
            view
              .get(k)
              .or_else(|| scope.get(k))
              .is_some_and(|value| item[k] != *value)
          })
        || ["host", "port", "scheme", "method", "path"]
          .iter()
          .any(|k| item[k] != dest[k]))
    {
      eprintln!("muse approval network_invalid field=paired_view");
      return Err(BLOCK);
    }
    if scope["thread_id"] != trace["thread_id"] {
      eprintln!("muse approval network_invalid field=thread");
      return Err(BLOCK);
    }
    if scope["thread_id"] != req.session_id
      || !node.as_str().is_some_and(valid_id)
      || !(node == &req.request_node_id
        || req
          .pending_requests
          .iter()
          .any(|p| p.session_id == req.session_id && *node == p.request_node_id))
    {
      return Err("pending_review");
    }
    found = true;
  }
  if found {
    return Err("pending_network_review");
  }
  Ok(())
}

// A response can contain several lists at once. Only legacy tool lists are
// eligible for automatic decisions. Review records are always observation-only.
fn collect_pending<'a>(
  v: &'a Value,
  req: &Request,
  out: &mut Vec<Value>,
  ids: &mut HashSet<&'a str>,
  receipts: &mut Vec<&'a Value>,
  depth: usize,
) -> Result<()> {
  if depth > 2
    || v.get("has_more").is_some_and(|more| more != false)
    || !v["next_cursor"].is_null()
    || !v["error"].is_null()
    || v.get("ok").is_some_and(|ok| ok != true)
  {
    return Err(BLOCK);
  }
  let mut recognized = false;
  for key in ["result", "data"] {
    if let Some(nested) = v.get(key) {
      collect_pending(nested, req, out, ids, receipts, depth + 1)?;
      recognized = true;
    }
  }
  network_review(v, req)?;
  let keys = [
    "approvals",
    "items",
    "pending_approvals",
    "pending",
    "pending_reviews",
    "reviews",
    "task_approvals",
    "tasks",
  ];
  let lists = keys
    .into_iter()
    .filter_map(|k| v.get(k).map(|list| (k, list)));
  for (key, list) in lists.chain(v.is_array().then_some(("items", v))) {
    recognized = true;
    for item in list.as_array().ok_or(BLOCK)? {
      if !item.is_object() || item.get("approval").is_some() || item.get("review").is_some() {
        return Err(BLOCK);
      }
      let review = matches!(
        key,
        "pending_reviews" | "reviews" | "task_approvals" | "tasks"
      );
      let id = item
        .get("approval_id")
        .or_else(|| review.then(|| item.get("review_id").unwrap_or(&item["id"])))
        .and_then(Value::as_str)
        .filter(|id| valid_id(id))
        .ok_or(BLOCK)?;
      if !ids.insert(id) {
        return Err(BLOCK);
      }
      if let Some(status) = item.get("status") {
        match status.as_str().ok_or(BLOCK)? {
          status
            if is_terminal_status(status) && item.get("pending").is_none_or(|p| p == false) =>
          {
            receipts.push(item);
            continue;
          }
          "pending" => (),
          _ => return Err(BLOCK),
        }
      }
      if item.get("pending").is_some_and(|p| p != true) {
        return Err(BLOCK);
      }
      if review
        || item.get("review_id").is_some()
        || ["type", "kind"].iter().any(|key| {
          item[key]
            .as_str()
            .is_some_and(|s| matches!(s, "review" | "pending_review" | "task_approval"))
        })
      {
        return Err("pending_review");
      }
      out.push(item.clone());
    }
  }
  if !recognized {
    return Err(BLOCK);
  }
  Ok(())
}

async fn pending(conn: &mut Noise, req: &Request, decisions: &mut Decisions) -> Result<Vec<Value>> {
  let v = query(conn).await?;
  let result = parse_pending(&v, req, decisions);
  // A second handshake just to inspect this same live request can be rate
  // limited. Send a sanitized preview with the error and re-read on decision.
  if matches!(result, Err("pending_network_review"))
    && !req.auto_approve_safe_tools
    && let Some(item) = network_card(&v, req)
  {
    let snapshot = digest(&json!([item]));
    let mut preview = preview_card(&item, &item["target"], &snapshot);
    preview["requestNodeId"] = item["view"]["scope"]["runtime_request_trace"]["device_id"].clone();
    preview["sessionId"] = item["view"]["scope"]["thread_id"].clone();
    let _ = req.network_review.set(preview);
  }
  result
}

fn digest(v: &Value) -> String {
  use sha2::{Digest, Sha256};
  format!("{:x}", Sha256::digest(v.to_string()))
}

fn preview_card(item: &Value, target: &Value, snapshot: &str) -> Value {
  json!({"tool":item["tool_name"],"target":target,"snapshot":snapshot,
    "expiresAt":item["expiresAt"],"call":digest(&item["call_id"])})
}

async fn query(conn: &mut Noise) -> Result<Value> {
  let debug = std::env::var_os("MUSE_PROTOCOL_DEBUG").is_some();
  let v = tokio::time::timeout(Duration::from_secs(2), conn.json(1, "/approvals", None))
    .await
    .map_err(|_| "approval_query_failed")?
    .map_err(|_| "approval_query_failed")?;
  if debug {
    let keys: Vec<&str> = v
      .as_object()
      .map(|o| o.keys().map(String::as_str).collect())
      .unwrap_or_default();
    let res_keys: Vec<&str> = v
      .get("result")
      .and_then(Value::as_object)
      .map(|o| o.keys().map(String::as_str).collect())
      .unwrap_or_default();
    eprintln!(
      "[muse-proto-diag] approvals is_arr={} keys={keys:?} result_keys={res_keys:?}",
      v.is_array()
    );
  }
  Ok(v)
}

fn parse_pending(v: &Value, req: &Request, decisions: &mut Decisions) -> Result<Vec<Value>> {
  let mut arr = Vec::new();
  let mut receipts = Vec::new();
  if let Err(code) = collect_pending(v, req, &mut arr, &mut HashSet::new(), &mut receipts, 0) {
    if code == BLOCK {
      let data = v.get("result").or_else(|| v.get("data")).unwrap_or(v);
      let count = |k: &str| data[k].as_array().map(Vec::len);
      eprintln!(
        "muse approval invalid_snapshot pending={:?} pending_approvals={:?} reviews={:?} paginated={}",
        count("pending"),
        count("pending_approvals"),
        count("reviews"),
        data["has_more"] == true || !data["next_cursor"].is_null()
      );
    }
    return Err(code);
  }
  let mut closed_calls = HashSet::new();
  for receipt in receipts {
    if let Some(call) = receipt["call_id"].as_str().filter(|s| valid_id(s)) {
      closed_calls.insert(call);
      // Keep decisions for this turn even if the next poll drops its receipts.
      if !req.request_node_id.is_empty() && receipt["request_node_id"] == req.request_node_id {
        decisions.calls.insert(call.to_owned());
      }
    }
  }
  // A decision can be reissued under a different approval ID. Check the
  // complete snapshot on every read, including the one just before /decide.
  if arr.iter().any(|item| {
    item["call_id"]
      .as_str()
      .is_some_and(|id| closed_calls.contains(id))
  }) {
    return Err(BLOCK);
  }
  if std::env::var_os("MUSE_PROTOCOL_DEBUG").is_some() {
    let statuses: Vec<&str> = arr
      .iter()
      .map(|item| item["status"].as_str().unwrap_or("<none>"))
      .collect();
    eprintln!(
      "[muse-proto-diag] approvals len={} statuses={statuses:?}",
      arr.len()
    );
  }
  Ok(arr)
}

#[derive(Default)]
pub(crate) struct Decisions {
  calls: HashSet<String>,
  approvals: HashSet<String>,
}

pub async fn check(
  conn: &mut Noise,
  req: &Request,
  allow: bool,
  decisions: &mut Decisions,
) -> Result<()> {
  let items = pending(conn, req, decisions).await?;
  if items.is_empty() {
    return Ok(());
  }
  if !allow || !req.auto_approve_safe_tools {
    return Err(PENDING);
  }
  if decisions.approvals.len() + items.len() > 4 {
    return Err(BLOCK);
  }
  for item in &items {
    classify(item, &req.session_id, &req.extra_danger_keywords)?;
    if !valid_id(&req.request_node_id)
      || item["request_node_id"] != req.request_node_id
      || item.get("status").is_some_and(|v| v != "pending")
      || !decisions.approvals.insert(item["approval_id"].to_string())
      || !decisions
        .calls
        .insert(item["call_id"].as_str().ok_or(BLOCK)?.to_owned())
    {
      return Err(BLOCK);
    }
  }
  for (i, item) in items.iter().enumerate() {
    let decision = classify(item, &req.session_id, &req.extra_danger_keywords)?;
    let current = pending(conn, req, decisions).await?;
    if current != items[i..] {
      return Err(BLOCK);
    }
    let id = item["approval_id"].as_str().ok_or(BLOCK)?;
    let body = json!({"approval_id":id,"expected_message_revision":item["message_revision"],"decision":decision,"notification_channel":"ui"});
    let res = conn
      .json(1, &format!("/approvals/{id}/decide"), Some(body))
      .await
      .map_err(|_| "approval_uncertain")?;
    if res["ok"] != true {
      return Err("approval_uncertain");
    }
  }
  if !pending(conn, req, decisions).await?.is_empty() {
    return Err(PENDING);
  }
  Ok(())
}

// The browser never receives upstream identifiers, arbitrary labels or option values.
// Re-read the complete snapshot on every decision, including the exact arguments.
pub async fn manual(conn: &mut Noise, req: &Request, decide: bool) -> Result<Value> {
  let v = query(conn).await?;
  let mut decisions = Decisions::default();
  let mut network = false;
  let items = match parse_pending(&v, req, &mut decisions) {
    Err("pending_network_review") => {
      let card = network_card(&v, req).ok_or("pending_network_review")?;
      network = true;
      vec![card]
    }
    other => other?,
  };
  let item;
  let target;
  let allow;
  let deny;
  if network {
    item = &items[0];
    target = item["target"].as_str().ok_or(BLOCK)?;
    allow = "allow_once";
    deny = "deny";
  } else {
    (item, target, allow, deny) = manual_tool(&items, req, &decisions)?;
  }
  let snapshot = digest(&json!(items));
  if !decide {
    return Ok(preview_card(item, &json!(target), &snapshot));
  }
  if req.approval_snapshot.as_ref() != Some(&snapshot) {
    return Err("approval_changed");
  }
  let decision = match req.approval_action.as_deref() {
    Some("allow_once") => allow,
    Some("deny") => deny,
    _ => return Err("invalid_request"),
  };
  let id = item["approval_id"].as_str().ok_or(BLOCK)?;
  let body = json!({"approval_id":id,"expected_message_revision":item["message_revision"],"decision":decision,"notification_channel":"ui"});
  let res = conn
    .json(1, &format!("/approvals/{id}/decide"), Some(body))
    .await
    .map_err(|_| "approval_uncertain")?;
  if res["ok"] != true || !res["error"].is_null() {
    return Err("approval_uncertain");
  }
  Ok(json!({"decided":true}))
}

fn manual_tool<'a>(
  items: &'a [Value],
  req: &Request,
  decisions: &Decisions,
) -> Result<(&'a Value, &'a str, &'a str, &'a str)> {
  if items.is_empty() {
    return Err("approval_changed");
  }
  if items.len() > 4 {
    return Err(BLOCK);
  }
  let mut calls = HashSet::new();
  for item in items {
    let call = item["call_id"]
      .as_str()
      .filter(|s| valid_id(s))
      .ok_or(BLOCK)?;
    if !calls.insert(call) || decisions.calls.contains(call) {
      return Err(BLOCK);
    }
  }
  let item = items
    .iter()
    .find(|v| {
      v["request_node_id"] == req.request_node_id
        && (v["session_id"] == req.session_id || v["conversation_id"] == req.session_id)
    })
    .ok_or(BLOCK)?;
  let allow = classify(item, &req.session_id, &req.extra_danger_keywords)?;
  let opts = ["raw_options", "decision_options", "options"]
    .iter()
    .find_map(|k| item[k].as_array())
    .ok_or(BLOCK)?;
  let mut deny = None;
  for opt in opts {
    let name = opt.as_str().or_else(|| opt["kind"].as_str()).ok_or(BLOCK)?;
    if name == allow {
      continue;
    }
    if !matches!(name, "deny" | "deny_once" | "reject")
      || deny.is_some()
      || opt.get("disabled").is_some_and(|v| v != false)
      || opt.get("enabled").is_some_and(|v| v != true)
      || opt.get("scope").is_some()
      || opt.get("value").is_some_and(|v| v != name)
    {
      return Err(BLOCK);
    }
    deny = Some(name);
  }
  let deny = deny.ok_or(BLOCK)?;
  let key = match item["tool_name"].as_str() {
    Some("search_web" | "web_search") => "query",
    Some("read_file" | "view_file" | "list_files") => "path",
    _ => return Err(BLOCK),
  };
  let args = item["arguments"]
    .as_object()
    .filter(|v| v.len() == 1)
    .ok_or(BLOCK)?;
  let target = args
    .get(key)
    .and_then(Value::as_str)
    .filter(|s| {
      !s.trim().is_empty()
        && s.len() <= 512
        && !s.contains(['@', '\\', '?', '#'])
        && !s
          .chars()
          .any(|c| c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
    })
    .ok_or(BLOCK)?;
  if key == "path"
    && (target.starts_with('/')
      || target.contains(':')
      || target.split('/').any(|p| p.starts_with('.') && p != "."))
  {
    return Err(BLOCK);
  }
  Ok((item, target, allow, deny))
}
fn reject_network_card(reason: &str, detail: impl std::fmt::Display) -> Option<Value> {
  let detail = detail.to_string();
  if detail.is_empty() {
    eprintln!("muse approval network_card_rejected reason={reason}");
  } else {
    eprintln!("muse approval network_card_rejected reason={reason} {detail}");
  }
  None
}

// Network permissions are never eligible for automatic tool approval.
// Only the exact, single request described by both Muse v1 views can be
// reviewed locally. Anything broader stays on the upstream review page.
fn network_card(v: &Value, req: &Request) -> Option<Value> {
  let data = &v["result"];
  let Some(pending_arr) = data["pending"].as_array() else {
    return reject_network_card("pending_not_array", "");
  };
  let Some(views_arr) = data["pending_approvals"].as_array() else {
    return reject_network_card("views_not_array", "");
  };
  let [raw] = pending_arr.as_slice() else {
    return reject_network_card(
      "pending_len",
      format!(
        "pending_len={} views_len={}",
        pending_arr.len(),
        views_arr.len()
      ),
    );
  };
  let [view] = views_arr.as_slice() else {
    return reject_network_card(
      "views_len",
      format!(
        "pending_len={} views_len={}",
        pending_arr.len(),
        views_arr.len()
      ),
    );
  };
  let scope = &view["scope"];
  let node = if req.request_node_id.is_empty() {
    let Some(device_id) = scope["runtime_request_trace"]["device_id"].as_str() else {
      return reject_network_card("missing_device_id", "");
    };
    let mut matched = req
      .pending_requests
      .iter()
      .filter(|p| p.session_id == req.session_id && p.request_node_id == device_id);
    let Some(pending) = matched.next() else {
      return reject_network_card(
        "req_pending_unmatched",
        format!("pending_requests={}", req.pending_requests.len()),
      );
    };
    if matched.next().is_some() {
      return reject_network_card(
        "req_pending_duplicate",
        format!("pending_requests={}", req.pending_requests.len()),
      );
    }
    &pending.request_node_id
  } else {
    &req.request_node_id
  };
  let Some(call) = scope["tool_call_id"].as_str() else {
    return reject_network_card("missing_call_id", "");
  };
  let Some(id) = raw["approval_id"].as_str() else {
    return reject_network_card("missing_approval_id", "");
  };
  let Some(expiry) = raw["request_expires_at_ms"].as_u64() else {
    return reject_network_card("missing_expiry", "");
  };
  let Ok(now_dur) = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) else {
    return reject_network_card("system_clock", "");
  };
  let now = now_dur.as_millis();
  let Some(top_obj) = v.as_object() else {
    return reject_network_card("top_not_object", "");
  };
  let Some(data_obj) = data.as_object() else {
    return reject_network_card("data_not_object", "");
  };
  if v["ok"] != true {
    return reject_network_card("top_ok", "");
  }
  if data["schema_version"] != 1 {
    return reject_network_card("schema_version", format!("val={}", data["schema_version"]));
  }
  let extra_top: Vec<&str> = top_obj
    .keys()
    .map(String::as_str)
    .filter(|k| !matches!(*k, "ok" | "result"))
    .collect();
  if !extra_top.is_empty() {
    return reject_network_card("top_keys", format!("extra={extra_top:?}"));
  }
  let extra_data: Vec<&str> = data_obj
    .keys()
    .map(String::as_str)
    .filter(|k| {
      !matches!(
        *k,
        "schema_version"
          | "emitted_at_ms"
          | "pending"
          | "pending_approvals"
          | "recent"
          | "recent_approvals"
      )
    })
    .collect();
  if !extra_data.is_empty() {
    return reject_network_card("data_keys", format!("extra={extra_data:?}"));
  }
  if !valid_id(id) || !valid_id(call) || !valid_id(node) {
    return reject_network_card(
      "invalid_id",
      format!(
        "id={} call={} node={}",
        valid_id(id),
        valid_id(call),
        valid_id(node)
      ),
    );
  }
  if scope["thread_id"] != req.session_id {
    return reject_network_card("thread_mismatch", "");
  }
  if scope["runtime_request_trace"]["device_id"] != *node {
    return reject_network_card("device_mismatch", "");
  }
  if raw["status"] != "pending" || view["status"] != "pending" {
    return reject_network_card(
      "status",
      format!("raw={} view={}", raw["status"], view["status"]),
    );
  }
  if raw["is_exclusive"] != true || view["is_exclusive"] != true {
    return reject_network_card(
      "is_exclusive",
      format!("raw={} view={}", raw["is_exclusive"], view["is_exclusive"]),
    );
  }
  if raw["recipient_send_prepared"] != false {
    return reject_network_card(
      "recipient_send_prepared",
      format!("val={}", raw["recipient_send_prepared"]),
    );
  }
  if raw["waiting_count"] != 1 {
    return reject_network_card("waiting_count", format!("val={}", raw["waiting_count"]));
  }
  if !raw["message_revision"].is_u64() {
    return reject_network_card("message_revision", "");
  }
  if raw["message_id"].as_str().is_none_or(|s| !valid_id(s))
    || raw["message_id"] != scope["message_id"]
  {
    return reject_network_card("message_id", "");
  }
  if raw["requested_at_ms"] != view["requested_at_ms"] {
    return reject_network_card("requested_at_ms", "");
  }
  if expiry as u128 <= now {
    return reject_network_card("expired", format!("past_ms={}", now - expiry as u128));
  }
  if view["request_expires_at_ms"] != expiry {
    return reject_network_card("expires_mismatch", "");
  }
  let Some(targets) = raw["notification_targets"].as_array() else {
    return reject_network_card("notification_targets_type", "");
  };
  if !targets.contains(&json!("ui")) {
    return reject_network_card("notification_targets", format!("len={}", targets.len()));
  }
  let Some(recent) = data["recent"].as_array() else {
    return reject_network_card("recent_type", "");
  };
  let recent_call = recent.iter().any(|r| r["tool_call_id"] == call);
  let recent_id = recent.iter().any(|r| r["approval_id"] == id);
  if recent_call || recent_id {
    return reject_network_card(
      "recent_conflict",
      format!(
        "call_match={recent_call} id_match={recent_id} recent_len={}",
        recent.len()
      ),
    );
  }
  let Some(recent_approvals) = data["recent_approvals"].as_array() else {
    return reject_network_card("recent_approvals_type", "");
  };
  let ra_call = recent_approvals
    .iter()
    .any(|r| r["scope"]["tool_call_id"] == call);
  let ra_id = recent_approvals.iter().any(|r| r["approval_id"] == id);
  if ra_call || ra_id {
    return reject_network_card(
      "recent_approvals_conflict",
      format!(
        "call_match={ra_call} id_match={ra_id} recent_approvals_len={}",
        recent_approvals.len()
      ),
    );
  }
  // The website also offers persistent grants. Only the two unambiguous
  // non-persistent choices are accepted, by enum rather than displayed text.
  if raw["decision_options"]
    != json!([
      "allow_once",
      "allow_session",
      "allow_today",
      "allow_always",
      "deny_always",
      "deny"
    ])
  {
    return reject_network_card(
      "raw_decision_options",
      format!(
        "len={}",
        raw["decision_options"].as_array().map_or(0, Vec::len)
      ),
    );
  }
  let Some(view_opts) = view["decision_options"].as_array() else {
    return reject_network_card("view_decision_options_type", "");
  };
  let [once, always, deny] = view_opts.as_slice() else {
    return reject_network_card(
      "view_decision_options_len",
      format!("len={}", view_opts.len()),
    );
  };
  for (opt, kind, label) in [
    (once, "allow_once", "allow_once"),
    (always, "allow_always", "allow_always_scoped"),
    (deny, "deny", "deny_for_this_task"),
  ] {
    let Some(opt_obj) = opt.as_object() else {
      return reject_network_card("view_option_type", format!("expected={kind}"));
    };
    let Some(label_obj) = opt["label"].as_object() else {
      return reject_network_card("view_option_label_type", format!("expected={kind}"));
    };
    if opt["kind"] != kind
      || opt["label"]["kind"] != label
      || opt_obj
        .keys()
        .any(|k| !matches!(k.as_str(), "kind" | "label" | "label_text"))
      || (kind != "allow_always" && label_obj.len() != 1)
    {
      return reject_network_card("view_option_mismatch", format!("expected={kind}"));
    }
  }
  if always["label"]["scope"] != "destination_domain" {
    return reject_network_card(
      "view_option_scope",
      format!("scope={}", always["label"]["scope"]),
    );
  }
  let (Some(host), Some(path), Some(method)) = (
    raw["host"].as_str(),
    raw["path"].as_str(),
    raw["method"].as_str(),
  ) else {
    return reject_network_card("missing_url_field", "");
  };
  if raw["scheme"] != "https" || raw["port"] != 443 || !matches!(method, "GET" | "POST" | "HEAD") {
    return reject_network_card(
      "scheme_port_method",
      format!(
        "scheme={} port={} method={method}",
        raw["scheme"], raw["port"]
      ),
    );
  }
  if !host.contains('.')
    || host.len() > 253
    || host.split('.').any(|part| {
      part.is_empty()
        || part.len() > 63
        || part.starts_with('-')
        || part.ends_with('-')
        || !part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
  {
    return reject_network_card(
      "host_rule",
      format!("host_len={} has_dot={}", host.len(), host.contains('.')),
    );
  }
  let max_seg_len = path.split('/').map(str::len).max().unwrap_or(0);
  let has_dot_seg = path.split('/').any(|p| p.starts_with('.'));
  let bad_path_char = !path
    .bytes()
    .all(|c| c.is_ascii_alphanumeric() || b"/._-".contains(&c));
  if !path.starts_with('/') || path.len() > 160 || has_dot_seg || max_seg_len > 48 || bad_path_char
  {
    let has_query = path.contains('?');
    let has_pct = path.contains('%');
    let has_non_ascii = !path.is_ascii();
    return reject_network_card(
      "path_rule",
      format!(
        "starts_slash={} path_len={} max_seg_len={max_seg_len} has_dot_seg={has_dot_seg} bad_char={bad_path_char} has_query={has_query} has_pct={has_pct} has_non_ascii={has_non_ascii}",
        path.starts_with('/'),
        path.len(),
      ),
    );
  }
  let target = format!("{method} https://{host}{path}");
  let lower = target.to_lowercase();
  if DANGER.iter().any(|w| lower.contains(w)) {
    return reject_network_card("danger_keyword", "source=builtin");
  }
  if req
    .extra_danger_keywords
    .iter()
    .any(|w| !w.trim().is_empty() && lower.contains(&w.to_lowercase()))
  {
    return reject_network_card("danger_keyword", "source=extra");
  }
  Some(
    json!({"tool_name":"network","call_id":call,"approval_id":id,"target":target,"message_revision":raw["message_revision"],"expiresAt":expiry,"raw":raw,"view":view}),
  )
}
