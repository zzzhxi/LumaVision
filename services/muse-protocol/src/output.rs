use crate::types::{Config, Result};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
  fs::{self, File, OpenOptions},
  io::Write,
  os::{fd::AsRawFd, unix::fs::OpenOptionsExt},
  path::{Path, PathBuf},
};

const IO: &str = "ipc_io";
const MAX_UPLOAD_SINGLE_BYTES: u64 = 40 * 1024 * 1024;
const MAX_UPLOAD_TOTAL_BYTES: u64 = 100 * 1024 * 1024;
// Pin the checked directories for the whole operation, including cancellation.
fn child_dir(parent: &Path, name: &str) -> Result<File> {
  let path = parent.join(name);
  let dir = File::open(&path).map_err(|_| IO)?;
  if !dir.metadata().map_err(|_| IO)?.is_dir() || fs::read_link(fd(&dir)).map_err(|_| IO)? != path {
    return Err("unsafe_path");
  }
  Ok(dir)
}
fn fd(file: &File) -> PathBuf {
  PathBuf::from(format!("/proc/self/fd/{}", file.as_raw_fd()))
}

pub struct Output {
  input_dir: File,
  input_path: PathBuf,
  input_total: u64,
  dir: File,
  files: Vec<PathBuf>,
  total: u64,
  limits: (u64, u64),
  file_mode: u32,
}
impl Output {
  pub fn start(cfg: &Config, id: &str) -> Result<(Self, File)> {
    let (kind, suffix) = id.split_once('-').ok_or("invalid_turn")?;
    if !matches!(kind, "mturn" | "msync" | "msess" | "mdel")
      || suffix.len() != 36
      || !suffix
        .bytes()
        .all(|b| matches!(b,b'a'..=b'f'|b'0'..=b'9'|b'-'))
    {
      return Err("invalid_turn");
    }
    let turn = child_dir(&cfg.root, id)?;
    let path = cfg.root.join(id);
    let dir = child_dir(&path, "output")?;
    let input_dir = child_dir(&path, "input")?;
    let input_path = path.join("input");
    let file_mode = if cfg.group_readable { 0o640 } else { 0o600 };
    let wal = OpenOptions::new()
      .create_new(true)
      .append(true)
      .mode(file_mode)
      .open(fd(&turn).join("cookies.ndjson"))
      .map_err(|_| "wal_unavailable")?;
    turn.sync_all().map_err(|_| IO)?;
    Ok((
      Self {
        input_dir,
        input_path,
        input_total: 0,
        dir,
        files: vec![],
        total: 0,
        limits: (cfg.single, cfg.total),
        file_mode,
      },
      wal,
    ))
  }

  pub fn reset_inputs(&mut self) {
    self.input_total = 0;
  }

  pub fn open_input(&mut self, name: &str) -> Result<(File, u64)> {
    if name.is_empty()
      || name.len() > 240
      || matches!(name, "." | "..")
      || name.contains(['/', '\\', '\0'])
      || name.chars().any(char::is_control)
    {
      return Err("unsafe_path");
    }
    let expected = self.input_path.join(name);
    let path = fd(&self.input_dir).join(name);
    let file = File::open(&path).map_err(|_| "input_unavailable")?;
    let meta = file.metadata().map_err(|_| IO)?;
    if !meta.is_file() || fs::read_link(fd(&file)).map_err(|_| IO)? != expected {
      return Err("unsafe_path");
    }
    let size = meta.len();
    if size == 0
      || size > MAX_UPLOAD_SINGLE_BYTES
      || size > MAX_UPLOAD_TOTAL_BYTES - self.input_total
    {
      return Err("upload_limit");
    }
    self.input_total += size;
    Ok((file, size))
  }

  pub fn file(&mut self) -> Result<Media<'_>> {
    let name = format!("media-{:032x}", rand::random::<u128>());
    let path = fd(&self.dir).join(&name);
    let file = OpenOptions::new()
      .create_new(true)
      .write(true)
      .mode(self.file_mode)
      .open(&path)
      .map_err(|_| IO)?;
    self.files.push(path);
    Ok(Media {
      file,
      name,
      owner: self,
      hash: Sha256::new(),
      finished: false,
      size: 0,
    })
  }
  pub fn commit(&mut self) {
    self.files.clear()
  }
}
impl Drop for Output {
  fn drop(&mut self) {
    for path in &self.files {
      if let Err(e) = fs::remove_file(path)
        && e.kind() != std::io::ErrorKind::NotFound
      {
        eprintln!("media cleanup failed: {}", e.kind());
      }
    }
  }
}
pub struct Media<'a> {
  file: File,
  name: String,
  owner: &'a mut Output,
  hash: Sha256,
  size: u64,
  finished: bool,
}
impl Drop for Media<'_> {
  fn drop(&mut self) {
    // A mixed sync may commit other replies after this file failed mid-transfer.
    if !self.finished
      && let Some(path) = self.owner.files.last()
    {
      match fs::remove_file(path) {
        Ok(()) => {
          self.owner.files.pop();
        }
        Err(e) => eprintln!("partial media cleanup failed: {}", e.kind()),
      }
    }
  }
}
impl Media<'_> {
  pub fn write(&mut self, bytes: &[u8]) -> Result<()> {
    let n = bytes.len() as u64;
    let (single, total) = self.owner.limits;
    if n > single - self.size || n > total - self.owner.total {
      return Err("media_limit");
    }
    self.file.write_all(bytes).map_err(|_| IO)?;
    self.hash.update(bytes);
    self.size += n;
    self.owner.total += n;
    Ok(())
  }
  pub fn finish(mut self, kind: &str) -> Result<Value> {
    if self.size == 0 {
      return Err("empty_media");
    }
    self.file.sync_data().map_err(|_| IO)?;
    self.finished = true;
    Ok(
      json!({"file":self.name,"kind":kind,"bytes":self.size,"sha256":format!("{:x}",std::mem::take(&mut self.hash).finalize())}),
    )
  }
}
