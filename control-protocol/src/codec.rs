//! Bidirectional NDJSON codec and bounded line framer for Control Plane v1/v2.

use std::fmt;

use serde::Deserialize;
use serde_json::Value;

use crate::constants::{error_code, JSONRPC_VERSION, MAX_FRAME_BYTES};
use crate::types::{RpcError, RpcFrame, RpcId, RpcNotification, RpcRequest, RpcResponse};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodecError {
    FrameTooLarge { len: usize, max: usize },
    InvalidUtf8(String),
    ParseError(String),
    InvalidRequest { id: Option<RpcId>, message: String },
    InvalidParams { id: Option<RpcId>, message: String },
    SerializeError(String),
}

impl CodecError {
    pub fn error_code(&self) -> Option<i64> {
        match self {
            CodecError::FrameTooLarge { .. }
            | CodecError::InvalidUtf8(_)
            | CodecError::SerializeError(_) => None,
            CodecError::ParseError(_) => Some(error_code::PARSE_ERROR),
            CodecError::InvalidRequest { .. } => Some(error_code::INVALID_REQUEST),
            CodecError::InvalidParams { .. } => Some(error_code::INVALID_PARAMS),
        }
    }

    pub fn error_kind(&self) -> &'static str {
        match self {
            CodecError::FrameTooLarge { .. } => "frame_too_large",
            CodecError::InvalidUtf8(_) => "invalid_utf8",
            CodecError::ParseError(_) => "parse_error",
            CodecError::InvalidRequest { .. } => "invalid_request",
            CodecError::InvalidParams { .. } => "invalid_params",
            CodecError::SerializeError(_) => "serialize_error",
        }
    }

    pub fn to_rpc_error(&self) -> Option<RpcError> {
        let code = self.error_code()?;
        Some(RpcError::new(code, self.to_string()))
    }
}

impl fmt::Display for CodecError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CodecError::FrameTooLarge { len, max } => {
                write!(f, "frame exceeds {max} byte limit ({len} bytes)")
            }
            CodecError::InvalidUtf8(msg) => write!(f, "invalid UTF-8 frame: {msg}"),
            CodecError::ParseError(msg) => write!(f, "invalid JSON: {msg}"),
            CodecError::InvalidRequest { message, .. } => write!(f, "{message}"),
            CodecError::InvalidParams { message, .. } => write!(f, "{message}"),
            CodecError::SerializeError(msg) => write!(f, "failed to serialize frame: {msg}"),
        }
    }
}

impl std::error::Error for CodecError {}

/// Encode a bidirectional `RpcFrame` into compact JSON bytes (without trailing newline).
pub fn encode_frame(frame: &RpcFrame) -> Result<Vec<u8>, CodecError> {
    let bytes = match frame {
        RpcFrame::Request(req) => serde_json::to_vec(req),
        RpcFrame::Notification(notif) => serde_json::to_vec(notif),
        RpcFrame::Response(resp) => serde_json::to_vec(resp),
    }
    .map_err(|e| CodecError::SerializeError(e.to_string()))?;

    if bytes.len() > MAX_FRAME_BYTES {
        return Err(CodecError::FrameTooLarge {
            len: bytes.len(),
            max: MAX_FRAME_BYTES,
        });
    }
    Ok(bytes)
}

/// Encode a bidirectional `RpcFrame` into a single newline-terminated NDJSON line.
pub fn encode_line(frame: &RpcFrame) -> Result<Vec<u8>, CodecError> {
    let mut bytes = encode_frame(frame)?;
    bytes.push(b'\n');
    Ok(bytes)
}

#[derive(Deserialize)]
struct RawEnvelope {
    jsonrpc: Option<String>,
    #[serde(default)]
    id: Option<Value>,
    #[serde(default)]
    method: Option<String>,
    #[serde(default)]
    params: Option<Value>,
    #[serde(default)]
    result: Option<Value>,
    #[serde(default)]
    error: Option<RpcError>,
}

