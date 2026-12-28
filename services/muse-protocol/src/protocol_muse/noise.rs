// Adapted from ldjx7/multi-agent-account-manager@3541764, Apache-2.0.
// Sequential requests, bounded response assembly and independent submission state.
use super::codec::*;
use crate::protocol_client::{rate_limit_reason, status};
use crate::types::*;
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use tokio::net::TcpStream;
use tokio_tungstenite::{WebSocketStream, tungstenite::Message};

pub type Socket = WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>;
pub struct Noise {
  socket: Socket,
  transport: snow::StatelessTransportState,
  send: u64,
  recv: u64,
  stream: u64,
  sub_stream: Option<u64>,
  polling_chat: Option<u64>,
  deferred: std::collections::VecDeque<Vec<u8>>,
}

async fn binary(socket: &mut Socket) -> Result<Vec<u8>> {
  loop {
    match socket.next().await {
      Some(Ok(Message::Binary(data))) if data.len() <= 65535 => return Ok(data.to_vec()),
      Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
      _ => return Err(GATEWAY),
    }
  }
}
fn nested<'a>(fields: &[PbField<'a>], n: u32) -> Result<Vec<PbField<'a>>> {
  pb_decode(
    fields
      .iter()
      .find(|f| f.field == n)
      .and_then(|f| f.bytes)
      .ok_or(GATEWAY)?,
  )
  .map_err(|_| GATEWAY)
}
impl Noise {
  pub async fn handshake(mut socket: Socket) -> Result<Self> {
    let builder = snow::Builder::new(NOISE_PATTERN.parse().map_err(|_| GATEWAY)?);
    let key = builder.generate_keypair().map_err(|_| GATEWAY)?;
    let mut hs = builder
      .local_private_key(&key.private)
      .map_err(|_| GATEWAY)?
      .build_initiator()
      .map_err(|_| GATEWAY)?;
    let mut buf = vec![0; 65535];
    let n = hs.write_message(&[], &mut buf).map_err(|_| GATEWAY)?;
    socket
      .send(Message::binary(buf[..n].to_vec()))
      .await
      .map_err(|_| GATEWAY)?;
    let n = hs
      .read_message(&binary(&mut socket).await?, &mut buf)
      .map_err(|_| GATEWAY)?;
    if buf[..n].windows(12).any(|w| w == b"confidential") {
      return Err("cvm_required");
    }
    let n = hs.write_message(&[], &mut buf).map_err(|_| GATEWAY)?;
    socket
      .send(Message::binary(buf[..n].to_vec()))
      .await
      .map_err(|_| GATEWAY)?;
    Ok(Self {
      socket,
      transport: hs.into_stateless_transport_mode().map_err(|_| GATEWAY)?,
      send: 0,
      recv: 0,
      stream: 0,
      sub_stream: None,
      polling_chat: None,
      deferred: Default::default(),
    })
  }

  async fn response(&mut self) -> Result<Vec<u8>> {
    let first = binary(&mut self.socket).await?;
    self.assemble(first).await
  }

  async fn assemble(&mut self, first: Vec<u8>) -> Result<Vec<u8>> {
    let mut initial = Some(first);
    let mut joined = Vec::new();
    let mut identity = None;
    for index in 0..32 {
      let raw = match initial.take() {
        Some(frame) => frame,
        None => binary(&mut self.socket).await?,
      };
      let mut buf = vec![0; raw.len()];
      let n = self
        .transport
        .read_message(self.recv, &raw, &mut buf)
        .map_err(|_| GATEWAY)?;
      self.recv += 1;
      let fields = pb_decode(&buf[..n]).map_err(|_| GATEWAY)?;
      let id = pb_get(&fields, 1).and_then(|v| v.int).unwrap_or(0);
      let idx = pb_get(&fields, 2).and_then(|v| v.int).unwrap_or(0);
      let count = pb_get(&fields, 3).and_then(|v| v.int).unwrap_or(1);
      if idx != index
        || !(1..=32).contains(&count)
        || *identity.get_or_insert((id, count)) != (id, count)
      {
        return Err(GATEWAY);
      }
      joined.extend_from_slice(pb_get(&fields, 4).and_then(|v| v.bytes).ok_or(GATEWAY)?);
      if index + 1 == count {
        return Ok(joined);
      }
    }
    Err(GATEWAY)
  }

