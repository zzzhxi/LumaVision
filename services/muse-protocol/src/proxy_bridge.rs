use crate::types::Result;
use base64::Engine as _;
use std::net::{IpAddr, SocketAddr};
use tokio::{
  io::{AsyncReadExt, AsyncWriteExt},
  net::TcpStream,
};
use url::{Host, Url};

const ERROR: &str = "proxy_error";
pub struct Proxy {
  pub url: Url,
  addr: SocketAddr,
}
impl Proxy {
  pub fn parse(raw: &str) -> Result<Self> {
    let url = Url::parse(raw).map_err(|_| ERROR)?;
    let ip = match url.host() {
      Some(Host::Ipv4(ip)) if ip.is_loopback() => IpAddr::V4(ip),
      Some(Host::Ipv6(ip)) if ip.is_loopback() => IpAddr::V6(ip),
      // url v2 keeps non-special schemes (e.g. socks5://127.0.0.1:1080) as Host::Domain.
      Some(Host::Domain(d)) => match d.parse::<std::net::Ipv4Addr>() {
        Ok(ip) if ip.is_loopback() => IpAddr::V4(ip),
        _ => return Err(ERROR),
      },
      _ => return Err(ERROR),
    };
    if !matches!(url.scheme(), "http" | "socks5")
      || url.port() == Some(0)
      || url.query().is_some()
      || url.fragment().is_some()
      || !matches!(url.path(), "" | "/")
    {
      return Err(ERROR);
    }
    let addr = SocketAddr::new(ip, url.port_or_known_default().ok_or(ERROR)?);
    Ok(Self { url, addr })
  }
}

pub async fn dial(target: SocketAddr, proxy: Option<&Proxy>) -> Result<TcpStream> {
  let Some(p) = proxy else {
    return TcpStream::connect(target)
      .await
      .map_err(|_| "gateway_error");
  };
  let (user, password) = p.auth();
  if p.url.scheme() == "socks5" {
    let stream = if user.is_empty() {
      tokio_socks::tcp::Socks5Stream::connect(p.addr, target).await
    } else {
      tokio_socks::tcp::Socks5Stream::connect_with_password(p.addr, target, user, password).await
    };
    return stream.map(|s| s.into_inner()).map_err(|_| ERROR);
  }
  p.tunnel(&target.to_string()).await
}

impl Proxy {
  fn auth(&self) -> (&str, &str) {
    (self.url.username(), self.url.password().unwrap_or(""))
  }

  pub async fn gateway(&self, host: &str) -> Result<TcpStream> {
    if self.url.scheme() == "socks5" {
      let (user, password) = self.auth();
      let stream = if user.is_empty() {
        tokio_socks::tcp::Socks5Stream::connect(self.addr, (host, 443)).await
      } else {
        tokio_socks::tcp::Socks5Stream::connect_with_password(
          self.addr,
          (host, 443),
          user,
          password,
        )
        .await
      };
      return stream.map(|s| s.into_inner()).map_err(|_| ERROR);
    }
    self.tunnel(&format!("{host}:443")).await
  }

  async fn tunnel(&self, target: &str) -> Result<TcpStream> {
    let (user, password) = self.auth();
    let mut tcp = TcpStream::connect(self.addr).await.map_err(|_| ERROR)?;
    let mut request = format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n");
    if !user.is_empty() {
      let auth = base64::engine::general_purpose::STANDARD.encode(format!("{user}:{password}"));
      request.push_str(&format!("Proxy-Authorization: Basic {auth}\r\n"));
    }
    request.push_str("\r\n");
    tcp.write_all(request.as_bytes()).await.map_err(|_| ERROR)?;
    let mut header = vec![];
    while !header.ends_with(b"\r\n\r\n") {
      if header.len() >= 8192 {
        return Err(ERROR);
      }
      header.push(tcp.read_u8().await.map_err(|_| ERROR)?);
    }
    if !header.starts_with(b"HTTP/1.1 200 ") && !header.starts_with(b"HTTP/1.0 200 ") {
      return Err(ERROR);
    }
    Ok(tcp)
  }
}

