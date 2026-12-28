// Adapted from ldjx7/multi-agent-account-manager@3541764 (Apache-2.0).
// Modified for the isolated LumaVision service. See THIRD_PARTY_NOTICES.md.
use super::*;

#[test]
fn pb_codec_roundtrip_and_noise_pattern_valid() {
  let encoded = PbWriter::new()
    .uint(1, 42)
    .string(2, "/chat/stream")
    .bool(5, true)
    .finish();
  let decoded = pb_decode(&encoded).unwrap();
  assert_eq!(pb_get(&decoded, 1).unwrap().int, Some(42));
  assert_eq!(
    pb_get(&decoded, 2).unwrap().bytes,
    Some(b"/chat/stream".as_slice())
  );
  assert_eq!(pb_get(&decoded, 5).unwrap().int, Some(1));
  assert!(
    snow::Builder::new(NOISE_PATTERN.parse().unwrap())
      .generate_keypair()
      .is_ok()
  );

  assert_eq!(
    resolve_noise_ws_url("https://us-east.metaaivm.com").as_str(),
    "wss://us-east.metaaivm.com/v1/noise"
  );
  assert_eq!(
    resolve_noise_ws_url("gw2.metaaivm.com:8443").as_str(),
    "wss://gw2.metaaivm.com:8443/v1/noise"
  );
  assert_eq!(
    resolve_noise_ws_url("vm-123.internal").as_str(),
    DEFAULT_MUSE_NOISE_WS
  );
  assert_eq!(
    resolve_noise_ws_url("10.0.0.5:8080").as_str(),
    DEFAULT_MUSE_NOISE_WS
  );
  assert_eq!(resolve_noise_ws_url("").as_str(), DEFAULT_MUSE_NOISE_WS);
}

#[test]
fn parse_muse_subscription_rsc_extracts_usage_and_topup() {
  let rsc = "0:[\"$\",\"$L1\",null,{}]\n1:{\"subscription\":{\"subscriptionType\":\"PAID\",\"tier\":{\"name\":\"Plus\"},\"usage\":{\"state\":\"ACTIVE\",\"percentUsed\":42.4,\"quotaStatus\":\"NORMAL\"},\"topupBalance\":30,\"topupTotal\":100}}\n";
  let (qt, rem, detail) = parse_muse_subscription_response(rsc).expect("should parse rsc");
  assert_eq!(qt.as_deref(), Some("已使用 42%"));
  assert_eq!(rem, Some(58));
  assert_eq!(detail.plan_label, "Plus");
  assert_eq!(detail.plan_used_percent, Some(42));
  assert_eq!(detail.extra_label.as_deref(), Some("额外的使用额度"));
  assert_eq!(detail.extra_value.as_deref(), Some("已使用 70%"));
  assert_eq!(detail.extra_used_percent, Some(70));
  assert_eq!(
      extract_muse_sub_action_id_from_script("createServerReference)(\"40e0249eeae158685b6a8d0c3b203f53dd4f2c7d63\",\"x\",\"fetchSubscriptionAction\")").as_deref(),
      Some("40e0249eeae158685b6a8d0c3b203f53dd4f2c7d63")
    );
}

#[test]
fn detect_mime_and_collect_multi_bubble_transcript_media() {
  assert_eq!(
    detect_mime_from_magic(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]),
    Some("image/png")
  );
  assert_eq!(
    detect_mime_from_magic(&[0xFF, 0xD8, 0xFF, 0xE0]),
    Some("image/jpeg")
  );
  assert_eq!(detect_mime_from_magic(b"%PDF-1.7"), Some("application/pdf"));

  let transcript = serde_json::json!({
    "messages": [
      { "role": "user", "content": [{ "type": "text", "text": "画一张南极图" }] },
      { "role": "assistant", "content": [{ "type": "text", "text": "生成好了，南极的冰原风光。" }] },
      {
        "role": "assistant",
        "content": [
          { "type": "image", "data_base64": "aGVsbG8=", "mime_type": "image/png", "filename": "antarctica.png" }
        ]
      },
      {
        "role": "tool",
        "content": [
          { "type": "image_url", "image_url": { "url": "/fs/raw/workspace/out.jpg" } }
        ]
      },
      { "role": "assistant", "content": [{ "type": "text", "text": "想要换个风格的话跟我说一声。" }] }
    ]
  });
  let msgs = transcript
    .get("messages")
    .and_then(|v| v.as_array())
    .unwrap();
  let start_idx = msgs
    .iter()
    .rposition(|m| m.get("role").and_then(|r| r.as_str()) == Some("user"))
    .map(|idx| idx + 1)
    .unwrap_or(0);
  let mut cands = Vec::new();
  for m in &msgs[start_idx..] {
    cands.extend(collect_muse_media_candidates(m));
  }
  assert_eq!(cands.len(), 2);
  assert_eq!(cands[0].kind, "image");
  assert!(
    matches!(cands[0].source, MuseMediaSource::DataUrl(ref u) if u == "data:image/png;base64,aGVsbG8=")
  );
  assert_eq!(cands[1].kind, "image");
  assert!(
    matches!(cands[1].source, MuseMediaSource::DaemonPath(ref p) if p == "workspace/out.jpg")
  );
}