  pub async fn open_subscription(
    &mut self,
    path: &str,
    body: Value,
  ) -> Result<(Option<Value>, bool)> {
    self.stream += 1;
    let sub_id = self.stream;
    let data = body.to_string();
    let frames = encrypt_noise_request(
      &mut self.transport,
      &mut self.send,
      sub_id,
      0,
      "POST",
      path,
      data.as_bytes(),
    )
    .map_err(|_| GATEWAY)?;
    for frame in frames {
      self
        .socket
        .send(Message::binary(frame))
        .await
        .map_err(|_| GATEWAY)?;
    }
    loop {
      let frame = self.response().await?;
      let sr = pb_decode(&frame).map_err(|_| GATEWAY)?;
      let sf = nested(&sr, 1)?;
      let frame_stream = pb_get(&sf, 1).and_then(|f| f.int);
      if frame_stream != Some(sub_id) {
        if self.sub_stream.is_some() && frame_stream == self.sub_stream {
          continue;
        }
        return Err(GATEWAY);
      }
      let head = nested(&sf, 3)?;
      let code = pb_get(&head, 1).and_then(|v| v.int).ok_or(GATEWAY)?;
      if std::env::var_os("MUSE_PROTOCOL_DEBUG").is_some() {
        let ended = pb_get(&head, 4).and_then(|v| v.int) == Some(1);
        eprintln!("[muse-proto-diag] noise POST {path} status={code} end={ended}");
      }
      let bytes = pb_get(&head, 3).and_then(|v| v.bytes).unwrap_or_default();
      if code == 429 {
        return Err(rate_limit_reason(&String::from_utf8_lossy(bytes)));
      }
      status(code)?;
      let ended = pb_get(&head, 4).and_then(|v| v.int) == Some(1);
      if ended {
        self.sub_stream = None;
      } else {
        self.sub_stream = Some(sub_id);
      }
      let parsed = if bytes.is_empty() {
        None
      } else {
        serde_json::from_slice(bytes).ok()
      };
      return Ok((parsed, !ended));
    }
  }

