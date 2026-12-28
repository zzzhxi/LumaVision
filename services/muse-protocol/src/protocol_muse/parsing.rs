// Adapted from ldjx7/multi-agent-account-manager@3541764 (Apache-2.0).
// Modified for the isolated LumaVision service. See THIRD_PARTY_NOTICES.md.
use crate::types::QuotaDetail;
use base64::Engine as _;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
  collections::{HashMap, HashSet},
  time::{SystemTime, UNIX_EPOCH},
};
pub(super) const DEFAULT_MUSE_NOISE_WS: &str = "wss://hatch.metaaivm.com/v1/noise";
pub(super) fn extract_muse_session_id(val: &Value) -> Option<String> {
  let candidates = [
    Some(val),
    val.get("result"),
    val.get("data"),
    val.get("session"),
    val.get("result").and_then(|r| r.get("session")),
    val.get("result").and_then(|r| r.get("data")),
  ];
  for obj in candidates.into_iter().flatten() {
    if let Some(sid) = obj
      .get("session_id")
      .or_else(|| obj.get("id"))
      .and_then(|v| v.as_str())
      .map(str::trim)
      .filter(|s| !s.is_empty())
    {
      return Some(sid.to_string());
    }
  }
  None
}
pub fn resolve_noise_ws_url(gateway_url: &str) -> url::Url {
  let trimmed = gateway_url.trim();
  if !trimmed.is_empty() {
    let normalized = if trimmed.starts_with("wss://") || trimmed.starts_with("ws://") {
      trimmed.to_string()
    } else if let Some(rest) = trimmed.strip_prefix("https://") {
      format!("wss://{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
      format!("ws://{rest}")
    } else if trimmed.contains('.') {
      format!("wss://{trimmed}")
    } else {
      String::new()
    };
    if let Ok(mut parsed) = url::Url::parse(&normalized)
      && let Some(host) = parsed.host_str()
    {
      let low = host.to_ascii_lowercase();
      let is_public_gateway =
        low == "hatch.metaaivm.com" || low.ends_with(".metaaivm.com") || low.ends_with(".muse.ai");
      if is_public_gateway
        && parsed.scheme() == "wss"
        && parsed.username().is_empty()
        && parsed.password().is_none()
      {
        let cur_path = parsed.path().trim_end_matches('/');
        if cur_path.is_empty() || !cur_path.ends_with("/v1/noise") {
          parsed.set_path("/v1/noise");
        }
        parsed.set_query(None);
        parsed.set_fragment(None);
        return parsed;
      }
    }
  }
  url::Url::parse(DEFAULT_MUSE_NOISE_WS).unwrap()
}
pub(super) fn format_muse_reset_epoch(raw_ts: f64) -> Option<String> {
  if raw_ts <= 1_000_000_000.0 {
    return None;
  }
  let secs = if raw_ts > 100_000_000_000.0 {
    (raw_ts / 1000.0).round() as i64
  } else {
    raw_ts.round() as i64
  };
  let now_secs = SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|d| d.as_secs() as i64)
    .unwrap_or(0);
  let diff = secs - now_secs;
  if diff <= 60 {
    return Some("即将重置".to_string());
  }
  let mins = (diff + 59) / 60;
  if mins < 60 {
    return Some(format!("约 {mins} 分钟后重置"));
  }
  let hours = mins / 60;
  if hours < 24 {
    return Some(format!("约 {hours} 小时后重置"));
  }
  let days = (hours + 11) / 24;
  Some(format!("约 {days} 天后重置"))
}

