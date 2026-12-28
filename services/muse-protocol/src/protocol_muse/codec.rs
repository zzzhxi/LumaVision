// Adapted from ldjx7/multi-agent-account-manager@3541764 (Apache-2.0).
// Modified for the isolated LumaVision service. See THIRD_PARTY_NOTICES.md.
pub(super) const NOISE_PATTERN: &str = "Noise_XX_25519_AESGCM_SHA256";
pub(super) const MAX_NOISE_CHUNK: usize = 60_000;
pub struct PbWriter(Vec<u8>);

impl PbWriter {
  pub fn new() -> Self {
    Self(Vec::new())
  }
  fn varint(&mut self, mut v: u64) {
    while v > 0x7f {
      self.0.push(((v & 0x7f) as u8) | 0x80);
      v >>= 7;
    }
    self.0.push(v as u8);
  }
  fn tag(&mut self, field: u32, wire: u32) {
    self.varint(((field << 3) | wire) as u64);
  }
  pub fn uint(mut self, field: u32, v: u64) -> Self {
    self.tag(field, 0);
    self.varint(v);
    self
  }
  pub fn bool(self, field: u32, v: bool) -> Self {
    self.uint(field, if v { 1 } else { 0 })
  }
  pub fn bytes(mut self, field: u32, v: &[u8]) -> Self {
    self.tag(field, 2);
    self.varint(v.len() as u64);
    self.0.extend_from_slice(v);
    self
  }
  pub fn string(self, field: u32, v: &str) -> Self {
    self.bytes(field, v.as_bytes())
  }
  pub fn finish(self) -> Vec<u8> {
    self.0
  }
}

pub struct PbField<'a> {
  pub field: u32,
  pub int: Option<u64>,
  pub bytes: Option<&'a [u8]>,
}

pub fn pb_decode(buf: &[u8]) -> Result<Vec<PbField<'_>>, String> {
  let mut out = Vec::new();
  let mut pos = 0usize;
  let read_varint = |p: &mut usize| -> Result<u64, String> {
    let mut res = 0u64;
    let mut shift = 0u32;
    loop {
      if *p >= buf.len() {
        return Err("pb: truncated varint".to_string());
      }
      let b = buf[*p];
      *p += 1;
      if shift == 63 && b > 1 {
        return Err("pb: overflow".into());
      }
      res |= ((b & 0x7f) as u64) << shift;
      if (b & 0x80) == 0 {
        return Ok(res);
      }
      shift += 7;
      if shift > 63 {
        return Err("pb: varint overflow".to_string());
      }
    }
  };
  while pos < buf.len() {
    let key = u32::try_from(read_varint(&mut pos)?).map_err(|_| "pb: tag overflow")?;
    let field = key >> 3;
    let wire = key & 7;
    if field == 0 {
      return Err("pb: field 0".to_string());
    }
    match wire {
      0 => {
        let v = read_varint(&mut pos)?;
        out.push(PbField {
          field,
          int: Some(v),
          bytes: None,
        });
      }
      2 => {
        let len = read_varint(&mut pos)? as usize;
        if len > buf.len() - pos {
          return Err("pb: truncated bytes".to_string());
        }
        out.push(PbField {
          field,
          int: None,
          bytes: Some(&buf[pos..pos + len]),
        });
        pos += len;
      }
      1 if buf.len() - pos >= 8 => pos += 8,
      5 if buf.len() - pos >= 4 => pos += 4,
      _ => return Err(format!("pb: unsupported wire {wire}")),
    }
  }
  Ok(out)
}

pub(super) fn pb_get<'a>(fields: &'a [PbField<'a>], n: u32) -> Option<&'a PbField<'a>> {
  fields.iter().find(|f| f.field == n)
}

pub(super) fn encrypt_noise_request(
  transport: &mut snow::StatelessTransportState,
  send_nonce: &mut u64,
  stream_id: u64,
  service: u64,
  verb: &str,
  path: &str,
  body: &[u8],
) -> Result<Vec<Vec<u8>>, String> {
  let mut app = PbWriter::new().string(1, verb).string(2, path).bytes(
    3,
    &PbWriter::new()
      .string(1, "Accept-Encoding")
      .string(2, "identity")
      .finish(),
  );
  if verb != "GET" || !body.is_empty() {
    app = app.bytes(
      3,
      &PbWriter::new()
        .string(1, "content-type")
        .string(2, "application/json")
        .finish(),
    );
  }
  if !body.is_empty() {
    app = app.bytes(4, body);
  }
  let app_bytes = app.bool(5, true).finish();
  let service_frame = PbWriter::new()
    .uint(1, stream_id)
    .bytes(2, &app_bytes)
    .finish();
  // Release each nested protobuf buffer before allocating the next one.
  drop(app_bytes);
  let mut sr_writer = PbWriter::new();
  if service != 0 {
    sr_writer = sr_writer.uint(1, service);
  }
  let service_req = sr_writer.bytes(2, &service_frame).finish();
  drop(service_frame);

  let total = service_req.len().div_ceil(MAX_NOISE_CHUNK).max(1);
  let chunk_id: u64 = rand::random();
  let mut frames = Vec::with_capacity(total);
  for i in 0..total {
    let start = i * MAX_NOISE_CHUNK;
    let end = ((i + 1) * MAX_NOISE_CHUNK).min(service_req.len());
    let plain = PbWriter::new()
      .uint(1, chunk_id)
      .uint(2, i as u64)
      .uint(3, total as u64)
      .bytes(4, &service_req[start..end])
      .finish();
    let mut out = vec![0u8; plain.len() + 16];
    let n = transport
      .write_message(*send_nonce, &plain, &mut out)
      .map_err(|e| format!("Noise 加密帧失败: {e}"))?;
    *send_nonce += 1;
    out.truncate(n);
    frames.push(out);
  }
  Ok(frames)
}