#[test]
fn normalize_daemon_path_and_extract_resources_and_tool_call_metadata() {
  assert_eq!(
    normalize_muse_daemon_rel_path("sandbox://workspace/antarctica.png?v=1").as_deref(),
    Some("workspace/antarctica.png")
  );
  assert_eq!(
    normalize_muse_daemon_rel_path("https://vm.metaaivm.com/media/raw/workspace/a/b.jpg?w=800")
      .as_deref(),
    Some("workspace/a/b.jpg")
  );
  assert_eq!(
    normalize_muse_daemon_rel_path("/home/hatch/workspace/img.webp").as_deref(),
    Some("workspace/img.webp")
  );
  assert_eq!(
    normalize_muse_daemon_rel_path("/fs/raw/workspace/pic.png").as_deref(),
    Some("workspace/pic.png")
  );

  let top_ev = serde_json::json!({
    "event": "delta.message_done",
    "resources": [
      { "kind": "image", "uri": "sandbox://workspace/top_res.png", "mime_type": "image/png" }
    ],
    "display_text": "完成：![南极](sandbox://workspace/display_img.png)"
  });
  let mut top_cands = collect_muse_media_candidates(top_ev.get("resources").unwrap());
  top_cands.extend(collect_markdown_relative_daemon_images(
    top_ev.get("display_text").unwrap().as_str().unwrap(),
  ));
  assert_eq!(top_cands.len(), 2);
  assert!(
    matches!(top_cands[0].source, MuseMediaSource::DaemonPath(ref p) if p == "workspace/top_res.png")
  );
  assert!(
    matches!(top_cands[1].source, MuseMediaSource::DaemonPath(ref p) if p == "workspace/display_img.png")
  );

  let transcript_str = serde_json::json!({
      "messages": [
        {
          "role": "assistant",
          "content": [
            {
              "type": "tool_call",
              "result": {
                "metadata": {
                  "file_type": "image",
                  "file_paths": ["/home/hatch/workspace/file_path_img.png"],
                  "output": "{\"media_paths\":[\"workspace/out_media.jpg\"],\"media_type\":\"image\"}"
                }
              },
              "resources": [
                { "kind": "image", "uri": "sandbox://workspace/tool_res.png", "mime_type": "image/png" }
              ]
            },
            {
              "type": "text",
              "text": "图片如下：![preview](sandbox://workspace/md_sandbox.png)"
            }
          ]
        }
      ]
    })
    .to_string();
  let parsed_t = parse_muse_transcript(Some(&Value::String(transcript_str))).unwrap();
  let t_cands = collect_muse_media_candidates(&parsed_t);
  let paths: Vec<&str> = t_cands
    .iter()
    .filter_map(|c| match &c.source {
      MuseMediaSource::DaemonPath(p) => Some(p.as_str()),
      _ => None,
    })
    .collect();
  assert!(paths.contains(&"workspace/file_path_img.png"));
  assert!(paths.contains(&"workspace/out_media.jpg"));
  assert!(paths.contains(&"workspace/tool_res.png"));
  assert!(paths.contains(&"workspace/md_sandbox.png"));
  assert_eq!(
    strip_muse_sandbox_markdown_placeholders(
      "生成好了\n\n![img](sandbox://workspace/a.png)\n\n\n想要换个风格吗"
    ),
    "生成好了\n\n想要换个风格吗"
  );
}

