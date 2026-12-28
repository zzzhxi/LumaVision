use crate::protocol_muse::noise::Socket;
use crate::{
  cookie_jar::Jar,
  output::Media,
  proxy_bridge::{self, Proxy},
  tls,
  types::*,
};
use futures_util::StreamExt;
use serde_json::{Value, json};
use std::net::IpAddr;
use tokio::net::TcpStream;
use tokio_tungstenite::{
  MaybeTlsStream, client_async, client_async_tls,
  tungstenite::{Error as WsError, client::IntoClientRequest},
};
use url::Url;

pub const DEFAULT_SUB_ACTION: &str = "40c985ea28ddf1a46e03882544f090568fddef8571";

enum Destination {
  Fixture {
    http: std::net::SocketAddrV4,
    noise: std::net::SocketAddrV4,
  },
  Live {
    probe_log: bool,
  },
}

pub struct Client<'a> {
  destination: Destination,
  http: reqwest::Client,
  proxy: Option<Proxy>,
  pub jar: Jar,
  events: &'a Events,
  vm_id: Option<String>,
}

pub fn status(code: u64) -> Result<()> {
  match code {
    200..=299 => Ok(()),
    401 => Err("auth_expired"),
    403 => Err("forbidden"),
    429 => Err("rate_limited"),
    _ => Err(GATEWAY),
  }
}

pub fn video_restriction(text: &str) -> Option<&'static str> {
  let s = text.to_ascii_lowercase();
  let has = |terms: &[&str]| terms.iter().any(|term| s.contains(term));
  if !has(&[
    "video",
    "视频",
    "media_daily_budget_exhausted",
    "media_weekly_budget_exhausted",
  ]) {
    return None;
  }
  if has(&[
    "region_blocked",
    "region_not_supported",
    "unsupported_region",
    "not available in your region",
    "not available in your country",
    "not supported in your region",
    "unavailable in your region",
    "unavailable in your country",
    "not supported in your country",
    "地区不支持",
    "地区不可用",
    "地区暂不可用",
    "地区限制",
  ]) {
    return Some("video_region_blocked");
  }
  if has(&[
    "concurrency",
    "rate limit",
    "rate_limit",
    "并发",
    "请求频率",
  ]) {
    return None;
  }
  if !has(&[
    "budget_exhausted",
    "budget_exceeded",
    "quota_exceeded",
    "quota exhausted",
    "quota has been exhausted",
    "daily_limit",
    "weekly_limit",
    "limit_exhausted",
    "quota_exhausted",
    "limit_reached",
    "limit_exceeded",
    "out of credits",
    "insufficient credits",
    "额度不足",
    "已用尽",
    "耗尽",
    "用完",
    "达到上限",
    "已达上限",
    "生成数量上限",
    "quota exceeded",
    "reached your",
    "video limit reached",
    "video generation limit reached",
    "weekly limit",
    "daily limit",
  ]) && s.trim() != "video_limit"
  {
    return None;
  }
  Some(
    if has(&[
      "weekly",
      "7 days",
      "7-day",
      "每周",
      "本周",
      "周额度",
      "7天",
      "7 天",
    ]) {
      "video_weekly_limit"
    } else if has(&[
      "daily",
      "today",
      "24 hour",
      "24-hour",
      "每天",
      "每日",
      "今日",
      "今天",
      "日额度",
      "24小时",
      "24 小时",
    ]) {
      "video_daily_limit"
    } else {
      "video_limit"
    },
  )
}