pub(super) fn map_muse_subscription_value(
  node: &Value,
) -> Option<(Option<String>, Option<u8>, QuotaDetail)> {
  let s = if node
    .get("subscription")
    .and_then(|sub| sub.get("usage"))
    .is_some()
  {
    node.get("subscription")?
  } else {
    node
  };
  let u = s.get("usage")?.as_object()?;
  let has_usage_keys = [
    "state",
    "percentUsed",
    "percent_used",
    "quotaStatus",
    "quota_status",
  ]
  .iter()
  .any(|k| u.contains_key(*k));
  if !has_usage_keys {
    return None;
  }
  let sub_type = s
    .get("subscriptionType")
    .or_else(|| s.get("subscription_type"))
    .and_then(|v| v.as_str())
    .unwrap_or("");
  let tier_name = s
    .get("tier")
    .and_then(|t| t.get("name"))
    .and_then(|v| v.as_str())
    .map(str::trim)
    .filter(|t| !t.is_empty());
  let plan_label = s
    .get("usageRowLabel")
    .or_else(|| s.get("usage_row_label"))
    .and_then(|v| v.as_str())
    .map(str::trim)
    .filter(|t| !t.is_empty())
    .or(tier_name)
    .unwrap_or(match sub_type {
      "PAID" => "订阅版",
      "COMPLIMENTARY" => "赠送版",
      "FREE" => "免费版",
      _ => "基础额度",
    })
    .to_string();

  let state_str = u.get("state").and_then(|v| v.as_str()).unwrap_or("");
  let q_status = u
    .get("quotaStatus")
    .or_else(|| u.get("quota_status"))
    .and_then(|v| v.as_str())
    .unwrap_or("");
  let raw_pct = u
    .get("percentUsed")
    .or_else(|| u.get("percent_used"))
    .and_then(|v| v.as_f64());
  let plan_used_percent = if state_str != "UNLIMITED" {
    if let Some(p) = raw_pct.filter(|p| p.is_finite()) {
      Some(p.round().clamp(0.0, 100.0) as u8)
    } else if q_status == "DEPLETED" {
      Some(100)
    } else {
      None
    }
  } else {
    None
  };

  let raw_val = s
    .get("usageRowValueLabel")
    .or_else(|| s.get("usage_row_value_label"))
    .and_then(|v| v.as_str())
    .map(str::trim)
    .filter(|t| !t.is_empty())
    .map(ToString::to_string);
  let plan_value = raw_val.unwrap_or_else(|| {
    if state_str == "UNLIMITED" {
      "无限额度".to_string()
    } else if let Some(up) = plan_used_percent {
      format!("已使用 {up}%")
    } else if q_status == "DEPLETED" {
      "已用尽".to_string()
    } else if q_status == "LOW" {
      "额度偏低".to_string()
    } else {
      "额度充足".to_string()
    }
  });

  let mut plan_subtext = s
    .get("statusSubtitle")
    .or_else(|| s.get("status_subtitle"))
    .or_else(|| s.get("usageRowFooter"))
    .or_else(|| s.get("usage_row_footer"))
    .and_then(|v| v.as_str())
    .map(str::trim)
    .filter(|t| !t.is_empty())
    .map(ToString::to_string);
  if plan_subtext.is_none()
    && let Some(ts) = u
      .get("resetsAt")
      .or_else(|| u.get("resets_at"))
      .and_then(|v| v.as_f64())
  {
    plan_subtext = format_muse_reset_epoch(ts);
  }

  let topup_val = s
    .get("topupRowValueLabel")
    .or_else(|| s.get("topup_row_value_label"))
    .and_then(|v| v.as_str())
    .map(str::trim)
    .filter(|t| !t.is_empty())
    .map(ToString::to_string);
  let topup_bal = s
    .get("topupBalance")
    .or_else(|| s.get("topup_balance"))
    .and_then(|v| v.as_f64());
  let topup_tot = s
    .get("topupTotal")
    .or_else(|| s.get("topup_total"))
    .and_then(|v| v.as_f64());

  let (extra_label, extra_value, extra_subtext, extra_used_percent) =
    if topup_val.is_some() || topup_tot.is_some_and(|t| t > 0.0) {
      let label = s
        .get("topupRowLabel")
        .or_else(|| s.get("topup_row_label"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .unwrap_or("额外的使用额度")
        .to_string();
      let used_pct = topup_tot
        .filter(|t| *t > 0.0)
        .zip(topup_bal)
        .map(|(t, b)| (((t - b) / t) * 100.0).round().clamp(0.0, 100.0) as u8);
      let val = topup_val.or_else(|| used_pct.map(|p| format!("已使用 {p}%")));
      (Some(label), val, Some("从不过期".to_string()), used_pct)
    } else {
      (None, None, None, None)
    };

  let rem_pct = plan_used_percent.map(|p| 100u8.saturating_sub(p));
  let detail = QuotaDetail {
    unlimited: state_str == "UNLIMITED",
    exhausted: state_str != "UNLIMITED" && q_status == "DEPLETED",
    weekly_reset_at: u
      .get("resetsAt")
      .or_else(|| u.get("resets_at"))
      .and_then(|v| v.as_f64().or_else(|| v.as_str()?.parse::<f64>().ok()))
      .filter(|v| v.is_finite() && *v > 0.0),
    extra_balance: topup_bal,
    plan_label,
    plan_value: plan_value.clone(),
    plan_subtext,
    plan_used_percent,
    extra_label,
    extra_value,
    extra_subtext,
    extra_used_percent,
  };
  Some((Some(plan_value), rem_pct, detail))
}

pub(super) fn find_muse_sub_in_value(
  val: &Value,
  depth: u8,
) -> Option<(Option<String>, Option<u8>, QuotaDetail)> {
  if depth > 12 {
    return None;
  }
  if let Some(found) = map_muse_subscription_value(val) {
    return Some(found);
  }
  match val {
    Value::Object(map) => {
      for child in map.values() {
        if let Some(found) = find_muse_sub_in_value(child, depth + 1) {
          return Some(found);
        }
      }
    }
    Value::Array(arr) => {
      for child in arr {
        if let Some(found) = find_muse_sub_in_value(child, depth + 1) {
          return Some(found);
        }
      }
    }
    _ => {}
  }
  None
}

pub(super) fn parse_muse_subscription_response(
  body: &str,
) -> Option<(Option<String>, Option<u8>, QuotaDetail)> {
  for line in body.lines() {
    let trimmed = line.trim();
    let Some(start) = trimmed.find(['{', '[']) else {
      continue;
    };
    if let Ok(val) = serde_json::from_str::<Value>(&trimmed[start..])
      && let Some(found) = find_muse_sub_in_value(&val, 0)
    {
      return Some(found);
    }
  }
  None
}

pub(super) fn extract_muse_sub_action_id_from_script(js: &str) -> Option<String> {
  let needle = "fetchSubscriptionAction";
  let pos = js.find(needle)?;
  let window_start = js.ceil_char_boundary(pos.saturating_sub(220));
  let slice = &js[window_start..pos];
  let ref_idx = slice.rfind("createServerReference").unwrap_or(0);
  for part in slice[ref_idx..].split('"').rev() {
    if (32..=64).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_hexdigit()) {
      return Some(part.to_string());
    }
  }
  None
}

pub(super) fn extract_muse_daemon_payload_bytes(
  bytes: Vec<u8>,
  max_bytes: usize,
) -> Option<(Vec<u8>, Option<String>)> {
  if bytes.is_empty() {
    return None;
  }
  if bytes.first().copied() == Some(b'{')
    && let Ok(val) = serde_json::from_slice::<Value>(&bytes)
  {
    let inner = val.get("result").unwrap_or(&val);
    let mime_opt = inner
      .get("mime_type")
      .or_else(|| inner.get("content_type"))
      .or_else(|| val.get("mime_type"))
      .or_else(|| val.get("content_type"))
      .and_then(|v| v.as_str())
      .map(ToString::to_string);
    let encoding = inner
      .get("encoding")
      .or_else(|| val.get("encoding"))
      .and_then(|v| v.as_str())
      .map(|s| s.trim().to_ascii_lowercase());
    if let Some(b64) = inner
      .get("data_base64")
      .or_else(|| inner.get("content_base64"))
      .or_else(|| val.get("data_base64"))
      .or_else(|| val.get("content_base64"))
      .and_then(|v| v.as_str())
      .map(str::trim)
      .filter(|s| !s.is_empty())
    {
      let pure_b64 = b64
        .strip_prefix("data:")
        .and_then(|rest| rest.split_once(',').map(|(_, p)| p))
        .unwrap_or(b64);
      if let Ok(decoded) = base64::engine::general_purpose::STANDARD.decode(pure_b64)
        && !decoded.is_empty()
        && decoded.len() <= max_bytes
      {
        let detected = detect_mime_from_magic(&decoded)
          .map(ToString::to_string)
          .or(mime_opt);
        return Some((decoded, detected));
      }
    }
    if let Some(raw_text) = inner
      .get("content")
      .or_else(|| inner.get("data"))
      .or_else(|| val.get("content"))
      .or_else(|| val.get("data"))
      .and_then(|v| v.as_str())
      && !raw_text.is_empty()
    {
      let is_explicit_b64 = encoding.as_deref() == Some("base64");
      let is_explicit_text = matches!(
        encoding.as_deref(),
        Some("utf8") | Some("utf-8") | Some("text")
      );
      let looks_plain_text = raw_text.contains('<')
        || raw_text.contains('\n')
        || raw_text.contains('\r')
        || raw_text.contains('{')
        || raw_text.contains(' ');
      if is_explicit_text || (!is_explicit_b64 && looks_plain_text) {
        let raw_bytes = raw_text.as_bytes();
        if raw_bytes.len() <= max_bytes {
          return Some((raw_bytes.to_vec(), mime_opt));
        }
        return None;
      }
      let trimmed = raw_text.trim();
      let pure_b64 = trimmed
        .strip_prefix("data:")
        .and_then(|rest| rest.split_once(',').map(|(_, p)| p))
        .unwrap_or(trimmed);
      if let Ok(decoded) = base64::engine::general_purpose::STANDARD.decode(pure_b64)
        && !decoded.is_empty()
        && decoded.len() <= max_bytes
      {
        let detected = detect_mime_from_magic(&decoded)
          .map(ToString::to_string)
          .or(mime_opt);
        return Some((decoded, detected));
      }
      if !is_explicit_b64 && raw_text.len() <= max_bytes {
        return Some((raw_text.as_bytes().to_vec(), mime_opt));
      }
    }
  }
  if bytes.len() <= max_bytes {
    let detected = detect_mime_from_magic(&bytes).map(ToString::to_string);
    return Some((bytes, detected));
  }
  None
}
pub(super) fn is_muse_idle_activity(code: &str) -> bool {
  matches!(
    code,
    "" | "idle"
      | "ready"
      | "done"
      | "completed"
      | "finished"
      | "stopped"
      | "error"
      | "failed"
      | "available"
      | "standby"
      | "online"
      | "sleeping"
      | "waiting_for_user"
      | "waiting_input"
  )
}

pub(super) fn is_muse_waiting_activity(code: &str) -> bool {
  matches!(
    code,
    "waiting_for_subagents"
      | "waiting_subagent"
      | "running_tool"
      | "executing"
      | "tool_use"
      | "tool_call"
      | "subagent_running"
      | "thinking"
      | "working"
      | "processing"
      | "planning"
      | "rendering"
      | "generating"
      | "queued"
      | "busy"
      | "searching"
      | "reading"
      | "writing"
      | "browsing"
      | "running"
  )
}

pub(super) fn is_muse_active_activity(code: &str) -> bool {
  !code.is_empty() && !is_muse_idle_activity(code)
}

pub(super) fn is_muse_terminal_tool_event(ev_low: &str) -> bool {
  [
    "result", "done", "complete", "finish", "end", "error", "fail", "cancel",
  ]
  .iter()
  .any(|kw| ev_low.contains(kw))
}

pub(super) fn is_muse_subagent_event(ev: &Value, payload: &Value) -> bool {
  for container in [ev, payload] {
    for key in ["stream_lane", "transcript_surface"] {
      if container
        .get(key)
        .and_then(|v| v.as_str())
        .is_some_and(|s| s.trim().eq_ignore_ascii_case("subagent"))
      {
        return true;
      }
    }
  }
  false
}

pub(super) fn normalize_muse_daemon_rel_path(raw: &str) -> Option<String> {
  let trimmed = raw.trim();
  if trimmed.is_empty() || trimmed.len() > 4096 || trimmed.contains('\\') || trimmed.contains('\0')
  {
    return None;
  }
  let mut path_str = if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
    url::Url::parse(trimmed)
      .ok()
      .map(|u| u.path().to_string())?
  } else if let Some(rest) = trimmed.strip_prefix("sandbox://") {
    rest.split(['?', '#']).next().unwrap_or(rest).to_string()
  } else {
    trimmed
      .split(['?', '#'])
      .next()
      .unwrap_or(trimmed)
      .to_string()
  };
  for marker in ["/fs/raw/", "fs/raw/", "/media/raw/", "media/raw/"] {
    if let Some(pos) = path_str.find(marker) {
      path_str = path_str[pos + marker.len()..].to_string();
      break;
    }
  }
  if let Some(rest) = path_str.strip_prefix("/home/hatch/workspace/") {
    path_str = format!("workspace/{rest}");
  } else if let Some(rest) = path_str.strip_prefix("/home/hatch/") {
    path_str = format!("workspace/{}", rest.trim_start_matches('/'));
  }
  let rel = path_str.trim_start_matches('/').to_string();
  if rel.is_empty()
    || rel
      .split('/')
      .any(|seg| seg.is_empty() || seg == "." || seg == "..")
  {
    return None;
  }
  Some(rel)
}