#[test]
fn extract_variants_bracket_tags_subagent_and_history_turn_scoping() {
  let media_grant_url = "https://vm.metaaivm.com/media/raw/workspace/rain.png?media_grant=abc.def";
  let res_obj = serde_json::json!({
    "event": "delta.presentation",
    "payload": {
      "data": {
        "resources": [{
          "kind": "image",
          "uri": "sandbox://workspace/rain.png",
          "mime_type": "image/png",
          "metadata": serde_json::json!({
            "media": {
              "resource_id": "res_1",
              "version": "1",
              "path": "workspace/rain.png",
              "kind": "image",
              "mime_type": "image/png",
              "variants": {
                "original": media_grant_url
              }
            }
          }).to_string()
        }]
      }
    }
  });
  let cands = collect_muse_media_candidates(&res_obj);
  assert_eq!(cands.len(), 1);
  assert!(
    matches!(cands[0].source, MuseMediaSource::DaemonPath(ref p) if p == "workspace/rain.png")
  );
  assert_eq!(cands[0].fallback_http_url.as_deref(), Some(media_grant_url));

  let variants_only = serde_json::json!({
    "media": {
      "variants": { "thumbnail": "https://cdn.example.com/thumb.webp?media_grant=xyz" }
    }
  });
  let vc = collect_muse_media_candidates(&variants_only);
  assert_eq!(vc.len(), 1);
  assert!(
    matches!(vc[0].source, MuseMediaSource::HttpUrl(ref u) if u == "https://cdn.example.com/thumb.webp?media_grant=xyz")
  );

  let tagged = "生成好了 [image:image/png workspace/gen/a.png] [0123456789abcdef01.jpg] [file:application/pdf workspace/doc.pdf] [普通括号]";
  let bc = collect_muse_bracket_media_tags(tagged);
  assert_eq!(bc.len(), 3);
  assert!(matches!(bc[0].source, MuseMediaSource::DaemonPath(ref p) if p == "workspace/gen/a.png"));
  assert!(
    matches!(bc[1].source, MuseMediaSource::DaemonPath(ref p) if p == "0123456789abcdef01.jpg")
  );
  assert_eq!(bc[2].kind, "document");
  assert_eq!(
    strip_muse_sandbox_markdown_placeholders(tagged),
    "生成好了    [普通括号]".trim()
  );

  let nested_sub = serde_json::json!({
    "event": "delta.message_done",
    "payload": {
      "transcript": {
        "messages": [{
          "role": "assistant",
          "content": [{
            "type": "sub_agent",
            "content": [{
              "type": "tool_call",
              "result": {
                "metadata": {
                  "output": serde_json::json!({
                    "stdout": serde_json::json!({
                      "media_paths": ["workspace/sub/final.png"]
                    }).to_string()
                  }).to_string()
                }
              }
            }]
          }]
        }]
      }
    }
  });
  let sc = collect_muse_media_candidates(&nested_sub);
  assert_eq!(sc.len(), 1);
  assert!(
    matches!(sc[0].source, MuseMediaSource::DaemonPath(ref p) if p == "workspace/sub/final.png")
  );

  let hist = serde_json::json!({
    "chat_events": [
      { "event": "message.user", "payload": { "node_id": "old-node", "content": "旧图" } },
      { "event": "message.assistant", "payload": { "resources": [{ "kind": "image", "uri": "sandbox://workspace/old_turn.png" }] } },
      { "event": "message.user", "payload": { "node_id": "cur-node", "content": "热带雨林" } },
      { "event": "message.assistant", "payload": { "message_id": "m-cur", "resources": [{ "kind": "image", "uri": "sandbox://workspace/cur_turn.png" }] } }
    ]
  });
  let (_, hc) = history(&hist, "cur-node").unwrap();
  assert_eq!(hc.len(), 1);
  assert!(
    matches!(hc[0].source, MuseMediaSource::DaemonPath(ref p) if p == "workspace/cur_turn.png")
  );
}

