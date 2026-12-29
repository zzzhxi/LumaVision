use crate::{output::Output, protocol_client, protocol_muse, types::*};
use axum::{
  Json, Router,
  body::Body,
  extract::{DefaultBodyLimit, Path, State},
  http::{Request as Http, StatusCode, header},
  middleware::{self, Next},
  response::{IntoResponse, Response},
  routing::{get, post},
};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
  net::{Ipv4Addr, SocketAddr, SocketAddrV4},
  sync::Arc,
  time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::{
  io::{AsyncReadExt, AsyncWriteExt},
  net::{TcpListener, TcpStream},
  sync::{Semaphore, mpsc},
  time::Instant,
};
use tokio_stream::wrappers::ReceiverStream;

#[derive(Clone)]
struct App {
  config: Arc<Config>,
  turn_slots: Arc<Semaphore>,
  ops_slots: Arc<Semaphore>,
  pool: Arc<protocol_muse::NoisePool>,
  key: [u8; 32],
}

async fn authorize(State(app): State<App>, req: Http<Body>, next: Next) -> Response {
  let mut auth = req.headers().get_all(header::AUTHORIZATION).iter();
  let actual = Sha256::digest(auth.next().map(|v| v.as_bytes()).unwrap_or_default());
  if auth.next().is_some() || !bool::from(app.key.ct_eq(actual.as_slice())) {
    return (
      StatusCode::UNAUTHORIZED,
      Json(
        json!({"type":"error","error":"protocol_unauthorized","submissionState":"not_submitted"}),
      ),
    )
      .into_response();
  }
  next.run(req).await
}

fn effective_timeout(cfg: &Config, requested_ms: Option<u64>) -> Result<Duration> {
  match requested_ms {
    None => Ok(cfg.timeout),
    Some(ms) if (1_000..=900_000).contains(&ms) => Ok(Duration::from_millis(ms)),
    Some(_) => Err("invalid_request"),
  }
}

