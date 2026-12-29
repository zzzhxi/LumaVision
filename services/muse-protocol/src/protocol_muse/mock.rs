//! Real loopback sockets on both sides of the IPC boundary. No external DNS.
use super::*;
use axum::{
  Json, Router,
  http::{HeaderMap, StatusCode},
  response::IntoResponse,
  routing::post,
};
use futures_util::{SinkExt, StreamExt};
use sha2::{Digest, Sha256};
use std::{
  fs,
  net::SocketAddrV4,
  os::unix::fs::{PermissionsExt, symlink},
  sync::{
    Arc,
    atomic::{AtomicUsize, Ordering::SeqCst},
  },
  time::Duration,
};
use tokio::net::TcpListener;
use tokio_tungstenite::{accept_async, tungstenite::Message};

const TURN: &str = "mturn-00000000-0000-0000-0000-000000000001";
const TOKEN: &str = "test-only-0123456789abcdef0123456789";
const S: &str = "sess-a";
const WEB: &str = "00000000-0000-4000-8000-000000000001";
const MARKER: &str = "0123456789abcdef0123456789abcdef";
const N: &str = "node-a";
const SIZE: usize = 32768;
const BLOCKS: usize = 96;

fn approval_item() -> Value {
  json!({"session_id":S,"request_node_id":N,"call_id":"call-a","message_revision":7,"approval_id":"ap-a",
 "tool_name":"read_file","arguments":{"path":"workspace/image.png"},
 "decision_options":[{"kind":"deny"},{"kind":"allow_once"}]})
}
fn history_data(case: &str) -> Value {
  let text = if case == "transition" {
    "正在生成，请稍等"
  } else {
    "已完成"
  };
  let mut data = json!({"session_id":S,"active_execution":case=="working","active_subagents":0,
 "completed":true,"messages":[{"role":"user","node_id":N,"execution_id":"a"},
 {"role":"assistant","execution_id":"a","content":text}]});
  if matches!(
    case,
    "media" | "too_big" | "late_approval" | "cancel" | "changed" | "total" | "cut_file"
  ) {
    data["messages"][1]["attachments"] = json!([{"type":"video","video_path":"workspace/out.mp4"}]);
    if case == "total" {
      data["messages"][1]["attachments"]
        .as_array_mut()
        .unwrap()
        .push(json!({"type":"video","video_path":"workspace/two.mp4"}))
    }
  }
  data
}
#[derive(Default)]
struct Calls {
  wake: AtomicUsize,
  notary: AtomicUsize,
  uploads: AtomicUsize,
  deletes: AtomicUsize,
  submit: AtomicUsize,
  approve: AtomicUsize,
  files: AtomicUsize,
  history: AtomicUsize,
  queries: AtomicUsize,
}

fn get_bytes<'a>(fields: &[PbField<'a>], field: u32) -> &'a [u8] {
  fields
    .iter()
    .find(|f| f.field == field)
    .unwrap()
    .bytes
    .unwrap()
}
struct Peer {
  socket: noise::Socket,
  transport: snow::TransportState,
}
impl Peer {
  async fn accept(listener: &TcpListener, cvm: bool) -> Option<Self> {
    let (tcp, _) = listener.accept().await.unwrap();
    tcp.set_nodelay(true).unwrap();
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
    let mut buf = vec![0; 65535];
    let one = socket.next().await.unwrap().unwrap().into_data();
    hs.read_message(&one, &mut buf).unwrap();
    let n = hs
      .write_message(if cvm { b"confidential" } else { b"" }, &mut buf)
      .unwrap();
    socket
      .send(Message::binary(buf[..n].to_vec()))
      .await
      .unwrap();
    if cvm {
      return None;
    }
    let three = socket.next().await.unwrap().unwrap().into_data();
    hs.read_message(&three, &mut buf).unwrap();
    Some(Self {
      socket,
      transport: hs.into_transport_mode().unwrap(),
    })
  }
  async fn read(&mut self) -> Option<(u64, u64, String, Value)> {
    let mut full = vec![];
    for i in 0..32 {
      let bytes = self.socket.next().await?.ok()?.into_data();
      let mut buf = vec![0; 65535];
      let n = self.transport.read_message(&bytes, &mut buf).unwrap();
      let record = pb_decode(&buf[..n]).unwrap();
      assert_eq!(pb_get(&record, 2).unwrap().int, Some(i));
      full.extend_from_slice(get_bytes(&record, 4));
      if pb_get(&record, 3).unwrap().int == Some(i + 1) {
        break;
      }
    }
    let outer = pb_decode(&full).unwrap();
    let service = pb_get(&outer, 1).and_then(|f| f.int).unwrap_or(0);
    let frame = pb_decode(get_bytes(&outer, 2)).unwrap();
    let id = pb_get(&frame, 1).unwrap().int.unwrap();
    let req = pb_decode(get_bytes(&frame, 2)).unwrap();
    let path = std::str::from_utf8(get_bytes(&req, 2)).unwrap().to_owned();
    let body = pb_get(&req, 4)
      .map(|f| serde_json::from_slice(f.bytes.unwrap()).unwrap())
      .unwrap_or(Value::Null);
    assert_eq!(
      get_bytes(&req, 1),
      if body.is_null() {
        &b"GET"[..]
      } else {
        &b"POST"[..]
      }
    );
    Some((service, id, path, body))
  }
  async fn reply(&mut self, id: u64, status: Option<u64>, data: &[u8], end: bool) -> bool {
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
    let mut buf = vec![0; 65535];
    let n = self.transport.write_message(&plain, &mut buf).unwrap();
    self
      .socket
      .send(Message::binary(buf[..n].to_vec()))
      .await
      .is_ok()
  }
}