pub(super) fn parse_muse_transcript(raw: Option<&Value>) -> Option<Value> {
  let val = raw?;
  if val.is_object() {
    Some(val.clone())
  } else if let Some(s) = val.as_str() {
    serde_json::from_str::<Value>(s)
      .ok()
      .filter(|v| v.is_object())
  } else {
    None
  }
}

pub(super) fn is_review_pending(code: &str) -> bool {
  matches!(
    code.trim().to_ascii_lowercase().as_str(),
    "needs_review" | "pending_review" | "waiting_review" | "review_required"
  )
}

pub(super) fn muse_message_done_has_pending_work(payload: &Value) -> bool {
  if ["status", "stop_reason", "finish_reason"]
    .iter()
    .any(|key| payload[key].as_str().is_some_and(is_review_pending))
  {
    return true;
  }
  let stop_reason = payload
    .get("stop_reason")
    .or_else(|| payload.get("finish_reason"))
    .and_then(|v| v.as_str())
    .map(|s| s.trim().to_ascii_lowercase())
    .unwrap_or_default();
  if matches!(
    stop_reason.as_str(),
    "tool_use" | "tool_calls" | "requires_action" | "approval"
  ) {
    return true;
  }
  let status = payload
    .get("status")
    .and_then(|v| v.as_str())
    .map(|s| s.trim().to_ascii_lowercase())
    .unwrap_or_default();
  if matches!(
    status.as_str(),
    "waiting_approval" | "pending_approval" | "in_progress" | "running"
  ) {
    return true;
  }
  if payload
    .get("actions")
    .and_then(|v| v.as_array())
    .is_some_and(|a| !a.is_empty())
  {
    return true;
  }
  if payload
    .get("background_job_id")
    .and_then(|v| v.as_str())
    .is_some_and(|s| !s.trim().is_empty())
    || payload
      .get("is_background")
      .and_then(|v| v.as_bool())
      .unwrap_or(false)
  {
    return true;
  }
  if payload
    .get("placeholders")
    .and_then(|v| v.as_array())
    .is_some_and(|arr| {
      arr.iter().any(|p| {
        let pstatus = p
          .get("status")
          .and_then(|v| v.as_str())
          .unwrap_or("")
          .trim()
          .to_ascii_lowercase();
        p.get("resolved").and_then(|v| v.as_bool()) == Some(false)
          || matches!(
            pstatus.as_str(),
            "pending" | "running" | "in_progress" | "generating" | "loading"
          )
      })
    })
  {
    return true;
  }
  if let Some(transcript) = parse_muse_transcript(payload.get("transcript"))
    && let Some(msgs) = transcript.get("messages").and_then(|m| m.as_array())
  {
    for m in msgs.iter().rev() {
      if m.get("role").and_then(|r| r.as_str()) == Some("assistant") {
        if let Some(parts) = m.get("content").and_then(|c| c.as_array())
          && parts.iter().any(|p| {
            let ptype = p
              .get("type")
              .and_then(|v| v.as_str())
              .unwrap_or("")
              .to_ascii_lowercase();
            let pstatus = p
              .get("status")
              .and_then(|v| v.as_str())
              .unwrap_or("")
              .trim()
              .to_ascii_lowercase();
            if ptype == "task_approval" {
              return !crate::approval::is_terminal_status(&pstatus)
                || p.get("pending").is_some_and(|v| v != false);
            }
            if matches!(
              ptype.as_str(),
              "approval" | "permission" | "egress_approval" | "pending_review"
            ) || is_review_pending(&pstatus)
              || (ptype == "review" && pstatus == "pending")
            {
              return true;
            }
            if matches!(ptype.as_str(), "tool_use" | "tool_call" | "sub_agent") {
              let has_result = p.get("result").is_some_and(|v| !v.is_null());
              let is_terminal_status = matches!(
                pstatus.as_str(),
                "completed" | "done" | "succeeded" | "success" | "failed" | "error" | "cancelled"
              );
              let explicit_pending =
                matches!(pstatus.as_str(), "running" | "pending" | "in_progress");
              return explicit_pending || (!has_result && !is_terminal_status);
            }
            false
          })
        {
          return true;
        }
        break;
      }
    }
  }
  false
}

pub(super) fn percent_encode_path_segment(input: &str) -> String {
  let mut out = String::with_capacity(input.len());
  for b in input.as_bytes() {
    match b {
      b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(*b as char),
      _ => {
        out.push('%');
        out.push_str(&format!("{b:02X}"));
      }
    }
  }
  out
}

pub(super) fn detect_mime_from_magic(bytes: &[u8]) -> Option<&'static str> {
  if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
    Some("image/png")
  } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
    Some("image/jpeg")
  } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
    Some("image/webp")
  } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
    Some("image/gif")
  } else if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
    Some("video/mp4")
  } else if bytes.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
    Some("video/webm")
  } else if bytes.starts_with(b"ID3")
    || (bytes.len() >= 2 && bytes[0] == 0xFF && (bytes[1] & 0xE0) == 0xE0)
  {
    Some("audio/mpeg")
  } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
    Some("audio/wav")
  } else if bytes.starts_with(b"OggS") {
    Some("audio/ogg")
  } else if bytes.starts_with(b"%PDF-") {
    Some("application/pdf")
  } else {
    None
  }
}

#[derive(Debug, Clone)]
pub(super) enum MuseMediaSource {
  DataUrl(String),
  DaemonPath(String),
  HttpUrl(String),
}

#[derive(Debug, Clone)]
pub(super) struct MuseMediaCandidate {
  pub(super) dedup_key: String,
  pub(super) kind: String,
  pub(super) mime_type: Option<String>,
  pub(super) name: Option<String>,
  pub(super) source: MuseMediaSource,
  pub(super) fallback_http_url: Option<String>,
}

pub(super) fn non_empty_json_str(v: Option<&Value>) -> Option<String> {
  v.and_then(|val| val.as_str())
    .map(str::trim)
    .filter(|s| !s.is_empty())
    .map(ToString::to_string)
}

pub(super) fn infer_mime_from_ext(name_or_path: &str) -> Option<&'static str> {
  let clean = name_or_path
    .split(['?', '#'])
    .next()
    .unwrap_or(name_or_path);
  let ext = clean
    .rsplit_once('.')
    .map(|(_, e)| e.to_ascii_lowercase())?;
  match ext.as_str() {
    "png" => Some("image/png"),
    "jpg" | "jpeg" => Some("image/jpeg"),
    "webp" => Some("image/webp"),
    "gif" => Some("image/gif"),
    "svg" => Some("image/svg+xml"),
    "mp4" | "m4v" => Some("video/mp4"),
    "webm" => Some("video/webm"),
    "mov" => Some("video/quicktime"),
    "mp3" => Some("audio/mpeg"),
    "wav" => Some("audio/wav"),
    "ogg" => Some("audio/ogg"),
    "m4a" => Some("audio/mp4"),
    "pdf" => Some("application/pdf"),
    _ => None,
  }
}

pub(super) fn is_muse_daemon_ref_str(raw: &str) -> bool {
  raw.starts_with("sandbox://")
    || raw.contains("/fs/raw/")
    || raw.contains("/media/raw/")
    || raw.starts_with("/home/hatch/")
    || raw.starts_with("workspace/")
    || (raw.starts_with('/') && !raw.starts_with("//"))
}

pub(super) fn is_muse_user_uploaded_path(path: &str) -> bool {
  let check = |s: &str| {
    s.trim()
      .trim_start_matches('/')
      .to_ascii_lowercase()
      .starts_with("workspace/user/files/")
  };
  if check(path) {
    return true;
  }
  normalize_muse_daemon_rel_path(path)
    .as_deref()
    .is_some_and(check)
}

