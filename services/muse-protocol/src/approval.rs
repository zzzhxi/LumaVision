use crate::{protocol_muse::noise::Noise, types::*};
use serde_json::{Value, json};
use std::{collections::HashSet, time::Duration};

const BLOCK: &str = "pending_approval";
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

// A response can contain several lists at once. Only legacy tool lists are
// eligible for automatic decisions. Review records are always observation-only.
fn collect_pending<'a>(
  v: &'a Value,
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
      collect_pending(nested, out, ids, receipts, depth + 1)?;
      recognized = true;
    }
  }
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
      if review
        || item.get("review_id").is_some()
        || item.get("pending").is_some_and(|p| p != true)
        || ["type", "kind"].iter().any(|key| {
          item[key]
            .as_str()
            .is_some_and(|s| matches!(s, "review" | "pending_review" | "task_approval"))
        })
      {
        return Err(BLOCK);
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
  let debug = std::env::var_os("MUSE_PROTOCOL_DEBUG").is_some();
  let v = tokio::time::timeout(Duration::from_secs(2), conn.json(1, "/approvals", None))
    .await
    .map_err(|_| BLOCK)?
    .map_err(|_| BLOCK)?;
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
  let mut arr = Vec::new();
  let mut receipts = Vec::new();
  collect_pending(&v, &mut arr, &mut HashSet::new(), &mut receipts, 0)?;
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
  if debug {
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
    return Err(BLOCK);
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
      .map_err(|_| BLOCK)?;
    if res["ok"] != true {
      return Err(BLOCK);
    }
  }
  if !pending(conn, req, decisions).await?.is_empty() {
    return Err(BLOCK);
  }
  Ok(())
}