async fn execute(
  State(app): State<App>,
  Path(route): Path<String>,
  body: std::result::Result<Json<Request>, axum::extract::rejection::JsonRejection>,
) -> Response {
  let Ok(Json(request)) = body else {
    return (
      StatusCode::BAD_REQUEST,
      Json(json!({"error":"invalid_request","submissionState":"not_submitted"})),
    )
      .into_response();
  };
  if !matches!(
    route.as_str(),
    "accounts/test"
      | "accounts/quota"
      | "accounts/keepalive"
      | "sessions/create"
      | "sessions/delete"
      | "sessions/verify-delete"
      | "approvals/inspect"
      | "approvals/decide"
      | "turns/stream"
      | "turns/sync"
      | "egress/probe"
  ) {
    return StatusCode::NOT_FOUND.into_response();
  }
  let timeout = match effective_timeout(&app.config, request.timeout_ms) {
    Ok(d) => d,
    Err(code) => {
      return (
        StatusCode::BAD_REQUEST,
        Json(json!({"error":code,"submissionState":"not_submitted"})),
      )
        .into_response();
    }
  };
  let is_turn = matches!(route.as_str(), "turns/stream" | "turns/sync");
  let slot_pool = if is_turn {
    &app.turn_slots
  } else {
    &app.ops_slots
  };
  let Ok(permit) = slot_pool.clone().try_acquire_owned() else {
    return (
      StatusCode::TOO_MANY_REQUESTS,
      Json(json!({"error":"protocol_busy","submissionState":"not_submitted"})),
    )
      .into_response();
  };
  if route == "egress/probe" {
    let _permit = permit;
    let Some(url) = request.probe_url.as_deref() else {
      return (
        StatusCode::BAD_REQUEST,
        Json(json!({"error":"invalid_request","submissionState":"not_submitted"})),
      )
        .into_response();
    };
    let res = tokio::time::timeout(
      timeout,
      protocol_client::probe_egress(&app.config, url, request.proxy.as_deref(), timeout),
    )
    .await
    .unwrap_or(Err("timeout"));
    return match res {
      Ok((status, body)) => (
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"type":"complete","status":status,"body":body,"submissionState":"not_submitted"})),
      )
        .into_response(),
      Err(code) => (
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"type":"error","error":code,"submissionState":"not_submitted","pendingVerification":false})),
      )
        .into_response(),
    };
  }
  let (mut out, wal) = match Output::start(&app.config, &request.turn_id) {
    Ok(pair) => pair,
    Err(code) => {
      return (
        StatusCode::BAD_REQUEST,
        Json(json!({"error":code,"submissionState":"not_submitted"})),
      )
        .into_response();
    }
  };
  let (tx, mut rx) = mpsc::channel(32);
  let streaming = route == "turns/stream";
  tokio::spawn(async move {
    let _permit = permit;
    let mut state = Submission::NotSubmitted;
    let network_review = request.network_review.clone();
    let task = protocol_muse::run(
      &route,
      request,
      &app.config,
      &app.pool,
      timeout,
      &tx,
      &mut state,
      &mut out,
      wal,
    );
    let result = tokio::select! {
      biased;
      _ = tx.closed() => return,
      result = tokio::time::timeout(timeout, task) => result.unwrap_or(Err("timeout"))
    };
    let mut response = match result {
      Ok(mut value) => {
        value["type"] = "complete".into();
        value
      }
      Err(code) => {
        drop(out);
        let pending = matches!(
          code,
          "unmatched"
            | "pending_verification"
            | "pending_approval"
            | "approval_unrecognized"
            | "approval_query_failed"
            | "approval_uncertain"
            | "pending_review"
            | "pending_network_review"
        );
        if code.starts_with("approval_")
          || matches!(
            code,
            "pending_approval" | "pending_review" | "pending_network_review"
          )
        {
          eprintln!("muse approval route={route} outcome={code}");
        }
        let mut error = json!({"type":"error","error":code,"submissionState":state,"pendingVerification":pending});
        if code == "pending_network_review"
          && let Some(card) = network_review.get()
        {
          error["networkApproval"] = card.clone();
        }
        let _ = emit(&tx, error).await;
        return;
      }
    };
    response["submissionState"] = json!(state);
    if emit(&tx, response).await.is_ok() {
      out.commit()
    }
  });
  if streaming {
    return (
      [
        (header::CONTENT_TYPE, "application/x-ndjson"),
        (header::CACHE_CONTROL, "no-store"),
      ],
      Body::from_stream(ReceiverStream::new(rx)),
    )
      .into_response();
  }
  while let Some(Ok(line)) = rx.recv().await {
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line)
      && v["type"] != "cookies"
    {
      return ([(header::CACHE_CONTROL, "no-store")], Json(v)).into_response();
    }
  }
  StatusCode::BAD_GATEWAY.into_response()
}

pub(crate) fn router(config: Config, token: &str, max: usize) -> Router {
  let mode = if config.is_mock() { "mock" } else { "live" };
  let ops_max = max.max(16);
  let app = App {
    config: Arc::new(config),
    key: Sha256::digest(format!("Bearer {token}")).into(),
    turn_slots: Arc::new(Semaphore::new(max)),
    ops_slots: Arc::new(Semaphore::new(ops_max)),
    pool: protocol_muse::NoisePool::new(),
  };
  let health = {
    let turn_slots = app.turn_slots.clone();
    let ops_slots = app.ops_slots.clone();
    move || {
      let used = max.saturating_sub(turn_slots.available_permits());
      let ops_used = ops_max.saturating_sub(ops_slots.available_permits());
      async move {
        Json(json!({
          "ok": true,
          "mode": mode,
          "version": env!("CARGO_PKG_VERSION"),
          "used": used,
          "max": max,
          "opsUsed": ops_used,
          "opsMax": ops_max,
        }))
      }
    }
  };
  Router::new()
    .route("/v1/healthz", get(health.clone()))
    .route("/v1/{*route}", post(execute))
    .layer(DefaultBodyLimit::max(1024 * 1024))
    .layer(middleware::from_fn_with_state(app.clone(), authorize))
    .route("/healthz", get(health))
    .with_state(app)
}

