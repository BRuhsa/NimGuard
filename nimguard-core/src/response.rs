//! Response primitives shared by the HTTP routes and the request pipeline.
//!
//! Transport only: writing JSON bodies and reading an upstream body back to
//! the client. No policy, no scheduling, no metrics.

use tokio_stream::{Stream, StreamExt};

/// OpenAI-compatible error envelope.
///
/// SDKs read `error.message` / `error.type` / `error.code`; a bare string
/// under `error` leaves them with undefined fields they cannot surface to
/// the user.
#[derive(Debug, Clone, serde::Serialize)]
pub struct ErrorEnvelope {
    pub error: ErrorEnvelopeBody,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct ErrorEnvelopeBody {
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub r#type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub param: Option<String>,
}

/// Convenience constructor for an OpenAI-compatible error envelope.
pub fn error_envelope(
    message: &str,
    r#type: Option<&str>,
    code: Option<&str>,
    param: Option<&str>,
) -> ErrorEnvelope {
    ErrorEnvelope::new(message, r#type, code, param)
}

impl ErrorEnvelope {
    pub fn new(
        message: &str,
        r#type: Option<&str>,
        code: Option<&str>,
        param: Option<&str>,
    ) -> Self {
        Self {
            error: ErrorEnvelopeBody {
                message: message.to_string(),
                r#type: r#type
                    .map(|s| s.to_string())
                    .or(Some("server_error".to_string())),
                code: code.map(|s| s.to_string()),
                param: param.map(|s| s.to_string()),
            },
        }
    }

    /// Serialize the envelope to a JSON string.
    pub fn to_json(&self) -> serde_json::Result<String> {
        serde_json::to_string(self)
    }
}

/// JSON response headers and body, ready to write to an HTTP response.
#[derive(Debug, Clone)]
pub struct JsonResponse {
    pub status_code: u16,
    pub content_type: &'static str,
    pub content_length: usize,
    pub body: Vec<u8>,
}

impl JsonResponse {
    /// Create a JSON response from a serializable payload.
    pub fn new<T: serde::Serialize>(status_code: u16, payload: &T) -> serde_json::Result<Self> {
        let body = serde_json::to_vec(payload)?;
        Ok(Self {
            status_code,
            content_type: "application/json",
            content_length: body.len(),
            body,
        })
    }
}

/// Read a byte stream to completion as a String.
///
/// Success bodies stream through `pipe_to_client` instead; this is for error
/// bodies that must be inspected before being forwarded.
pub async fn read_body_text<S, E>(mut stream: S) -> String
where
    S: Stream<Item = Result<Vec<u8>, E>> + Unpin,
    E: std::fmt::Debug,
{
    let mut chunks = Vec::new();
    while let Some(item) = stream.next().await {
        match item {
            Ok(chunk) => chunks.extend_from_slice(&chunk),
            Err(_) => break,
        }
    }
    String::from_utf8_lossy(&chunks).into_owned()
}

/// Read a byte stream to completion as raw bytes.
pub async fn read_body_bytes<S, E>(mut stream: S) -> Vec<u8>
where
    S: Stream<Item = Result<Vec<u8>, E>> + Unpin,
    E: std::fmt::Debug,
{
    let mut chunks = Vec::new();
    while let Some(item) = stream.next().await {
        match item {
            Ok(chunk) => chunks.extend_from_slice(&chunk),
            Err(_) => break,
        }
    }
    chunks
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_envelope_defaults() {
        let env = ErrorEnvelope::new("Something went wrong", None, None, None);
        let json = env.to_json().unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed["error"]["message"], "Something went wrong");
        assert_eq!(parsed["error"]["type"], "server_error");
        assert_eq!(parsed["error"]["code"], serde_json::Value::Null);
        assert_eq!(parsed["error"]["param"], serde_json::Value::Null);
    }

    #[test]
    fn error_envelope_with_all_fields() {
        let env = ErrorEnvelope::new(
            "Rate limited",
            Some("rate_limited"),
            Some("429"),
            Some("requests"),
        );
        let json = env.to_json().unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed["error"]["message"], "Rate limited");
        assert_eq!(parsed["error"]["type"], "rate_limited");
        assert_eq!(parsed["error"]["code"], "429");
        assert_eq!(parsed["error"]["param"], "requests");
    }

    #[test]
    fn json_response_serializes_payload() {
        #[derive(serde::Serialize)]
        struct Payload {
            ok: bool,
        }
        let payload = Payload { ok: true };
        let resp = JsonResponse::new(200, &payload).unwrap();
        assert_eq!(resp.status_code, 200);
        assert_eq!(resp.content_type, "application/json");
        let body: serde_json::Value = serde_json::from_slice(&resp.body).unwrap();
        assert_eq!(body["ok"], true);
        assert_eq!(resp.content_length, resp.body.len());
    }

    #[tokio::test]
    async fn read_body_text_concatenates_chunks() {
        let stream = tokio_stream::iter(vec![
            Ok::<Vec<u8>, &str>(vec![b'H', b'e', b'l', b'l', b'o']),
            Ok::<Vec<u8>, &str>(vec![b' ', b'W', b'o', b'r', b'l', b'd']),
        ]);
        let text = read_body_text(stream).await;
        assert_eq!(text, "Hello World");
    }

    #[tokio::test]
    async fn read_body_text_handles_empty_stream() {
        let stream = tokio_stream::iter(vec![] as Vec<Result<Vec<u8>, &'static str>>);
        let text = read_body_text(stream).await;
        assert_eq!(text, "");
    }

    #[tokio::test]
    async fn read_body_text_stops_on_error() {
        let stream = tokio_stream::iter(vec![
            Ok::<Vec<u8>, &str>(vec![b'P', b'a', b'r', b't', b'i', b'a', b'l']),
            Err::<Vec<u8>, &str>("stream error"),
        ]);
        let text = read_body_text(stream).await;
        assert_eq!(text, "Partial");
    }

    #[tokio::test]
    async fn read_body_bytes_concatenates_chunks() {
        let stream = tokio_stream::iter(vec![
            Ok::<Vec<u8>, &str>(vec![1, 2, 3]),
            Ok::<Vec<u8>, &str>(vec![4, 5, 6]),
        ]);
        let bytes = read_body_bytes(stream).await;
        assert_eq!(bytes, vec![1, 2, 3, 4, 5, 6]);
    }
}