// A 429 alone usually means concurrency or request-rate throttling, not weekly quota depletion.
// Only classify as quota_exhausted when the upstream body carries explicit quota-depletion evidence.
// Never forward the upstream body to the caller or log it.
pub fn rate_limit_reason(body: &str) -> &'static str {
  let trimmed = body.trim();
  if trimmed.is_empty() || trimmed.starts_with('<') {
    return "rate_limited";
  }
  let mut texts: Vec<String> = Vec::new();
  if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
    for candidate in [
      value.get("code"),
      value.get("type"),
      value.get("error"),
      value.get("message"),
      value.pointer("/error/code"),
      value.pointer("/error/type"),
      value.pointer("/error/message"),
      value.pointer("/detail"),
    ]
    .into_iter()
    .flatten()
    {
      if let Some(s) = candidate.as_str() {
        texts.push(s.to_ascii_lowercase());
      }
    }
  } else {
    texts.push(trimmed.to_ascii_lowercase());
  }
  let mut video = None;
  for reason in texts.iter().filter_map(|s| video_restriction(s)) {
    if reason != "video_limit" {
      return reason;
    }
    video = Some(reason);
  }
  if let Some(reason) = video {
    return reason;
  }
  let is_quota = texts.iter().any(|s| {
    s.contains("quota_exhausted")
      || s.contains("out_of_credits")
      || s.contains("out of credits")
      || s.contains("insufficient_credits")
      || s.contains("insufficient credits")
      || s.contains("weekly_limit")
      || s.contains("weekly limit")
      || s.contains("usage_limit")
      || s.contains("usage limit")
      || s.contains("token_limit")
      || s.contains("token limit")
      || s.contains("额度不足")
      || s.contains("积分不足")
      || s.contains("额度已用尽")
      || s.contains("额度已耗尽")
      || s.contains("额度已达上限")
      || s.contains("额度达到上限")
  });
  if is_quota {
    "quota_exhausted"
  } else {
    "rate_limited"
  }
}

fn http_status(code: u16, headers: &reqwest::header::HeaderMap) -> Result<()> {
  if code == 403
    && headers
      .get("cf-mitigated")
      .is_some_and(|v| v == "challenge")
  {
    return Err("waf_blocked");
  }
  status(u64::from(code))
}

fn request_id() -> String {
  let mut id = rand::random::<[u8; 16]>();
  id[6] = id[6] & 0x0f | 0x40;
  id[8] = id[8] & 0x3f | 0x80;
  let h = format!("{:032x}", u128::from_be_bytes(id));
  format!(
    "{}-{}-{}-{}-{}",
    &h[..8],
    &h[8..12],
    &h[12..16],
    &h[16..20],
    &h[20..]
  )
}

// A 403 alone cannot distinguish an application login challenge from an edge block.
// Never forward the upstream body to the caller or log it.
fn forbidden_reason(body: &str) -> &'static str {
  if let Ok(value) = serde_json::from_str::<Value>(body) {
    if value["type"] == "checkpointRequired"
      || value["error"]["type"] == "checkpointRequired"
      || value["error"] == "Authentication required"
      || value
        .get("invalidation")
        .is_some_and(|v| !v.is_null() && v != false)
    {
      return "auth_required";
    }
    return "forbidden";
  }
  let lower = body.trim_start().to_ascii_lowercase();
  if lower.starts_with('<') {
    if lower.contains("cf-chl-")
      || lower.contains("/cdn-cgi/challenge-platform/")
      || lower.contains("cloudflare ray id") && lower.contains("you have been blocked")
    {
      return "waf_blocked";
    }
    return "forbidden_html";
  }
  "forbidden"
}

