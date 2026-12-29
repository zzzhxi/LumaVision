use crate::cookie_jar::CookieEntry;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::net::SocketAddrV4;
use std::path::PathBuf;
use tokio::sync::mpsc;

pub type Result<T> = std::result::Result<T, &'static str>;
pub type Events = mpsc::Sender<Result<String>>;
pub const GATEWAY: &str = "gateway_error";

pub async fn emit(tx: &Events, event: Value) -> Result<()> {
  tx.send(Ok(format!("{event}\n")))
    .await
    .map_err(|_| "cancelled")
}

#[derive(Default, Copy, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Submission {
  #[default]
  NotSubmitted,
  #[serde(rename = "submission_unknown")]
  Unknown,
  Submitted,
}

#[derive(Clone)]
pub struct Config {
  pub root: PathBuf,
  pub mock: Option<(SocketAddrV4, SocketAddrV4)>,
  pub single: u64,
  pub total: u64,
  pub timeout: std::time::Duration,
  pub group_readable: bool,
}

impl Config {
  pub fn is_mock(&self) -> bool {
    self.mock.is_some()
  }
}

pub fn valid_id(s: &str) -> bool {
  (1..=128).contains(&s.len())
    && s
      .bytes()
      .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Pending {
  pub session_id: String,
  pub request_node_id: String,
  pub ack_message_id: Option<String>,
  pub legacy_anchor: Option<String>,
  #[serde(default)]
  pub legacy_anchor_fallbacks: Vec<String>,
  pub known_media: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputAttachment {
  pub file: String,
  #[serde(default)]
  pub name: String,
  #[serde(default)]
  pub mime: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
  // Internal observation returned over authenticated IPC only, never accepted in JSON.
  #[serde(skip)]
  pub network_review: std::sync::Arc<std::sync::OnceLock<Value>>,
  #[serde(default)]
  pub turn_id: String,
  #[serde(default)]
  pub cookies: Vec<CookieEntry>,
  #[serde(default)]
  pub expected_cookie_rev: u64,
  #[serde(default)]
  pub title: String,
  #[serde(default)]
  pub session_id: String,
  #[serde(default)]
  pub request_node_id: String,
  #[serde(default)]
  pub text: String,
  #[serde(default)]
  pub attachments: Vec<InputAttachment>,
  #[serde(default)]
  pub pending_requests: Vec<Pending>,
  #[serde(default)]
  pub auto_approve_safe_tools: bool,
  pub approval_snapshot: Option<String>,
  pub approval_action: Option<String>,
  #[serde(default)]
  pub extra_danger_keywords: Vec<String>,
  pub proxy: Option<String>,
  #[serde(default)]
  pub timeout_ms: Option<u64>,
  #[serde(default)]
  pub probe_url: Option<String>,
  #[serde(default)]
  pub subscription_action_id: Option<String>,
  #[serde(default)]
  pub wake_vm: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaDetail {
  pub unlimited: bool,
  pub exhausted: bool,
  pub weekly_reset_at: Option<f64>,
  pub extra_balance: Option<f64>,
  pub plan_label: String,
  pub plan_value: String,
  pub plan_subtext: Option<String>,
  pub plan_used_percent: Option<u8>,
  pub extra_label: Option<String>,
  pub extra_value: Option<String>,
  pub extra_subtext: Option<String>,
  pub extra_used_percent: Option<u8>,
}
