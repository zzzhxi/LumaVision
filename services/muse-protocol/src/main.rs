mod approval;
mod cookie_jar;
mod http_api;
mod output;
mod protocol_client;
mod protocol_muse;
mod proxy_bridge;
mod tls;
mod types;

#[tokio::main]
async fn main() -> Result<(), &'static str> {
  let first = std::env::args_os().nth(1);
  if first.as_deref() == Some(std::ffi::OsStr::new("--probe")) {
    #[cfg(feature = "phase0b")]
    return protocol_muse::probe::run().await;
    #[cfg(not(feature = "phase0b"))]
    return Err("probe_disabled");
  }
  if first.as_deref() == Some(std::ffi::OsStr::new("--wait-ready")) {
    return http_api::wait_ready_cli(std::env::args().skip(1)).await;
  }
  http_api::serve().await
}
