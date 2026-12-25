//! Opt-in, one-shot 0B probe. Creation and deletion require explicit flags.
//! No IPC listener, chat submission, tool approval or generic deletion.
use super::{noise::Noise, parsing::*};
use crate::{
  cookie_jar::{CookieEntry, Jar},
  protocol_client::Client,
  proxy_bridge::Proxy,
  types::Result,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
  io::{IsTerminal, Read},
  time::Duration,
};
use url::Url;

// Public Next action reference shared with muse-accounts.mjs.
const ACTION: &str = "40e0249eeae158685b6a8d0c3b203f53dd4f2c7d63";
const INVALID: &str = "invalid_probe_input";
const LIMIT: u64 = 256 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Options {
  cookies: Vec<CookieEntry>,
  proxy: String,
  test_thread: Option<TestThread>,
  subscription_script: Option<String>,
}

fn script_url(path: &str) -> Result<Url> {
  let rel = path.strip_prefix("/_next/static/").ok_or(INVALID)?;
  if path.len() > 512
    || !rel.ends_with(".js")
    || rel.split('/').any(|s| {
      matches!(s, "" | "." | "..")
        || !s
          .bytes()
          .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_'))
    })
  {
    return Err(INVALID);
  }
  Url::parse(&format!("https://muse.ai{path}")).map_err(|_| INVALID)
}

fn subscription_action(source: &str) -> Result<String> {
  let missing = "subscription_action_missing";
  let id = extract_muse_sub_action_id_from_script(source).ok_or(missing)?;
  let (prefix, _) = source
    .split_once("\"fetchSubscriptionAction\"")
    .ok_or(missing)?;
  let (_, args) = prefix
    .rsplit_once(&format!("createServerReference)(\"{id}\","))
    .ok_or(missing)?;
  if args.len() > 160 || !args.ends_with(',') || args.contains(['"', ';', ')']) {
    return Err(missing);
  }
  Ok(id)
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct TestThread {
  id: String,
  marker: String,
  #[serde(default)]
  video: bool,
}

impl TestThread {
  fn title(&self) -> String {
    format!(
      "LumaVision-0B-{}-{}",
      if self.video { "B" } else { "A" },
      self.marker
    )
  }
  fn validate(&self) -> Result<()> {
    if self.id.len() != 36
      || !self.id.bytes().enumerate().all(|(i, b)| {
        if matches!(i, 8 | 13 | 18 | 23) {
          b == b'-'
        } else {
          b.is_ascii_hexdigit()
        }
      })
      || self.marker.len() != 32
      || !self.marker.bytes().all(|b| b.is_ascii_hexdigit())
    {
      return Err(INVALID);
    }
    Ok(())
  }
  fn matches(&self, rows: &[Value]) -> bool {
    let mut found = rows
      .iter()
      .filter(|row| row["session_id"].as_str().or_else(|| row["id"].as_str()) == Some(&self.id));
    let Some(row) = found.next() else {
      return false;
    };
    found.next().is_none()
      && row["title"] == self.title()
      && [&row["archived"], &row["deleted"]]
        .iter()
        .all(|v| v.is_null() || v.as_bool() == Some(false))
  }
}

#[cfg(test)]
fn gateway(raw: &str) -> Result<Url> {
  crate::protocol_client::pinned_gateway(raw)
}

fn rows(v: &Value) -> Result<&[Value]> {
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

fn checked_history<'a>(reply: &'a Value, t: &TestThread) -> Result<Vec<&'a Value>> {
  let result = reply.get("result").unwrap_or(reply);
  let invalid = "history_unverified";
  let entries = muse_history_entries_sorted(reply);
  if result["ok"] == false
    || !result["error"].is_null()
    || !result["error_code"].is_null()
    || entries.is_empty()
    || (result["session_id"] != t.id
      && entries
        .iter()
        .any(|entry| entry["payload"]["session_id"] != t.id))
    || (result["session_id"] != t.id && !result["chat_events"].is_array())
    || [reply, result]
      .iter()
      .any(|v| v.get("session_id").is_some_and(|id| id != &t.id))
    || entries.iter().any(|v| {
      [*v, &v["payload"]]
        .iter()
        .any(|e| e.get("session_id").is_some_and(|id| id != &t.id))
    })
  {
    return Err(invalid);
  }
  let mut users = entries.iter().filter(|e| history_entry_role(e) == "user");
  let user = users.next().ok_or(invalid)?;
  if users.next().is_some() || !user.to_string().contains(&t.title()) {
    return Err(invalid);
  }
  Ok(entries)
}