pub(super) fn filter_out_muse_uploaded_candidates(
  cands: Vec<MuseMediaCandidate>,
  uploaded_paths: &HashSet<String>,
) -> Vec<MuseMediaCandidate> {
  cands
    .into_iter()
    .filter(|cand| match &cand.source {
      MuseMediaSource::DaemonPath(p) => {
        if is_muse_user_uploaded_path(p) {
          return false;
        }
        let norm = p.trim().trim_start_matches('/');
        !uploaded_paths
          .iter()
          .any(|u| u.trim().trim_start_matches('/').eq_ignore_ascii_case(norm))
      }
      _ => true,
    })
    .collect()
}

pub(super) fn push_or_update_muse_candidate(
  out: &mut Vec<MuseMediaCandidate>,
  seen: &mut HashMap<String, usize>,
  cand: MuseMediaCandidate,
) {
  if let Some(&idx) = seen.get(&cand.dedup_key) {
    let existing = &mut out[idx];
    if existing.fallback_http_url.is_none() {
      existing.fallback_http_url = cand.fallback_http_url;
    }
    if existing.mime_type.is_none() {
      existing.mime_type = cand.mime_type;
    }
    if existing.name.is_none() {
      existing.name = cand.name;
    }
    if existing.kind == "file" && cand.kind != "file" {
      existing.kind = cand.kind;
    }
    return;
  }
  seen.insert(cand.dedup_key.clone(), out.len());
  out.push(cand);
}

pub(super) fn push_daemon_candidate_from_path_with_fallback(
  out: &mut Vec<MuseMediaCandidate>,
  seen: &mut HashMap<String, usize>,
  raw_path: &str,
  hinted_type: Option<&str>,
  hinted_mime: Option<&str>,
  hinted_name: Option<&str>,
  fallback_http_url: Option<String>,
) {
  let Some(rel) = normalize_muse_daemon_rel_path(raw_path) else {
    return;
  };
  let mime = hinted_mime
    .map(ToString::to_string)
    .or_else(|| infer_mime_from_ext(&rel).map(ToString::to_string));
  let inferred = classify_media_kind(&rel, mime.as_deref(), hinted_name);
  let kind = if inferred == "file" {
    match hinted_type.map(|s| s.to_ascii_lowercase()).as_deref() {
      Some("image") | Some("media") => "image",
      Some("video") => "video",
      Some("audio") => "audio",
      _ => inferred,
    }
  } else {
    inferred
  }
  .to_string();
  let dedup_key = format!("daemon:{rel}");
  push_or_update_muse_candidate(
    out,
    seen,
    MuseMediaCandidate {
      dedup_key,
      kind,
      mime_type: mime,
      name: hinted_name.map(ToString::to_string).or_else(|| {
        rel
          .rsplit('/')
          .next()
          .filter(|s| !s.is_empty())
          .map(ToString::to_string)
      }),
      source: MuseMediaSource::DaemonPath(rel),
      fallback_http_url,
    },
  );
}

pub(super) fn push_daemon_candidate_from_path(
  out: &mut Vec<MuseMediaCandidate>,
  seen: &mut HashMap<String, usize>,
  raw_path: &str,
  hinted_type: Option<&str>,
  hinted_mime: Option<&str>,
  hinted_name: Option<&str>,
) {
  push_daemon_candidate_from_path_with_fallback(
    out,
    seen,
    raw_path,
    hinted_type,
    hinted_mime,
    hinted_name,
    None,
  );
}

pub(super) fn parse_maybe_json_value(v: &Value) -> Option<Value> {
  match v {
    Value::Object(_) | Value::Array(_) => Some(v.clone()),
    Value::String(s) => {
      let t = s.trim();
      if t.starts_with('{') || t.starts_with('[') {
        serde_json::from_str::<Value>(t).ok()
      } else {
        None
      }
    }
    _ => None,
  }
}

pub(super) fn extract_variants_from_media_obj(
  v: &Value,
) -> (Option<String>, Option<String>, Option<String>) {
  let Some(parsed) = parse_maybe_json_value(v) else {
    return (None, None, None);
  };
  let Some(obj) = parsed.as_object() else {
    return (None, None, None);
  };
  if let Some(inner_media) = obj.get("media") {
    let inner = extract_variants_from_media_obj(inner_media);
    if inner.0.is_some() {
      return inner;
    }
  }
  let mime = non_empty_json_str(
    obj
      .get("mime_type")
      .or_else(|| obj.get("media_type"))
      .or_else(|| obj.get("content_type"))
      .or_else(|| obj.get("mimeType")),
  );
  let path_hint = non_empty_json_str(obj.get("path"));
  let best_url = obj.get("variants").and_then(|var| {
    non_empty_json_str(var.get("original"))
      .or_else(|| non_empty_json_str(var.get("thumbnail")))
      .filter(|u| u.starts_with("https://") || u.starts_with("http://"))
  });
  (best_url, mime, path_hint)
}

pub(super) fn extract_variants_for_node(
  map: &serde_json::Map<String, Value>,
) -> (Option<String>, Option<String>, Option<String>) {
  if let Some(var) = map.get("variants")
    && let Some(u) = non_empty_json_str(var.get("original"))
      .or_else(|| non_empty_json_str(var.get("thumbnail")))
      .filter(|u| u.starts_with("https://") || u.starts_with("http://"))
  {
    return (Some(u), None, None);
  }
  for k in ["media", "metadata"] {
    if let Some(child) = map.get(k) {
      let res = extract_variants_from_media_obj(child);
      if res.0.is_some() {
        return res;
      }
    }
  }
  (None, None, None)
}

pub(super) fn extract_media_paths_from_metadata_output(
  val: &Value,
  out: &mut Vec<MuseMediaCandidate>,
  seen: &mut HashMap<String, usize>,
  depth: u8,
) {
  if depth > 3 {
    return;
  }
  let parsed_owned;
  let obj = if val.is_object() {
    val
  } else if let Some(s) = val.as_str() {
    let Ok(v) = serde_json::from_str::<Value>(s) else {
      return;
    };
    parsed_owned = v;
    if !parsed_owned.is_object() {
      return;
    }
    &parsed_owned
  } else {
    return;
  };

  let mtype = obj
    .get("media_type")
    .and_then(|v| v.as_str())
    .unwrap_or("image");
  if let Some(arr) = obj.get("media_paths").and_then(|v| v.as_array()) {
    for item in arr {
      if let Some(p) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
        push_daemon_candidate_from_path(out, seen, p, Some(mtype), None, None);
      }
    }
  }
  for k in ["output", "stdout"] {
    if let Some(child) = obj.get(k) {
      extract_media_paths_from_metadata_output(child, out, seen, depth + 1);
    }
  }
}

pub(super) fn is_hex16_image_filename(segment: &str) -> Option<(String, String)> {
  let clean = segment.trim();
  if clean.is_empty()
    || clean.contains(char::is_whitespace)
    || clean.contains(']')
    || clean.contains('[')
  {
    return None;
  }
  let base = clean.rsplit('/').next().unwrap_or(clean);
  let (stem, ext) = base.rsplit_once('.')?;
  let ext_low = ext.to_ascii_lowercase();
  if !matches!(
    ext_low.as_str(),
    "png"
      | "jpg"
      | "jpeg"
      | "gif"
      | "webp"
      | "heic"
      | "heif"
      | "avif"
      | "svg"
      | "mp4"
      | "mov"
      | "webm"
      | "m4v"
  ) {
    return None;
  }
  if stem.len() >= 16 && stem.bytes().all(|b| b.is_ascii_hexdigit()) {
    let short = format!("{}.{}", &stem[..8], ext_low);
    return Some((clean.to_string(), short));
  }
  None
}