fn parse_id(raw: Option<Value>) -> Result<Option<RpcId>, CodecError> {
    match raw {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => {
            if let Some(i) = n.as_i64() {
                Ok(Some(RpcId::Number(i)))
            } else {
                Err(CodecError::InvalidRequest {
                    id: None,
                    message: "JSON-RPC `id` must be an integer or string".to_owned(),
                })
            }
        }
        Some(Value::String(s)) => Ok(Some(RpcId::String(s))),
        Some(_) => Err(CodecError::InvalidRequest {
            id: None,
            message: "JSON-RPC `id` must be an integer or string".to_owned(),
        }),
    }
}

/// Decode one NDJSON line (with or without trailing `\n`/`\r\n`) into a bidirectional `RpcFrame`.
///
/// Classification rules (JSON-RPC 2.0):
/// - `method` + non-null `id` -> `RpcFrame::Request`
/// - `method` without `id` -> `RpcFrame::Notification`
/// - `result` XOR `error` (no `method`) -> `RpcFrame::Response`
///   - `result` requires a non-null `id`
///   - `error` allows a null `id` (parse / invalid_request responses)
pub fn decode_frame(raw: &[u8]) -> Result<RpcFrame, CodecError> {
    let trimmed = raw
        .strip_suffix(b"\n")
        .unwrap_or(raw)
        .strip_suffix(b"\r")
        .unwrap_or_else(|| raw.strip_suffix(b"\n").unwrap_or(raw));

    if trimmed.len() > MAX_FRAME_BYTES {
        return Err(CodecError::FrameTooLarge {
            len: trimmed.len(),
            max: MAX_FRAME_BYTES,
        });
    }

    let text = std::str::from_utf8(trimmed).map_err(|e| CodecError::InvalidUtf8(e.to_string()))?;

    let envelope: RawEnvelope =
        serde_json::from_str(text).map_err(|e| CodecError::ParseError(e.to_string()))?;

    let has_id_field = envelope.id.is_some();
    let id = parse_id(envelope.id)?;

    if envelope.jsonrpc.as_deref() != Some(JSONRPC_VERSION) {
        return Err(CodecError::InvalidRequest {
            id,
            message: "Expected JSON-RPC 2.0".to_owned(),
        });
    }

    if let Some(method) = envelope.method {
        if envelope.result.is_some() || envelope.error.is_some() {
            return Err(CodecError::InvalidRequest {
                id,
                message: "Frame cannot contain both `method` and `result`/`error`".to_owned(),
            });
        }
        let params = match envelope.params {
            None | Some(Value::Null) => None,
            Some(obj @ Value::Object(_)) => Some(obj),
            Some(_) => {
                return Err(CodecError::InvalidParams {
                    id,
                    message: "`params` must be a JSON object".to_owned(),
                });
            }
        };
        if let Some(req_id) = id {
            Ok(RpcFrame::Request(RpcRequest {
                jsonrpc: JSONRPC_VERSION.to_owned(),
                id: req_id,
                method,
                params,
            }))
        } else {
            Ok(RpcFrame::Notification(RpcNotification {
                jsonrpc: JSONRPC_VERSION.to_owned(),
                method,
                params,
            }))
        }
    } else {
        match (envelope.result, envelope.error) {
            (Some(result), None) => {
                let Some(resp_id) = id else {
                    return Err(CodecError::InvalidRequest {
                        id: None,
                        message: "A success response requires a non-null `id`".to_owned(),
                    });
                };
                Ok(RpcFrame::Response(RpcResponse {
                    jsonrpc: JSONRPC_VERSION.to_owned(),
                    id: Some(resp_id),
                    result: Some(result),
                    error: None,
                }))
            }
            (None, Some(error)) => {
                if !has_id_field {
                    return Err(CodecError::InvalidRequest {
                        id: None,
                        message: "An error response requires an `id` field".to_owned(),
                    });
                }
                Ok(RpcFrame::Response(RpcResponse {
                    jsonrpc: JSONRPC_VERSION.to_owned(),
                    id,
                    result: None,
                    error: Some(error),
                }))
            }
            (Some(_), Some(_)) => Err(CodecError::InvalidRequest {
                id,
                message: "Response cannot contain both `result` and `error`".to_owned(),
            }),
            (None, None) => Err(CodecError::InvalidRequest {
                id,
                message: "Frame must contain `method`, `result`, or `error`".to_owned(),
            }),
        }
    }
}