async fn upstream(listener: &TcpListener, case: &str, c: &Calls) {
  let Some(mut peer) = Peer::accept(listener, matches!(case, "cvm" | "probe_cvm")).await else {
    return;
  };
  let mut waiting = None;
  let mut subscription = 0;
  while let Some((svc, id, path, body)) = peer.read().await {
    assert_eq!(svc, u64::from(path.starts_with("/approvals")));
    let mut status = 200;
    let value = match path.as_str() {
      "/fs/write" => {
        let write = c.uploads.fetch_add(1, SeqCst);
        if case.starts_with("append_") {
          assert_eq!(body["append"], write == 1);
          assert_eq!(body["overwrite"], write != 1);
          if write == 1 || case == "append_first" || (write == 2 && case == "append_rejected") {
            status = if case == "append_500" { 500 } else { 400 };
          }
          if write == 2 {
            let decoded = base64::engine::general_purpose::STANDARD
              .decode(body["data_base64"].as_str().unwrap())
              .unwrap();
            assert_eq!(decoded, vec![42; 150_000]);
          }
        }
        let p = body["path"].as_str().unwrap().to_owned();
        assert!(p.starts_with("workspace/user/files/"));
        assert!(body["data_base64"].as_str().is_some_and(|s| !s.is_empty()));
        json!({"ok":true,"path":p})
      }
      "/api/session/list" if case.starts_with("del_") || case.starts_with("ipc_del_") => {
        assert!(body.is_null());
        let target_id = if case.starts_with("ipc_del_") { S } else { WEB };
        let mut sessions = vec![json!({"session_id":"untouched"})];
        if c.deletes.load(SeqCst) == 0 {
          sessions
            .push(json!({"session_id":target_id,"title":format!("LumaVision-0B-B-{MARKER}")}));
        } else if matches!(
          case,
          "del_marker" | "del_archive" | "ipc_del_marker" | "ipc_del_archive"
        ) {
          sessions.push(json!({"session_id":target_id,"archived":true,"deleted":matches!(case, "del_marker" | "ipc_del_marker")}));
        }
        json!({"sessions":sessions})
      }
      "/session/delete" if case.starts_with("del_") || case.starts_with("ipc_del_") => {
        let target_id = if case.starts_with("ipc_del_") { S } else { WEB };
        assert_eq!(
          body,
          json!({"method":"/api/session/delete","session_id":target_id})
        );
        assert_eq!(c.deletes.fetch_add(1, SeqCst), 0);
        json!({"ok":!matches!(case, "del_negative" | "ipc_del_negative"),"session_id":target_id,"deleted":true})
      }
      "/chat/history?limit=100&session_id=sess-a" if case.starts_with("ipc_del_") => {
        status = match case {
          "ipc_del_unauthorized" => 401,
          "ipc_del_forbidden" => 403,
          _ => 404,
        };
        json!({"ok":false,"error":{"code":"NOT_FOUND","message":if case=="ipc_del_ordinary_404"{"Not found"}else{"Session not found"}}})
      }
      "/chat/history?limit=100&session_id=00000000-0000-4000-8000-000000000001"
        if case.starts_with("del_") =>
      {
        if c.deletes.load(SeqCst) == 0 {
          json!({"chat_events":[
            {"event":"message.user","payload":{"session_id":WEB,"content":format!("LumaVision-0B-B-{MARKER}")}},
            {"event":"message.assistant","payload":{"session_id":WEB},"attachments":[{"type":"video","video_path":"workspace/out.mp4"}]}
          ]})
        } else {
          status = match case {
            "del_unauthorized" => 401,
            "del_forbidden" => 403,
            _ => 404,
          };
          json!({"ok":false,"error":{"code":"NOT_FOUND","message":if case=="del_ordinary_404"{"Not found"}else{"Session not found"}}})
        }
      }
      "/api/session/list" => {
        assert!(body.is_null());
        json!({"result":{"sessions":[{"session_id":WEB,"title":format!("LumaVision-0B-A-{MARKER}")},
          {"session_id":"existing","title":"private existing thread"}]}})
      }
      "/chat/history?limit=100&session_id=00000000-0000-4000-8000-000000000001" => {
        assert!(body.is_null());
        c.history.fetch_add(1, SeqCst);
        json!({"session_id": if case=="wrong_history" {S} else {WEB},"messages":[{"role":"user","text":format!("LumaVision-0B-A-{MARKER} private body")}]})
      }
      "/session/start" => {
        assert_eq!(body["params"]["origin"], "fresh");
        json!({"result":{"session_id":S}})
      }
      "/session/rename" => {
        if case == "rename_fail" {
          status = 500;
          json!({"ok":false})
        } else {
          assert_eq!(body, json!({"session_id":S,"title":"测试"}));
          json!({"ok":true})
        }
      }
      "/chat/subscribe" => {
        assert_eq!(body["session_id"], S);
        if case == "startup_sub" && c.wake.load(SeqCst) == 1 {
          peer.reply(id, Some(503), b"daemon starting", true).await;
          return;
        }
        if case.starts_with("activity_")
          || case.starts_with("startup_chat")
          || case.starts_with("early_")
        {
          subscription = id;
          peer
            .reply(
              id,
              Some(200),
              json!({"session_id":S}).to_string().as_bytes(),
              false,
            )
            .await;
          continue;
        }
        json!({"session_id":S})
      }
      "/chat/stream" => {
        assert_eq!(body["node_id"], N);
        assert_eq!(body["session_id"], S);
        if case == "upload" {
          let items = body["items"].as_array().unwrap();
          assert!(items.iter().any(|i| {
            i["type"] == "file_ref"
              && i["path"]
                .as_str()
                .is_some_and(|p| p.starts_with("workspace/user/files/"))
          }));
        }
        let attempt = c.submit.fetch_add(1, SeqCst);
        if case.starts_with("early_") {
          let msg = json!({"event":"delta.message_done","session_id":S,"request_node_id":N});
          peer
            .reply(subscription, None, format!("{msg}\n").as_bytes(), true)
            .await;
          if case == "early_conflict" {
            peer
              .reply(
                id,
                Some(502),
                br#"{"error":{"code":"startup_not_ready"}}"#,
                true,
              )
              .await;
            return;
          }
          peer.reply(id, Some(200), b"{}", true).await;
          continue;
        }
        if case == "review_event" {
          peer
            .reply(id, Some(200), b"{\"event\":\"review.requested\"}\n", true)
            .await;
          return;
        }
        if case == "video_message" {
          peer
            .reply(
              id,
              Some(200),
              b"{\"error\":{\"code\":\"video_weekly_budget_exhausted\"}}\n",
              true,
            )
            .await;
          return;
        }
        if case.starts_with("startup_chat") && (attempt == 0 || case == "startup_chat_exhausted") {
          let heartbeat = if case == "startup_chat_bad_heartbeat" {
            "data: {\"event\":\"heartbeat\",\"ts\":{\"accepted\":true}}\n"
          } else if case == "startup_chat_duplicate_event" {
            "data: {\"event\":\"chat.ack\",\"event\":\"heartbeat\"}\n"
          } else {
            "data: {\"event\":\"heartbeat\"}\n"
          };
          peer
            .reply(subscription, None, heartbeat.as_bytes(), false)
            .await;
          let refusal = match case {
            "startup_chat_ack" => {
              r#"{"code":"startup_not_ready","message":{"accepted":true,"message_id":"m1"}}"#
            }
            "startup_chat_nested" => {
              r#"{"error":{"code":"daemon_starting","message":[{"execution_id":"e1"}]}}"#
            }
            "startup_chat_duplicate" => r#"{"ok":true,"ok":false,"code":"startup_not_ready"}"#,
            "startup_chat_array" => r#"{"error":["startup_not_ready"]}"#,
            "startup_chat_text" => {
              r#"{"code":"daemon_starting","message":"request already accepted"}"#
            }
            "startup_chat_direct" => r#"{"code":"daemon_starting","message":"daemon starting"}"#,
            _ => r#"{"error":{"code":"startup_not_ready"},"ok":false}"#,
          };
          peer.reply(id, Some(502), refusal.as_bytes(), true).await;
          return;
        }
        if case == "accepted_502" {
          peer
            .reply(
              id,
              Some(502),
              br#"{"error":{"code":"startup_not_ready"},"accepted":true}"#,
              true,
            )
            .await;
          return;
        }
        if case == "generic_502" {
          peer
            .reply(id, Some(502), b"gateway not available", true)
            .await;
          return;
        }
        if case.starts_with("activity_") {
          peer.reply(id, Some(200), b"{}", true).await;
          let status = json!({"event":"agent.status","session_id":S,"request_node_id":N,"payload":{"activity_code":if case=="activity_tool" {"running_tool"} else {"generating"}}});
          let mut done = json!({"event":"delta.message_done","session_id":S,"request_node_id":N});
          if case == "activity_review" {
            done["stop_reason"] = "needs_review".into();
          }
          let idle = json!({"event":"agent.status","session_id":S,"request_node_id":N,"payload":{"activity_code":"idle"}});
          peer
            .reply(
              subscription,
              None,
              format!("{status}\n{done}\n{idle}\n").as_bytes(),
              true,
            )
            .await;
          continue;
        }
        if case == "busy_direct" {
          let status = json!({"event":"agent.status","payload":{"activity_code":"rendering"}});
          let done = json!({"event":"delta.message_done"});
          peer
            .reply(
              id,
              Some(200),
              format!("{status}\n{done}\n").as_bytes(),
              true,
            )
            .await;
          continue;
        }
        if case == "cut" {
          return;
        }
        if case == "401" {
          peer.reply(id, Some(401), &[], true).await;
          return;
        }
        if matches!(case, "long_sub" | "long_sub_incomplete") {
          let first = format!(
            "data: {}\ndata: {}\ndata: {}\ndata: {}\n",
            json!({"event":"heartbeat"}),
            json!({"event":"agent.status","session_id":S,"request_node_id":N,"payload":{"activity_code":"running_tool"}}),
            json!({"event":"delta.message_done","session_id":S,"request_node_id":N,"stop_reason":"tool_use"}),
            json!({"event":"subagent.progress","session_id":S,"request_node_id":N})
          );
          if !peer
            .reply(
              id,
              Some(200),
              first.as_bytes(),
              case == "long_sub_incomplete",
            )
            .await
          {
            return;
          }
          if case == "long_sub_incomplete" {
            continue;
          }
          let done = format!(
            "data: {}\ndata: {}\n",
            json!({"event":"delta.text_append","session_id":S,"request_node_id":N}),
            json!({"event":"delta.message_done","session_id":S,"request_node_id":N,"stop_reason":"end_turn"})
          );
          if !peer.reply(id, None, done.as_bytes(), true).await {
            return;
          }
          continue;
        }
        let data = format!(
          "data: {}\n",
          json!({"event":"delta.text_append","session_id":S,"request_node_id":N})
        );
        if !peer.reply(id, Some(200), data.as_bytes(), false).await {
          return;
        }
        if case == "waiting" {
          waiting = Some(id);
          continue;
        }
        if case == "after_ack" {
          return;
        }
        let mut msg = json!({"event":"delta.message_done","session_id":S,"request_node_id":N});
        if matches!(
          case,
          "auth_expired" | "cvm_required" | "waf_blocked" | "quota_exhausted"
        ) {
          msg["error"] = case.into()
        }
        if !peer
          .reply(id, None, format!("{msg}\n").as_bytes(), true)
          .await
        {
          return;
        }
        continue;
      }
      "/approvals" => {
        if case == "earlier_denial" && c.submit.load(SeqCst) == 0 {
          let mut past = approval_item();
          past["status"] = "denied".into();
          past["approval_id"] = "ap-old".into();
          peer
            .reply(
              id,
              Some(200),
              json!({"approvals":[past]}).to_string().as_bytes(),
              true,
            )
            .await;
          continue;
        }
        if c.submit.load(SeqCst) == 0 && case != "preexisting" {
          if !peer
            .reply(id, Some(200), br#"{"approvals":[]}"#, true)
            .await
          {
            return;
          }
          continue;
        }
        let n = c.queries.fetch_add(1, SeqCst);
        if case == "slow" {
          tokio::time::sleep(Duration::from_secs(3)).await
        }
        if case == "500" {
          status = 500
        }
        if case.starts_with("network_") {
          let trace = json!({"thread_id":S,"device_id":N});
          let dest = json!({"scheme":"https","host":"example.invalid","port":443,"method":"POST","path":"/api"});
          let mut raw = json!({"approval_id":"ap-a","message_revision":7,"tool_call_id":"call-a",
            "runtime_request_trace":trace,"status":"pending"});
          raw
            .as_object_mut()
            .unwrap()
            .extend(dest.as_object().unwrap().clone());
          let mut display = json!({"approval_id":"ap-a","status":"pending",
            "scope":{"thread_id":S,"tool_call_id":"call-a","runtime_request_trace":trace},
            "payload":{"type":"network","network_payload":dest}});
          if case.starts_with("network_manual") {
            for row in [&mut raw, &mut display] {
              row["is_exclusive"] = true.into();
              row["request_expires_at_ms"] = json!(4_000_000_000_000u64);
              row["requested_at_ms"] = json!(1_700_000_000_000u64);
            }
            raw["notification_targets"] = json!(["ui"]);
            raw["recipient_send_prepared"] = false.into();
            raw["waiting_count"] = 1.into();
            raw["message_id"] = "msg-a".into();
            display["scope"]["message_id"] = "msg-a".into();
            raw["decision_options"] = json!([
              "allow_once",
              "allow_session",
              "allow_today",
              "allow_always",
              "deny_always",
              "deny"
            ]);
            display["decision_options"] = json!([
              {"kind":"allow_once","label":{"kind":"allow_once"}},
              {"kind":"allow_always","label":{"kind":"allow_always_scoped","scope":"destination_domain"}},
              {"kind":"deny","label":{"kind":"deny_for_this_task"}}
            ]);
            match case {
              "network_manual_changed" if n > 0 => {
                raw["path"] = "/changed".into();
                display["payload"]["network_payload"]["path"] = "/changed".into();
              }
              "network_manual_many" => raw["waiting_count"] = 2.into(),
              "network_manual_expired" => {
                raw["request_expires_at_ms"] = 1.into();
                display["request_expires_at_ms"] = 1.into();
              }
              "network_manual_disabled" => display["decision_options"][0]["disabled"] = true.into(),
              "network_manual_bad_label" => {
                display["decision_options"][0]["label"]["scope"] = "domain".into()
              }
              "network_manual_ambiguous" => raw["decision_options"][1] = "allow_once".into(),
              _ => (),
            }
          }
          match case {
            "network_mismatch" => display["scope"]["tool_call_id"] = "call-b".into(),
            "network_revision" => display["message_revision"] = 8.into(),
            "network_dest" => {
              display["payload"]["network_payload"]["host"] = "other.invalid".into()
            }
            "network_other" => display["scope"]["thread_id"] = "foreign".into(),
            "network_status" => raw["status"] = "timed_out".into(),
            _ => (),
          }
          let mut result = json!({"schema_version":1,"pending":[raw],"pending_approvals":[display],"recent":[],"recent_approvals":[]});
          if case == "network_single" {
            result["pending"] = json!([]);
          }
          if case == "network_recent" {
            raw["status"] = "timed_out".into();
            display["status"] = "timed_out".into();
            result = json!({"pending":[],"pending_approvals":[],"recent":[raw],"recent_approvals":[display]});
          }
          json!({"ok":true,"result":result})
        } else if matches!(case, "denied_call" | "approved_call_recheck")
          && c.approve.load(SeqCst) == 0
        {
          let mut open = approval_item();
          open["status"] = "pending".into();
          let mut past = open.clone();
          past["approval_id"] = "ap-old".into();
          if case == "denied_call" {
            past["status"] = "denied".into();
            json!({"approvals":[past,open]})
          } else if n == 0 {
            json!({"approvals":[open]})
          } else {
            past["status"] = "approved".into();
            json!({"approvals":[open],"result":{"data":{"reviews":[past]}}})
          }
        } else if case == "approval_conflict" {
          json!({"approvals":[approval_item()],"reviews":[{"approval_id":"ap-a","status":"ignored"}]})
        } else if case == "review_more" {
          json!({"approvals":[],"result":{"data":{"reviews":[],"has_more":true}}})
        } else if case == "mixed_review" || case == "nested_review" {
          let review = json!({"pending_reviews":[approval_item()]});
          if case == "mixed_review" {
            json!({"approvals":[],"pending_reviews":[approval_item()]})
          } else {
            json!({"approvals":[],"result":{"items":[], "data":review}})
          }
        } else if case == "closed_review" {
          json!({"reviews":[{"approval_id":"past","status":"superseded"}]})
        } else if case == "malformed" {
          json!({"unrecognized":[]})
        } else if (matches!(
          case,
          "approval"
            | "safe"
            | "earlier_denial"
            | "mutation"
            | "conflict"
            | "old_node"
            | "no_node"
            | "waiting"
            | "preexisting"
            | "duplicate_call"
            | "too_many"
        ) && c.approve.load(SeqCst) == 0)
          || (case == "late_approval" && c.files.load(SeqCst) != 0)
        {
          let mut item = approval_item();
          if case == "old_node" {
            item["request_node_id"] = "older-node".into();
          }
          if case == "no_node" {
            item.as_object_mut().unwrap().remove("request_node_id");
          }
          if case == "mutation" && n != 0 {
            item["arguments"]["path"] = "other".into()
          }
          if case == "duplicate_call" {
            let mut dup = item.clone();
            dup["approval_id"] = "ap-b".into();
            json!({"approvals":[item,dup]})
          } else if case == "too_many" {
            json!({"approvals":vec![item;5]})
          } else {
            json!({"approvals":[item]})
          }
        } else {
          json!({"approvals":[]})
        }
      }
      "/approvals/ap-a/decide" => {
        c.approve.fetch_add(1, SeqCst);
        if let Some(chat_id) = waiting.take() {
          let msg = json!({"event":"delta.message_done","session_id":S,"request_node_id":N});
          if !peer
            .reply(chat_id, None, format!("{msg}\n").as_bytes(), true)
            .await
          {
            return;
          }
        }
        assert_eq!(body["expected_message_revision"], 7);
        assert_eq!(
          body["decision"],
          if matches!(case, "approval" | "network_manual_deny") {
            "deny"
          } else {
            "allow_once"
          }
        );
        if case == "conflict" {
          status = 409
        }
        json!({"ok":true})
      }
      "/chat/history?limit=100&session_id=sess-a" if case == "older_window" => {
        c.history.fetch_add(1, SeqCst);
        json!({"session_id":S,"has_more":true,"messages":[]})
      }
      "/chat/history?limit=100&session_id=sess-a" | "/chat/history?limit=200&session_id=sess-a" => {
        let mut data = history_data(case);
        let call_idx = c.history.fetch_add(1, SeqCst);
        if case == "upload" {
          // Echoed user uploaded reference path must be excluded from delivered media.
          data["messages"][1]["attachments"] = json!([
            {"type":"image","image_path":format!("workspace/user/files/{TURN}/0-ref.png")},
            {"type":"video","video_path":"workspace/out.mp4"}
          ]);
        }
        if matches!(case, "expired_file" | "batch_limit") {
          data["messages"][1]["attachments"] =
            json!([{"type":"video","video_path":"workspace/gone.mp4"}]);
          if case == "batch_limit" {
            data["messages"][1]["attachments"][0]["video_path"] = "workspace/out.mp4".into();
          }
          data["messages"].as_array_mut().unwrap().extend([
            json!({"role":"user","node_id":"second","execution_id":"b"}),
            json!({"role":"assistant","execution_id":"b","content":"第二轮完成"}),
          ]);
        }
        if case == "settle_then_ok" {
          if call_idx == 0 {
            data["active_execution"] = true.into();
          } else {
            data["messages"][1]["attachments"] =
              json!([{"type":"video","video_path":"workspace/out.mp4"}]);
          }
        }
        if case == "media_closing_text" {
          data["messages"][1]["content"] = "已为你生成图片，如需调整我可以帮你重新生成。".into();
          data["messages"][1]["attachments"] =
            json!([{"type":"video","video_path":"workspace/out.mp4"}]);
        }
        if case == "verify_append_then_stable" {
          data["messages"][1]["attachments"] =
            json!([{"type":"video","video_path":"workspace/out.mp4"}]);
          if call_idx >= 1 {
            data["messages"][1]["content"] = "已完成，已附上最终成品。".into();
          }
        }
        if case == "handoff_doc" {
          data["messages"][1]["attachments"] = json!([
            {"type":"file","file_path":"workspace/output/report.pdf","filename":"report.pdf","mime_type":"application/pdf"}
          ]);
        }
        if case == "audio_media" {
          data["messages"][1]["attachments"] = json!([
            {"type":"audio","audio_path":"workspace/output/clip.mp3","filename":"clip.mp3","mime_type":"audio/mpeg"}
          ]);
        }
        if case == "fallback_ok" || case == "fallback_missing" {
          let fb = if case == "fallback_ok" {
            "https://muse.ai/media/raw/video"
          } else {
            "https://muse.ai/media/raw/expired"
          };
          data["messages"][1]["resources"] = json!([{
            "kind": "video",
            "uri": "sandbox://workspace/gone.mp4",
            "mime_type": "video/mp4",
            "metadata": json!({
              "media": {
                "path": "workspace/gone.mp4",
                "kind": "video",
                "variants": { "original": fb }
              }
            }).to_string()
          }]);
        }
        if case == "legacy_fb" {
          data["messages"] = json!([
            {"role":"user","node_id":N,"execution_id":"a","content":"真实历史内容"},
            {"role":"assistant","execution_id":"a","content":"已完成"}
          ]);
        }
        if call_idx > 0 && case == "changed" {
          data["session_id"] = "sess-b".into()
        }
        data
      }
      "/fs/raw/workspace/output/clip.mp3" => {
        c.files.fetch_add(1, SeqCst);
        let mp3 = b"ID3\x03\x00\x00\x00\x00\x00\x00audio-bytes";
        if !peer.reply(id, Some(200), mp3, true).await {
          return;
        }
        continue;
      }
      "/fs/raw/workspace/gone.mp4" => {
        if !peer.reply(id, Some(404), b"expired", false).await
          || !peer.reply(id, None, b" ", true).await
        {
          return;
        }
        continue;
      }
      "/fs/raw/workspace/output/report.pdf" => {
        c.files.fetch_add(1, SeqCst);
        let pdf = b"%PDF-1.4\nhello protocol doc\n";
        if !peer.reply(id, Some(200), pdf, true).await {
          return;
        }
        continue;
      }
      "/fs/raw/workspace/out.mp4" | "/fs/raw/workspace/two.mp4" => {
        c.files.fetch_add(1, SeqCst);
        for i in 0..BLOCKS {
          if !peer
            .reply(id, (i == 0).then_some(200), &[42; SIZE], i == BLOCKS - 1)
            .await
          {
            return;
          }
          if case == "cancel" || case == "cut_file" {
            if case == "cancel" {
              tokio::time::sleep(Duration::from_secs(10)).await
            }
            return;
          }
        }
        continue;
      }
      _ => panic!("unexpected route {path}"),
    };
    if !peer
      .reply(id, Some(status), value.to_string().as_bytes(), true)
      .await
    {
      return;
    }
  }
}

async fn bind() -> (TcpListener, SocketAddrV4) {
  let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let addr = listener.local_addr().unwrap().to_string().parse().unwrap();
  (listener, addr)
}
struct Fixture {
  cfg: Config,
  root: tempfile::TempDir,
  client: reqwest::Client,
  url: String,
  calls: Arc<Calls>,
}
impl Fixture {
  async fn new(case: &'static str) -> Self {
    let root = tempfile::tempdir().unwrap();
    for name in ["input", "output"] {
      fs::create_dir_all(root.path().join(TURN).join(name)).unwrap()
    }
    let (listener, mock_noise) = bind().await;
    let calls = Arc::new(Calls::default());
    let c = calls.clone();
    tokio::spawn(async move {
      upstream(&listener, case, &c).await;
      if case.starts_with("startup_") {
        for _ in 0..5 {
          upstream(&listener, case, &c).await;
        }
      }
      if matches!(case, "batch_limit" | "safe" | "approval" | "mutation")
        || case.starts_with("network_manual")
      {
        upstream(&listener, case, &c).await;
      }
    });
    let (listener, mock_http) = bind().await;
    let auth_calls = calls.clone();
    let wake_calls = calls.clone();
    let notary_calls = calls.clone();
    let probe = case.starts_with("del_")
      || matches!(
        case,
        "probe"
          | "wrong_history"
          | "bad_quota"
          | "probe_cvm"
          | "probe_forbidden"
          | "probe_challenge"
          | "quota_conflict"
          | "wrong_vm"
          | "script_quota"
      );
    let app = Router::new()
      .route(
        "/probe-egress",
        axum::routing::get(|headers: HeaderMap| async move {
          assert!(!headers.contains_key("cookie"));
          Json(json!({"ip":"203.0.113.42"}))
        }),
      )
      .route(
        "/_next/static/chunks/test.js",
        axum::routing::get(|headers: HeaderMap| async move {
          assert!(!headers.contains_key("cookie"));
          r#"createServerReference)("00000000000000000000000000000000",x,null,null,"fetchSubscriptionAction")"#
        }),
      )
      .route(
        "/api/session",
        axum::routing::get(move |headers: HeaderMap| async move {
          assert_eq!(headers.get("cookie").unwrap(), "sid=old");
          if case == "keepalive_waf" {
            let mut resp = (
              StatusCode::FORBIDDEN,
              "<html>/cdn-cgi/challenge-platform/</html>",
            )
              .into_response();
            resp
              .headers_mut()
              .insert("cf-mitigated", "challenge".parse().unwrap());
            return resp;
          }
          let status = if matches!(case, "unassigned" | "keepalive_unassigned") {
            "pending"
          } else {
            "assigned"
          };
          let vm_state = if case == "keepalive_disabled" {
            "DISABLED"
          } else {
            "RUNNING"
          };
          (
            [("set-cookie", "sid=fresh; Path=/; Secure; HttpOnly")],
            Json(json!({"status":status,"vm_id":"vm1","vm_state":vm_state})),
          )
            .into_response()
        }),
      )
      .route(
        "/",
        axum::routing::get(|| async {
          r#"<html><script src="/_next/static/chunks/test.js"></script></html>"#
        })
        .post(move |headers: HeaderMap, body: String| async move {
          if probe {
            assert_eq!(headers.get("cookie").unwrap(), "sid=next");
          }
          assert_eq!(headers.get("accept").unwrap(), "text/x-component");
          assert!(headers.contains_key("next-action"));
          let action = headers["next-action"].to_str().unwrap_or("");
          if matches!(case, "bad_quota" | "script_quota") {
            assert_eq!(action, "00000000000000000000000000000000");
          }
          assert_eq!(body, r#"[{"includeAgreement":true}]"#);
          if case == "quota_waf" {
            let mut resp = (
              StatusCode::FORBIDDEN,
              "<html>/cdn-cgi/challenge-platform/</html>",
            )
              .into_response();
            resp.headers_mut().insert("cf-mitigated", "challenge".parse().unwrap());
            return resp;
          }
          if case == "quota_refresh" && action != "00000000000000000000000000000000" {
            return (
              StatusCode::CONFLICT,
              [("set-cookie", "quota=refresh1; Path=/; Secure")],
              "stale action",
            )
              .into_response();
          }
          let body = if case == "bad_quota" {
            "unexpected"
          } else if case == "quota_exhausted_sub" {
            r#"1:{"subscription":{"usage":{"state":"ACTIVE","quotaStatus":"DEPLETED","percentUsed":100}}}"#
          } else {
            r#"1:{"subscription":{"usage":{"state":"ACTIVE","percentUsed":35}}}"#
          };
          let status = if case == "quota_conflict" { StatusCode::CONFLICT } else { StatusCode::OK };
          (status, [("set-cookie", "quota=private; Path=/; Secure")], body).into_response()
        }),
      )
      .route(
        "/mock/subscription-script",
        post(|| async {
          r#"createServerReference)("00000000000000000000000000000000","fetchSubscriptionAction")"#
        }),
      )
      .route(
        "/mock/subscription",
        post(|| async { r#"1:{"subscription":{"usage":{"state":"ACTIVE","percentUsed":35}}}"# }),
      )
      .route(
        "/media/raw/video",
        axum::routing::get(|| async {
          let chunks =
            tokio_stream::iter((0..64).map(|_| Ok::<_, std::convert::Infallible>(vec![7u8; SIZE])));
          axum::body::Body::from_stream(chunks)
        }),
      )
      .route("/media/raw/expired", axum::routing::get(|| async { StatusCode::GONE }))
      .route(
        "/api/auth/check",
        post(move |headers: HeaderMap| {
          let reconnect =
            (matches!(case, "batch_limit" | "rename_fail") || case.starts_with("startup_")) && auth_calls.wake.load(SeqCst) > 0;
          async move {
          let expected = if probe { "sid=fresh" } else if reconnect { "sid=next" } else { "sid=old" };
          assert_eq!(headers.get("cookie").unwrap(), expected);
          assert_eq!(headers["origin"], "https://muse.ai");
          assert_eq!(headers["sec-fetch-site"], "same-origin");
          assert_eq!(headers["sec-fetch-mode"], "cors");
          assert_eq!(headers["sec-fetch-dest"], "empty");
          assert!(headers["user-agent"].to_str().unwrap().starts_with("LumaVision/"));
          if case == "http_429_rate_limit" {
            return (
              StatusCode::TOO_MANY_REQUESTS,
              [("set-cookie", "sid=next; Path=/; Secure; HttpOnly")],
              Json(json!({"error":"Too many requests"})),
            )
              .into_response();
          }
          if case == "http_429_quota" {
            return (
              StatusCode::TOO_MANY_REQUESTS,
              [("set-cookie", "sid=next; Path=/; Secure; HttpOnly")],
              Json(json!({"error":"quota_exhausted"})),
            )
              .into_response();
          }
          let code = if matches!(case, "before" | "probe_forbidden" | "probe_challenge") {
            StatusCode::FORBIDDEN
          } else {
            StatusCode::OK
          };
          let mut response = (
            code,
            [("set-cookie", "sid=next; Path=/; Secure; HttpOnly")],
            Json(json!({"ok":true})),
          )
            .into_response();
          if matches!(case, "before" | "probe_challenge") {
            response.headers_mut().insert("cf-mitigated", "challenge".parse().unwrap());
          }
          response
          }
        }),
      )
      .route(
        "/api/hatch/vm/wake",
        post(move |headers: HeaderMap, Json(body): Json<Value>| {
          let wake_number = wake_calls.wake.fetch_add(1, SeqCst);
          async move {
            if probe || case == "keepalive_wake" {
              assert_eq!(body["vm_id"], "vm1");
              let attempt = body["connect_attempt_id"].as_str().unwrap();
              assert_eq!(attempt.len(), 36);
              assert_eq!(&attempt[14..15], "4");
            }
            assert_eq!(body["retry_count"], 0);
            let expected = if probe {
              "sid=next; quota=private"
            } else if case == "keepalive_wake" {
              "sid=fresh"
            } else if (case == "batch_limit" || case.starts_with("startup_")) && wake_number > 0 {
              "sid=scoped; sid=next"
            } else {
              "sid=next"
            };
            assert_eq!(headers.get("cookie").unwrap(), expected);
            (
              [("set-cookie", "sid=scoped; Path=/api/hatch; Secure")],
              Json(json!({"ok":true})),
            )
          }
        }),
      )
      .route(
        "/api/hatch/lease-vm",
        post(move |headers: HeaderMap| async move {
          let expected = if probe { "sid=scoped; sid=next; quota=private" } else { "sid=scoped; sid=next" };
          assert_eq!(headers.get("cookie").unwrap(), expected);
          let id = if case == "wrong_vm" { "vm2" } else { "vm1" };
          Json(json!({"status":"assigned","vmName":"demo","vmId":id,"gatewayUrl":"https://hatch.metaaivm.com"}))
        }),
      )
      .route(
        "/api/hatch/token",
        post(move || async move {
          if case == "inline_notary" {
            Json(json!({"token":"fixture","notary_token":"inline-notary"}))
          } else {
            Json(json!({"token":"fixture"}))
          }
        }),
      )
      .route(
        "/api/hatch/noise-notary-token",
        post(move || {
          notary_calls.notary.fetch_add(1, SeqCst);
          async move {
            if case == "notary_empty" {
              Json(json!({"notaryToken":""}))
            } else {
              Json(json!({"notaryToken":"fixture"}))
            }
          }
        }),
      );
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let (listener, addr) = bind().await;
    let cfg = Config {
      root: root.path().into(),
      mock: Some((mock_http, mock_noise)),
      single: if matches!(case, "too_big" | "batch_limit") {
        50000
      } else {
        4 << 20
      },
      total: 5 << 20,
      timeout: Duration::from_secs(12),
      group_readable: false,
    };
    let app = crate::http_api::router(cfg.clone(), TOKEN, 1);
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    Self {
      cfg,
      root,
      client: reqwest::Client::builder()
        .no_proxy()
        .http1_only()
        .timeout(Duration::from_secs(14))
        .build()
        .unwrap(),
      url: format!("http://{addr}"),
      calls,
    }
  }
  fn path(&self, name: &str) -> std::path::PathBuf {
    self.root.path().join(TURN).join(name)
  }
  fn files(&self) -> usize {
    fs::read_dir(self.path("output")).unwrap().count()
  }
  fn post(&self, route: &str) -> reqwest::RequestBuilder {
    self
      .client
      .post(format!("{}/v1/{route}", self.url))
      .bearer_auth(TOKEN)
  }
  async fn call(&self, route: &str, body: Value) -> Value {
    let res = self.post(route).json(&body).send().await.unwrap();
    assert_eq!(res.status(), 200);
    if route == "turns/stream" {
      assert_eq!(res.headers()["content-type"], "application/x-ndjson")
    }
    let data = res.text().await.unwrap();
    serde_json::from_str(data.lines().last().unwrap()).unwrap()
  }
}
fn input() -> Value {
  json!({"turnId":TURN,"expectedCookieRev":12,"cookies":[{"name":"sid","value":"old","domain":"muse.ai","path":"/","hostOnly":true,"secure":true}],
 "sessionId":S,"requestNodeId":N,"text":"hello"})
}

#[cfg(feature = "phase0b")]
#[tokio::test]
async fn isolated_probe_reports_no_secrets_and_reads_only_marked_history() {
  for (case, wake, marker, expected, reads) in [
    ("probe", false, None, Ok(()), 0),
    ("probe", true, None, Ok(()), 0),
    ("probe", true, Some(MARKER), Ok(()), 1),
    (
      "probe",
      true,
      Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
      Err("test_thread_unverified"),
      0,
    ),
    (
      "wrong_history",
      true,
      Some(MARKER),
      Err("history_unverified"),
      1,
    ),
    ("bad_quota", true, None, Err("subscription_unrecognized"), 0),
    ("script_quota", false, None, Ok(()), 0),
    ("wrong_vm", true, None, Err("vm_identity_mismatch"), 0),
    (
      "quota_conflict",
      true,
      None,
      Err("subscription_conflict"),
      0,
    ),
    ("probe_cvm", true, None, Err("cvm_required"), 0),
    ("probe_forbidden", true, None, Err("forbidden"), 0),
    ("probe_challenge", true, None, Err("waf_blocked"), 0),
    ("unassigned", true, None, Err("session_unconfirmed"), 0),
  ] {
    let f = Fixture::new(case).await;
    let jar = Jar::new(
      serde_json::from_value(input()["cookies"].take()).unwrap(),
      tempfile::tempfile().unwrap(),
      0,
    )
    .unwrap();
    let (tx, _rx) = tokio::sync::mpsc::channel(8);
    let mut client = Client::new(&f.cfg, jar, &tx, None, f.cfg.timeout).unwrap();
    let thread = marker.map(|m| serde_json::from_value(json!({"id":WEB,"marker":m})).unwrap());
    let mut log = vec![];
    let script =
      matches!(case, "bad_quota" | "script_quota").then_some("/_next/static/chunks/test.js");
    let result = probe::inspect(
      &mut client,
      wake,
      thread.as_ref(),
      script,
      probe::Action::Inspect,
      |v| log.push(v),
    )
    .await;
    assert_eq!(result, expected, "{case}");
    assert_eq!(f.calls.history.load(SeqCst), reads);
    assert_eq!(f.calls.submit.load(SeqCst), 0);
    assert_eq!(f.calls.approve.load(SeqCst), 0);
    assert_eq!(
      f.calls.wake.load(SeqCst),
      usize::from(wake && !matches!(case, "probe_forbidden" | "probe_challenge" | "unassigned"))
    );
    let text = json!(log).to_string();
    for secret in ["private", WEB, MARKER, "sid=", "token="] {
      assert!(!text.contains(secret));
    }
    if result.is_ok() {
      let log = &log[usize::from(script.is_some())..];
      assert_eq!(log[1]["sessionCookieBatches"], 1);
      assert_eq!(log[2]["authCookieBatches"], 1);
      assert_eq!(log[3]["remainingPercent"], 65);
      assert_eq!(log[3]["setCookieCount"], 1);
      if wake {
        assert!(log.iter().any(|v| v["count"] == 2))
      }
    }
  }
}

#[tokio::test]
async fn auth_paths_create_and_wal() {
  let f = Fixture::new("create").await;
  assert_eq!(
    f.client
      .get(format!("{}/healthz", f.url))
      .send()
      .await
      .unwrap()
      .json::<Value>()
      .await
      .unwrap()["mode"],
    "mock"
  );
  for path in [
    "sessions/create",
    "turns/stream",
    "turns/sync",
    "sessions/delete",
    "accounts/test",
    "accounts/quota",
  ] {
    let v = f
      .client
      .post(format!("{}/v1/{path}", f.url))
      .json(&input())
      .send()
      .await
      .unwrap();
    assert_eq!(v.status(), 401);
  }
  let mut body = input();
  body["turnId"] = "../outside".into();
  assert_eq!(
    f.post("sessions/create")
      .json(&body)
      .send()
      .await
      .unwrap()
      .status(),
    400
  );
  let mut body = input();
  body
    .as_object_mut()
    .unwrap()
    .retain(|k, _| matches!(k.as_str(), "turnId" | "expectedCookieRev" | "cookies"));
  body["title"] = "测试".into();
  let reply = f.call("sessions/create", body.clone()).await;
  assert_eq!(reply["sessionId"], S);
  assert_eq!(reply["submissionState"], "not_submitted");
  assert_eq!(f.calls.submit.load(SeqCst), 0);
  let wal = f.path("cookies.ndjson");
  assert_eq!(
    fs::metadata(&wal).unwrap().permissions().mode() & 0o777,
    0o600
  );
  let records: Vec<Value> = fs::read_to_string(&wal)
    .unwrap()
    .lines()
    .map(|l| serde_json::from_str(l).unwrap())
    .collect();
  assert_eq!(records.len(), 2);
  assert_eq!(records[1]["seq"], 2);
  assert_eq!(records[1]["expectedCookieRev"], 12);
  assert_eq!(reply["setCookies"], json!(records));
  assert_eq!(
    f.post("sessions/create")
      .json(&body)
      .send()
      .await
      .unwrap()
      .status(),
    400
  );
}

#[tokio::test]
async fn rejects_symlinks() {
  for name in ["input", "output", "cookies.ndjson"] {
    let f = Fixture::new("unused").await;
    if name != "cookies.ndjson" {
      fs::remove_dir(f.path(name)).unwrap()
    }
    symlink(f.root.path(), f.path(name)).unwrap();
    assert_eq!(
      f.post("turns/stream")
        .json(&input())
        .send()
        .await
        .unwrap()
        .status(),
      400
    )
  }
}

#[tokio::test]
async fn review_lists_and_activity_do_not_bypass_completion_checks() {
  for (case, expected) in [
    ("mixed_review", "pending_review"),
    ("approval_conflict", "approval_unrecognized"),
    ("review_more", "approval_unrecognized"),
    ("video_message", "video_weekly_limit"),
    ("review_event", "pending_review"),
    ("nested_review", "pending_review"),
    ("closed_review", "complete"),
    ("activity_tool", "complete"),
    ("activity_generating", "complete"),
    ("activity_review", "pending_verification"),
    ("busy_direct", "pending_verification"),
  ] {
    let f = Fixture::new(case).await;
    let mut body = input();
    body["autoApproveSafeTools"] = true.into();
    let v = f.call("turns/stream", body).await;
    assert_eq!(
      v.get("error").unwrap_or(&v["type"]),
      expected,
      "{case}: {v}"
    );
    assert_eq!(f.calls.approve.load(SeqCst), 0);
    assert_eq!(v.get("text").is_some(), expected == "complete");
  }
}

#[tokio::test]
async fn conflicting_call_receipts_block_even_on_the_final_approval_read() {
  for case in ["denied_call", "approved_call_recheck", "earlier_denial"] {
    let f = Fixture::new(case).await;
    let mut body = input();
    body["autoApproveSafeTools"] = true.into();
    let v = f.call("turns/stream", body).await;
    assert_eq!(f.calls.approve.load(SeqCst), 0, "{case}");
    assert_eq!(v["error"], "approval_unrecognized", "{case}: {v}");
    assert!(v.get("text").is_none());
  }
}

#[tokio::test]
async fn ambiguous_startup_responses_never_replay_chat() {
  for case in [
    "startup_chat_ack",
    "startup_chat_nested",
    "startup_chat_duplicate",
    "startup_chat_text",
    "startup_chat_bad_heartbeat",
    "startup_chat_array",
    "startup_chat_duplicate_event",
  ] {
    let f = Fixture::new(case).await;
    let v = f.call("turns/stream", input()).await;
    assert_eq!(f.calls.submit.load(SeqCst), 1, "{case}");
    assert_eq!(v["submissionState"], "submission_unknown", "{case}: {v}");
    assert_eq!(v["type"], "error");
  }
}

#[tokio::test]
async fn startup_retries_only_explicit_rejections_and_never_commits_a_heartbeat() {
  for (case, sends, state) in [
    ("startup_sub", 1, "submitted"),
    ("startup_chat", 2, "submitted"),
    ("startup_chat_direct", 2, "submitted"),
    ("startup_chat_exhausted", 6, "not_submitted"),
    ("generic_502", 1, "submission_unknown"),
    ("accepted_502", 1, "submission_unknown"),
    ("early_conflict", 1, "submission_unknown"),
    ("early_complete", 1, "submitted"),
  ] {
    let f = Fixture::new(case).await;
    let mut body = input();
    fs::write(f.path("input").join("ref.png"), [42; 100]).unwrap();
    body["attachments"] = json!([{"file":"ref.png","name":"ref.png","mime":"image/png"}]);
    let raw = f
      .post("turns/stream")
      .json(&body)
      .send()
      .await
      .unwrap()
      .text()
      .await
      .unwrap();
    let events: Vec<Value> = raw
      .lines()
      .map(|l| serde_json::from_str(l).unwrap())
      .collect();
    let v = events.last().unwrap();
    assert_eq!(v["submissionState"], state, "{case}: {v}");
    assert_eq!(v["type"] == "complete", state == "submitted", "{case}: {v}");
    if state != "submitted" {
      assert!(events.iter().all(|ev| ev["submissionState"] != "submitted"));
    }
    assert_eq!(f.calls.submit.load(SeqCst), sends);
    assert_eq!(f.calls.uploads.load(SeqCst), 1);
  }
}

#[tokio::test]
async fn append_fallback_only_replaces_small_files_on_later_400() {
  for (case, size, writes) in [
    ("append_ok", 150_000, 3),
    ("append_first", 150_000, 1),
    ("append_rejected", 150_000, 3),
    ("append_500", 150_000, 2),
    ("append_large", 8 * 1024 * 1024 + 1, 2),
  ] {
    let f = Fixture::new(case).await;
    fs::write(f.path("input").join("ref.bin"), vec![42; size]).unwrap();
    let mut body = input();
    body["attachments"] =
      json!([{"file":"ref.bin","name":"ref.bin","mime":"application/octet-stream"}]);
    let v = f.call("turns/stream", body).await;
    assert_eq!(f.calls.uploads.load(SeqCst), writes, "{case} {v}");
    assert_eq!(
      f.calls.submit.load(SeqCst),
      usize::from(case == "append_ok")
    );
    assert_eq!(
      v["submissionState"],
      if case == "append_ok" {
        "submitted"
      } else {
        "not_submitted"
      }
    );
    assert_eq!(v["type"] == "complete", case == "append_ok");
  }
}

#[tokio::test]
async fn submission_boundary_survives_errors() {
  for (case, state, error, sends) in [
    ("before", "not_submitted", "waf_blocked", 0),
    ("http_429_rate_limit", "not_submitted", "rate_limited", 0),
    ("http_429_quota", "not_submitted", "quota_exhausted", 0),
    ("cvm", "not_submitted", "cvm_required", 0),
    ("401", "submission_unknown", "auth_expired", 1),
    ("cut", "submission_unknown", GATEWAY, 1),
    ("after_ack", "submitted", GATEWAY, 1),
    ("cvm_required", "submitted", "cvm_required", 1),
    ("waf_blocked", "submitted", "waf_blocked", 1),
    ("auth_expired", "submitted", "auth_expired", 1),
    ("quota_exhausted", "submitted", "quota_exhausted", 1),
  ] {
    let f = Fixture::new(case).await;
    let v = f.call("turns/stream", input()).await;
    assert_eq!(v["submissionState"], state, "{case}: {v}");
    assert_eq!(v["error"], error, "{case}");
    assert_eq!(f.calls.submit.load(SeqCst), sends);
    assert!(f.path("cookies.ndjson").exists());
  }
}
#[tokio::test]
async fn encrypted_chat_and_sync_must_match() {
  let f = Fixture::new("text").await;
  let mut body = input();
  body["text"] = "a".repeat(70000).into();
  let v = f.call("turns/stream", body).await;
  assert_eq!(v["text"], "已完成", "{v}");
  assert_eq!(v["submissionState"], "submitted");
  assert_eq!(f.calls.submit.load(SeqCst), 1);
  for node in [N, "missing"] {
    let f = Fixture::new("sync").await;
    let mut body = input();
    body["pendingRequests"] = json!([{"sessionId":S,"requestNodeId":node}]);
    let v = f.call("turns/sync", body).await;
    if node == N {
      assert_eq!(v["replies"][0]["text"], "已完成")
    } else {
      assert_eq!(v["error"], "unmatched");
      assert_eq!(v["pendingVerification"], true)
    }
    assert_eq!(f.calls.submit.load(SeqCst), 0);
  }
}

#[tokio::test]
async fn account_and_quota_probes_never_send_chat() {
  for route in ["accounts/test", "accounts/quota"] {
    let f = Fixture::new("account").await;
    let response = f.call(route, input()).await;
    assert_eq!(response["type"], "complete", "{response}");
    if route == "accounts/quota" {
      assert_eq!(response["remaining"], 65)
    }
    assert_eq!(f.calls.submit.load(SeqCst), 0);
  }
}

#[tokio::test]
async fn http_chunks_and_origin_boundary() {
  let f = Fixture::new("http").await;
  let (mut out, wal) = Output::start(&f.cfg, TURN).unwrap();
  let jar = Jar::new(vec![], wal, 1).unwrap();
  let (tx, _rx) = tokio::sync::mpsc::channel(4);
  let mut client = Client::new(&f.cfg, jar, &tx, None, f.cfg.timeout).unwrap();
  let mut file = out.file().unwrap();
  for url in [
    "https://muse.ai.other/media/raw/video",
    "http://muse.ai/media/raw/video",
    "https://muse.ai/api/auth/check",
  ] {
    assert_eq!(client.download(url, &mut file).await, Err("unsafe_url"));
  }
  assert_eq!(
    client
      .download("https://muse.ai/media/raw/expired", &mut file)
      .await
      .unwrap_err(),
    "missing_media"
  );
  client
    .download("https://muse.ai/media/raw/video", &mut file)
    .await
    .unwrap();
  let v = file.finish("video").unwrap();
  assert_eq!(v["bytes"], SIZE * 64);
  assert_eq!(
    v["sha256"],
    format!("{:x}", Sha256::digest(vec![7u8; SIZE * 64]))
  );
}

#[tokio::test]
async fn invalid_turn_cannot_send() {
  for field in ["sessionId", "requestNodeId"] {
    let mut data = input();
    data[field] = "".into();
    let f = Fixture::new("invalid").await;
    let response = f.call("turns/stream", data).await;
    assert_eq!(response["submissionState"], "not_submitted");
    assert_eq!(response["error"], "invalid_request");
    assert_eq!(f.calls.submit.load(SeqCst), 0);
  }
}

#[test]
fn ambiguous_or_foreign_attachments_are_never_claimed() {
  let mut hist = json!({"messages":[
    {"role":"user","node_id":"a","execution_id":"one"},
    {"role":"user","node_id":"b","message_id":"a"},
    {"role":"assistant","content":"late","origin":"background-job","execution_id":"one","video_path":"workspace/late.mp4"}
  ]});
  assert_eq!(history(&hist, "a").unwrap().1.len(), 1);
  assert!(history(&hist, "b").unwrap().1.is_empty());
  hist["messages"][1]["execution_id"] = "one".into();
  assert_eq!(history(&hist, "a").unwrap_err(), "unmatched");
  hist["messages"][0]["seq"] = 42.into();
  assert_eq!(history(&hist, "b").unwrap_err(), "unmatched");
}

#[tokio::test]
async fn approval_queries_fail_closed_and_revision_never_downgrades() {
  for case in [
    "safe",
    "approval",
    "500",
    "slow",
    "malformed",
    "mutation",
    "conflict",
    "old_node",
    "no_node",
    "duplicate_call",
    "too_many",
    "preexisting",
  ] {
    let f = Fixture::new(case).await;
    let mut body = input();
    body["autoApproveSafeTools"] = (case != "approval").into();
    let v = f.call("turns/stream", body).await;
    if case == "preexisting" {
      assert_eq!(f.calls.submit.load(SeqCst), 0);
      assert_eq!(v["submissionState"], "not_submitted");
    }
    if case == "safe" {
      assert_eq!(v["type"], "complete", "{v}")
    } else {
      let expected = match case {
        "500" | "slow" => "approval_query_failed",
        "approval" | "preexisting" => "pending_approval",
        "conflict" => "approval_uncertain",
        _ => "approval_unrecognized",
      };
      assert_eq!(v["error"], expected, "{case}: {v}");
      assert!(v.get("text").is_none())
    }
    assert_eq!(
      f.calls.approve.load(SeqCst),
      usize::from(matches!(case, "safe" | "conflict"))
    );
  }
}

#[test]
fn strict_options_session_and_danger() {
  let base = approval_item();
  assert_eq!(approval::classify(&base, S, &[]), Ok("allow_once"));
  for change in [
    json!({"decision_options":null}),
    json!({"decision_options":["allow_once","approve_once"]}),
    json!({"decision_options":["allow"]}),
    json!({"decision_options":[{"kind":"allow_once","disabled":true}]}),
    json!({"decision_options":["allow_once","allow_always"]}),
    json!({"session_id":"other"}),
    json!({"conversation_id":"other"}),
    json!({"message_revision":null}),
    json!({"arguments":{"url":"https://example.com/delete"}}),
    json!({"tool_name":"read_file shell"}),
    json!({"title":"search_web"}),
  ] {
    let mut item = base.clone();
    item
      .as_object_mut()
      .unwrap()
      .extend(change.as_object().unwrap().clone());
    assert!(approval::classify(&item, S, &[]).is_err(), "{change}");
  }
  assert!(approval::classify(&base, S, &["image.png".into()]).is_err());
}

#[tokio::test]
async fn streamed_file_hash_and_post_download_checks() {
  for case in [
    "media",
    "too_big",
    "total",
    "changed",
    "late_approval",
    "cut_file",
    "transition",
    "working",
  ] {
    let f = Fixture::new(case).await;
    let v = f.call("turns/stream", input()).await;
    if case == "media" {
      assert_eq!(f.files(), 1, "{v}");
      let data = fs::read(
        f.path("output")
          .join(v["media"][0]["file"].as_str().unwrap()),
      )
      .unwrap();
      assert_eq!(data.len(), SIZE * BLOCKS);
      assert!(data.iter().all(|b| *b == 42));
      assert_eq!(
        v["media"][0]["sha256"],
        format!("{:x}", Sha256::digest(&data))
      );
      assert_eq!(f.calls.history.load(SeqCst), 2);
      assert_eq!(f.calls.queries.load(SeqCst), 2);
    } else {
      let code = match case {
        "changed" => "unmatched",
        "too_big" | "total" => "media_limit",
        "late_approval" => "pending_approval",
        "cut_file" => GATEWAY,
        _ => "pending_verification",
      };
      assert_eq!(v["error"], code, "{case}: {v}");
      assert_eq!(f.files(), 0);
      assert!(v.get("media").is_none());
    }
  }
}

#[tokio::test]
async fn disconnect_removes_partial_output_and_retains_flushed_wal() {
  let f = Fixture::new("cancel").await;
  let mut res = f.post("turns/stream").json(&input()).send().await.unwrap();
  let first = res.chunk().await.unwrap().unwrap();
  assert!(std::str::from_utf8(&first).unwrap().contains("cookies"));
  assert!(
    fs::read_to_string(f.path("cookies.ndjson"))
      .unwrap()
      .ends_with('\n')
  );
  for _ in 0..200 {
    if f.files() > 0 {
      break;
    }
    tokio::time::sleep(Duration::from_millis(10)).await;
  }
  assert_eq!(f.files(), 1);
  drop(res);
  for _ in 0..200 {
    if f.files() == 0 {
      break;
    }
    tokio::time::sleep(Duration::from_millis(10)).await;
  }
  assert_eq!(f.files(), 0);
  assert_eq!(
    fs::read_to_string(f.path("cookies.ndjson"))
      .unwrap()
      .lines()
      .count(),
    2
  );
}

#[test]
fn late_attachments_follow_their_original_execution() {
  let hist = json!({"messages":[
  {"role":"user","node_id":"a","execution_id":"exec-a"},
  {"role":"assistant","content":"A","execution_id":"exec-a"},
  {"role":"user","node_id":"b","execution_id":"exec-b"},
  {"role":"assistant","content":"B","execution_id":"exec-b"},
  {"role":"assistant","execution_id":"exec-a","video_path":"workspace/late.mp4","content":"late"}
  ]});
  let (a, files) = history(&hist, "a").unwrap();
  assert_eq!(a, "A\n\nlate");
  assert_eq!(files.len(), 1);
  let (b, files) = history(&hist, "b").unwrap();
  assert_eq!(b, "B");
  assert!(files.is_empty());
}

#[cfg(feature = "phase0b")]
#[tokio::test]
async fn delete_b_requires_receipt_positive_response_and_independent_state() {
  for (case, expected, posts) in [
    ("del_ok", Ok(()), 1),
    ("del_marker", Ok(()), 1),
    ("del_unauthorized", Err("auth_expired"), 1),
    ("del_forbidden", Err("delete_not_verified"), 1),
    ("del_archive", Err("delete_not_verified"), 1),
    ("del_ordinary_404", Err("delete_not_verified"), 1),
    ("del_negative", Err("delete_not_verified"), 1),
    ("del_wrong_receipt", Err("invalid_probe_input"), 0),
    ("del_repeat", Err("deletion_already_attempted"), 0),
  ] {
    let f = Fixture::new(case).await;
    let jar = Jar::new(
      serde_json::from_value(input()["cookies"].take()).unwrap(),
      tempfile::tempfile().unwrap(),
      0,
    )
    .unwrap();
    let (tx, _rx) = tokio::sync::mpsc::channel(8);
    let mut client = Client::new(&f.cfg, jar, &tx, None, f.cfg.timeout).unwrap();
    let mut receipt = json!({"id":WEB,"marker":MARKER,"video":true});
    let thread = serde_json::from_value(receipt.clone()).unwrap();
    if case == "del_wrong_receipt" {
      receipt["marker"] = json!("a".repeat(32));
    }
    let dir = f.root.path();
    fs::write(dir.join("B"), receipt.to_string()).unwrap();
    if case == "del_repeat" {
      fs::write(dir.join("delete-b.started"), []).unwrap();
    }
    let mut log = Vec::new();
    let result = probe::inspect(
      &mut client,
      true,
      Some(&thread),
      None,
      probe::Action::DeleteB(dir),
      |v| log.push(v),
    )
    .await;
    assert_eq!(result, expected, "{case}");
    assert_eq!(f.calls.deletes.load(SeqCst), posts);
    assert_eq!(f.calls.submit.load(SeqCst), 0);
    assert_eq!(
      log.iter().any(|v| v["step"] == "delete_verified"),
      result.is_ok()
    );
    let text = json!(log).to_string();
    assert!(!text.contains(WEB) && !text.contains(MARKER));
  }
}

#[tokio::test]
async fn upload_reference_excludes_echo_and_blocks_unsafe_input() {
  let f = Fixture::new("upload").await;
  let png = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4];
  fs::write(f.path("input").join("ref.png"), png).unwrap();
  let mut body = input();
  body["text"] = "".into();
  body["attachments"] = json!([{"file":"ref.png","name":"ref.png","mime":"image/png"}]);
  let raw = f
    .post("turns/stream")
    .json(&body)
    .send()
    .await
    .unwrap()
    .text()
    .await
    .unwrap();
  let events: Vec<Value> = raw
    .lines()
    .filter(|l| !l.trim().is_empty())
    .map(|l| serde_json::from_str(l).unwrap())
    .collect();
  assert!(
    events
      .iter()
      .any(|e| e["type"] == "progress" && e["stage"] == "uploading"),
    "expected uploading progress event: {events:?}"
  );
  let v = events.last().unwrap().clone();
  assert_eq!(v["type"], "complete", "{v}");
  assert_eq!(v["submissionState"], "submitted");
  assert_eq!(f.calls.uploads.load(SeqCst), 1);
  assert_eq!(f.calls.submit.load(SeqCst), 1);
  // Echoed workspace/user/files reference must be filtered out; only workspace/out.mp4 delivered.
  assert_eq!(v["media"].as_array().unwrap().len(), 1);
  assert_eq!(v["media"][0]["kind"], "video");

  for bad in ["../outside.png", "sub/ref.png", "missing.png"] {
    let f = Fixture::new("upload").await;
    let mut body = input();
    body["attachments"] = json!([{"file":bad,"name":"ref.png"}]);
    let v = f.call("turns/stream", body).await;
    assert_eq!(v["type"], "error", "{bad}: {v}");
    assert_eq!(v["submissionState"], "not_submitted");
    assert_eq!(f.calls.submit.load(SeqCst), 0);
  }

  let f = Fixture::new("upload").await;
  let outside = f.root.path().join("outside.bin");
  fs::write(&outside, png).unwrap();
  symlink(&outside, f.path("input").join("link.png")).unwrap();
  let mut body = input();
  body["attachments"] = json!([{"file":"link.png","name":"link.png"}]);
  let v = f.call("turns/stream", body).await;
  assert_eq!(v["error"], "unsafe_path");
  assert_eq!(v["submissionState"], "not_submitted");
  assert_eq!(f.calls.submit.load(SeqCst), 0);
}

#[tokio::test]
async fn long_subscription_handles_tool_work_and_incomplete_cutoff() {
  let f = Fixture::new("long_sub").await;
  let res = f.post("turns/stream").json(&input()).send().await.unwrap();
  let raw = res.text().await.unwrap();
  let events: Vec<Value> = raw
    .lines()
    .map(|l| serde_json::from_str(l).unwrap())
    .collect();
  assert!(
    events
      .iter()
      .any(|e| e["type"] == "progress" && e["stage"] == "working")
  );
  assert!(
    events
      .iter()
      .any(|e| e["type"] == "progress" && e["stage"] == "streaming")
  );
  let last = events.last().unwrap();
  assert_eq!(last["type"], "complete", "{last}");
  assert_eq!(last["submissionState"], "submitted");
  assert_eq!(f.calls.submit.load(SeqCst), 1);

  let f = Fixture::new("long_sub_incomplete").await;
  let v = f.call("turns/stream", input()).await;
  assert_eq!(v["error"], "pending_verification");
  assert_eq!(v["pendingVerification"], true);
  assert_eq!(v["submissionState"], "submitted");
  assert_eq!(f.calls.submit.load(SeqCst), 1);

  for case in [
    "settle_then_ok",
    "media_closing_text",
    "verify_append_then_stable",
  ] {
    let f = Fixture::new(case).await;
    let v = f.call("turns/stream", input()).await;
    assert_eq!(v["type"], "complete", "{case}: {v}");
    assert_eq!(v["submissionState"], "submitted", "{case}");
    assert_eq!(
      f.files(),
      1,
      "{case}: downloaded media should be reused without duplicates"
    );
    assert_eq!(v["media"].as_array().map(Vec::len), Some(1), "{case}");
  }
}

#[tokio::test]
async fn separate_and_inline_notary_tokens() {
  let f = Fixture::new("inline_notary").await;
  let v = f.call("accounts/test", input()).await;
  assert_eq!(v["type"], "complete");
  assert_eq!(f.calls.notary.load(SeqCst), 0);

  let f = Fixture::new("separate_notary").await;
  let v = f.call("accounts/test", input()).await;
  assert_eq!(v["type"], "complete");
  assert_eq!(f.calls.notary.load(SeqCst), 1);

  let f = Fixture::new("notary_empty").await;
  let v = f.call("turns/stream", input()).await;
  assert_eq!(v["error"], GATEWAY);
  assert_eq!(v["submissionState"], "not_submitted");
  assert_eq!(f.calls.submit.load(SeqCst), 0);
}

#[tokio::test]
async fn subscription_refresh_rotation_exhausted_and_waf() {
  let f = Fixture::new("quota_refresh").await;
  let v = f.call("accounts/quota", input()).await;
  assert_eq!(v["type"], "complete", "{v}");
  assert_eq!(v["remaining"], 65);
  assert_eq!(v["actionId"], "00000000000000000000000000000000");
  assert_eq!(v["setCookies"].as_array().unwrap().len(), 2);
  let wal = fs::read_to_string(f.path("cookies.ndjson")).unwrap();
  assert_eq!(wal.lines().count(), 2);

  let f = Fixture::new("quota_exhausted_sub").await;
  let v = f.call("accounts/quota", input()).await;
  assert_eq!(v["type"], "complete", "{v}");
  assert_eq!(v["remaining"], 0);
  assert_eq!(v["quota"]["planUsedPercent"], 100);

  let f = Fixture::new("quota_waf").await;
  let v = f.call("accounts/quota", input()).await;
  assert_eq!(v["error"], "waf_blocked");
  assert_eq!(v["submissionState"], "not_submitted");
}

#[tokio::test]
async fn ipc_session_delete_verification_matrix() {
  for (case, expected_ok, expected_err) in [
    ("ipc_del_ok", true, ""),
    ("ipc_del_marker", true, ""),
    ("ipc_del_unauthorized", false, "auth_expired"),
    ("ipc_del_forbidden", false, "delete_not_verified"),
    ("ipc_del_archive", false, "delete_not_verified"),
    ("ipc_del_ordinary_404", false, "delete_not_verified"),
    ("ipc_del_negative", false, "delete_not_verified"),
  ] {
    let f = Fixture::new(case).await;
    let v = f.call("sessions/delete", input()).await;
    if expected_ok {
      assert_eq!(v["type"], "complete", "{case}: {v}");
      assert_eq!(v["deleted"], true);
      assert_eq!(v["verified"], true);
    } else {
      assert_eq!(v["type"], "error", "{case}: {v}");
      assert_eq!(v["error"], expected_err, "{case}: {v}");
    }
    assert_eq!(f.calls.deletes.load(SeqCst), 1, "{case}");
    assert_eq!(f.calls.submit.load(SeqCst), 0);
  }
}

#[tokio::test]
async fn egress_probe_works_and_enforces_url_guard() {
  let f = Fixture::new("egress").await;
  let v = f
    .call(
      "egress/probe",
      json!({"probeUrl":"https://probe.example/probe-egress"}),
    )
    .await;
  assert_eq!(v["type"], "complete", "{v}");
  assert_eq!(v["status"], 200);
  assert!(v["body"].as_str().unwrap().contains("203.0.113.42"));

  for bad in [
    "http://probe.example/probe-egress",
    "https://127.0.0.1/probe-egress",
    "https://localhost/probe-egress",
  ] {
    let v = f.call("egress/probe", json!({"probeUrl":bad})).await;
    assert_eq!(v["error"], "unsafe_url", "{bad}: {v}");
  }
}

#[tokio::test]
async fn sessions_create_hands_off_noise_socket_and_delivers_document() {
  let f = Fixture::new("handoff_doc").await;
  let create_body = input();
  let created = f.call("sessions/create", create_body).await;
  assert_eq!(created["type"], "complete", "{created}");
  assert_eq!(created["sessionId"], S);
  assert_eq!(f.calls.wake.load(SeqCst), 1);

  // Follow-up turns/stream with rotated cookie reuses parked Noise socket (no second wake/connect!)
  // and delivers non-image document attachment cleanly with downloading progress.
  let mut stream_body = input();
  stream_body["turnId"] = "mturn-22222222-2222-4222-8222-222222222222".into();
  stream_body["cookies"][0]["value"] = "next".into();
  fs::create_dir_all(
    f.root
      .path()
      .join("mturn-22222222-2222-4222-8222-222222222222")
      .join("input"),
  )
  .unwrap();
  fs::create_dir_all(
    f.root
      .path()
      .join("mturn-22222222-2222-4222-8222-222222222222")
      .join("output"),
  )
  .unwrap();

  let raw = f
    .post("turns/stream")
    .json(&stream_body)
    .send()
    .await
    .unwrap()
    .text()
    .await
    .unwrap();
  let events: Vec<Value> = raw
    .lines()
    .filter(|l| !l.trim().is_empty())
    .map(|l| serde_json::from_str(l).unwrap())
    .collect();
  assert!(
    events
      .iter()
      .any(|e| e["type"] == "progress" && e["stage"] == "downloading"),
    "expected downloading progress event: {events:?}"
  );
  let last = events.last().unwrap();
  assert_eq!(last["type"], "complete", "{last}");
  assert_eq!(
    f.calls.wake.load(SeqCst),
    1,
    "turns/stream must reuse parked Noise socket from sessions/create"
  );
  assert_eq!(last["media"][0]["kind"], "document");
  assert_eq!(last["media"][0]["name"], "report.pdf");
}

#[tokio::test]
async fn pending_approval_can_resume_open_stream() {
  let f = Fixture::new("waiting").await;
  let mut body = input();
  body["autoApproveSafeTools"] = true.into();
  let v = f.call("turns/stream", body).await;
  assert_eq!(v["type"], "complete", "{v}");
  assert_eq!(f.calls.approve.load(SeqCst), 1);
}

#[tokio::test]
async fn isolated_sync_preserves_valid_nodes_and_ack() {
  let f = Fixture::new("sync").await;
  let mut body = input();
  body["pendingRequests"] = json!([{"sessionId":S,"requestNodeId":"original","ackMessageId":N},{"sessionId":S,"requestNodeId":"missing"}]);
  let v = f.call("turns/sync", body).await;
  assert_eq!(v["replies"][0]["text"], "已完成", "{v}");
  assert_eq!(v["replies"][0]["requestNodeId"], "original");
  assert_eq!(v["replies"][1]["error"], "unmatched");
}

#[tokio::test]
async fn sync_finds_turn_before_initial_history_window() {
  let f = Fixture::new("older_window").await;
  let mut body = input();
  body["pendingRequests"] = json!([{"sessionId":S,"requestNodeId":N}]);
  let v = f.call("turns/sync", body).await;
  assert_eq!(v["replies"][0]["text"], "已完成", "{v}");
  assert!(f.calls.history.load(SeqCst) >= 3);
}

#[tokio::test]
async fn verify_only_never_repeats_a_delete() {
  let f = Fixture::new("ipc_del_ok").await;
  let v = f.call("sessions/verify-delete", input()).await;
  assert_eq!(v["error"], "delete_not_verified", "{v}");
  assert_eq!(f.calls.deletes.load(SeqCst), 0);
  // Simulate a restart after a delete whose response was lost.
  let f = Fixture::new("ipc_del_ok").await;
  f.calls.deletes.store(1, SeqCst);
  let v = f.call("sessions/verify-delete", input()).await;
  assert_eq!(v["verified"], true, "{v}");
  assert_eq!(f.calls.deletes.load(SeqCst), 1);
}

#[tokio::test]
async fn automatic_sync_skips_only_unchanged_media() {
  let f = Fixture::new("media").await;
  let mut body = input();
  body["pendingRequests"] = json!([{"sessionId":S,"requestNodeId":N}]);
  let v = f.call("turns/sync", body.clone()).await;
  let key = v["replies"][0]["mediaKey"].as_str().unwrap();
  assert_eq!(f.calls.files.load(SeqCst), 1);
  let f = Fixture::new("media").await;
  body["pendingRequests"][0]["knownMedia"] = key.into();
  let repeat = f.call("turns/sync", body.clone()).await;
  assert_eq!(repeat["replies"][0]["media"], json!([]), "{repeat}");
  assert_eq!(f.calls.files.load(SeqCst), 0);
  let f = Fixture::new("media").await;
  body["pendingRequests"][0]["knownMedia"] = "0".repeat(64).into();
  let changed = f.call("turns/sync", body).await;
  assert_eq!(changed["replies"][0]["media"].as_array().unwrap().len(), 1);
  assert_eq!(f.calls.files.load(SeqCst), 1);
}

#[tokio::test]
async fn expired_media_keeps_verified_text_and_other_turns() {
  let f = Fixture::new("expired_file").await;
  let mut body = input();
  body["pendingRequests"] =
    json!([{"sessionId":S,"requestNodeId":N},{"sessionId":S,"requestNodeId":"second"}]);
  let v = f.call("turns/sync", body).await;
  assert_eq!(v["replies"][0]["text"], "已完成", "{v}");
  assert_eq!(v["replies"][0]["missingVideo"], 1);
  assert_eq!(v["replies"][0]["media"], json!([]));
  assert_eq!(v["replies"][1]["text"], "第二轮完成");
  assert_eq!(f.files(), 0);
}

#[tokio::test]
async fn oversized_transfer_does_not_pollute_next_turn() {
  let f = Fixture::new("batch_limit").await;
  let mut body = input();
  body["pendingRequests"] =
    json!([{"sessionId":S,"requestNodeId":N},{"sessionId":S,"requestNodeId":"second"}]);
  let v = f.call("turns/sync", body).await;
  assert_eq!(v["replies"][0]["error"], "media_limit", "{v}");
  assert_eq!(v["replies"][1]["text"], "第二轮完成");
  assert_eq!(f.files(), 0);
  assert_eq!(f.calls.wake.load(SeqCst), 2);
}

#[tokio::test]
async fn keepalive_endpoint_handles_assigned_unassigned_wake_disabled_and_waf() {
  let f = Fixture::new("keepalive_ok").await;
  let v = f.call("accounts/keepalive", input()).await;
  assert_eq!(v["type"], "complete", "{v}");
  assert_eq!(v["ok"], true);
  assert_eq!(v["assigned"], true);
  assert_eq!(v["vmState"], "RUNNING");
  assert_eq!(v["submissionState"], "not_submitted");
  assert_eq!(v["setCookies"].as_array().unwrap().len(), 1);
  assert_eq!(f.calls.wake.load(SeqCst), 0);

  let f = Fixture::new("keepalive_wake").await;
  let mut body = input();
  body["wakeVm"] = true.into();
  let v = f.call("accounts/keepalive", body).await;
  assert_eq!(v["type"], "complete", "{v}");
  assert_eq!(v["ok"], true);
  assert_eq!(v["assigned"], true);
  assert_eq!(v["wakeOk"], true);
  assert_eq!(f.calls.wake.load(SeqCst), 1);

  let f = Fixture::new("keepalive_unassigned").await;
  let v = f.call("accounts/keepalive", input()).await;
  assert_eq!(v["type"], "complete", "{v}");
  assert_eq!(v["ok"], false);
  assert_eq!(v["assigned"], false);
  assert_eq!(v["submissionState"], "not_submitted");
  assert_eq!(f.calls.wake.load(SeqCst), 0);

  let f = Fixture::new("keepalive_disabled").await;
  let v = f.call("accounts/keepalive", input()).await;
  assert_eq!(v["type"], "error", "{v}");
  assert_eq!(v["error"], "vm_disabled");
  assert_eq!(v["submissionState"], "not_submitted");

  let f = Fixture::new("keepalive_waf").await;
  let v = f.call("accounts/keepalive", input()).await;
  assert_eq!(v["type"], "error", "{v}");
  assert_eq!(v["error"], "waf_blocked");
  assert_eq!(v["submissionState"], "not_submitted");
}

#[tokio::test]
async fn dual_semaphores_allow_ops_while_turn_slot_is_full() {
  let f = Fixture::new("slow").await;
  let turn_resp = f
    .client
    .post(format!("{}/v1/turns/stream", f.url))
    .bearer_auth(TOKEN)
    .json(&input())
    .send()
    .await
    .unwrap();
  assert_eq!(turn_resp.status(), 200);

  // Wait until the single turn slot is occupied while keeping the response stream open.
  let mut occupied = false;
  for _ in 0..100 {
    let h: Value = f
      .client
      .get(format!("{}/healthz", f.url))
      .send()
      .await
      .unwrap()
      .json()
      .await
      .unwrap();
    if h["used"] == 1 {
      occupied = true;
      break;
    }
    tokio::time::sleep(Duration::from_millis(20)).await;
  }
  assert!(occupied, "turn slot should be occupied");

  // Keepalive & sessions/delete must succeed using ops_slots.
  let tid1 = "mturn-33333333-3333-4333-8333-333333333333";
  fs::create_dir_all(f.root.path().join(tid1).join("input")).unwrap();
  fs::create_dir_all(f.root.path().join(tid1).join("output")).unwrap();
  let mut ka_body = input();
  ka_body["turnId"] = tid1.into();
  let ka = f.call("accounts/keepalive", ka_body).await;
  assert_eq!(ka["type"], "complete", "{ka}");
  assert_eq!(ka["assigned"], true);

  let tid2 = "mturn-44444444-4444-4444-8444-444444444444";
  fs::create_dir_all(f.root.path().join(tid2).join("input")).unwrap();
  fs::create_dir_all(f.root.path().join(tid2).join("output")).unwrap();
  let mut del_body = input();
  del_body["turnId"] = tid2.into();
  let del = f.call("sessions/delete", del_body).await;
  assert_ne!(del["error"], "protocol_busy", "{del}");

  drop(turn_resp);
}

#[tokio::test]
async fn fallback_http_url_and_audio_kind_and_pool_reuse() {
  let f = Fixture::new("fallback_ok").await;
  let mut body = input();
  body["pendingRequests"] = json!([{"sessionId":S,"requestNodeId":N}]);
  let v = f.call("turns/sync", body).await;
  assert_eq!(v["type"], "complete", "{v}");
  assert_eq!(v["replies"][0]["media"].as_array().unwrap().len(), 1);
  assert_eq!(v["replies"][0]["media"][0]["bytes"], SIZE * 64);

  let f = Fixture::new("fallback_missing").await;
  let mut body = input();
  body["pendingRequests"] = json!([{"sessionId":S,"requestNodeId":N}]);
  let v = f.call("turns/sync", body).await;
  assert_eq!(v["type"], "complete", "{v}");
  assert_eq!(v["replies"][0]["missing"], 1);
  assert_eq!(v["replies"][0]["missingVideo"], 1);
  assert_eq!(v["replies"][0]["media"], json!([]));

  let f = Fixture::new("audio_media").await;
  let mut body = input();
  body["pendingRequests"] = json!([{"sessionId":S,"requestNodeId":N}]);
  let v = f.call("turns/sync", body).await;
  assert_eq!(v["type"], "complete", "{v}");
  assert_eq!(v["replies"][0]["media"][0]["kind"], "audio");
  assert_eq!(v["replies"][0]["media"][0]["name"], "clip.mp3");

  // Second turns/stream reuses parked Noise conn from first turns/stream (wake == 1).
  let f = Fixture::new("text").await;
  let first = f.call("turns/stream", input()).await;
  assert_eq!(first["type"], "complete", "{first}");
  assert_eq!(f.calls.wake.load(SeqCst), 1);

  let tid2 = "mturn-55555555-5555-4555-8555-555555555555";
  fs::create_dir_all(f.root.path().join(tid2).join("input")).unwrap();
  fs::create_dir_all(f.root.path().join(tid2).join("output")).unwrap();
  let mut second_body = input();
  second_body["turnId"] = tid2.into();
  second_body["cookies"][0]["value"] = "next".into();
  let second = f.call("turns/stream", second_body).await;
  assert_eq!(second["type"], "complete", "{second}");
  assert_eq!(
    f.calls.wake.load(SeqCst),
    1,
    "turns/stream must return healthy Noise conn to NoisePool"
  );
}

#[tokio::test]
async fn rename_failure_keeps_session_id_and_skips_pool() {
  let f = Fixture::new("rename_fail").await;
  let mut create_body = input();
  create_body["title"] = "测试".into();
  let created = f.call("sessions/create", create_body).await;
  assert_eq!(created["type"], "complete", "{created}");
  assert_eq!(created["sessionId"], S);
  assert_eq!(f.calls.wake.load(SeqCst), 1);

  // Because rename failed, the connection must NOT be pooled.
  let tid2 = "mturn-66666666-6666-4666-8666-666666666666";
  fs::create_dir_all(f.root.path().join(tid2).join("input")).unwrap();
  fs::create_dir_all(f.root.path().join(tid2).join("output")).unwrap();
  let mut next_body = input();
  next_body["turnId"] = tid2.into();
  next_body["cookies"][0]["value"] = "next".into();
  let _ = f.call("turns/stream", next_body).await;
  assert_eq!(f.calls.wake.load(SeqCst), 2);
}

#[tokio::test]
async fn legacy_anchor_fallbacks_and_deep_subscription_depth() {
  let f = Fixture::new("legacy_fb").await;
  let primary = format!("{:x}", Sha256::digest("不存在的旧文本"));
  let fallback = format!("{:x}", Sha256::digest("真实历史内容"));
  let mut body = input();
  body["pendingRequests"] = json!([{
    "sessionId": S,
    "requestNodeId": "local-placeholder",
    "legacyAnchor": primary,
    "legacyAnchorFallbacks": [fallback]
  }]);
  let v = f.call("turns/sync", body).await;
  assert_eq!(v["type"], "complete", "{v}");
  assert_eq!(v["replies"][0]["text"], "已完成");

  // Validation rejects >4 items, non-hex, and combination with ackMessageId.
  for bad_pending in [
    json!([{"sessionId":S,"requestNodeId":"n1","legacyAnchorFallbacks":[fallback.clone(),fallback.clone(),fallback.clone(),fallback.clone(),fallback.clone()]}]),
    json!([{"sessionId":S,"requestNodeId":"n1","legacyAnchorFallbacks":["not-hex"]}]),
    json!([{"sessionId":S,"requestNodeId":"n1","ackMessageId":"ack-1","legacyAnchorFallbacks":[fallback]}]),
  ] {
    let f = Fixture::new("legacy_fb").await;
    let mut bad = input();
    bad["pendingRequests"] = bad_pending;
    let err = f.call("turns/sync", bad).await;
    assert_eq!(err["error"], "invalid_request", "{err}");
  }

  // Deep subscription JSON (depth 10 > previous limit 4) must parse.
  let mut nested = json!({"subscription":{"usage":{"state":"ACTIVE","percentUsed":20}}});
  for _ in 0..10 {
    nested = json!({"wrap": nested});
  }
  let (_, rem, _) = find_muse_sub_in_value(&nested, 0).expect("depth 10 should parse");
  assert_eq!(rem, Some(80));
}

#[tokio::test]
async fn network_approval_views_are_one_review_never_a_tool_grant() {
  for (case, expected) in [
    ("network_pair", "pending_network_review"),
    ("network_manual", "pending_network_review"),
    ("network_single", "pending_network_review"),
    ("network_mismatch", "approval_unrecognized"),
    ("network_revision", "approval_unrecognized"),
    ("network_dest", "approval_unrecognized"),
    ("network_other", "approval_unrecognized"),
    ("network_status", "approval_unrecognized"),
    ("network_recent", "complete"),
  ] {
    let f = Fixture::new(case).await;
    let mut body = input();
    body["autoApproveSafeTools"] = true.into();
    let v = f.call("turns/stream", body).await;
    assert_eq!(
      v.get("error").unwrap_or(&v["type"]),
      expected,
      "{case}: {v}"
    );
    assert_eq!(f.calls.approve.load(SeqCst), 0, "{case}");
  }
  for route in ["turns/stream", "turns/sync"] {
    let f = Fixture::new("network_manual").await;
    let mut body = input();
    body["autoApproveSafeTools"] = false.into();
    if route == "turns/sync" {
      f.calls.submit.store(1, SeqCst);
      body["requestNodeId"] = "".into();
      body["pendingRequests"] = json!([{"sessionId":S,"requestNodeId":N}]);
    }
    let v = f.call(route, body).await;
    assert_eq!(v["error"], "pending_network_review");
    assert_eq!(
      v["networkApproval"]["target"], "POST https://example.invalid/api",
      "{v}"
    );
    assert_eq!(v["networkApproval"]["requestNodeId"], N);
    assert_eq!(v["networkApproval"]["sessionId"], S);
    assert!(v["networkApproval"].get("raw").is_none());
    assert_eq!(f.calls.approve.load(SeqCst), 0);
  }
  {
    let f = Fixture::new("network_manual").await;
    f.calls.submit.store(1, SeqCst);
    let mut body = input();
    body["autoApproveSafeTools"] = false.into();
    body["requestNodeId"] = "".into();
    body["pendingRequests"] = json!([
      {"sessionId":S,"requestNodeId":"mnode-history-1"},
      {"sessionId":S,"requestNodeId":N},
      {"sessionId":S,"requestNodeId":"mnode-history-2"}
    ]);
    let v = f.call("turns/sync", body).await;
    assert_eq!(v["error"], "pending_network_review");
    assert_eq!(
      v["networkApproval"]["target"], "POST https://example.invalid/api",
      "{v}"
    );
    assert_eq!(v["networkApproval"]["requestNodeId"], N);
    assert_eq!(v["networkApproval"]["sessionId"], S);
    assert!(v["networkApproval"].get("raw").is_none());
    assert_eq!(f.calls.approve.load(SeqCst), 0);
  }
  {
    let f = Fixture::new("network_manual").await;
    f.calls.submit.store(1, SeqCst);
    let mut body = input();
    body["autoApproveSafeTools"] = false.into();
    body["requestNodeId"] = "".into();
    body["pendingRequests"] = json!([
      {"sessionId":S,"requestNodeId":"mnode-history-1"},
      {"sessionId":S,"requestNodeId":"mnode-history-2"}
    ]);
    let v = f.call("turns/sync", body).await;
    assert_eq!(v["error"], "pending_review");
    assert!(v.get("networkApproval").is_none());
    assert_eq!(f.calls.approve.load(SeqCst), 0);
  }
  for case in [
    "network_manual_many",
    "network_manual_disabled",
    "network_manual_ambiguous",
    "network_manual_bad_label",
    "network_manual_expired",
  ] {
    let f = Fixture::new(case).await;
    f.calls.submit.store(1, SeqCst);
    let v = f.call("approvals/inspect", input()).await;
    assert_eq!(v["error"], "pending_network_review", "{case}: {v}");
    assert_eq!(f.calls.approve.load(SeqCst), 0);
  }
  for route in ["approvals/inspect", "approvals/decide", "turns/sync"] {
    let f = Fixture::new("network_pair").await;
    f.calls.submit.store(1, SeqCst);
    let mut body = input();
    if route == "approvals/decide" {
      body["approvalAction"] = "allow_once".into();
      body["approvalSnapshot"] = "a".repeat(64).into();
    }
    if route == "turns/sync" {
      body["requestNodeId"] = "".into();
      body["pendingRequests"] = json!([{"sessionId":S,"requestNodeId":N}]);
    }
    let v = f.call(route, body).await;
    assert_eq!(v["error"], "pending_network_review", "{route}: {v}");
    assert_eq!(f.calls.approve.load(SeqCst), 0);
  }
}

#[tokio::test]
async fn manual_approval_requires_matching_unchanged_snapshot_and_single_use_action() {
  for (case, action, expected) in [
    ("safe", "allow_once", "complete"),
    ("approval", "deny", "complete"),
    ("mutation", "allow_once", "approval_changed"),
    ("safe", "always", "invalid_request"),
    ("network_manual", "allow_once", "complete"),
    ("network_manual_deny", "deny", "complete"),
    ("network_manual_changed", "allow_once", "approval_changed"),
    ("network_manual", "allow_always", "invalid_request"),
  ] {
    let f = Fixture::new(case).await;
    f.calls.submit.store(1, SeqCst);
    let mut body = input();
    let card = f.call("approvals/inspect", body.clone()).await;
    if case.starts_with("network_manual") {
      assert_eq!(card["target"], "POST https://example.invalid/api", "{card}");
      assert_eq!(card["tool"], "network");
      assert!(card["expiresAt"].is_u64());
      assert!(card.get("raw").is_none());
    } else {
      assert_eq!(card["target"], "workspace/image.png", "{card}");
    }
    assert!(card.get("approval_id").is_none());
    assert_eq!(f.calls.approve.load(SeqCst), 0);
    let tid = "msync-22222222-2222-4222-8222-222222222222";
    for dir in ["input", "output"] {
      fs::create_dir_all(f.root.path().join(tid).join(dir)).unwrap();
    }
    body["turnId"] = tid.into();
    body["approvalAction"] = action.into();
    body["approvalSnapshot"] = card["snapshot"].clone();
    let v = f.call("approvals/decide", body).await;
    assert_eq!(v.get("error").unwrap_or(&v["type"]), expected, "{case} {v}");
    assert_eq!(
      f.calls.approve.load(SeqCst),
      usize::from(expected == "complete")
    );
  }
  for case in [
    "duplicate_call",
    "old_node",
    "no_node",
    "denied_call",
    "too_many",
  ] {
    let f = Fixture::new(case).await;
    f.calls.submit.store(1, SeqCst);
    let v = f.call("approvals/inspect", input()).await;
    assert_eq!(v["error"], "approval_unrecognized", "{case} {v}");
    assert_eq!(f.calls.approve.load(SeqCst), 0);
  }
}