  pub async fn stream_chat(
    &mut self,
    body: Value,
    submit: &mut Submission,
    req: &Request,
    decisions: &mut crate::approval::Decisions,
    events: &Events,
    mut on_chunk: impl FnMut(bool, &[u8], bool) -> Result<bool>,
  ) -> Result<()> {
    self.stream += 1;
    let chat_id = self.stream;
    let data = body.to_string();
    let frames = encrypt_noise_request(
      &mut self.transport,
      &mut self.send,
      chat_id,
      0,
      "POST",
      "/chat/stream",
      data.as_bytes(),
    )
    .map_err(|_| GATEWAY)?;
    *submit = Submission::Unknown;
    for frame in frames {
      self
        .socket
        .send(Message::binary(frame))
        .await
        .map_err(|_| GATEWAY)?;
    }
    let debug = std::env::var_os("MUSE_PROTOCOL_DEBUG").is_some();
    let mut chat_first = true;
    let mut chat_submitted = false;
    let mut chat_ended = false;
    let interval = std::time::Duration::from_millis(1500);
    let hb_interval = std::time::Duration::from_secs(15);
    let mut next_poll = tokio::time::Instant::now() + interval;
    let mut next_hb = tokio::time::Instant::now() + hb_interval;
    loop {
      let frame = if let Some(frame) = self.deferred.pop_front() {
        frame
      } else if chat_submitted {
        // Only interrupt between complete messages. Keep concurrent chat events in order.
        tokio::select! {
          biased;
          _ = tokio::time::sleep_until(next_poll) => {
            self.polling_chat = Some(chat_id);
            crate::approval::check(self, req, true, decisions).await?;
            self.polling_chat = None;
            let now = tokio::time::Instant::now();
            next_poll = now + interval;
            if now >= next_hb {
              let _ = events.try_send(Ok(
                "{\"type\":\"progress\",\"stage\":\"working\",\"submissionState\":\"submitted\"}\n".into(),
              ));
              next_hb = now + hb_interval;
            }
            continue;
          }
          first = binary(&mut self.socket) => self.assemble(first?).await?,
        }
      } else {
        tokio::select! {
          biased;
          _ = tokio::time::sleep_until(next_hb) => {
            let _ = events.try_send(Ok(
              "{\"type\":\"progress\",\"stage\":\"working\",\"submissionState\":\"submission_unknown\"}\n".into(),
            ));
            next_hb = tokio::time::Instant::now() + hb_interval;
            continue;
          }
          first = binary(&mut self.socket) => self.assemble(first?).await?,
        }
      };
      let sr = pb_decode(&frame).map_err(|_| GATEWAY)?;
      let sf = nested(&sr, 1)?;
      let frame_stream = pb_get(&sf, 1).and_then(|f| f.int);
      if frame_stream == Some(chat_id) {
        let (done, ended) = if chat_first {
          let head = nested(&sf, 3)?;
          let code = pb_get(&head, 1).and_then(|v| v.int).ok_or(GATEWAY)?;
          let ended = pb_get(&head, 4).and_then(|v| v.int) == Some(1);
          if debug {
            eprintln!("[muse-proto-diag] noise POST /chat/stream status={code} end={ended}");
          }
          let bytes = pb_get(&head, 3).and_then(|v| v.bytes).unwrap_or_default();
          if code == 429 {
            return Err(rate_limit_reason(&String::from_utf8_lossy(bytes)));
          }
          status(code)?;
          *submit = Submission::Submitted;
          chat_submitted = true;
          chat_first = false;
          (on_chunk(false, bytes, ended)?, ended)
        } else if let Ok(data_pkt) = nested(&sf, 4) {
          let bytes = pb_get(&data_pkt, 1)
            .and_then(|v| v.bytes)
            .unwrap_or_default();
          let ended = pb_get(&data_pkt, 2).and_then(|v| v.int) == Some(1);
          (on_chunk(false, bytes, ended)?, ended)
        } else {
          (on_chunk(false, &[], true)?, true)
        };
        if ended {
          chat_ended = true;
        }
        if done && chat_submitted && (chat_ended || self.sub_stream.is_some()) {
          return Ok(());
        }
        if chat_ended && self.sub_stream.is_none() {
          return Ok(());
        }
      } else if self.sub_stream.is_some() && frame_stream == self.sub_stream {
        if let Ok(data_pkt) = nested(&sf, 4) {
          let bytes = pb_get(&data_pkt, 1)
            .and_then(|v| v.bytes)
            .unwrap_or_default();
          let ended = pb_get(&data_pkt, 2).and_then(|v| v.int) == Some(1);
          if ended {
            self.sub_stream = None;
          }
          let done = on_chunk(true, bytes, ended)?;
          if done && chat_submitted {
            return Ok(());
          }
          if chat_ended && self.sub_stream.is_none() {
            return Ok(());
          }
        } else if pb_get(&sf, 5).is_some() {
          self.sub_stream = None;
          if chat_ended {
            return Ok(());
          }
        }
      } else {
        return Err(GATEWAY);
      }
    }
  }

  pub async fn request(
    &mut self,
    service: u64,
    path: &str,
    body: Option<Value>,
    submit: Option<&mut Submission>,
    consume: impl FnMut(&[u8]) -> Result<()>,
  ) -> Result<()> {
    self
      .exchange(service, path, body, submit, status, consume)
      .await
  }

  pub(super) async fn evidence(&mut self, path: &str, body: Option<Value>) -> Result<(u64, Value)> {
    let mut code = 0;
    let mut buf = Vec::new();
    let history = path.starts_with("/chat/history?") && body.is_none();
    self
      .exchange(
        0,
        path,
        body,
        None,
        |s| {
          code = s;
          if history && s == 404 {
            Ok(())
          } else {
            status(s)
          }
        },
        |chunk| {
          if buf.len() + chunk.len() > 4 * 1024 * 1024 {
            return Err(GATEWAY);
          }
          buf.extend_from_slice(chunk);
          Ok(())
        },
      )
      .await?;
    Ok((
      code,
      serde_json::from_slice(&buf).map_err(|_| "delete_not_verified")?,
    ))
  }