fn local(s: &str) -> Result<SocketAddrV4> {
  s.parse::<SocketAddrV4>()
    .ok()
    .filter(|v| *v.ip() == Ipv4Addr::LOCALHOST && v.port() > 0)
    .ok_or("expected 127.0.0.1:<port>")
}

fn local_loopback(s: &str) -> Result<SocketAddr> {
  s.parse::<SocketAddr>()
    .ok()
    .filter(|v| v.ip().is_loopback() && v.port() > 0)
    .ok_or("expected loopback <ip>:<port>")
}

pub(crate) async fn wait_ready(addr: SocketAddr, timeout: Duration) -> Result<()> {
  let deadline = Instant::now() + timeout;
  let req = format!("GET /healthz HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
  loop {
    let now = Instant::now();
    if now >= deadline {
      return Err("wait_ready_timeout");
    }
    let remaining = deadline.saturating_duration_since(now);
    let attempt_timeout = remaining.min(Duration::from_secs(2));
    let ok = tokio::time::timeout(attempt_timeout, async {
      let mut stream = TcpStream::connect(addr).await.ok()?;
      stream.write_all(req.as_bytes()).await.ok()?;
      let mut buf = [0u8; 64];
      let n = stream.read(&mut buf).await.ok()?;
      let head = &buf[..n];
      Some(head.starts_with(b"HTTP/1.1 200 ") || head.starts_with(b"HTTP/1.0 200 "))
    })
    .await
    .ok()
    .flatten()
    .unwrap_or(false);
    if ok {
      return Ok(());
    }
    let now = Instant::now();
    if now >= deadline {
      return Err("wait_ready_timeout");
    }
    tokio::time::sleep(Duration::from_millis(200).min(deadline.saturating_duration_since(now)))
      .await;
  }
}

pub async fn wait_ready_cli(mut args: impl Iterator<Item = String>) -> Result<()> {
  let mut addr = None;
  let mut timeout_secs: u64 = 15;
  while let Some(flag) = args.next() {
    let value = args.next().ok_or("missing argument")?;
    match flag.as_str() {
      "--wait-ready" => addr = Some(local_loopback(&value)?),
      "--wait-timeout-secs" => {
        timeout_secs = value.parse().map_err(|_| "invalid wait timeout")?;
      }
      _ => return Err("unknown option"),
    }
  }
  if !(1..=60).contains(&timeout_secs) {
    return Err("invalid wait timeout");
  }
  let target = addr.ok_or("missing wait-ready address")?;
  wait_ready(target, Duration::from_secs(timeout_secs)).await
}

pub async fn serve() -> Result<()> {
  let token = std::env::var("MUSE_PROTOCOL_TOKEN").map_err(|_| "missing token")?;
  if token.len() < 32 || !token.bytes().all(|b| b.is_ascii_graphic()) {
    return Err("invalid token");
  }
  let mut args = std::env::args().skip(1);
  let mut listen = local("127.0.0.1:18421")?;
  let (mut root, mut mock_http, mut mock_noise) = (None, None, None);
  let (mut max, mut single, mut total) = (8, 209715200, 419430400);
  let mut group_readable = false;
  while let Some(flag) = args.next() {
    if flag == "--group-readable" {
      group_readable = true;
      continue;
    }
    let value = args.next().ok_or("missing argument")?;
    match flag.as_str() {
      "--listen" => listen = local(&value)?,
      "--ipc-root" => root = Some(std::fs::canonicalize(value).map_err(|_| "invalid ipc root")?),
      "--mock-http" => mock_http = Some(local(&value)?),
      "--mock-noise" => mock_noise = Some(local(&value)?),
      "--max-concurrent-turns" => max = value.parse().map_err(|_| "invalid concurrency")?,
      "--max-single-file-bytes" => single = value.parse().map_err(|_| "invalid limit")?,
      "--max-turn-media-bytes" => total = value.parse().map_err(|_| "invalid limit")?,
      _ => return Err("unknown option"),
    }
  }
  if !(1..=128).contains(&max) || single == 0 || total < single {
    return Err("invalid limits");
  }
  let mock = match (mock_http, mock_noise) {
    (Some(http), Some(noise)) => Some((http, noise)),
    (None, None) => None,
    _ => return Err("mock endpoints must be paired"),
  };
  let cfg = Config {
    root: root
      .filter(|p| p.is_dir() && p.parent().is_some())
      .ok_or("missing root")?,
    mock,
    single,
    total,
    timeout: Duration::from_secs(480),
    group_readable,
  };
  let listener = TcpListener::bind(listen)
    .await
    .map_err(|_| "listen failed")?;
  axum::serve(listener, router(cfg, &token, max))
    .await
    .map_err(|_| "server failed")
}

#[test]
fn reject_external_addresses() {
  for addr in [
    "0.0.0.0:1",
    "[::]:22",
    "192.168.1.2:8080",
    "localhost:1234",
    "127.0.0.1:0",
  ] {
    assert!(local(addr).is_err())
  }
}

#[tokio::test]
async fn healthz_auth_and_wait_ready() {
  let root = tempfile::tempdir().unwrap();
  let token = "test-only-0123456789abcdef0123456789";
  let cfg = Config {
    root: root.path().into(),
    mock: None,
    single: 1024,
    total: 2048,
    timeout: Duration::from_secs(5),
    group_readable: false,
  };
  let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let addr = listener.local_addr().unwrap();
  tokio::spawn(async move {
    axum::serve(listener, router(cfg, token, 2)).await.unwrap();
  });

  let client = reqwest::Client::builder()
    .no_proxy()
    .http1_only()
    .build()
    .unwrap();
  let base = format!("http://{addr}");

  let pub_res: serde_json::Value = client
    .get(format!("{base}/healthz"))
    .send()
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
  assert_eq!(pub_res["ok"], true);
  assert_eq!(pub_res["max"], 2);
  assert_eq!(pub_res["used"], 0);
  assert_eq!(pub_res["opsMax"], 16);
  assert_eq!(pub_res["opsUsed"], 0);

  let unauth = client
    .get(format!("{base}/v1/healthz"))
    .send()
    .await
    .unwrap();
  assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);
  let unauth_json: serde_json::Value = unauth.json().await.unwrap();
  assert_eq!(
    unauth_json,
    json!({"type":"error","error":"protocol_unauthorized","submissionState":"not_submitted"})
  );

  let auth_res = client
    .get(format!("{base}/v1/healthz"))
    .bearer_auth(token)
    .send()
    .await
    .unwrap();
  assert_eq!(auth_res.status(), StatusCode::OK);
  let auth_json: serde_json::Value = auth_res.json().await.unwrap();
  assert_eq!(auth_json["ok"], true);
  assert_eq!(auth_json["opsMax"], 16);

  wait_ready(addr, Duration::from_secs(2)).await.unwrap();
  let unused = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let closed_addr = unused.local_addr().unwrap();
  drop(unused);
  assert_eq!(
    wait_ready(closed_addr, Duration::from_millis(300)).await,
    Err("wait_ready_timeout")
  );
  assert_eq!(
    wait_ready_cli(
      [
        "--wait-ready",
        &addr.to_string(),
        "--wait-timeout-secs",
        "0"
      ]
      .into_iter()
      .map(String::from)
    )
    .await,
    Err("invalid wait timeout")
  );
  wait_ready_cli(
    [
      "--wait-ready",
      &addr.to_string(),
      "--wait-timeout-secs",
      "2",
    ]
    .into_iter()
    .map(String::from),
  )
  .await
  .unwrap();
}
