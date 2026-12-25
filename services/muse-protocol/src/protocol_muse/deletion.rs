//! Verified protocol session deletion with independent post-delete checks.
use super::noise::Noise;
use crate::types::{Result, Submission, valid_id};
use serde_json::{Value, json};

const UNVERIFIED: &str = "delete_not_verified";

pub(super) fn clean(v: &Value) -> bool {
  v.is_object()
    && v.get("ok").is_none_or(|ok| ok == true)
    && v["error"].is_null()
    && v["error_code"].is_null()
    && v["code"].is_null()
}

pub(super) fn list_rows(v: &Value) -> Result<&[Value]> {
  let result = v.get("result").unwrap_or(v);
  if [v, result, &result["data"]]
    .iter()
    .any(|r| r.is_object() && (!clean(r) || r["has_more"] == true || r["complete"] == false))
  {
    return Err("invalid_session_list");
  }
  result
    .get("sessions")
    .or_else(|| result.pointer("/data/sessions"))
    .unwrap_or(result)
    .as_array()
    .map(Vec::as_slice)
    .ok_or("invalid_session_list")
}

pub(super) fn positive(v: &Value, sid: &str) -> bool {
  if !valid_id(sid) || !clean(v) || (v.get("result").is_some() && v.get("data").is_some()) {
    return false;
  }
  let body = v.get("result").or_else(|| v.get("data")).unwrap_or(v);
  clean(body)
    && body["deleted"] == true
    && body["session_id"] == sid
    && v.get("session_id").is_none_or(|id| id == sid)
    && v.get("deleted").is_none_or(|s| s == true)
}

pub(super) fn not_found(status: u64, reply: &Value, sid: &str) -> bool {
  // The live daemon uses a generic error code plus a session-specific message.
  // Never infer removal from a status code or substring on its own.
  if status != 404
    || !reply.is_object()
    || reply.get("ok").is_some_and(|v| v != false)
    || reply.get("session_id").is_some_and(|id| id != sid)
    || [
      "result",
      "data",
      "archived",
      "messages",
      "chat_events",
      "code",
      "error_code",
    ]
    .iter()
    .any(|k| !reply[k].is_null())
  {
    return false;
  }
  let err = &reply["error"];
  if err == "session_not_found" {
    return true;
  }
  reply["ok"] == false
    && err.as_object().is_some_and(|o| o.len() == 2)
    && err["code"]
      .as_str()
      .is_some_and(|s| s.eq_ignore_ascii_case("not_found"))
    && err["message"]
      .as_str()
      .is_some_and(|s| s.eq_ignore_ascii_case("session not found"))
}

pub(super) async fn delete_and_verify(
  noise: &mut Noise,
  sid: &str,
  state: &mut Submission,
) -> Result<Value> {
  if !valid_id(sid) {
    return Err("invalid_request");
  }
  let body = json!({"method":"/api/session/delete","session_id":sid});
  *state = Submission::Unknown;
  let (del_status, reply) = noise
    .evidence("/session/delete", Some(body))
    .await
    .map_err(|e| match e {
      "auth_expired" => e,
      _ => UNVERIFIED,
    })?;
  if !(200..300).contains(&del_status) || !positive(&reply, sid) {
    return Err(UNVERIFIED);
  }
  *state = Submission::Submitted;
  verify_absence(noise, sid).await
}