pub fn pinned_gateway(raw: &str) -> Result<Url> {
  let addr = raw
    .strip_prefix("https://")
    .or_else(|| raw.strip_prefix("wss://"))
    .unwrap_or(raw);
  let host = addr
    .strip_suffix("/v1/noise")
    .or_else(|| addr.strip_suffix('/'))
    .unwrap_or(addr);
  if host.len() > 253
    || !host.ends_with(".metaaivm.com")
    || !host.split('.').all(|s| {
      (1..=63).contains(&s.len())
        && !s.starts_with('-')
        && !s.ends_with('-')
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
  {
    return Err("unsafe_gateway");
  }
  Url::parse(&format!("wss://{host}/v1/noise")).map_err(|_| "unsafe_gateway")
}

pub fn valid_script_url(path: &str) -> Result<Url> {
  let rel = path.strip_prefix("/_next/static/").ok_or("unsafe_url")?;
  if path.len() > 512
    || !rel.ends_with(".js")
    || rel.split('/').any(|s| {
      matches!(s, "" | "." | "..")
        || !s
          .bytes()
          .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_'))
    })
  {
    return Err("unsafe_url");
  }
  Url::parse(&format!("https://muse.ai{path}")).map_err(|_| "unsafe_url")
}

fn validate_probe_url(raw: &str, mock: Option<std::net::SocketAddrV4>) -> Result<String> {
  let url = Url::parse(raw).map_err(|_| "unsafe_url")?;
  if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
    return Err("unsafe_url");
  }
  let host = url.host_str().ok_or("unsafe_url")?.to_ascii_lowercase();
  if host == "localhost"
    || host.ends_with(".local")
    || host.ends_with(".internal")
    || host.parse::<IpAddr>().is_ok()
  {
    return Err("unsafe_url");
  }
  if let Some(mock_http) = mock {
    return Ok(format!(
      "http://{}{}",
      mock_http,
      &url[url::Position::BeforePath..]
    ));
  }
  Ok(url.to_string())
}

pub async fn probe_egress(
  cfg: &Config,
  raw_url: &str,
  route: Option<&str>,
  timeout: std::time::Duration,
) -> Result<(u16, String)> {
  let target = validate_probe_url(raw_url, cfg.mock.map(|m| m.0))?;
  let proxy = route.map(Proxy::parse).transpose()?;
  let mut builder = tls::http().timeout(timeout);
  if let Some(p) = &proxy {
    let mut url = p.url.clone();
    if url.scheme() == "socks5" {
      url.set_scheme("socks5h").map_err(|_| "proxy_error")?;
    }
    builder = builder.proxy(reqwest::Proxy::all(url).map_err(|_| "proxy_error")?);
  }
  let http = builder.build().map_err(|_| GATEWAY)?;
  let response = http
    .get(target)
    .header("accept", "application/json,text/plain;q=0.9,*/*;q=0.1")
    .header(
      "user-agent",
      concat!("LumaVision/", env!("CARGO_PKG_VERSION")),
    )
    .send()
    .await
    .map_err(|_| {
      if proxy.is_some() {
        "proxy_error"
      } else {
        GATEWAY
      }
    })?;
  let status_code = response.status().as_u16();
  let mut stream = response.bytes_stream();
  let mut data = Vec::new();
  while let Some(chunk) = stream.next().await {
    let chunk = chunk.map_err(|_| GATEWAY)?;
    let take = chunk.len().min(16 * 1024 - data.len());
    data.extend_from_slice(&chunk[..take]);
    if data.len() >= 16 * 1024 {
      break;
    }
  }
  let body = String::from_utf8_lossy(&data).into_owned();
  Ok((status_code, body))
}

fn extract_next_script_paths(html: &str) -> Vec<String> {
  let mut paths = Vec::new();
  let mut rest = html;
  while let Some(pos) = rest.find("/_next/static/") {
    let slice = &rest[pos..];
    let end = slice
      .find(['"', '\'', '<', '>', ' ', '\t', '\r', '\n', ')'])
      .unwrap_or(slice.len());
    let candidate = &slice[..end];
    if candidate.ends_with(".js")
      && valid_script_url(candidate).is_ok()
      && !paths.iter().any(|p| p == candidate)
    {
      paths.push(candidate.to_owned());
      if paths.len() >= 256 {
        break;
      }
    }
    rest = &slice[end.max(1)..];
  }
  paths
}

impl<'a> Client<'a> {
  pub fn new(
    cfg: &'a Config,
    jar: Jar,
    events: &'a Events,
    route: Option<&str>,
    timeout: std::time::Duration,
  ) -> Result<Self> {
    let proxy = route.map(Proxy::parse).transpose()?;
    let destination = match cfg.mock {
      Some((http, noise)) => Destination::Fixture { http, noise },
      None => Destination::Live { probe_log: false },
    };
    Self::build(destination, jar, events, proxy, timeout)
  }

  #[cfg(feature = "phase0b")]
  pub fn probe(jar: Jar, events: &'a Events, proxy: Proxy) -> Result<Self> {
    Self::build(
      Destination::Live { probe_log: true },
      jar,
      events,
      Some(proxy),
      std::time::Duration::from_secs(18),
    )
  }

  fn build(
    destination: Destination,
    jar: Jar,
    events: &'a Events,
    proxy: Option<Proxy>,
    timeout: std::time::Duration,
  ) -> Result<Self> {
    let mut builder = tls::http().timeout(timeout);
    if let Some(p) = &proxy {
      let mut url = p.url.clone();
      if url.scheme() == "socks5" {
        url.set_scheme("socks5h").map_err(|_| "proxy_error")?;
      }
      builder = builder.proxy(reqwest::Proxy::all(url).map_err(|_| "proxy_error")?)
    }
    Ok(Self {
      destination,
      http: builder.build().map_err(|_| GATEWAY)?,
      proxy,
      jar,
      events,
      vm_id: None,
    })
  }

  async fn send(&mut self, logical: &Url, body: Option<Value>) -> Result<reqwest::Response> {
    self.send_with_action(logical, body, None).await
  }

  async fn send_with_action(
    &mut self,
    logical: &Url,
    body: Option<Value>,
    action: Option<&str>,
  ) -> Result<reqwest::Response> {
    if logical.scheme() != "https"
      || logical.host_str() != Some("muse.ai")
      || logical.port().is_some()
      || !logical.username().is_empty()
      || logical.password().is_some()
    {
      return Err("unsafe_url");
    }
    let url = match self.destination {
      Destination::Fixture { http, .. } => {
        format!("http://{http}{}", &logical[url::Position::BeforePath..])
      }
      Destination::Live { .. } => logical.as_str().to_owned(),
    };
    let mut req = if let Some(id) = action {
      self
        .http
        .post(url)
        .header("accept", "text/x-component")
        .header("content-type", "text/plain;charset=UTF-8")
        .header("next-action", id)
        .body(r#"[{"includeAgreement":true}]"#)
    } else if let Some(json) = body {
      self
        .http
        .post(url)
        .header("accept", "application/json")
        .json(&json)
    } else {
      self.http.get(url)
    };
    let cookie = self.jar.header(logical);
    if !cookie.is_empty() {
      req = req.header("cookie", cookie)
    }
    let response = req
      .header(
        "user-agent",
        concat!("LumaVision/", env!("CARGO_PKG_VERSION")),
      )
      .header("origin", "https://muse.ai")
      .header("referer", "https://muse.ai/")
      // Match the same-origin request contract used by muse-accounts.mjs.
      // Only the fixed Muse origin is accepted here. Never forward to the gateway.
      .header("sec-fetch-site", "same-origin")
      .header("sec-fetch-mode", "cors")
      .header("sec-fetch-dest", "empty")
      .send()
      .await
      .map_err(|_| {
        if self.proxy.is_some() {
          "proxy_error"
        } else {
          GATEWAY
        }
      })?;
    let cookies = response
      .headers()
      .get_all("set-cookie")
      .iter()
      .map(|h| h.to_str().map(str::to_owned).map_err(|_| "invalid_cookie"))
      .collect::<Result<Vec<_>>>()?;
    self.jar.rotate(logical, cookies, self.events).await?;
    if matches!(self.destination, Destination::Live { probe_log: true }) {
      println!(
        "{}",
        json!({"step":"http","status":response.status().as_u16()})
      );
    }
    if logical.path().starts_with("/media/raw/") && matches!(response.status().as_u16(), 404 | 410)
    {
      return Err("missing_media");
    }
    if action.is_some() && response.status().as_u16() == 409 {
      return Err("subscription_conflict");
    }
    if let Err(code) = http_status(response.status().as_u16(), response.headers()) {
      if code == "forbidden" {
        return Err(match Self::text(response, 65536).await {
          Ok(body) => forbidden_reason(&body),
          Err(_) => code,
        });
      }
      if code == "rate_limited" {
        return Err(match Self::text(response, 65536).await {
          Ok(body) => rate_limit_reason(&body),
          Err(_) => code,
        });
      }
      return Err(code);
    }
    Ok(response)
  }

  pub async fn post(&mut self, path: &str, body: Value) -> Result<String> {
    let url = Url::parse(&format!("https://muse.ai{path}")).map_err(|_| GATEWAY)?;
    Self::text(self.send(&url, Some(body)).await?, 1024 * 1024).await
  }

  pub async fn keepalive(&mut self, wake_vm: bool) -> Result<(bool, Option<String>, Option<bool>)> {
    self.vm_id = None;
    let url = Url::parse("https://muse.ai/api/session").map_err(|_| GATEWAY)?;
    let raw = Self::text(self.send(&url, None).await?, 262144).await?;
    let session: Value = serde_json::from_str(&raw).map_err(|_| "invalid_session_response")?;
    let vm_state = session["vm_state"].as_str().map(str::to_owned);
    if session["status"] != "assigned" {
      return Ok((false, vm_state, None));
    }
    if vm_state.as_deref() == Some("DISABLED") {
      return Err("vm_disabled");
    }
    if session["ok"] == false || !session["error"].is_null() {
      return Err("session_unconfirmed");
    }
    let vm_id = session["vm_id"]
      .as_str()
      .filter(|id| valid_id(id))
      .map(str::to_owned);
    self.vm_id = vm_id.clone();
    if !wake_vm {
      return Ok((true, vm_state, None));
    }
    let wake = if let Some(id) = vm_id {
      json!({"vm_id":id,"retry_count":0,"connect_attempt_id":request_id()})
    } else {
      json!({"retry_count":0,"connect_attempt_id":request_id()})
    };
    let wake_ok = match self.post("/api/hatch/vm/wake", wake).await {
      Ok(wake_raw) if wake_raw.trim().is_empty() => true,
      Ok(wake_raw) => serde_json::from_str::<Value>(&wake_raw)
        .is_ok_and(|v| v["ok"] != false && v["error"].is_null()),
      Err(
        code @ ("auth_expired" | "auth_required" | "waf_blocked" | "rate_limited"
        | "quota_exhausted" | "proxy_error"),
      ) => return Err(code),
      Err(_) => false,
    };
    Ok((true, vm_state, Some(wake_ok)))
  }

  pub async fn refresh_session(&mut self) -> Result<()> {
    self.vm_id = None;
    let url = Url::parse("https://muse.ai/api/session").map_err(|_| GATEWAY)?;
    let raw = Self::text(self.send(&url, None).await?, 262144).await?;
    let session: Value = serde_json::from_str(&raw).map_err(|_| "invalid_session_response")?;
    if session["status"] != "assigned" || session["ok"] == false || !session["error"].is_null() {
      return Err("session_unconfirmed");
    }
    if session["vm_state"] == "DISABLED" {
      return Err("vm_disabled");
    }
    self.vm_id = session["vm_id"]
      .as_str()
      .filter(|id| valid_id(id))
      .map(str::to_owned);
    Ok(())
  }

  pub async fn subscription_script(&self, url: Url) -> Result<String> {
    // The script is public. Never send account cookies or run the JavaScript.
    let request_url = match self.destination {
      Destination::Fixture { http, .. } => format!("http://{http}{}", url.path()),
      Destination::Live { .. } => url.to_string(),
    };
    let response = self
      .http
      .get(request_url)
      .header(
        "user-agent",
        concat!("LumaVision/", env!("CARGO_PKG_VERSION")),
      )
      .send()
      .await
      .map_err(|_| {
        if self.proxy.is_some() {
          "proxy_error"
        } else {
          GATEWAY
        }
      })?;
    http_status(response.status().as_u16(), response.headers())?;
    Self::text(response, 4 * 1024 * 1024).await
  }

  pub async fn subscription(&mut self, action: &str) -> Result<String> {
    let url = Url::parse("https://muse.ai/").map_err(|_| GATEWAY)?;
    Self::text(
      self.send_with_action(&url, None, Some(action)).await?,
      262144,
    )
    .await
  }

  pub async fn discover_subscription_action(&mut self) -> Result<String> {
    let home = Url::parse("https://muse.ai/").map_err(|_| GATEWAY)?;
    let html = Self::text(self.send(&home, None).await?, 2 * 1024 * 1024).await?;
    let mut urls = Vec::new();
    for path in extract_next_script_paths(&html).into_iter().rev() {
      if let Ok(script_url) = valid_script_url(&path) {
        urls.push(script_url);
      }
    }
    let client = &*self;
    let mut stream = futures_util::stream::iter(urls.into_iter().map(|script_url| async move {
      let js = client.subscription_script(script_url).await.ok()?;
      crate::protocol_muse::extract_sub_action_id(&js)
    }))
    .buffer_unordered(2);
    while let Some(found) = stream.next().await {
      if let Some(id) = found {
        return Ok(id);
      }
    }
    Err("subscription_action_missing")
  }

  async fn text(response: reqwest::Response, limit: usize) -> Result<String> {
    let mut stream = response.bytes_stream();
    let mut data = Vec::new();
    while let Some(chunk) = stream.next().await {
      let chunk = chunk.map_err(|_| GATEWAY)?;
      if data.len() + chunk.len() > limit {
        return Err(GATEWAY);
      }
      data.extend_from_slice(&chunk);
    }
    String::from_utf8(data).map_err(|_| GATEWAY)
  }

  async fn json(&mut self, path: &str, body: Value) -> Result<Value> {
    let res: Value = serde_json::from_str(&self.post(path, body).await?).map_err(|_| GATEWAY)?;
    if res["ok"] == false || !res["error"].is_null() {
      return Err(GATEWAY);
    }
    Ok(res)
  }

  #[cfg(test)]
  pub async fn download(&mut self, raw: &str, file: &mut Media<'_>) -> Result<()> {
    self.download_with_progress(raw, file, || {}).await
  }

  pub async fn download_with_progress(
    &mut self,
    raw: &str,
    file: &mut Media<'_>,
    mut on_chunk: impl FnMut(),
  ) -> Result<()> {
    let url = Url::parse(raw).map_err(|_| "unsafe_url")?;
    if !url.path().starts_with("/media/raw/") {
      return Err("unsafe_url");
    }
    let mut stream = self.send(&url, None).await?.bytes_stream();
    while let Some(chunk) = stream.next().await {
      on_chunk();
      file.write(&chunk.map_err(|_| GATEWAY)?)?
    }
    Ok(())
  }

  pub async fn auth(&mut self) -> Result<()> {
    let response: Value =
      serde_json::from_str(&self.post("/api/auth/check", json!({})).await?).map_err(|_| GATEWAY)?;
    if response["ok"] != true || !response["error"].is_null() {
      return Err("auth_expired");
    }
    Ok(())
  }

  pub async fn connect(&mut self) -> Result<Socket> {
    if matches!(self.destination, Destination::Live { .. }) {
      self.refresh_session().await?;
    }
    self.auth().await?;
    self.lease(|_| {}).await
  }

  pub async fn lease(&mut self, mut step: impl FnMut(&'static str)) -> Result<Socket> {
    let wake = if let Some(vm_id) = &self.vm_id {
      json!({"vm_id":vm_id,"retry_count":0,"connect_attempt_id":request_id()})
    } else {
      if matches!(self.destination, Destination::Live { .. }) {
        return Err("missing_vm_id");
      }
      json!({"retry_count":0})
    };
    step("wake");
    let wake_result = self.post("/api/hatch/vm/wake", wake).await?;
    if !wake_result.trim().is_empty() {
      let v: Value = serde_json::from_str(&wake_result).map_err(|_| "invalid_wake_response")?;
      if v["ok"] == false || !v["error"].is_null() {
        return Err("wake_rejected");
      }
    }
    step("lease");
    let vm = self
      .json("/api/hatch/lease-vm", json!({"vmType":"standard"}))
      .await?;
    if vm["status"] != "assigned" {
      return Err("vm_not_assigned");
    }
    let name = vm["vmName"].as_str().filter(|s| !s.is_empty());
    let id = vm["vmId"]
      .as_str()
      .filter(|s| !s.is_empty())
      .or(name)
      .ok_or(GATEWAY)?;
    let name = name.unwrap_or(id);
    if self
      .vm_id
      .as_deref()
      .is_some_and(|bound| bound != id && bound != name)
    {
      return Err("vm_identity_mismatch");
    }
    let gateway = vm["gatewayUrl"].as_str().ok_or(GATEWAY)?;
    let mut url = match self.destination {
      Destination::Fixture { noise, .. } => {
        let logical = crate::protocol_muse::resolve_noise_ws_url(gateway);
        Url::parse(&format!("ws://{noise}{}", logical.path())).map_err(|_| GATEWAY)?
      }
      Destination::Live { .. } => {
        let assigned = pinned_gateway(gateway)?;
        // The lease address belongs in vmAddress. The web client connects
        // to the common public Noise endpoint, using the bound VM ID.
        let public = crate::protocol_muse::resolve_noise_ws_url("");
        step(if assigned == public {
          "public_gateway"
        } else {
          "separate_vm_address"
        });
        public
      }
    };
    step("token");
    let token = self
      .json(
        "/api/hatch/token",
        json!({"vmName":name,"vmAddress":gateway}),
      )
      .await?;
    let notary = if let Some(nt) = token["notary_token"].as_str().filter(|s| !s.is_empty()) {
      step("notary_inline");
      nt.to_owned()
    } else {
      step("notary");
      let v = self
        .json("/api/hatch/noise-notary-token", json!({"vmName":name}))
        .await?;
      v["notaryToken"]
        .as_str()
        .or_else(|| v["notary_token"].as_str())
        .filter(|s| !s.is_empty())
        .ok_or(GATEWAY)?
        .to_owned()
    };
    url
      .query_pairs_mut()
      .append_pair("vm_id", id)
      .append_pair(
        "auth_token",
        token["token"]
          .as_str()
          .filter(|s| !s.is_empty())
          .ok_or(GATEWAY)?,
      )
      .append_pair("notary_token", &notary)
      .append_pair("app_id", "hatch-web")
      .append_pair("request_id", &request_id());
    step("websocket");
    match self.destination {
      Destination::Fixture { noise, .. } => {
        let tcp = proxy_bridge::dial(std::net::SocketAddr::V4(noise), self.proxy.as_ref()).await?;
        client_async(url.as_str(), MaybeTlsStream::Plain(tcp))
          .await
          .map(|x| x.0)
          .map_err(|_| GATEWAY)
      }
      Destination::Live { probe_log } => {
        let host = url.host_str().ok_or(GATEWAY)?;
        let tcp = if let Some(proxy) = self.proxy.as_ref() {
          proxy.gateway(host).await?
        } else {
          TcpStream::connect((host, 443)).await.map_err(|_| GATEWAY)?
        };
        let mut request = url
          .as_str()
          .into_client_request()
          .map_err(|_| "ws_invalid_request")?;
        request.headers_mut().insert(
          "origin",
          reqwest::header::HeaderValue::from_static("https://muse.ai"),
        );
        step("ws_upgrade");
        client_async_tls(request, tcp)
          .await
          .map(|x| x.0)
          .map_err(|e| match e {
            WsError::Http(r) => {
              if probe_log {
                println!(
                  "{}",
                  json!({"step":"ws_response","status":r.status().as_u16()})
                );
              }
              http_status(r.status().as_u16(), r.headers())
                .err()
                .unwrap_or(GATEWAY)
            }
            WsError::Io(err) => match err.kind() {
              std::io::ErrorKind::InvalidData => "ws_tls_invalid_data",
              std::io::ErrorKind::ConnectionReset => "ws_reset",
              std::io::ErrorKind::UnexpectedEof => "ws_eof",
              std::io::ErrorKind::ConnectionAborted => "ws_aborted",
              std::io::ErrorKind::TimedOut => "ws_timeout",
              _ => "ws_io",
            },
            WsError::Tls(_) => "ws_tls",
            WsError::Protocol(_) => "ws_protocol",
            _ => "ws_upgrade_failed",
          })
      }
    }
  }
}

#[test]
fn forbidden_requires_positive_challenge_evidence() {
  assert_eq!(
    forbidden_reason(r#"{"error":{"type":"checkpointRequired"}}"#),
    "auth_required"
  );
  assert_eq!(
    forbidden_reason(r#"{"error":"Authentication required"}"#),
    "auth_required"
  );
  assert_eq!(
    forbidden_reason(r#"{"error":"Access denied","invalidation":false}"#),
    "forbidden"
  );
  assert_eq!(forbidden_reason("<html>Forbidden</html>"), "forbidden_html");
  assert_eq!(
    forbidden_reason("<html>/cdn-cgi/challenge-platform/</html>"),
    "waf_blocked"
  );
  assert_eq!(forbidden_reason(""), "forbidden");
}

#[test]
fn rate_limit_requires_positive_quota_evidence() {
  assert_eq!(status(429), Err("rate_limited"));
  assert_eq!(rate_limit_reason(""), "rate_limited");
  assert_eq!(
    rate_limit_reason("<html>Too Many Requests</html>"),
    "rate_limited"
  );
  assert_eq!(
    rate_limit_reason(r#"{"error":"Too many requests"}"#),
    "rate_limited"
  );
  assert_eq!(
    rate_limit_reason(
      r#"{"error":{"code":"rate_limit_exceeded","message":"Concurrent limit reached"}}"#
    ),
    "rate_limited"
  );
  assert_eq!(
    rate_limit_reason(r#"{"error":"quota_exhausted"}"#),
    "quota_exhausted"
  );
  assert_eq!(
    rate_limit_reason(
      r#"{"error":{"code":"weekly_limit_reached","message":"Weekly limit reached"}}"#
    ),
    "quota_exhausted"
  );
  assert_eq!(
    rate_limit_reason(r#"{"message":"You are out of credits"}"#),
    "quota_exhausted"
  );
  assert_eq!(
    rate_limit_reason(r#"{"error":"账号额度不足"}"#),
    "quota_exhausted"
  );
}
