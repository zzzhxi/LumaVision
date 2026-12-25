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

async fn pending(conn: &mut Noise) -> Result<Vec<Value>> {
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
  let list = v.get("result").unwrap_or(&v);
  if [list, &v].iter().any(|obj| {
    obj.get("has_more").is_some_and(|more| more != false)
      || !obj["next_cursor"].is_null()
      || !obj["error"].is_null()
      || obj.get("ok").is_some_and(|ok| ok != true)
  }) {
    return Err(BLOCK);
  }
  let arr = list
    .get("approvals")
    .or_else(|| list.get("items"))
    .or_else(|| list.get("pending_approvals"))
    .or_else(|| list.get("pending"))
    .unwrap_or(list)
    .as_array()
    .cloned()
    .ok_or(BLOCK)?;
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
  let items = pending(conn).await?;
  if items.is_empty() {
    return Ok(());
  }
  if !allow || !req.auto_approve_safe_tools {
    return Err(BLOCK);
  }
  if decisions.calls.len() + items.len() > 4 {
    return Err(BLOCK);
  }
  for item in &items {
    classify(item, &req.session_id, &req.extra_danger_keywords)?;
    if !valid_id(&req.request_node_id)
      || item["request_node_id"] != req.request_node_id
      || item.get("status").is_some_and(|v| v != "pending")
      || !decisions.approvals.insert(item["approval_id"].to_string())
      || !decisions.calls.insert(item["call_id"].to_string())
    {
      return Err(BLOCK);
    }
  }
  for (i, item) in items.iter().enumerate() {
    let decision = classify(item, &req.session_id, &req.extra_danger_keywords)?;
    let current = pending(conn).await?;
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
  if !pending(conn).await?.is_empty() {
    return Err(BLOCK);
  }
  Ok(())
}