pub(super) fn parse_muse_bracket_tag(inner: &str) -> Option<MuseMediaCandidate> {
  let trimmed = inner.trim();
  if trimmed.len() < 4 {
    return None;
  }
  let low = trimmed.to_ascii_lowercase();
  if low.starts_with("image:") || low.starts_with("video:") || low.starts_with("audio:") {
    let (prefix_len, fallback_kind) = if low.starts_with("image:") {
      (6, "image")
    } else if low.starts_with("video:") {
      (6, "video")
    } else {
      (6, "audio")
    };
    let rest = trimmed[prefix_len..].trim();
    let mut parts = rest.split_whitespace();
    let mime = parts.next()?.trim();
    let path_str = parts.next()?.trim();
    let expected_prefix = format!("{fallback_kind}/");
    if !mime.to_ascii_lowercase().starts_with(&expected_prefix) || path_str.is_empty() {
      return None;
    }
    if path_str.starts_with("https://") || path_str.starts_with("http://") {
      return Some(MuseMediaCandidate {
        dedup_key: format!("url:{path_str}"),
        kind: fallback_kind.to_string(),
        mime_type: Some(mime.to_string()),
        name: path_str.rsplit('/').next().map(ToString::to_string),
        source: MuseMediaSource::HttpUrl(path_str.to_string()),
        fallback_http_url: None,
      });
    }
    let rel = normalize_muse_daemon_rel_path(path_str)?;
    let name = is_hex16_image_filename(&rel)
      .map(|(_, short)| short)
      .or_else(|| {
        rel
          .rsplit('/')
          .next()
          .filter(|s| !s.is_empty())
          .map(ToString::to_string)
      });
    return Some(MuseMediaCandidate {
      dedup_key: format!("daemon:{rel}"),
      kind: fallback_kind.to_string(),
      mime_type: Some(mime.to_string()),
      name,
      source: MuseMediaSource::DaemonPath(rel),
      fallback_http_url: None,
    });
  }
  if low.starts_with("file:") {
    let rest = trimmed[5..].trim();
    let mut parts = rest.split_whitespace();
    let mime = parts.next()?.trim();
    let path_str = parts.next()?.trim();
    if path_str.is_empty() {
      return None;
    }
    let kind = classify_media_kind(path_str, Some(mime), None).to_string();
    if path_str.starts_with("https://") || path_str.starts_with("http://") {
      return Some(MuseMediaCandidate {
        dedup_key: format!("url:{path_str}"),
        kind,
        mime_type: Some(mime.to_string()),
        name: path_str.rsplit('/').next().map(ToString::to_string),
        source: MuseMediaSource::HttpUrl(path_str.to_string()),
        fallback_http_url: None,
      });
    }
    let rel = normalize_muse_daemon_rel_path(path_str)?;
    return Some(MuseMediaCandidate {
      dedup_key: format!("daemon:{rel}"),
      kind,
      mime_type: Some(mime.to_string()),
      name: rel
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .map(ToString::to_string),
      source: MuseMediaSource::DaemonPath(rel),
      fallback_http_url: None,
    });
  }
  if let Some((path_str, short_name)) = is_hex16_image_filename(trimmed) {
    let rel = normalize_muse_daemon_rel_path(&path_str)?;
    let mime = infer_mime_from_ext(&rel).unwrap_or("image/png").to_string();
    let kind = classify_media_kind(&rel, Some(&mime), Some(&short_name)).to_string();
    return Some(MuseMediaCandidate {
      dedup_key: format!("daemon:{rel}"),
      kind,
      mime_type: Some(mime),
      name: Some(short_name),
      source: MuseMediaSource::DaemonPath(rel),
      fallback_http_url: None,
    });
  }
  None
}

pub(super) fn collect_muse_bracket_media_tags(text: &str) -> Vec<MuseMediaCandidate> {
  let mut out = Vec::new();
  let mut seen: HashMap<String, usize> = HashMap::new();
  let bytes = text.as_bytes();
  let mut i = 0usize;
  while i < bytes.len() {
    if bytes[i] == b'['
      && (i == 0 || bytes[i - 1] != b'!')
      && let Some(rel_end) = text[i + 1..].find(']')
    {
      let end = i + 1 + rel_end;
      let inner = &text[i + 1..end];
      let followed_by_paren = bytes.get(end + 1).copied() == Some(b'(');
      if !followed_by_paren
        && !inner.contains('\n')
        && !inner.contains('[')
        && let Some(cand) = parse_muse_bracket_tag(inner)
      {
        push_or_update_muse_candidate(&mut out, &mut seen, cand);
        i = end + 1;
        continue;
      }
    }
    if let Some(ch) = text[i..].chars().next() {
      i += ch.len_utf8();
    } else {
      break;
    }
  }
  out
}