#[cfg(all(test, feature = "phase0b"))]
#[tokio::test]
async fn gateway_proxy_resolves_name_and_refuses_failed_tunnels() {
  for scheme in ["http", "socks5"] {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy = Proxy::parse(&format!("{scheme}://{}", listener.local_addr().unwrap())).unwrap();
    let check = async {
      let (mut stream, _) = listener.accept().await.unwrap();
      if scheme == "http" {
        let mut header = vec![];
        while !header.ends_with(b"\r\n\r\n") {
          assert!(header.len() < 4096);
          header.push(stream.read_u8().await.unwrap());
        }
        assert_eq!(
          header,
          b"CONNECT hatch.metaaivm.com:443 HTTP/1.1\r\nHost: hatch.metaaivm.com:443\r\n\r\n"
        );
        stream
          .write_all(b"HTTP/1.1 503 Unavailable\r\n\r\n")
          .await
          .unwrap();
      } else {
        let mut hello = [0; 3];
        stream.read_exact(&mut hello).await.unwrap();
        assert_eq!(hello, [5, 1, 0]);
        stream.write_all(&[5, 0]).await.unwrap();
        let expected = b"\x05\x01\x00\x03\x12hatch.metaaivm.com\x01\xbb";
        let mut data = [0; 25];
        stream.read_exact(&mut data).await.unwrap();
        assert_eq!(&data, expected);
        stream
          .write_all(&[5, 2, 0, 1, 0, 0, 0, 0, 0, 0])
          .await
          .unwrap();
      }
    };
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
      let (result, ()) = tokio::join!(proxy.gateway("hatch.metaaivm.com"), check);
      assert_eq!(result.unwrap_err(), ERROR);
    })
    .await
    .unwrap();
  }
}

#[tokio::test]
async fn isolated_connect_and_socks5() {
  use tokio::net::TcpListener;
  for invalid in [
    "http://example.org",
    "socks5://10.0.0.1:123",
    "file:///etc/passwd",
    "http://[::2]:8080",
    "socks5://[fe80::1]:1080",
    "http://[::]:8080",
    "http://[::1]:0",
  ] {
    assert!(Proxy::parse(invalid).is_err(), "{invalid}");
  }
  for valid in [
    "http://[::1]:1080",
    "socks5://[::1]:1080",
    "http://user:demo@[::1]:8080/",
  ] {
    let p = Proxy::parse(valid).unwrap();
    assert!(p.addr.ip().is_loopback());
    assert!(p.addr.is_ipv6());
  }
  if let Ok(listener) = TcpListener::bind("[::1]:0").await {
    let proxy = Proxy::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
    let server = tokio::spawn(async move {
      let (mut tcp, _) = listener.accept().await.unwrap();
      let mut header = vec![];
      while !header.ends_with(b"\r\n\r\n") {
        header.push(tcp.read_u8().await.unwrap());
      }
      tcp.write_all(b"HTTP/1.1 200 OK\r\n\r\n").await.unwrap();
      tcp.write_u8(9).await.unwrap();
    });
    let mut stream = dial("127.0.0.1:443".parse().unwrap(), Some(&proxy))
      .await
      .unwrap();
    assert_eq!(stream.read_u8().await.unwrap(), 9);
    server.await.unwrap();
  }
  for scheme in ["http", "socks5"] {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let auth = if scheme == "http" { "user:demo@" } else { "" };
    let proxy = Proxy::parse(&format!(
      "{scheme}://{auth}{}",
      listener.local_addr().unwrap()
    ))
    .unwrap();
    let server = tokio::spawn(async move {
      let (mut tcp, _) = listener.accept().await.unwrap();
      if scheme == "http" {
        let mut header = vec![];
        while !header.ends_with(b"\r\n\r\n") {
          header.push(tcp.read_u8().await.unwrap())
        }
        let header = String::from_utf8(header).unwrap();
        assert!(header.starts_with("CONNECT 127.0.0.1:443 HTTP/1.1"));
        assert!(header.contains("Proxy-Authorization: Basic dXNlcjpkZW1v"));
        tcp.write_all(b"HTTP/1.1 200 OK\r\n\r\n").await.unwrap();
      } else {
        let mut hello = [0; 3];
        tcp.read_exact(&mut hello).await.unwrap();
        assert_eq!(hello, [5, 1, 0]);
        tcp.write_all(&[5, 0]).await.unwrap();
        let mut request = [0; 10];
        tcp.read_exact(&mut request).await.unwrap();
        assert_eq!(request, [5, 1, 0, 1, 127, 0, 0, 1, 1, 187]);
        tcp
          .write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 1, 187])
          .await
          .unwrap();
      }
      tcp.write_u8(42).await.unwrap();
    });
    let mut stream = dial("127.0.0.1:443".parse().unwrap(), Some(&proxy))
      .await
      .unwrap();
    assert_eq!(stream.read_u8().await.unwrap(), 42);
    server.await.unwrap();
  }
}