  async fn exchange(
    &mut self,
    service: u64,
    path: &str,
    body: Option<Value>,
    mut submit: Option<&mut Submission>,
    mut check_status: impl FnMut(u64) -> Result<()>,
    mut consume: impl FnMut(&[u8]) -> Result<()>,
  ) -> Result<()> {
    self.stream += 1;
    let verb = if body.is_some() { "POST" } else { "GET" };
    let data = body.map(|v| v.to_string()).unwrap_or_default();
    let frames = encrypt_noise_request(
      &mut self.transport,
      &mut self.send,
      self.stream,
      service,
      verb,
      path,
      data.as_bytes(),
    )
    .map_err(|_| GATEWAY)?;
    if (path == "/chat/stream") != submit.is_some() {
      return Err("invalid_submission");
    }
    if let Some(s) = submit.as_deref_mut() {
      *s = Submission::Unknown
    }
    for frame in frames {
      self
        .socket
        .send(Message::binary(frame))
        .await
        .map_err(|_| GATEWAY)?
    }
    let mut first = true;
    let mut missing_media = false;
    let mut discarded = 0;
    loop {
      let frame = self.response().await?;
      let sr = pb_decode(&frame).map_err(|_| GATEWAY)?;
      let sf = nested(&sr, 1)?;
      let frame_stream = pb_get(&sf, 1).and_then(|f| f.int);
      if frame_stream != Some(self.stream) {
        if self.polling_chat.is_some()
          && (frame_stream == self.polling_chat
            || self.sub_stream.is_some() && frame_stream == self.sub_stream)
        {
          if self.deferred.len() >= 64
            || self.deferred.iter().map(Vec::len).sum::<usize>() + frame.len() > 1024 * 1024
          {
            return Err("pending_verification");
          }
          self.deferred.push_back(frame);
          continue;
        }
        if self.sub_stream.is_some() && frame_stream == self.sub_stream {
          continue;
        }
        return Err(GATEWAY);
      }
      let (packet, data_field, end_field) = if first {
        let head = nested(&sf, 3)?;
        let code = pb_get(&head, 1).and_then(|v| v.int).ok_or(GATEWAY)?;
        if std::env::var_os("MUSE_PROTOCOL_DEBUG").is_some() {
          eprintln!("[muse-proto-diag] noise {verb} {path} status={code}");
        }
        if code == 429 {
          let bytes = pb_get(&head, 3).and_then(|v| v.bytes).unwrap_or_default();
          return Err(rate_limit_reason(&String::from_utf8_lossy(bytes)));
        }
        missing_media = matches!(code, 404 | 410) && path.starts_with("/fs/raw/");
        if !missing_media {
          check_status(code)?;
        }
        if let Some(s) = submit.take() {
          *s = Submission::Submitted
        }
        first = false;
        (head, 3, 4)
      } else {
        (nested(&sf, 4)?, 1, 2)
      };
      let bytes = pb_get(&packet, data_field)
        .and_then(|v| v.bytes)
        .unwrap_or_default();
      if missing_media {
        // Drain a small error body before reusing this connection for the next turn.
        discarded += frame.len();
        if discarded > 65536 {
          return Err(GATEWAY);
        }
      } else {
        consume(bytes)?;
      }
      if pb_get(&packet, end_field).and_then(|v| v.int) == Some(1) {
        return if missing_media {
          Err("missing_media")
        } else {
          Ok(())
        };
      }
    }
  }

  pub async fn json(&mut self, service: u64, path: &str, body: Option<Value>) -> Result<Value> {
    let mut buf = Vec::new();
    let append = path == "/fs/write" && body.as_ref().is_some_and(|v| v["append"] == true);
    let mut rejected = false;
    self
      .exchange(
        service,
        path,
        body,
        None,
        |code| {
          rejected = append && code == 400;
          if rejected { Ok(()) } else { status(code) }
        },
        |chunk| {
          if buf.len() + chunk.len() > 4 * 1024 * 1024 {
            return Err(GATEWAY);
          }
          buf.extend_from_slice(chunk);
          Ok(())
        },
      )
      .await?;
    // Drain all error frames before a possible overwrite on this connection.
    if rejected {
      return Err("append_rejected");
    }
    let value: Value = serde_json::from_slice(&buf).map_err(|_| GATEWAY)?;
    if value["ok"] == false || !value["error"].is_null() {
      return Err(GATEWAY);
    }
    Ok(value)
  }
}