pub(super) fn collect_muse_media_recursive(
  node: &Value,
  depth: usize,
  out: &mut Vec<MuseMediaCandidate>,
  seen: &mut HashMap<String, usize>,
) {
  if depth > 16 || out.len() >= 32 {
    return;
  }
  match node {
    Value::Array(arr) => {
      for item in arr {
        collect_muse_media_recursive(item, depth + 1, out, seen);
      }
    }
    Value::Object(map) => {
      if non_empty_json_str(map.get("role"))
        .or_else(|| non_empty_json_str(map.get("sender")))
        .is_some_and(|r| r.eq_ignore_ascii_case("user"))
      {
        return;
      }
      let ptype = non_empty_json_str(map.get("type"))
        .or_else(|| non_empty_json_str(map.get("kind")))
        .unwrap_or_default()
        .to_ascii_lowercase();
      let (variant_url, variant_mime, variant_path) = extract_variants_for_node(map);
      let mime = non_empty_json_str(
        map
          .get("mime_type")
          .or_else(|| map.get("media_type"))
          .or_else(|| map.get("content_type"))
          .or_else(|| map.get("mimeType")),
      )
      .or(variant_mime);
      let name = non_empty_json_str(
        map
          .get("filename")
          .or_else(|| map.get("file_name"))
          .or_else(|| map.get("name"))
          .or_else(|| map.get("title"))
          .or_else(|| map.get("alt"))
          .or_else(|| map.get("label")),
      );

      if ptype == "tool_call"
        && let Some(res_val) = map.get("result")
        && let Some(meta_raw) = res_val.get("metadata")
      {
        let meta_owned = parse_maybe_json_value(meta_raw);
        let meta_ref = meta_owned.as_ref().unwrap_or(meta_raw);
        let ftype = non_empty_json_str(meta_ref.get("file_type"));
        if let Some(paths) = meta_ref.get("file_paths").and_then(|v| v.as_array()) {
          for p_val in paths {
            if let Some(p) = p_val.as_str().map(str::trim).filter(|s| !s.is_empty()) {
              push_daemon_candidate_from_path(out, seen, p, ftype.as_deref(), None, None);
            }
          }
        }
        if let Some(output_val) = meta_ref.get("output") {
          extract_media_paths_from_metadata_output(output_val, out, seen, 0);
        }
      }
      if ptype == "text"
        && let Some(txt) = map.get("text").and_then(|v| v.as_str())
      {
        for cand in collect_markdown_relative_daemon_images(txt) {
          push_or_update_muse_candidate(out, seen, cand);
        }
        for cand in collect_muse_bracket_media_tags(txt) {
          push_or_update_muse_candidate(out, seen, cand);
        }
        for cand in collect_plain_daemon_media_paths(txt) {
          push_or_update_muse_candidate(out, seen, cand);
        }
      }

      let raw_b64 = non_empty_json_str(
        map
          .get("data_base64")
          .or_else(|| map.get("b64_json"))
          .or_else(|| map.get("base64")),
      )
      .or_else(|| {
        let is_b64_typed = matches!(ptype.as_str(), "image" | "base64" | "video" | "audio")
          || mime.as_deref().is_some_and(|m| {
            m.starts_with("image/") || m.starts_with("video/") || m.starts_with("audio/")
          });
        if is_b64_typed {
          non_empty_json_str(map.get("data"))
        } else {
          None
        }
      })
      .or_else(|| {
        let src = map.get("source")?;
        let src_type = non_empty_json_str(src.get("type")).unwrap_or_default();
        if src_type.eq_ignore_ascii_case("base64") {
          non_empty_json_str(src.get("data"))
        } else {
          None
        }
      });
      let source_mime = map
        .get("source")
        .and_then(|s| non_empty_json_str(s.get("media_type").or_else(|| s.get("mime_type"))));
      let effective_mime = mime.or(source_mime);

      let url_field = non_empty_json_str(map.get("url"))
        .or_else(|| {
          map.get("image_url").and_then(|iu| match iu {
            Value::String(_) => non_empty_json_str(Some(iu)),
            Value::Object(_) => non_empty_json_str(iu.get("url")),
            _ => None,
          })
        })
        .or_else(|| non_empty_json_str(map.get("data_url")))
        .or_else(|| non_empty_json_str(map.get("href")))
        .or_else(|| non_empty_json_str(map.get("src")))
        .or_else(|| non_empty_json_str(map.get("uri")))
        .or_else(|| non_empty_json_str(map.get("file_url")))
        .or_else(|| non_empty_json_str(map.get("download_url")))
        .or_else(|| non_empty_json_str(map.get("media_url")))
        .or_else(|| non_empty_json_str(map.get("video_url")))
        .or_else(|| non_empty_json_str(map.get("audio_url")));

      let path_field = non_empty_json_str(
        map
          .get("path")
          .or_else(|| map.get("file_path"))
          .or_else(|| map.get("fs_path"))
          .or_else(|| map.get("local_path"))
          .or_else(|| map.get("relative_path"))
          .or_else(|| map.get("image_path"))
          .or_else(|| map.get("media_path"))
          .or_else(|| map.get("video_path"))
          .or_else(|| map.get("audio_path"))
          .or_else(|| map.get("output_path")),
      )
      .or(variant_path);

      let mut handled_source = false;
      if let Some(b64) = raw_b64 {
        let data_url = if b64.starts_with("data:") {
          b64
        } else {
          let m = effective_mime
            .as_deref()
            .or_else(|| name.as_deref().and_then(infer_mime_from_ext))
            .unwrap_or("image/png");
          format!("data:{m};base64,{b64}")
        };
        let kind =
          classify_media_kind(&data_url, effective_mime.as_deref(), name.as_deref()).to_string();
        let dedup_key = format!("data:{:x}", Sha256::digest(data_url.as_bytes()));
        push_or_update_muse_candidate(
          out,
          seen,
          MuseMediaCandidate {
            dedup_key,
            kind,
            mime_type: effective_mime.clone(),
            name: name.clone(),
            source: MuseMediaSource::DataUrl(data_url),
            fallback_http_url: variant_url.clone(),
          },
        );
        handled_source = true;
      }

      if !handled_source && let Some(u) = url_field {
        if u.starts_with("data:") {
          let kind =
            classify_media_kind(&u, effective_mime.as_deref(), name.as_deref()).to_string();
          let dedup_key = format!("data:{:x}", Sha256::digest(u.as_bytes()));
          push_or_update_muse_candidate(
            out,
            seen,
            MuseMediaCandidate {
              dedup_key,
              kind,
              mime_type: effective_mime.clone(),
              name: name.clone(),
              source: MuseMediaSource::DataUrl(u),
              fallback_http_url: variant_url.clone(),
            },
          );
          handled_source = true;
        } else if is_muse_daemon_ref_str(&u) {
          push_daemon_candidate_from_path_with_fallback(
            out,
            seen,
            &u,
            Some(&ptype),
            effective_mime.as_deref(),
            name.as_deref(),
            variant_url.clone(),
          );
          handled_source = true;
        } else if u.starts_with("https://") || u.starts_with("http://") {
          let inferred = classify_media_kind(&u, effective_mime.as_deref(), name.as_deref());
          let has_media_type = matches!(
            ptype.as_str(),
            "image"
              | "image_url"
              | "video"
              | "audio"
              | "file"
              | "file_ref"
              | "attachment"
              | "artifact"
              | "media"
          ) || map.get("image_url").is_some();
          let looks_download = u.to_ascii_lowercase().contains("/download")
            || u.to_ascii_lowercase().contains("download=1")
            || u.contains("media_grant=");
          if has_media_type || inferred != "file" || looks_download {
            let kind = if inferred == "file"
              && (ptype.starts_with("image") || map.get("image_url").is_some())
            {
              "image"
            } else if inferred == "file" && ptype == "video" {
              "video"
            } else if inferred == "file" && ptype == "audio" {
              "audio"
            } else {
              inferred
            }
            .to_string();
            let dedup_key = format!("url:{u}");
            push_or_update_muse_candidate(
              out,
              seen,
              MuseMediaCandidate {
                dedup_key,
                kind,
                mime_type: effective_mime.clone(),
                name: name.clone(),
                source: MuseMediaSource::HttpUrl(u),
                fallback_http_url: variant_url.clone(),
              },
            );
            handled_source = true;
          }
        }
      }

      if !handled_source && let Some(p) = path_field {
        let inferred = classify_media_kind(&p, effective_mime.as_deref(), name.as_deref());
        let is_media_ref = matches!(
          ptype.as_str(),
          "image" | "video" | "audio" | "file" | "file_ref" | "attachment" | "artifact" | "media"
        ) || inferred != "file"
          || map.get("image_path").is_some()
          || map.get("media_path").is_some()
          || map.get("video_path").is_some()
          || map.get("audio_path").is_some()
          || variant_url.is_some();
        if is_media_ref {
          push_daemon_candidate_from_path_with_fallback(
            out,
            seen,
            &p,
            Some(&ptype),
            effective_mime.as_deref(),
            name.as_deref(),
            variant_url.clone(),
          );
          handled_source = true;
        }
      }

      if !handled_source && let Some(vurl) = variant_url {
        let inferred = classify_media_kind(&vurl, effective_mime.as_deref(), name.as_deref());
        let kind = if inferred == "file" {
          if ptype == "video" {
            "video"
          } else if ptype == "audio" {
            "audio"
          } else {
            "image"
          }
        } else {
          inferred
        }
        .to_string();
        push_or_update_muse_candidate(
          out,
          seen,
          MuseMediaCandidate {
            dedup_key: format!("url:{vurl}"),
            kind,
            mime_type: effective_mime.clone(),
            name: name.clone(),
            source: MuseMediaSource::HttpUrl(vurl),
            fallback_http_url: None,
          },
        );
      }

      for key in [
        "payload",
        "content",
        "messages",
        "chat_events",
        "events",
        "resources",
        "attachments",
        "files",
        "media",
        "variants",
        "widgets",
        "placeholders",
        "transcript",
        "items",
        "images",
        "videos",
        "video",
        "audios",
        "audio",
        "artifacts",
        "tool_result",
        "tool_call",
        "tool_calls",
        "result",
        "output",
        "part",
        "parts",
        "block",
        "blocks",
        "elements",
        "entries",
        "attachment",
        "file",
        "image",
        "data",
        "message",
        "delta",
        "metadata",
      ] {
        if let Some(child) = map.get(key) {
          if let Some(parsed_str) = child.as_str().and_then(|s| {
            let t = s.trim();
            if t.starts_with('{') || t.starts_with('[') {
              serde_json::from_str::<Value>(t).ok()
            } else {
              None
            }
          }) {
            collect_muse_media_recursive(&parsed_str, depth + 1, out, seen);
          } else {
            collect_muse_media_recursive(child, depth + 1, out, seen);
          }
        }
      }
    }
    _ => {}
  }
}

pub(super) fn collect_muse_media_candidates(root: &Value) -> Vec<MuseMediaCandidate> {
  let mut out = Vec::new();
  let mut seen = HashMap::new();
  collect_muse_media_recursive(root, 0, &mut out, &mut seen);
  out
}

pub(super) fn collect_markdown_relative_daemon_images(text: &str) -> Vec<MuseMediaCandidate> {
  let mut out = Vec::new();
  let mut seen: HashMap<String, usize> = HashMap::new();
  let bytes = text.as_bytes();
  let mut i = 0usize;
  while i + 3 < bytes.len() {
    let is_image = bytes[i] == b'!' && bytes[i + 1] == b'[';
    let is_link = bytes[i] == b'[' && (i == 0 || bytes[i - 1] != b'!');
    if is_image || is_link {
      let label_start = if is_image { i + 2 } else { i + 1 };
      if let Some(close_bracket) = text[label_start..].find("](") {
        let label = text[label_start..label_start + close_bracket].trim();
        if !label.contains('\n') {
          let url_start = label_start + close_bracket + 2;
          if let Some(close_paren) = text[url_start..].find(')') {
            let target = text[url_start..url_start + close_paren]
              .split_whitespace()
              .next()
              .unwrap_or("")
              .trim_matches(['<', '>']);
            if is_muse_daemon_ref_str(target) {
              let inferred = classify_media_kind(
                target,
                None,
                if label.is_empty() { None } else { Some(label) },
              );
              if is_image
                || target.contains("/fs/raw/")
                || target.contains("/media/raw/")
                || target.starts_with("sandbox://")
                || inferred != "file"
              {
                let hinted = if is_image && inferred == "file" {
                  Some("image")
                } else {
                  None
                };
                push_daemon_candidate_from_path(
                  &mut out,
                  &mut seen,
                  target,
                  hinted,
                  None,
                  if label.is_empty() { None } else { Some(label) },
                );
              }
            }
            i = url_start + close_paren + 1;
            continue;
          }
        }
      }
    }
    i += 1;
  }
  out
}