#[test]
fn waiting_for_subagents_and_multi_bubble_accumulation() {
  for code in [
    "thinking",
    "working",
    "processing",
    "planning",
    "rendering",
    "generating",
    "queued",
    "busy",
    "searching",
    "reading",
    "writing",
    "browsing",
    "running",
  ] {
    let mut state = MuseStreamState::default();
    apply_root_agent_status_update(&mut state, &json!({"activity_code":code}));
    assert!(muse_turn_still_working(&json!({}), &state), "{code}");
    apply_root_agent_status_update(&mut state, &json!({"activity_code":"idle"}));
    assert!(!muse_turn_still_working(&json!({}), &state), "{code}");
    assert!(muse_turn_still_working(
      &json!({"status":"pending_review"}),
      &state
    ));
  }
  assert!(is_muse_active_activity("waiting_for_subagents"));
  assert!(is_muse_active_activity("working"));
  assert!(!is_muse_active_activity("idle"));
  assert!(!is_muse_active_activity("completed"));

  assert!(muse_message_done_has_pending_work(&serde_json::json!({
    "background_job_id": "job-123"
  })));
  assert!(muse_message_done_has_pending_work(&serde_json::json!({
    "is_background": true
  })));
  assert!(muse_message_done_has_pending_work(&serde_json::json!({
    "placeholders": [{ "placeholder_id": "ph-1", "resolved": false }]
  })));
  assert!(!muse_message_done_has_pending_work(&serde_json::json!({
    "placeholders": [{ "placeholder_id": "ph-1", "resolved": true }]
  })));

  let sub_ev = serde_json::json!({ "event": "delta.text_append", "stream_lane": "subagent" });
  let sub_payload = serde_json::json!({ "text": "internal thought" });
  assert!(is_muse_subagent_event(&sub_ev, &sub_payload));

  let mut state = MuseStreamState {
    active_subagent_count: 1,
    last_activity_code: "waiting_for_subagents".into(),
    saw_message_done: true,
    ..Default::default()
  };

  assert!(append_muse_bubble_text(
    &mut state,
    Some("m1"),
    "做好了发给你。"
  ));
  assert!(muse_turn_still_working(&serde_json::json!({}), &state));
  // Re-sending same bubble id must not duplicate
  assert!(!append_muse_bubble_text(
    &mut state,
    Some("m1"),
    "做好了发给你。"
  ));

  // Root agent idle status omitting count resets active_subagent_count back to 0
  assert!(muse_turn_still_working(&serde_json::json!({}), &state));
  let next_code =
    apply_root_agent_status_update(&mut state, &serde_json::json!({ "activity_code": "idle" }));
  assert_eq!(next_code, "idle");
  assert_eq!(state.active_subagent_count, 0);
  assert!(append_muse_bubble_text(
    &mut state,
    Some("m2"),
    "做好了，简单单页 PDF。"
  ));
  assert!(!muse_turn_still_working(&serde_json::json!({}), &state));
  assert_eq!(state.reply_text, "做好了发给你。\n\n做好了，简单单页 PDF。");

  // Non-waiting activity_code (e.g. "responding") with active_subagent_count == 0 must not hang turn
  state.last_activity_code = "responding".to_string();
  assert!(!muse_turn_still_working(&serde_json::json!({}), &state));

  // Placeholders without explicit resolved:false / active status must not block settle
  assert!(!muse_message_done_has_pending_work(&serde_json::json!({
    "placeholders": [{ "placeholder_id": "ph-pdf", "kind": "file" }]
  })));
  assert!(muse_message_done_has_pending_work(&serde_json::json!({
    "placeholders": [{ "placeholder_id": "ph-pdf", "status": "generating" }]
  })));

  // Completed tool_call in transcript must NOT block completion
  let finished_tool = serde_json::json!({
    "transcript": {
      "messages": [{
        "role": "assistant",
        "content": [{
          "type": "tool_call",
          "status": "completed",
          "result": { "ok": true }
        }]
      }]
    }
  });
  assert!(!muse_message_done_has_pending_work(&finished_tool));

  // Pending/running tool_call without result MUST keep waiting
  let running_tool = serde_json::json!({
    "transcript": {
      "messages": [{
        "role": "assistant",
        "content": [{
          "type": "tool_call",
          "status": "running"
        }]
      }]
    }
  });
  assert!(muse_message_done_has_pending_work(&running_tool));
}

#[test]
fn stale_subagent_state_resets_on_new_root_bubble_and_terminal_tool_keeps_settle() {
  let mut state = MuseStreamState {
    active_subagent_count: 1,
    last_activity_code: "waiting_for_subagents".into(),
    saw_message_done: true,
    last_status_sig: Some((Some("root".into()), "waiting_for_subagents".into(), 1)),
    ..Default::default()
  };

  // New root bubble clears stale subagent wait state
  state.new_bubble();
  assert_eq!(state.active_subagent_count, 0);
  assert_eq!(state.last_activity_code, "responding");
  assert!(!muse_turn_still_working(&serde_json::json!({}), &state));

  // Terminal vs non-terminal tool event classification
  assert!(is_muse_terminal_tool_event("tool.completed"));
  assert!(is_muse_terminal_tool_event("tool.result"));
  assert!(!is_muse_terminal_tool_event("tool.start"));
  assert!(!is_muse_terminal_tool_event("tool.call"));

  // Duplicate identical agent.status must NOT trigger status_sig_changed
  let same_sig = (
    Some("root".to_string()),
    "waiting_for_subagents".to_string(),
    1,
  );
  assert_eq!(state.last_status_sig.as_ref(), Some(&same_sig));
}