pub(super) async fn verify_absence(noise: &mut Noise, sid: &str) -> Result<Value> {
  let (list_status, list) =
    noise
      .evidence("/api/session/list", None)
      .await
      .map_err(|e| match e {
        "auth_expired" => e,
        _ => UNVERIFIED,
      })?;
  if list_status != 200 {
    return Err(UNVERIFIED);
  }
  let sessions = list_rows(&list).map_err(|_| UNVERIFIED)?;
  let mut matches = sessions
    .iter()
    .filter(|r| r["session_id"] == sid || r["id"] == sid);
  if let Some(row) = matches.next() {
    if matches.next().is_none() && row["deleted"] == true {
      return Ok(json!({"deleted":true,"verified":true,"sessionId":sid}));
    }
    return Err(UNVERIFIED);
  }
  if sessions
    .iter()
    .any(|r| r["session_id"].as_str().or(r["id"].as_str()).is_none())
  {
    return Err(UNVERIFIED);
  }
  let path = format!("/chat/history?limit=100&session_id={sid}");
  let (hist_status, hist) = noise.evidence(&path, None).await.map_err(|e| match e {
    "auth_expired" => e,
    _ => UNVERIFIED,
  })?;
  if !not_found(hist_status, &hist, sid) {
    return Err(UNVERIFIED);
  }
  Ok(json!({"deleted":true,"verified":true,"sessionId":sid}))
}

#[cfg(test)]
fn verify(sid: &str, evidence: &Value) -> Result<Value> {
  let action = &evidence["action"];
  let listing = &evidence["listing"];
  let history = &evidence["history"];
  let ok = |v: &Value| {
    v["status"]
      .as_u64()
      .is_some_and(|s| (200..300).contains(&s))
      && v["ok"] == true
      && v["error"].is_null()
      && v["error_code"].is_null()
  };
  if !valid_id(sid)
    || !ok(action)
    || action["session_id"] != sid
    || !ok(listing)
    || listing["status"] != 200
    || listing["complete"] != true
    || listing["authenticated"] != true
    || listing["account_id"]
      .as_str()
      .is_none_or(|id| !valid_id(id))
    || listing["account_id"] != action["account_id"]
  {
    return Err(UNVERIFIED);
  }
  let rows = listing["sessions"].as_array().ok_or(UNVERIFIED)?;
  if rows
    .iter()
    .any(|r| !r["session_id"].as_str().is_some_and(valid_id))
  {
    return Err(UNVERIFIED);
  }
  let mut target = rows.iter().filter(|r| r["session_id"] == sid);
  if let Some(row) = target.next() {
    if target.next().is_some() || row["deleted"] != true {
      return Err(UNVERIFIED);
    }
  } else if history["account_id"] != listing["account_id"]
    || history["session_id"] != sid
    || history["status"] != 404
    || history["error"] != "session_not_found"
  {
    return Err(UNVERIFIED);
  }
  Ok(json!({"deleted":true,"verified":true,"simulated":true}))
}

#[test]
fn deletion_needs_positive_and_independent_evidence() {
  let data = json!({
  "action":{"account_id":"x","status":200,"ok":true,"session_id":"s"},
  "listing":{"status":200,"ok":true,"complete":true,"authenticated":true,"account_id":"x","sessions":[{"session_id":"s","deleted":true}]}
  });
  assert_eq!(verify("s", &data).unwrap()["verified"], true);
  for status in [401, 403, 404, 500] {
    let mut v = data.clone();
    v["listing"]["status"] = status.into();
    assert_eq!(verify("s", &v), Err(UNVERIFIED))
  }
  let mut v = data.clone();
  v["action"]["ok"] = false.into();
  assert_eq!(verify("s", &v), Err(UNVERIFIED));
  let mut v = data;
  v["listing"]["sessions"][0] = json!({"session_id":"s","archived":true});
  assert_eq!(verify("s", &v), Err(UNVERIFIED));
  v["listing"]["sessions"] = json!([]);
  assert_eq!(verify("s", &v), Err(UNVERIFIED));
  v["history"] = json!({"status":404,"session_id":"s","account_id":"x"});
  assert_eq!(verify("s", &v), Err(UNVERIFIED));
  v["history"]["error"] = "session_not_found".into();
  assert_eq!(verify("s", &v).unwrap()["deleted"], true);
  v["history"]["account_id"] = "y".into();
  assert_eq!(verify("s", &v), Err(UNVERIFIED));
}