pub(super) fn collect_plain_daemon_media_paths(text: &str) -> Vec<MuseMediaCandidate> {
  let mut out = Vec::new();
  let mut seen: HashMap<String, usize> = HashMap::new();
  for raw_tok in text.split(|c: char| {
    c.is_whitespace()
      || matches!(
        c,
        '`' | '"' | '\'' | '(' | ')' | '<' | '>' | '[' | ']' | ',' | ';'
      )
  }) {
    let tok = raw_tok.trim();
    if tok.len() < 8 {
      continue;
    }
    let starts_daemon = tok.starts_with("workspace/")
      || tok.starts_with("/workspace/")
      || tok.starts_with("/home/hatch/")
      || tok.starts_with("sandbox://")
      || tok.starts_with("/fs/raw/")
      || tok.starts_with("/media/raw/");
    if !starts_daemon {
      continue;
    }
    let ext = tok
      .split(['?', '#'])
      .next()
      .unwrap_or(tok)
      .rsplit_once('.')
      .map(|(_, e)| e.to_ascii_lowercase());
    if !matches!(
      ext.as_deref(),
      Some("mp4" | "mov" | "webm" | "m4v" | "png" | "jpg" | "jpeg" | "webp" | "gif")
    ) {
      continue;
    }
    if is_muse_user_uploaded_path(tok) {
      continue;
    }
    push_daemon_candidate_from_path(&mut out, &mut seen, tok, None, None, None);
  }
  out
}

pub(super) fn should_strip_bracket_media_tag(inner: &str) -> bool {
  if inner.contains('\n') || inner.contains('[') {
    return false;
  }
  let low = inner.trim().to_ascii_lowercase();
  if low.starts_with("image:")
    || low.starts_with("video:")
    || low.starts_with("audio:")
    || low.starts_with("file:")
  {
    return true;
  }
  is_hex16_image_filename(inner).is_some()
}

pub(super) fn strip_muse_sandbox_markdown_placeholders(text: &str) -> String {
  let mut out = String::with_capacity(text.len());
  let bytes = text.as_bytes();
  let mut i = 0usize;
  while i < bytes.len() {
    if i + 2 < bytes.len()
      && bytes[i] == b'!'
      && bytes[i + 1] == b'['
      && let Some(close_bracket) = text[i + 2..].find("](")
    {
      let label = &text[i + 2..i + 2 + close_bracket];
      if !label.contains('\n') {
        let url_start = i + 2 + close_bracket + 2;
        if let Some(close_paren) = text[url_start..].find(')') {
          let target = text[url_start..url_start + close_paren].trim();
          if target.starts_with("sandbox://")
            || target.starts_with("/fs/raw/")
            || target.starts_with("/media/raw/")
            || target.starts_with("workspace/")
          {
            i = url_start + close_paren + 1;
            continue;
          }
        }
      }
    }
    if bytes[i] == b'['
      && (i == 0 || bytes[i - 1] != b'!')
      && let Some(rel_end) = text[i + 1..].find(']')
    {
      let end = i + 1 + rel_end;
      let inner = &text[i + 1..end];
      let followed_by_paren = bytes.get(end + 1).copied() == Some(b'(');
      if !followed_by_paren && should_strip_bracket_media_tag(inner) {
        i = end + 1;
        continue;
      }
    }
    if let Some(ch) = text[i..].chars().next() {
      out.push(ch);
      i += ch.len_utf8();
    } else {
      break;
    }
  }
  let mut collapsed = out;
  while collapsed.contains("\n\n\n") {
    collapsed = collapsed.replace("\n\n\n", "\n\n");
  }
  collapsed.trim().to_string()
}
pub(super) fn muse_field<'a>(entry: &'a Value, key: &str) -> Option<&'a str> {
  [entry, entry.get("payload").unwrap_or(&Value::Null)]
    .into_iter()
    .filter_map(|v| v.get(key)?.as_str().map(str::trim))
    .find(|s| !s.is_empty())
}

pub(super) fn muse_event_name(entry: &Value) -> &str {
  muse_field(entry, "event")
    .or_else(|| muse_field(entry, "event_name"))
    .unwrap_or("")
}

pub(super) fn history_entry_role(entry: &Value) -> String {
  let event = muse_event_name(entry);
  let role = muse_field(entry, "role")
    .or_else(|| (!event.is_empty()).then_some(event))
    .or_else(|| muse_field(entry, "type"))
    .unwrap_or("")
    .to_ascii_lowercase();
  if event.eq_ignore_ascii_case("message.user") || role.ends_with(".user") {
    "user".to_string()
  } else if role.ends_with(".assistant") {
    "assistant".to_string()
  } else {
    role
  }
}

pub(super) fn muse_origin(entry: &Value) -> Option<&str> {
  let payload = entry.get("payload").unwrap_or(entry);
  payload
    .pointer("/chat_context/device_id")
    .or_else(|| payload.pointer("/metadata/client_device_id"))
    .and_then(Value::as_str)
    .map(str::trim)
    .filter(|s| !s.is_empty())
}

pub(super) fn muse_execution_id(entry: &Value) -> Option<&str> {
  entry
    .get("payload")
    .unwrap_or(entry)
    .pointer("/metadata/root_message_execution_id")
    .and_then(Value::as_str)
    .map(str::trim)
    .filter(|s| !s.is_empty())
}

pub(super) fn muse_meta_str<'a>(entry: &'a Value, path: &str) -> Option<&'a str> {
  entry
    .get("payload")
    .and_then(|p| p.pointer(path))
    .or_else(|| entry.pointer(path))
    .and_then(Value::as_str)
    .map(str::trim)
    .filter(|s| !s.is_empty())
}

pub(super) fn muse_user_matches(entry: &Value, node: &str) -> bool {
  !node.is_empty()
    && [
      muse_field(entry, "node_id"),
      muse_field(entry, "client_node_id"),
      muse_field(entry, "request_id"),
      muse_origin(entry),
      muse_field(entry, "message_id"),
      muse_field(entry, "id"),
      muse_meta_str(entry, "/metadata/node_id"),
      muse_meta_str(entry, "/metadata/client_node_id"),
    ]
    .into_iter()
    .any(|cand| cand == Some(node))
}