/// Incremental NDJSON line splitter enforcing `MAX_FRAME_BYTES`.
///
/// Mirrors Swift's `OMGControlLineFramer`: splits on `0x0A`, skips empty lines,
/// and rejects any complete line or incomplete buffered line exceeding `max_frame_bytes`.
#[derive(Debug, Clone)]
pub struct LineFramer {
    buffer: Vec<u8>,
    max_frame_bytes: usize,
}

impl Default for LineFramer {
    fn default() -> Self {
        Self::new(MAX_FRAME_BYTES)
    }
}

impl LineFramer {
    pub fn new(max_frame_bytes: usize) -> Self {
        Self {
            buffer: Vec::new(),
            max_frame_bytes,
        }
    }

    pub fn append(&mut self, chunk: &[u8]) -> Result<Vec<Vec<u8>>, CodecError> {
        self.buffer.extend_from_slice(chunk);
        let mut frames = Vec::new();
        let mut start = 0;

        while let Some(rel_nl) = self.buffer[start..].iter().position(|&b| b == b'\n') {
            let nl = start + rel_nl;
            let mut line = &self.buffer[start..nl];
            if let Some(stripped) = line.strip_suffix(b"\r") {
                line = stripped;
            }
            if line.len() > self.max_frame_bytes {
                let len = line.len();
                self.buffer.clear();
                return Err(CodecError::FrameTooLarge {
                    len,
                    max: self.max_frame_bytes,
                });
            }
            if !line.is_empty() {
                frames.push(line.to_vec());
            }
            start = nl + 1;
        }

        if start > 0 {
            self.buffer.drain(..start);
        }

        if self.buffer.len() > self.max_frame_bytes {
            let len = self.buffer.len();
            self.buffer.clear();
            return Err(CodecError::FrameTooLarge {
                len,
                max: self.max_frame_bytes,
            });
        }

        Ok(frames)
    }

    pub fn buffered_len(&self) -> usize {
        self.buffer.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn round_trip_request_notification_and_response() {
        let req = RpcFrame::Request(RpcRequest::new(1, "ping", Some(json!({"echo": true}))));
        let line = encode_line(&req).unwrap();
        assert!(line.ends_with(b"\n"));
        assert_eq!(decode_frame(&line).unwrap(), req);

        let notif = RpcFrame::Notification(RpcNotification::new(
            "$/cancel",
            Some(json!({"id": "req-1"})),
        ));
        let line = encode_line(&notif).unwrap();
        assert_eq!(decode_frame(&line).unwrap(), notif);

        let resp = RpcFrame::Response(RpcResponse::success(
            RpcId::String("srv-1".to_owned()),
            json!({"ok": true}),
        ));
        let line = encode_line(&resp).unwrap();
        assert_eq!(decode_frame(&line).unwrap(), resp);
    }

    #[test]
    fn line_framer_handles_chunks_and_oversize() {
        let mut framer = LineFramer::new(32);
        assert!(framer.append(b"{\"a\":").unwrap().is_empty());
        assert_eq!(framer.buffered_len(), 5);
        let frames = framer.append(b"1}\n\n{\"b\":2}\r\n{\"c\":").unwrap();
        assert_eq!(frames, vec![b"{\"a\":1}".to_vec(), b"{\"b\":2}".to_vec()]);
        assert_eq!(framer.buffered_len(), 5);

        let err = framer.append(&[b'x'; 40]).unwrap_err();
        assert_eq!(err.error_kind(), "frame_too_large");
        assert_eq!(framer.buffered_len(), 0);
    }

    #[test]
    fn encode_rejects_oversize_frame() {
        let huge = "a".repeat(MAX_FRAME_BYTES + 1);
        let frame = RpcFrame::Notification(RpcNotification::new("event", Some(json!({"d": huge}))));
        let err = encode_frame(&frame).unwrap_err();
        assert_eq!(err.error_kind(), "frame_too_large");
    }
}