#[test]
fn extract_current_turn_history_reply_text_matches_sent_node_only() {
  let hist = serde_json::json!({
    "data": {
      "chat_events": [
        { "role": "user", "node_id": "node-old", "display_text": "上一轮问题" },
        { "role": "assistant", "message_id": "msg-old", "display_text": "上一轮旧回复" },
        { "role": "user", "node_id": "node-cur", "display_text": "这一轮问题" },
        { "role": "assistant", "message_id": "msg-cur-1", "payload": { "display_text": "第一段回复" } },
        {
          "role": "assistant",
          "message_id": "msg-cur-2",
          "content": [
            { "type": "thinking", "text": "内部思考忽略" },
            { "type": "text", "text": "第二段结论" }
          ]
        }
      ]
    }
  });

  assert_eq!(
    history(&hist, "node-cur").map(|x| x.0).unwrap_or_default(),
    "第一段回复\n\n第二段结论"
  );
  assert_eq!(
    history(&hist, "node-missing")
      .map(|x| x.0)
      .unwrap_or_default(),
    ""
  );
  assert_eq!(history(&hist, "").map(|x| x.0).unwrap_or_default(), "");
}

#[test]
fn muse_user_matches_checks_all_identifier_fields() {
  let entry_msg_id = serde_json::json!({
    "node_id": "other-node",
    "message_id": "target-123"
  });
  assert!(muse_user_matches(&entry_msg_id, "target-123"));
  assert!(!muse_user_matches(&entry_msg_id, "missing"));

  let entry_id = serde_json::json!({
    "origin_id": "x",
    "payload": { "id": "id-456" }
  });
  assert!(muse_user_matches(&entry_id, "id-456"));
}

#[test]
fn build_muse_approval_request_ignores_deny_always_scope() {
  let item = serde_json::json!({
    "tool_name":"read_file", "message_revision": 1,"call_id":"c1",
    "approval_id": "ap-scope-1",
    "session_id": "side-sess-99",
    "decision_options": [
      { "kind": "deny_always", "label": { "scope": "wrong_deny_scope" } },
      { "kind": "allow_always", "label": { "scope": "entity" } }
    ]
  });
  assert_eq!(item["decision_options"][1]["label"]["scope"], "entity");
  assert_eq!(item["session_id"], "side-sess-99");
  assert!(crate::approval::classify(&item, "side-sess-99", &[]).is_err());
}

#[test]
fn studio_history_extraction_and_isolated_session_payload_work() {
  let start_body: Value = serde_json::from_str(&format_isolated_session_start_body()).unwrap();
  assert_eq!(start_body["params"]["origin"], "fresh");
  assert_eq!(start_body["params"]["lifecycle"], "persistent");

  let hist = serde_json::json!({
    "data": {
      "chat_events": [
        { "role": "user", "node_id": "req-1", "display_text": "画一只猫" },
        {
          "role": "assistant",
          "message_id": "a-1",
          "display_text": "已生成图片 ![cat](/fs/raw/workspace/cat.png)",
          "images": [{ "path": "/workspace/cat.png", "url": "https://cdn.example.com/cat.png" }]
        }
      ]
    }
  });
  let (txt, cands) = history(&hist, "req-1").unwrap();
  assert!(txt.contains("已生成图片"));
  assert!(!cands.is_empty());
}

#[test]
fn filters_user_uploaded_png_and_extracts_muse_video_outputs() {
  let mut uploaded = HashSet::new();
  uploaded.insert("workspace/user/files/ref_0_abcd12.png".to_string());

  let msg_payload = serde_json::json!({
    "messages": [
      {
        "role": "user",
        "content": [
          { "type": "file_ref", "path": "workspace/user/files/ref_0_abcd12.png", "filename": "ref.png" },
          { "type": "text", "text": "生成视频" }
        ]
      },
      {
        "role": "assistant",
        "content": [
          { "type": "text", "text": "视频已生成 [video:video/mp4 workspace/output/shot1.mp4] 并保存到 `workspace/output/shot1.mp4`" },
          { "type": "video", "video_path": "workspace/output/shot2.mp4" },
          { "type": "video", "video_url": "https://cdn.example.com/shot3.mp4" }
        ]
      }
    ]
  });

  let cands =
    filter_out_muse_uploaded_candidates(collect_muse_media_candidates(&msg_payload), &uploaded);
  assert!(cands.iter().all(|c| match &c.source {
    MuseMediaSource::DaemonPath(p) => !p.contains("workspace/user/files/"),
    _ => true,
  }));
  assert!(cands.iter().any(|c| c.kind == "video"
    && matches!(&c.source, MuseMediaSource::DaemonPath(p) if p == "workspace/output/shot1.mp4")));
  assert!(cands.iter().any(|c| c.kind == "video"
    && matches!(&c.source, MuseMediaSource::DaemonPath(p) if p == "workspace/output/shot2.mp4")));
  assert!(cands.iter().any(|c| c.kind == "video" && matches!(&c.source, MuseMediaSource::HttpUrl(u) if u == "https://cdn.example.com/shot3.mp4")));

  let plain = collect_plain_daemon_media_paths(
    "排除上传文件 `workspace/user/files/input_0_123456.png`，导出视频 `workspace/renders/final.mp4`",
  );
  assert_eq!(plain.len(), 1);
  assert_eq!(plain[0].kind, "video");
  assert!(matches!(
    plain[0].source,
    MuseMediaSource::DaemonPath(ref p) if p == "workspace/renders/final.mp4"
  ));
}