pub(super) fn muse_history_entries_sorted<'a>(hist_val: &'a Value) -> Vec<&'a Value> {
  let root = hist_val
    .get("data")
    .or_else(|| hist_val.get("result"))
    .unwrap_or(hist_val);
  let Some(arr) = root
    .get("chat_events")
    .or_else(|| root.get("messages"))
    .or_else(|| root.get("items"))
    .unwrap_or(root)
    .as_array()
  else {
    return Vec::new();
  };
  let mut entries: Vec<&'a Value> = arr.iter().collect();
  let seqs: Vec<i64> = entries
    .iter()
    .filter_map(|e| e.get("seq").and_then(Value::as_i64))
    .collect();
  if seqs.len() == entries.len() {
    entries.sort_by_key(|e| e.get("seq").and_then(Value::as_i64).unwrap_or(i64::MAX));
  }
  entries
}
pub(super) fn extract_muse_media_from_entries(entries: &[&Value]) -> Vec<MuseMediaCandidate> {
  let mut out = Vec::new();
  let mut seen: HashMap<String, usize> = HashMap::new();
  for entry in entries {
    for cand in collect_muse_media_candidates(entry) {
      push_or_update_muse_candidate(&mut out, &mut seen, cand);
    }
    let payload = entry.get("payload").unwrap_or(entry);
    for container in [*entry, payload] {
      for dt_key in ["display_text", "content"] {
        if let Some(dt) = container.get(dt_key).and_then(|v| v.as_str()) {
          for cand in collect_markdown_relative_daemon_images(dt) {
            push_or_update_muse_candidate(&mut out, &mut seen, cand);
          }
          for cand in collect_muse_bracket_media_tags(dt) {
            push_or_update_muse_candidate(&mut out, &mut seen, cand);
          }
          for cand in collect_plain_daemon_media_paths(dt) {
            push_or_update_muse_candidate(&mut out, &mut seen, cand);
          }
        }
      }
    }
  }
  filter_out_muse_uploaded_candidates(out, &HashSet::new())
}
pub(super) fn extract_muse_value_text(val: &Value) -> Option<String> {
  if let Some(s) = val.as_str() {
    let trimmed = s.trim();
    if !trimmed.is_empty() {
      return Some(trimmed.to_string());
    }
    return None;
  }
  if let Some(arr) = val.as_array() {
    let mut parts = Vec::new();
    for item in arr {
      if let Some(obj) = item.as_object() {
        let block_type = obj
          .get("type")
          .and_then(|v| v.as_str())
          .unwrap_or("")
          .trim()
          .to_ascii_lowercase();
        if matches!(
          block_type.as_str(),
          "thinking" | "reasoning" | "tool_call" | "tool_use"
        ) {
          continue;
        }
        if let Some(t) = obj
          .get("text")
          .and_then(|v| v.as_str())
          .map(str::trim)
          .filter(|s| !s.is_empty())
        {
          parts.push(t.to_string());
        }
      } else if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(s.to_string());
      }
    }
    if !parts.is_empty() {
      return Some(parts.join("\n"));
    }
  }
  None
}
pub(super) fn muse_text_promises_async_media(text: &str) -> bool {
  let lower = text.trim().to_ascii_lowercase();
  if lower.is_empty() {
    return false;
  }
  const STRONG_KEYWORDS: &[&str] = &[
    "生成好我直接",
    "生成好后",
    "生成完成后",
    "做好了发给你",
    "做好发给你",
    "做好后发",
    "做完发",
    "好了发给你",
    "出片后",
    "渲染完",
    "发到这里",
    "发到会话",
    "开始生成",
    "开始渲染",
    "稍后发",
  ];
  const IN_PROGRESS: &[&str] = &[
    "这就生成",
    "这就去生成",
    "马上去生成",
    "我去生成",
    "先去生成",
    "正在生成",
    "正在为你生成",
    "正在给你生成",
    "正在渲染",
    "正在制作",
    "已开始制作视频",
    "已开始生成",
    "已开始渲染",
    "生成中",
    "渲染中",
    "排队中",
  ];
  let status = lower.trim_start_matches([' ', '…', '⏳']);
  let english = ["generating", "rendering", "queued"].iter().any(|word| {
    status.strip_prefix(word).is_some_and(|tail| {
      tail.is_empty()
        || tail.starts_with(['.', '…', '!', ','])
        || [
          " image",
          " video",
          " your ",
          " the image",
          " the video",
          " for processing",
        ]
        .iter()
        .any(|p| tail.starts_with(p))
    }) || [
      "i am ",
      "i'm ",
      "currently ",
      "your video is ",
      "your image is ",
    ]
    .iter()
    .any(|prefix| {
      status
        .strip_prefix(prefix)
        .is_some_and(|s| s.starts_with(word))
    })
  });
  let quoted = [
    "这个词",
    "意思是",
    "指的是",
    "一词",
    "翻译",
    "含义",
    "是什么意思",
    "的意思",
  ]
  .iter()
  .any(|w| lower.contains(w));
  if quoted {
    return false;
  }
  // A cancellation can refer to an older request. Compare the last explicit
  // action, so a later restart can still wait for its own output.
  let latest = |words: &[&str]| words.iter().filter_map(|word| lower.rfind(word)).max();
  let stopped = latest(&[
    "停止生成",
    "暂停生成",
    "取消生成",
    "不要生成",
    "不要再生成",
    "不再生成",
    "先别生成",
    "别再生成",
    "已停止",
    "已取消",
    "喊停",
    "先停",
    "stop generating",
    "stopped generating",
    "cancelled",
    "canceled",
    "cancel generation",
    "don't generate",
    "do not generate",
    "will not generate",
  ]);
  let active = latest(IN_PROGRESS);
  if stopped.is_some() {
    return active > stopped;
  }
  if english || active.is_some() {
    return true;
  }
  const CONDITIONAL: &[&str] = &[
    "如需",
    "如果需要",
    "如果你",
    "若是",
    "如果想要",
    "可以帮你",
    "可以为你",
    "可以给你",
    "我可以",
    "请告诉我",
    "随时告诉我",
    "let me know",
    "if you",
    "tell me",
  ];
  if latest(CONDITIONAL).is_some() {
    return false;
  }
  if latest(STRONG_KEYWORDS).is_some() {
    return true;
  }
  if latest(&[
    "已发你",
    "已发给你",
    "已为你",
    "已给你",
    "已经",
    "已生成",
    "已完成",
  ])
  .is_some()
  {
    return false;
  }
  const SOFT_KEYWORDS: &[&str] = &[
    "做好后我直接发",
    "做好后直接发",
    "生成好直接发",
    "生成完发",
    "稍后直接发",
    "发你 mp4",
    "发你mp4",
    "发给你 mp4",
    "发给你mp4",
    "直接生成",
    "给你生成",
    "为你生成",
    "重新生成",
    "will send",
    "i'll send",
  ];
  SOFT_KEYWORDS.iter().any(|kw| lower.contains(kw))
}

pub(super) fn format_isolated_session_start_body() -> String {
  serde_json::json!({
    "method": "/api/session/start",
    "params": {
      "origin": "fresh",
      "lifecycle": "persistent"
    }
  })
  .to_string()
}
pub(super) fn extract_url_path_lower(url: &str) -> String {
  let no_frag = url.split('#').next().unwrap_or(url);
  let no_query = no_frag.split('?').next().unwrap_or(no_frag);
  no_query.trim().to_ascii_lowercase()
}

pub(super) fn has_any_ext(s: &str, exts: &[&str]) -> bool {
  exts.iter().any(|ext| s.ends_with(ext))
}

pub(super) const IMAGE_EXTS: &[&str] = &[
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg", ".avif", ".heic", ".heif", ".ico",
  ".image",
];
pub(super) const VIDEO_EXTS: &[&str] = &[".mp4", ".webm", ".mov", ".m4v", ".mkv", ".avi"];
pub(super) const AUDIO_EXTS: &[&str] = &[".mp3", ".wav", ".ogg", ".m4a", ".aac", ".flac", ".opus"];
pub(super) const DOC_EXTS: &[&str] = &[
  ".txt",
  ".md",
  ".markdown",
  ".pdf",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".csv",
  ".tsv",
  ".json",
  ".xml",
  ".yaml",
  ".yml",
  ".log",
  ".html",
  ".htm",
  ".py",
  ".rs",
  ".ts",
  ".js",
  ".tsx",
  ".jsx",
  ".css",
  ".sql",
  ".sh",
  ".toml",
  ".ini",
  ".conf",
  ".rtf",
];
pub(super) const ARCHIVE_EXTS: &[&str] = &[
  ".zip", ".tar", ".gz", ".tgz", ".7z", ".rar", ".dmg", ".exe", ".apk", ".ipa",
];

pub fn classify_media_kind(url: &str, mime: Option<&str>, name: Option<&str>) -> &'static str {
  if let Some(m) = mime.map(str::trim).filter(|s| !s.is_empty()) {
    let low = m.to_ascii_lowercase();
    if low.starts_with("image/") {
      return "image";
    }
    if low.starts_with("video/") {
      return "video";
    }
    if low.starts_with("audio/") {
      return "audio";
    }
    if low.starts_with("text/")
      || low.contains("pdf")
      || low.contains("json")
      || low.contains("xml")
      || low.contains("yaml")
      || low.contains("csv")
      || low.contains("word")
      || low.contains("document")
      || low.contains("spreadsheet")
      || low.contains("excel")
      || low.contains("presentation")
      || low.contains("powerpoint")
      || low.contains("msword")
    {
      return "document";
    }
  }

  let url_low = url.trim().to_ascii_lowercase();
  if url_low.starts_with("data:image/") {
    return "image";
  }
  if url_low.starts_with("data:video/") {
    return "video";
  }
  if url_low.starts_with("data:audio/") {
    return "audio";
  }
  if url_low.starts_with("data:text/") || url_low.starts_with("data:application/pdf") {
    return "document";
  }

  let name_low = name
    .map(|s| s.trim().to_ascii_lowercase())
    .unwrap_or_default();
  let path_low = extract_url_path_lower(url);

  for cand in [name_low.as_str(), path_low.as_str()] {
    if has_any_ext(cand, IMAGE_EXTS) {
      return "image";
    }
    if has_any_ext(cand, VIDEO_EXTS) {
      return "video";
    }
    if has_any_ext(cand, AUDIO_EXTS) {
      return "audio";
    }
    if has_any_ext(cand, DOC_EXTS) {
      return "document";
    }
    if has_any_ext(cand, ARCHIVE_EXTS) {
      return "file";
    }
  }
  if url_low.contains("mime_type=video")
    || url_low.contains("/video/tos/")
    || url_low.contains("bytevod.com")
    || url_low.contains("douyinvod.com")
    || url_low.contains("vlabvod.com")
    || url_low.contains("flow-vod")
  {
    return "video";
  }
  if url_low.contains("mime_type=image")
    || url_low.contains("imagex")
    || url_low.contains("byteimg.com")
    || url_low.contains("image_skill")
  {
    return "image";
  }
  "file"
}
