use crate::types::{Events, Result, emit};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
  fs::File,
  io::Write,
  time::{SystemTime, UNIX_EPOCH},
};
use url::Url;

fn now() -> i64 {
  SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .unwrap_or_default()
    .as_secs() as i64
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CookieEntry {
  name: String,
  value: String,
  domain: String,
  path: String,
  secure: bool,
  host_only: bool,
  #[serde(alias = "expirationDate")]
  expires: Option<i64>,
}

impl CookieEntry {
  fn matches(&self, url: &Url) -> bool {
    let host = url.host_str().unwrap_or("");
    let domain = self.domain.trim_start_matches('.').to_ascii_lowercase();
    let path = url.path();
    (host == domain || (!self.host_only && domain == "muse.ai" && host.ends_with(".muse.ai")))
      && (!self.secure || url.scheme() == "https")
      && self.expires.is_none_or(|e| e < 0 || e > now())
      && self.path.starts_with('/')
      && path.starts_with(&self.path)
      && (path.len() == self.path.len()
        || self.path.ends_with('/')
        || path[self.path.len()..].starts_with('/'))
  }
}

pub struct Jar {
  entries: Vec<CookieEntry>,
  wal: File,
  rev: u64,
  seq: u64,
  pub changes: Vec<Value>,
}
impl Jar {
  pub fn new(entries: Vec<CookieEntry>, wal: File, rev: u64) -> Result<Self> {
    if entries.iter().any(|c| {
      c.name.is_empty()
        || c.name.contains([';', '=', ' '])
        || c.value.contains(';')
        || c.name.chars().chain(c.value.chars()).any(char::is_control)
    }) {
      return Err("invalid_cookie");
    }
    Ok(Self {
      entries,
      wal,
      seq: 0,
      rev,
      changes: vec![],
    })
  }
  pub fn header(&self, url: &Url) -> String {
    let mut entries: Vec<_> = self.entries.iter().filter(|c| c.matches(url)).collect();
    entries.sort_by_key(|c| std::cmp::Reverse(c.path.len()));
    entries
      .iter()
      .map(|c| format!("{}={}", c.name, c.value))
      .collect::<Vec<_>>()
      .join("; ")
  }
  pub fn session_fingerprint(&self) -> [u8; 32] {
    let mut hasher = Sha256::new();
    if let Some(sess) = self
      .entries
      .iter()
      .find(|c| c.name == "hatch_sess")
      .or_else(|| self.entries.iter().find(|c| c.name == "sid"))
    {
      hasher.update(sess.name.as_bytes());
      hasher.update(b"=");
      hasher.update(sess.value.as_bytes());
    } else {
      let mut pairs: Vec<(&str, &str)> = self
        .entries
        .iter()
        .map(|c| (c.name.as_str(), c.value.as_str()))
        .collect();
      pairs.sort_unstable();
      for (k, v) in pairs {
        hasher.update(k.as_bytes());
        hasher.update(b"=");
        hasher.update(v.as_bytes());
        hasher.update([0]);
      }
    }
    hasher.finalize().into()
  }
  fn update(&mut self, url: &Url, raw: &str) -> Result<()> {
    let c = cookie::Cookie::parse(raw).map_err(|_| "invalid_cookie")?;
    let host = url.host_str().ok_or("invalid_cookie")?;
    let domain = c.domain().unwrap_or(host).to_ascii_lowercase();
    if domain != host && !(domain == "muse.ai" && host.ends_with(".muse.ai")) {
      return Err("invalid_cookie");
    }
    let default = url
      .path()
      .rsplit_once('/')
      .map(|p| p.0)
      .filter(|s| !s.is_empty())
      .unwrap_or("/");
    let path = c.path().filter(|p| p.starts_with('/')).unwrap_or(default);
    self.entries.retain(|e| {
      !(e.name == c.name()
        && e
          .domain
          .trim_start_matches('.')
          .eq_ignore_ascii_case(&domain)
        && e.path == path)
    });
    let expires = c
      .max_age()
      .map(|d| now().saturating_add(d.whole_seconds()))
      .or_else(|| c.expires_datetime().map(|d| d.unix_timestamp()));
    if expires.is_none_or(|t| t > now()) {
      self.entries.push(CookieEntry {
        name: c.name().into(),
        value: c.value().into(),
        domain,
        path: path.into(),
        secure: c.secure().unwrap_or(false),
        host_only: c.domain().is_none(),
        expires,
      });
    }
    Ok(())
  }
  pub async fn rotate(&mut self, url: &Url, raw: Vec<String>, events: &Events) -> Result<()> {
    if raw.is_empty() {
      return Ok(());
    }
    self.seq += 1;
    let entry = json!({"type":"cookies","seq":self.seq,"requestUrl":url.as_str(),"setCookies":raw,"expectedCookieRev":self.rev,"ts":now()});
    self
      .wal
      .write_all(format!("{entry}\n").as_bytes())
      .and_then(|_| self.wal.sync_data())
      .map_err(|_| "wal_failed")?;
    for value in &raw {
      self.update(url, value)?
    }
    self.changes.push(entry.clone());
    emit(events, entry).await
  }
}

#[tokio::test]
async fn cookie_scope_and_closed_receiver_replay() {
  let root = tempfile::tempdir().unwrap();
  let path = root.path().join("wal");
  let mut jar = Jar::new(vec![], File::create(&path).unwrap(), 7).unwrap();
  let url = Url::parse("https://muse.ai/api/check").unwrap();
  jar.update(&url, "a=host; Path=/api; Secure").unwrap();
  jar
    .update(&url, "b=shared; Domain=.muse.ai; Path=/")
    .unwrap();
  jar.update(&url, "c=expired; Max-Age=0").unwrap();
  assert_eq!(jar.header(&url), "a=host; b=shared");
  for raw in [
    "https://muse.ai/api2",
    "http://muse.ai/api",
    "https://x.muse.ai/api",
  ] {
    assert_eq!(jar.header(&Url::parse(raw).unwrap()), "b=shared");
  }
  assert_eq!(
    jar.header(&Url::parse("https://othermuse.ai/api").unwrap()),
    ""
  );
  let (tx, rx) = tokio::sync::mpsc::channel(1);
  drop(rx);
  assert_eq!(
    jar
      .rotate(&url, vec!["a=rotated; Path=/api; Secure".into()], &tx)
      .await,
    Err("cancelled")
  );
  assert_eq!(jar.header(&url), "a=rotated; b=shared");
  let bytes = std::fs::read(path).unwrap();
  let record: Value = serde_json::from_slice(&bytes).unwrap();
  assert_eq!(record["expectedCookieRev"], 7);
  assert_eq!(record["seq"], 1);
  assert_eq!(record["setCookies"][0], "a=rotated; Path=/api; Secure");
}