async fn create_b(noise: &mut Noise, previous: &[Value]) -> Result<()> {
  use std::{fs::OpenOptions, os::unix::fs::OpenOptionsExt};
  let invalid = "creation_unverified";
  if previous
    .iter()
    .any(|r| r["session_id"].as_str().or(r["id"].as_str()).is_none())
  {
    return Err("invalid_session_list");
  }
  let mut receipt = OpenOptions::new()
    .write(true)
    .create_new(true)
    .mode(0o600)
    .open("B")
    .map_err(|_| "receipt_unavailable")?;
  let body = serde_json::from_str(&format_isolated_session_start_body()).map_err(|_| INVALID)?;
  let v = noise.json(0, "/session/start", Some(body)).await?;
  let id = extract_muse_session_id(&v).ok_or(invalid)?;
  let marker = format!("{:032x}", rand::random::<u128>());
  let b = TestThread {
    id,
    marker,
    video: true,
  };
  b.validate()?;
  if previous
    .iter()
    .any(|r| r["session_id"] == b.id || r["id"] == b.id)
  {
    return Err(invalid);
  }
  serde_json::to_writer(
    &mut receipt,
    &json!({"id":b.id,"marker":b.marker,"video":true}),
  )
  .map_err(|_| invalid)?;
  receipt.sync_all().map_err(|_| invalid)?;
  std::fs::File::open(".")
    .and_then(|d| d.sync_all())
    .map_err(|_| invalid)?;
  noise
    .json(
      0,
      "/session/rename",
      Some(json!({"session_id":b.id,"title":b.title()})),
    )
    .await?;
  let updated = noise.json(0, "/api/session/list", None).await?;
  if !b.matches(rows(&updated)?) {
    return Err(invalid);
  }
  Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Action<'a> {
  Inspect,
  CreateB,
  VerifyA,
  VerifyB,
  DeleteB(&'a std::path::Path),
  Media,
}
fn original(entries: &[&Value], video: bool) -> Result<String> {
  use std::collections::BTreeSet;
  // The normal delivery parser deliberately skips user messages. Inspect their
  // path fields separately so an echoed reference never becomes an original.
  fn references(value: &Value, paths: &mut BTreeSet<String>) {
    match value {
      Value::String(s) => {
        if let Some(p) = normalize_muse_daemon_rel_path(s) {
          paths.insert(p);
        }
      }
      Value::Array(items) => items.iter().for_each(|v| references(v, paths)),
      Value::Object(obj) => obj.values().for_each(|v| references(v, paths)),
      _ => {}
    }
  }
  let mut paths = BTreeSet::new();
  let mut excluded = BTreeSet::new();
  for entry in entries {
    let role = history_entry_role(entry);
    if role == "user" {
      references(entry, &mut excluded);
      continue;
    }
    for item in collect_muse_media_candidates(entry) {
      let MuseMediaSource::DaemonPath(p) = item.source else {
        continue;
      };
      if role != "assistant" || item.kind != if video { "video" } else { "image" } {
        continue;
      }
      if !p.starts_with("workspace/")
        || is_muse_user_uploaded_path(&p)
        || p.contains(['%', '?', '#', '\\'])
        || p.chars().any(char::is_control)
        || p.split('/').any(|s| matches!(s, "" | "." | ".."))
      {
        return Err("unsafe_path");
      }
      paths.insert(p);
    }
  }
  let mut allowed = paths.difference(&excluded);
  let path = allowed.next().ok_or("media_missing")?;
  if allowed.next().is_some() {
    return Err("media_ambiguous");
  }
  Ok(format!(
    "/fs/raw/{}",
    path
      .split('/')
      .map(percent_encode_path_segment)
      .collect::<Vec<_>>()
      .join("/")
  ))
}

async fn media(noise: &mut Noise, entries: &[&Value], video: bool) -> Result<Value> {
  use std::io::Write;
  let path = original(entries, video)?;
  let mut file = tempfile::NamedTempFile::new_in(".").map_err(|_| "media_io")?;
  let mut head = Vec::new();
  let mut size = 0;
  let mut count = 0;
  noise
    .request(0, &path, None, None, |chunk| {
      size += chunk.len();
      if size > 128 * 1024 * 1024 {
        return Err("media_limit");
      }
      head.extend_from_slice(&chunk[..chunk.len().min(32 - head.len())]);
      if !chunk.is_empty() {
        count += 1;
      }
      file.write_all(chunk).map_err(|_| "media_io")
    })
    .await?;
  let mime = detect_mime_from_magic(&head).ok_or("invalid_media")?;
  let format = match (video, mime) {
    (true, "video/mp4") => "mp4",
    (false, "image/png") => "png",
    (false, "image/jpeg") => "jpeg",
    (false, "image/webp") => "webp",
    _ => return Err("invalid_media"),
  };
  file.as_file().sync_all().map_err(|_| "media_io")?;
  file
    .persist_noclobber(if video { "original-b" } else { "original-a" })
    .map_err(|_| "media_not_saved")?;
  Ok(json!({"step":"media","format":format,"size":size,"count":count}))
}

const UNVERIFIED: &str = "delete_not_verified";

fn clean(v: &Value) -> bool {
  v.is_object()
    && v.get("ok").is_none_or(|ok| ok == true)
    && v["error"].is_null()
    && v["error_code"].is_null()
    && v["code"].is_null()
}

fn positive(v: &Value, t: &TestThread) -> bool {
  if !clean(v) || (v.get("result").is_some() && v.get("data").is_some()) {
    return false;
  }
  let body = v.get("result").or_else(|| v.get("data")).unwrap_or(v);
  clean(body)
    && body["deleted"] == true
    && body["session_id"] == t.id
    && v.get("session_id").is_none_or(|id| id == &t.id)
    && v.get("deleted").is_none_or(|s| s == true)
}

fn not_found(status: u64, reply: &Value, t: &TestThread) -> bool {
  // The live daemon uses a generic error code plus a session-specific message.
  // Never infer removal from a status code or substring on its own.
  if status != 404
    || !reply.is_object()
    || reply.get("ok").is_some_and(|v| v != false)
    || reply.get("session_id").is_some_and(|id| id != &t.id)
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

async fn verify_removed(
  noise: &mut Noise,
  t: &TestThread,
  sessions: &[Value],
  report: &mut impl FnMut(Value),
) -> Result<()> {
  let mut matches = sessions
    .iter()
    .filter(|r| r["session_id"] == t.id || r["id"] == t.id);
  if let Some(row) = matches.next() {
    if matches.next().is_none() && row["deleted"] == true {
      report(json!({"step":"listed_deleted"}));
      return Ok(());
    }
    report(json!({"step":"still_listed","fields":u8::from(row["archived"]==true)}));
    return Err(UNVERIFIED);
  }
  if sessions
    .iter()
    .any(|r| r["session_id"].as_str().or(r["id"].as_str()).is_none())
  {
    return Err(UNVERIFIED);
  }
  report(json!({"step":"absent_from_list"}));
  let path = format!("/chat/history?limit=100&session_id={}", t.id);
  let (status, v) = noise.evidence(&path, None).await?;
  let valid = not_found(status, &v, t);
  report(
    json!({"step":"after_history","status":status,"code":if valid {"session_not_found"}else{"unknown"}}),
  );
  if !valid {
    return Err(UNVERIFIED);
  }
  Ok(())
}

async fn delete_session(
  noise: &mut Noise,
  t: &TestThread,
  previous: &[Value],
  dir: &std::path::Path,
  report: &mut impl FnMut(Value),
) -> Result<()> {
  use std::{fs::OpenOptions, os::unix::fs::OpenOptionsExt};
  if !t.video {
    return Err(INVALID);
  }
  let b: TestThread =
    serde_json::from_reader(std::fs::File::open(dir.join("B")).map_err(|_| INVALID)?)
      .map_err(|_| INVALID)?;
  if b != *t {
    return Err(INVALID);
  }
  let guard = OpenOptions::new()
    .create_new(true)
    .write(true)
    .mode(0o600)
    .open(dir.join("delete-b.started"))
    .map_err(|_| "deletion_already_attempted")?;
  guard.sync_all().map_err(|_| UNVERIFIED)?;
  std::fs::File::open(dir)
    .and_then(|d| d.sync_all())
    .map_err(|_| UNVERIFIED)?;
  report(json!({"step":"delete_b"}));
  let body = json!({"method":"/api/session/delete","session_id":t.id});
  let (status, reply) = noise.evidence("/session/delete", Some(body)).await?;
  let ok = positive(&reply, t);
  report(json!({"step":"delete_response","status":status,"code":if ok {"deleted"}else{"unknown"}}));
  let (code, list) = noise.evidence("/api/session/list", None).await?;
  let current = rows(&list)?;
  report(json!({"step":"after_list","status":code,"count":current.len()}));
  if code != 200 || !ok {
    return Err(UNVERIFIED);
  }
  let other_ids = |rows: &[Value]| -> std::collections::BTreeSet<String> {
    rows
      .iter()
      .filter_map(|v| v["session_id"].as_str().or(v["id"].as_str()))
      .filter(|id| *id != t.id)
      .map(str::to_owned)
      .collect()
  };
  if other_ids(previous) != other_ids(current) {
    return Err(UNVERIFIED);
  }
  verify_removed(noise, t, current, report).await?;
  report(json!({"step":"delete_verified"}));
  Ok(())
}

pub(super) async fn inspect(
  client: &mut Client<'_>,
  wake: bool,
  thread: Option<&TestThread>,
  script: Option<&str>,
  action: Action<'_>,
  mut report: impl FnMut(Value),
) -> Result<()> {
  if action != Action::Inspect && thread.is_none()
    || matches!(action, Action::CreateB | Action::VerifyA) && thread.is_some_and(|t| t.video)
    || matches!(action, Action::VerifyB | Action::DeleteB(_)) && thread.is_some_and(|t| !t.video)
  {
    return Err(INVALID);
  }
  if let Some(t) = thread {
    if !wake {
      return Err(INVALID);
    }
    t.validate()?;
  }
  let subscription_id = if let Some(path) = script {
    let url = script_url(path)?;
    report(json!({"step":"subscription_script"}));
    let source = client.subscription_script(url).await?;
    subscription_action(&source)?
  } else {
    ACTION.to_owned()
  };
  report(json!({"step":"session"}));
  client.refresh_session().await?;
  let session_batches = client.jar.changes.len();
  report(json!({"step":"auth","sessionCookieBatches":session_batches}));
  client.auth().await?;
  let before = client.jar.changes.len();
  report(json!({"step":"subscription","authCookieBatches":before-session_batches}));
  let quota = client.subscription(&subscription_id).await;
  let rotated = client.jar.changes[before..]
    .iter()
    .filter_map(|v| v["setCookies"].as_array())
    .map(Vec::len)
    .sum::<usize>();
  let quota = quota.and_then(|raw| {
    parse_muse_subscription_response(&raw)
      .map(|(_, p, _)| p)
      .ok_or("subscription_unrecognized")
  });
  report(
    json!({"step":"subscription_result","remainingPercent":quota.ok().flatten(),"error":quota.err(),"setCookieCount":rotated}),
  );
  // No repeat submission on an ambiguous response. Stale subscription data
  // must not conceal an independent transport failure.
  if !wake
    || !matches!(
      quota,
      Ok(_) | Err("subscription_unrecognized" | "subscription_conflict")
    )
  {
    return quota.map(|_| ());
  }
  let socket = client.lease(|stage| report(json!({"step":stage}))).await?;
  report(json!({"step":"noise"}));
  let mut noise = Noise::handshake(socket).await?;
  report(json!({"step":"session_list"}));
  let (status, list) = noise.evidence("/api/session/list", None).await?;
  if status != 200 {
    return Err("invalid_session_list");
  }
  let sessions = rows(&list)?;
  report(json!({"step":"list_result","count":sessions.len()}));
  if let Some(t) = thread {
    if matches!(action, Action::VerifyA | Action::VerifyB) {
      quota?;
      return verify_removed(&mut noise, t, sessions, &mut report).await;
    }
    if !t.matches(sessions) {
      let count = sessions
        .iter()
        .filter(|row| row["session_id"] == t.id || row["id"] == t.id)
        .count();
      report(json!({"step":"thread_id_matches","count":count}));
      return Err("test_thread_unverified");
    }
    report(json!({"step":"history"}));
    let path = format!("/chat/history?limit=100&session_id={}", t.id);
    let reply = noise.json(0, &path, None).await?;
    let entries = checked_history(&reply, t)?;
    report(json!({"step":"history_verified","count":entries.len()}));
    if let Action::DeleteB(dir) = action {
      quota?;
      original(&entries, true)?;
      return delete_session(&mut noise, t, sessions, dir, &mut report)
        .await
        .map_err(|e| match e {
          "auth_expired" | INVALID | "deletion_already_attempted" => e,
          _ => UNVERIFIED,
        });
    }
    if action == Action::Media {
      report(media(&mut noise, &entries, t.video).await?);
    }
    if action == Action::CreateB {
      quota?;
      report(json!({"step":"creating_b"}));
      create_b(&mut noise, sessions).await?;
      report(json!({"step":"created_b"}));
    }
  }
  quota.map(|_| ())
}

fn options(input: impl Read) -> Result<Options> {
  let mut data = Vec::new();
  input
    .take(LIMIT + 1)
    .read_to_end(&mut data)
    .map_err(|_| INVALID)?;
  if data.len() > LIMIT as usize {
    return Err(INVALID);
  }
  serde_json::from_slice(&data).map_err(|_| INVALID)
}

pub(crate) async fn run() -> Result<()> {
  let mut flags = std::env::args_os().skip(2);
  let wake = match flags.next() {
    None => false,
    Some(arg) if arg == "--wake-lease" => true,
    _ => return Err(INVALID),
  };
  let action = match flags.next() {
    None => Action::Inspect,
    Some(arg) if arg == "--verify-a" && flags.next().is_none() => Action::VerifyA,
    Some(arg) if arg == "--verify-b" && flags.next().is_none() => Action::VerifyB,
    Some(arg) if arg == "--delete-b" && flags.next().is_none() => {
      Action::DeleteB(std::path::Path::new("."))
    }
    Some(arg) if arg == "--media" && flags.next().is_none() => Action::Media,
    Some(arg) if arg == "--create-b" && flags.next().is_none() => Action::CreateB,
    _ => return Err(INVALID),
  };
  if std::io::stdin().is_terminal() {
    return Err(INVALID);
  }
  let opts = options(std::io::stdin().lock())?;
  let proxy = Proxy::parse(&opts.proxy)?;
  let jar = Jar::new(
    opts.cookies,
    tempfile::tempfile().map_err(|_| "wal_failed")?,
    0,
  )?;
  let url = Url::parse("https://muse.ai/api/auth/check").map_err(|_| INVALID)?;
  if !jar
    .header(&url)
    .split("; ")
    .any(|s| s.strip_prefix("hatch_sess=").is_some_and(|v| !v.is_empty()))
  {
    return Err("missing_session");
  }
  // Cookie events are private IPC messages. Never forward them to the CLI.
  let (tx, mut rx) = tokio::sync::mpsc::channel(8);
  tokio::spawn(async move { while rx.recv().await.is_some() {} });
  let mut client = Client::probe(jar, &tx, proxy)?;
  let result = tokio::time::timeout(
    Duration::from_secs(100),
    inspect(
      &mut client,
      wake,
      opts.test_thread.as_ref(),
      opts.subscription_script.as_deref(),
      action,
      |v| println!("{v}"),
    ),
  )
  .await
  .unwrap_or(Err("probe_timeout"));
  println!(
    "{}",
    json!({"step":"end","error":result.err(),"cookieBatches":client.jar.changes.len()})
  );
  result
}

#[test]
fn pinned_gateway_only() {
  for raw in [
    "hatch.metaaivm.com",
    "https://hatch.metaaivm.com/",
    "wss://hatch.metaaivm.com/v1/noise",
  ] {
    assert_eq!(
      gateway(raw).unwrap().as_str(),
      "wss://hatch.metaaivm.com/v1/noise"
    );
  }
  for raw in [
    "",
    "http://hatch.metaaivm.com",
    "bad@hatch.metaaivm.com",
    "x.metaaivm.com.evil.org",
    "x.metaaivm.com:444",
    "x.metaaivm.com/?a",
    "x.metaaivm.com#x",
    "x.metaaivm.com/other",
    "127.0.0.1",
    "x..metaaivm.com",
  ] {
    assert!(gateway(raw).is_err())
  }
}

#[test]
fn bounded_input_and_session_evidence() {
  assert!(script_url("/_next/static/chunks/a-4d.js").is_ok());
  for path in [
    "https://muse.ai/other.js",
    "/_next/static/../other.js",
    "/_next/static/%2e%2e/x.js",
    "/_next/static/abc.js?x",
    "/_next/static//bad.js",
  ] {
    assert!(script_url(path).is_err());
  }
  assert!(options(std::io::repeat(b' ')).is_err());
  assert!(options(br#"{"proxy":"http://127.0.0.1","cookies":[],"send":true}"#.as_slice()).is_err());
  for list in [
    json!([]),
    json!({"sessions":[]}),
    json!({"result":{"data":{"sessions":[]}}}),
  ] {
    assert_eq!(rows(&list).unwrap().len(), 0);
  }
  assert!(rows(&json!({"result":{"error":"bad","sessions":[]}})).is_err());
  let mut t = TestThread {
    id: "00000000-0000-4000-8000-000000000001".into(),
    marker: "a".repeat(32),
    video: false,
  };
  t.validate().unwrap();
  let row = json!({"id":t.id,"title":format!("LumaVision-0B-A-{}",t.marker)});
  assert!(t.matches(std::slice::from_ref(&row)));
  assert!(!t.matches(&[row.clone(), row.clone()]));
  for field in ["archived", "deleted"] {
    let mut invalid = row.clone();
    invalid[field] = json!(true);
    assert!(!t.matches(&[invalid]));
  }
  t.id.push_str("&other=1");
  assert!(t.validate().is_err());
}

#[test]
fn real_history_needs_one_marked_user_and_matching_event_ids() {
  let t = TestThread {
    id: "00000000-0000-4000-8000-000000000001".to_owned(),
    marker: "a".repeat(32),
    video: true,
  };
  let good = json!({"chat_events":[
    {"event":"message.user","payload":{"session_id":t.id,"content":t.title()}},
    {"event":"message.assistant","payload":{"session_id":t.id,"content":"done"}}]});
  assert_eq!(checked_history(&good, &t).unwrap().len(), 2);
  for index in [0, 1] {
    for id in [Value::Null, json!("other")] {
      let mut bad = good.clone();
      bad["chat_events"][index]["payload"]["session_id"] = id;
      assert!(checked_history(&bad, &t).is_err());
    }
  }
  let mut bad = good.clone();
  bad["chat_events"][0]["payload"]["content"] = json!("unrelated");
  assert!(checked_history(&bad, &t).is_err());
  let mut duplicate = good.clone();
  duplicate["chat_events"][1] = good["chat_events"][0].clone();
  assert!(checked_history(&duplicate, &t).is_err());
}

#[test]
fn media_is_unique_and_excludes_user_references() {
  let item = |role: &str, path: &str| json!({"role":role,"attachments":[{"type":"video","video_path":path}]});
  let a = item("assistant", "workspace/video.mp4");
  let b = item("assistant", "workspace/more.mp4");
  let user = item("user", "workspace/video.mp4");
  assert_eq!(
    original(&[&a, &a], true).unwrap(),
    "/fs/raw/workspace/video.mp4"
  );
  assert_eq!(original(&[&a, &b], true).unwrap_err(), "media_ambiguous");
  assert!(original(&[&a, &user], true).is_err());
  assert!(original(&[&a], false).is_err());
  for path in [
    "workspace/user/files/reference.mp4",
    "workspace/%2f.mp4",
    "workspace/../hidden.mp4",
  ] {
    assert!(original(&[&item("assistant", path)], true).is_err());
  }
}

#[test]
fn deletion_requires_positive_and_unambiguous_evidence() {
  let t = TestThread {
    id: "00000000-0000-4000-8000-000000000002".into(),
    marker: "b".repeat(32),
    video: true,
  };
  let res = json!({"deleted":true,"session_id":t.id});
  assert!(positive(&res, &t));
  assert!(positive(&json!({"ok":true,"data":res}), &t));
  for invalid in [
    json!({"ok":true}),
    json!({"error":"denied","result":res}),
    json!({"ok":false,"data":res}),
    json!({"deleted":true,"session_id":"other"}),
    json!({"archived":true,"session_id":t.id}),
  ] {
    assert!(!positive(&invalid, &t));
  }
  let live = json!({"ok":false,"error":{"code":"NOT_FOUND","message":"Session not found"}});
  assert!(not_found(404, &live, &t));
  for (code, message) in [
    ("NOT_FOUND", "not found"),
    ("NOT_FOUND", "session not found in cache"),
    ("permission_denied", "session not found"),
  ] {
    assert!(!not_found(
      404,
      &json!({"ok":false,"error":{"code":code,"message":message}}),
      &t
    ));
  }
  let missing = json!({"error":"session_not_found"});
  assert!(not_found(404, &missing, &t));
  for status in [401, 403, 410, 429, 500] {
    assert!(!not_found(status, &missing, &t));
  }
  for invalid in [
    json!({"error":"not_found"}),
    json!({"error":"session_not_found","archived":true}),
    json!({"session_id":"other","error":"session_not_found"}),
    json!({"error":"session_not_found","messages":[]}),
  ] {
    assert!(!not_found(404, &invalid, &t));
  }
}