#[test]
fn studio_history_captures_followup_async_video_across_execution_id() {
  let hist = serde_json::json!({
    "data": {
      "messages": [
        {
          "role": "user",
          "node_id": "req-node-1",
          "message_id": "u1",
          "metadata": { "root_message_execution_id": "exec-1" },
          "content": "生成一段5秒高清视频"
        },
        {
          "role": "assistant",
          "message_id": "a1",
          "metadata": { "root_message_execution_id": "exec-1" },
          "content": "好，这次重新生成一版，生成好我直接把新的视频附件发到这里。"
        },
        {
          "role": "assistant",
          "message_id": "a2",
          "metadata": { "root_message_execution_id": "exec-async-2" },
          "origin": "background-job",
          "attachments": [
            { "type": "video", "video_path": "workspace/output/rain_train.mp4" }
          ],
          "content": "视频已经生成完成。"
        }
      ]
    }
  });

  assert!(muse_text_promises_async_media(
    "好，这次重新生成一版，生成好我直接把新的视频附件发到这里。"
  ));
  let mut ambiguous = hist.clone();
  ambiguous["data"]["messages"][2]["request_node_id"] = "other".into();
  assert!(history(&ambiguous, "req-node-1").unwrap().1.is_empty());
  let (text, cands) = history(&hist, "req-node-1").unwrap();
  assert!(text.contains("视频已经生成完成"));
  assert_eq!(cands.len(), 1);
  assert_eq!(cands[0].kind, "video");
  assert!(matches!(
    &cands[0].source,
    MuseMediaSource::DaemonPath(p) if p == "workspace/output/rain_train.mp4"
  ));
}

#[test]
fn studio_history_handles_desc_seq_and_rejects_missing_node_id() {
  let desc_hist = serde_json::json!({
    "data": {
      "chat_events": [
        {
          "seq": 30,
          "event": "message.assistant",
          "payload": {
            "attachments": [{ "type": "video", "video_path": "workspace/output/final_clip.mp4" }],
            "content": "新视频已生成。"
          }
        },
        {
          "seq": 20,
          "event": "message.user",
          "payload": {
            "client_node_id": "req-desc-1",
            "content": "生成新视频"
          }
        },
        {
          "seq": 10,
          "event": "message.assistant",
          "payload": {
            "content": "旧轮次回复"
          }
        }
      ]
    }
  });
  let (text, cands) = history(&desc_hist, "req-desc-1").unwrap();
  assert_eq!(text, "新视频已生成。");
  assert_eq!(cands.len(), 1);
  assert_eq!(cands[0].kind, "video");
  assert!(matches!(
    &cands[0].source,
    MuseMediaSource::DaemonPath(p) if p == "workspace/output/final_clip.mp4"
  ));

  let no_node_hist = serde_json::json!({
    "data": {
      "chat_events": [
        { "seq": 1, "role": "user", "node_id": "earlier", "content": "旧请求" },
        { "seq": 2, "role": "assistant", "content": "旧回复" },
        { "seq": 3, "role": "user", "content": "当前无 node_id 回显的请求" },
        {
          "seq": 4,
          "role": "assistant",
          "attachments": [{ "type": "video", "video_path": "workspace/output/latest_clip.mp4" }],
          "content": "最新版本已送达。"
        }
      ]
    }
  });
  assert_eq!(
    history(&no_node_hist, "unmatched-req-id").unwrap_err(),
    "unmatched"
  );
}

#[test]
fn extract_daemon_payload_unwraps_plain_result() {
  let json_body = serde_json::json!({
    "ok": true,
    "result": {
      "content": "<html><body><h1>Clock</h1></body></html>",
      "mime_type": "text/html"
    }
  })
  .to_string();
  let (bytes, mime) = extract_muse_daemon_payload_bytes(json_body.into_bytes(), 1024)
    .expect("should unwrap result.content");
  assert_eq!(
    String::from_utf8(bytes).unwrap(),
    "<html><body><h1>Clock</h1></body></html>"
  );
  assert_eq!(mime.as_deref(), Some("text/html"));
}

