//! Exercise the compiled CLI with synthetic cookies and loopback-only proxies.
use std::process::{Command, Stdio};

fn command() -> Command {
  let mut cmd = Command::new(env!("CARGO_BIN_EXE_muse-protocol-service"));
  cmd.env_clear().arg("--probe").stdin(Stdio::null());
  cmd
}

#[cfg(not(feature = "phase0b"))]
#[test]
fn disabled_by_default() {
  let output = command().output().unwrap();
  assert!(!output.status.success());
  assert!(String::from_utf8_lossy(&output.stderr).contains("probe_disabled"));
}

#[cfg(feature = "phase0b")]
mod enabled {
  use super::*;
  use serde_json::{Value, json};
  use std::{io::Write, time::Duration};
  use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
  };

  fn invoke(extra: &[&str], data: Value) -> String {
    let mut process = command()
      .args(extra)
      .stdin(Stdio::piped())
      .stdout(Stdio::piped())
      .stderr(Stdio::piped())
      .spawn()
      .unwrap();
    process
      .stdin
      .take()
      .unwrap()
      .write_all(data.to_string().as_bytes())
      .unwrap();
    let output = process.wait_with_output().unwrap();
    assert!(!output.status.success());
    let log = String::from_utf8([output.stdout, output.stderr].concat()).unwrap();
    assert!(!log.contains("private-fixture"));
    log
  }

  #[test]
  fn rejects_input_before_network() {
    let mut data = json!({"proxy":"http://127.0.0.1:8080","cookies":[]});
    assert!(invoke(&[], data.clone()).contains("missing_session"));
    assert!(invoke(&["--send"], data.clone()).contains("invalid_probe_input"));
    data["proxy"] = json!("http://example.org:8080");
    assert!(invoke(&[], data.clone()).contains("proxy_error"));
    data["secret"] = json!("private-fixture");
    assert!(invoke(&[], data).contains("invalid_probe_input"));
  }

  #[tokio::test]
  async fn rejects_proxy_failure_before_sending_credentials() {
    for scheme in ["http", "socks5"] {
      let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
      let addr = listener.local_addr().unwrap();
      let input = json!({"proxy":format!("{scheme}://{addr}"),"cookies":[{
        "name":"hatch_sess","value":"private-fixture","domain":"muse.ai","path":"/","secure":true,"hostOnly":true
      }]});
      let child = tokio::task::spawn_blocking(move || invoke(&["--wake-lease"], input));
      tokio::time::timeout(Duration::from_secs(6), async {
        let (mut stream, _) = listener.accept().await.unwrap();
        if scheme == "http" {
          let mut buf = Vec::new();
          while !buf.ends_with(b"\r\n\r\n") {
            assert!(buf.len() < 4096);
            buf.push(stream.read_u8().await.unwrap());
          }
          let header = String::from_utf8(buf).unwrap();
          assert!(header.starts_with("CONNECT muse.ai:443 HTTP/1.1\r\n"));
          assert!(!header.contains("private-fixture"));
          stream
            .write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n")
            .await
            .unwrap();
        } else {
          let mut hello = [0; 3];
          stream.read_exact(&mut hello).await.unwrap();
          assert_eq!(hello, [5, 1, 0]);
          stream.write_all(&[5, 0]).await.unwrap();
          let mut request = [0; 14];
          stream.read_exact(&mut request).await.unwrap();
          assert_eq!(&request, b"\x05\x01\x00\x03\x07muse.ai\x01\xbb");
          stream
            .write_all(&[5, 2, 0, 1, 0, 0, 0, 0, 0, 0])
            .await
            .unwrap();
        }
        drop(stream);
        let log = child.await.unwrap();
        assert!(log.contains("\"step\":\"session\""));
        assert!(!log.contains("\"step\":\"auth\""));
        assert!(log.contains("\"step\":\"end\""));
        assert!(!log.contains("wake"));
      })
      .await
      .unwrap();
    }
  }
}