#[test]
fn duplicate_completion_preserves_activity_and_pending_work_until_resolved() {
  let mut h = json!({"session_id":"sid","messages":[
    {"role":"user","node_id":"req"},
    {"role":"assistant","message_id":"m1","content":"第一段"},
    {"event":"agent.status","payload":{"activity_code":"rendering"}},
    {"event":"delta.message_done","message_id":"m1","content":"第一段"}
  ]});
  assert!(matches!(
    snapshot(&h, "sid", "req"),
    Err("pending_verification")
  ));
  h["messages"][1]["content"] = "".into();
  assert!(matches!(
    snapshot(&h, "sid", "req"),
    Err("pending_verification")
  ));
  h["messages"][2]["payload"]["activity_code"] = "idle".into();
  assert_eq!(snapshot(&h, "sid", "req").unwrap().0, "第一段");
  h["messages"][1]["content"] = "第一段".into();
  h["messages"][1]["stop_reason"] = "tool_use".into();
  assert!(matches!(
    snapshot(&h, "sid", "req"),
    Err("pending_verification")
  ));
  h["messages"][3]["message_id"] = "m2".into();
  h["messages"][3]["content"] = "第二段".into();
  assert_eq!(snapshot(&h, "sid", "req").unwrap().0, "第一段\n\n第二段");
}

#[test]
fn task_approval_receipts_only_allow_delivery_on_unambiguous_terminal_status() {
  for (part, pending) in [
    (
      json!({"type":"task_approval","status":"approved","pending":false}),
      false,
    ),
    (json!({"type":"task_approval","status":"denied"}), false),
    (
      json!({"type":"task_approval","status":"approved","pending":true}),
      true,
    ),
    (
      json!({"type":"task_approval","status":"approved","pending":"false"}),
      true,
    ),
    (
      json!({"type":"task_approval","status":"pending","pending":false}),
      true,
    ),
    (json!({"type":"task_approval","status":"unknown"}), true),
    (json!({"type":"task_approval"}), true),
  ] {
    let h = json!({"session_id":"sid","messages":[
      {"role":"user","node_id":"req"},
      {"role":"assistant","content":"结果","transcript":{"messages":[{"role":"assistant","content":[part]}]}}
    ]});
    let result = snapshot(&h, "sid", "req");
    if pending {
      assert!(matches!(result, Err("pending_verification")), "{part}");
    } else {
      assert_eq!(result.unwrap().0, "结果", "{part}");
    }
  }
  let mixed = json!({"transcript":{"messages":[{"role":"assistant","content":[
    {"type":"task_approval","status":"approved","pending":false},
    {"type":"task_approval","status":"pending"}
  ]}]}});
  assert!(muse_message_done_has_pending_work(&mixed));
}

#[test]
fn review_and_video_notices_gate_history_delivery() {
  let transcript =
    |part: Value| json!({"transcript":{"messages":[{"role":"assistant","content":[part]}]}});
  assert!(muse_message_done_has_pending_work(&transcript(
    json!({"type":"review","status":"pending"})
  )));
  assert!(!muse_message_done_has_pending_work(&transcript(
    json!({"type":"preview","status":"ready"})
  )));
  let mut h = json!({"session_id":"sid","messages":[{"role":"user","node_id":"req"},{"role":"assistant","content":"结果"}]});
  for reason in [
    "needs_review",
    "pending_review",
    "waiting_review",
    "review_required",
  ] {
    for key in ["status", "stop_reason", "finish_reason"] {
      h["messages"][1][key] = reason.into();
      assert!(matches!(
        snapshot(&h, "sid", "req"),
        Err("pending_verification")
      ));
      h["messages"][1].as_object_mut().unwrap().remove(key);
    }
  }
  for (text, pending) in [
    (
      "已开始参考附件图生成 5 秒竖屏视频，成片做好后我直接发你 MP4。",
      true,
    ),
    ("已经停止生成，正在生成的视频已取消，不再生成。", false),
    ("已取消上一条，正在生成新视频。", true),
    ("已开始制作视频，稍后直接发你。", true),
    ("已开始播放教学视频。", false),
    ("如果需要，告诉我就可以开始生成视频。", false),
    ("视频已取消，稍后发你取消凭证。", false),
    ("已发你 MP4，请检查附件。", false),
    ("这次已取消，不要再生成视频了。", false),
    ("如果需要，成片做好后我直接发你 MP4。", false),
    ("请解释「正在生成」这个词的意思。", false),
    (
      "The video was cancelled. I will not generate another one.",
      false,
    ),
  ] {
    h["messages"][1]["content"] = text.into();
    assert_eq!(
      matches!(snapshot(&h, "sid", "req"), Err("pending_verification")),
      pending,
      "{text}"
    );
  }
}

#[test]
fn video_only_rejections_do_not_exhaust_general_quota() {
  use crate::protocol_client::rate_limit_reason;
  for (body, reason) in [
    (
      r#"{"error":{"code":"video_weekly_budget_exhausted","message":"quota_exhausted"}}"#,
      "video_weekly_limit",
    ),
    ("视频额度已耗尽", "video_limit"),
    ("video_weekly_limit", "video_weekly_limit"),
    ("video_daily_limit", "video_daily_limit"),
    ("video_limit", "video_limit"),
    ("video_quota_exceeded", "video_limit"),
    (
      "Your weekly video quota has been exhausted.",
      "video_weekly_limit",
    ),
    (
      r#"{"code":"video_quota_exhausted","message":"You've reached your daily video limit."}"#,
      "video_daily_limit",
    ),
    ("video_daily_budget_exhausted", "video_daily_limit"),
    (
      "Video generation is not available in your region.",
      "video_region_blocked",
    ),
    ("weekly limit reached", "quota_exhausted"),
    ("Video concurrency limit reached", "rate_limited"),
    (
      r#"{"code":"quota_exhausted","message":"Please retry your video later"}"#,
      "quota_exhausted",
    ),
    ("too many requests", "rate_limited"),
  ] {
    assert_eq!(rate_limit_reason(body), reason, "{body}");
  }
}

#[test]
fn delivered_media_and_conditional_closing_text_never_trigger_pending_verification() {
  assert!(muse_text_promises_async_media("正在为你生成图片，请稍候…"));
  assert!(muse_text_promises_async_media("正在生成，请稍等"));
  assert!(!muse_text_promises_async_media(
    "已为你生成图片，如需调整我可以帮你重新生成。"
  ));
  assert!(!muse_text_promises_async_media(
    "Tell me what you'd like adjusted and I'll send a new version."
  ));

  let with_media = serde_json::json!({
    "data": {
      "session_id": "sess-img-1",
      "active_execution": false,
      "active_subagents": 0,
      "completed": true,
      "messages": [
        { "role": "user", "node_id": "req-img-1", "execution_id": "ex-1" },
        {
          "role": "assistant",
          "execution_id": "ex-1",
          "content": "已为你生成图片，正在生成下一版也可以告诉我，如需修改我可以帮你重新生成。",
          "attachments": [{ "type": "image", "image_path": "workspace/output/final.webp" }]
        }
      ]
    }
  });
  let (text, cands) = snapshot(&with_media, "sess-img-1", "req-img-1")
    .expect("completed turn with delivered media must not be blocked by text keywords");
  assert!(text.contains("已为你生成图片"));
  assert_eq!(cands.len(), 1);
  assert_eq!(cands[0].kind, "image");
}

#[test]
fn migration_requires_complete_unique_history() {
  use sha2::{Digest, Sha256};
  let hash = format!("{:x}", Sha256::digest("旧问题"));
  let user = serde_json::json!({"role":"user","content":"旧问题","node_id":"one"});
  let mut h = serde_json::json!({"messages":[user]});
  assert_eq!(legacy_node(&h, &hash, 100).as_deref(), Ok("one"));
  assert_eq!(legacy_node(&h, &hash, 1), Err("unmatched"));
  h["messages"].as_array_mut().unwrap().push(user);
  assert_eq!(legacy_node(&h, &hash, 100), Err("unmatched"));
}

#[test]
fn normalized_names_and_structured_quota_survive_translation() {
  let name = sanitize_upload_name(&format!("{}.png", "参考图".repeat(50)), "fallback");
  assert!(name.starts_with("参考图") && name.ends_with(".png") && name.len() <= 200);
  let (_, rem, q) = map_muse_subscription_value(&serde_json::json!({
    "usageRowValueLabel":"个性方案", "usage":{"state":"UNLIMITED","resetsAt":"1800000000","percentUsed":100}
  })).unwrap();
  assert_eq!(rem, None);
  assert!(q.unlimited && !q.exhausted);
  assert_eq!(q.weekly_reset_at, Some(1800000000.0));
  for text in [
    "The word rendering has several meanings.",
    "这里介绍视频渲染和图片生成的区别。",
  ] {
    assert!(!muse_text_promises_async_media(text));
  }
}
