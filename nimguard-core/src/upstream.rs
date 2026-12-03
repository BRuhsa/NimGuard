//! Upstream API client for NVIDIA NIM (OpenAI-compatible).
//!
//! Forwards requests to the configured NIM base URL, injecting the configured
//! API key as the Authorization bearer token. Filters hop-by-hop headers and
//! normalizes transport errors so the retry policy can key off error codes
//! (ECONNREFUSED, ECONNRESET, ETIMEDOUT, etc.).

use reqwest::{header, Client};
use std::time::Duration;

/// Headers that must not be blindly forwarded (hop-by-hop or proxy-managed).
const FORBIDDEN_REQUEST_HEADERS: &[&str] = &[
    "host",
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailers",
    "transfer-encoding",
    "upgrade",
    "content-length", // recomputed for the request body
    // The client may advertise encodings reqwest cannot decode. The proxy owns
    // upstream decoding and inserts its own supported Accept-Encoding below.
    "accept-encoding",
];

/// Headers that must not be forwarded back to the client (hop-by-hop).
const FORBIDDEN_RESPONSE_HEADERS: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailers",
    "transfer-encoding",
    "upgrade",
    // The body has already been decoded, so these no longer describe what
    // we forward — passing them on corrupts or truncates the body.
    "content-encoding",
    "content-length",
];

/// Remove the base URL's own last path segment from a client pathname.
///
/// Clients commonly configure their base URL as `.../v1` and also send `/v1`
/// as part of each request path; the prefix must not be duplicated upstream
/// (`.../v1/v1/chat/completions`). Returns `""` when the path addresses only
/// the version prefix itself (`/v1` → `""`, `/v1/` → `"/"`).
pub fn strip_base_path(pathname: &str, base_path_segment: &str) -> String {
    let prefix = format!("/{}", base_path_segment);
    if !base_path_segment.is_empty()
        && (pathname == prefix || pathname.starts_with(&format!("{}/", prefix)))
    {
        return pathname[prefix.len()..].to_string();
    }
    pathname.to_string()
}

/// Error returned by the upstream client.
#[derive(Debug, thiserror::Error)]
pub enum UpstreamError {
    #[error("HTTP request failed: {0}")]
    Request(#[from] reqwest::Error),

    #[error("Invalid header value: {0}")]
    InvalidHeader(String),

    #[error("Invalid URL: {0}")]
    InvalidUrl(String),
}

impl UpstreamError {
    /// Surface a transport error code (e.g. `ECONNREFUSED`, `ETIMEDOUT`)
    /// from the underlying error chain, or `None` if none is found.
    ///
    /// Mirrors undici's `cause.code` chain walk in `src/upstream.js:204–212`.
    pub fn code(&self) -> Option<&str> {
        match self {
            UpstreamError::Request(err) => extract_error_code(err),
            _ => None,
        }
    }
}

/// Extract a transport error code from a `reqwest::Error`.
///
/// Mirrors undici's `cause.code` chain walk in `src/upstream.js:204–212`.
/// Timeouts and connection failures retain their specific codes. An interrupted
/// send or a response body that terminates before it can be decoded is treated
/// like a connection reset: the upstream may already have processed the request,
/// but the bounded retry policy is the best available recovery for these
/// transient transport failures.
fn extract_error_code(err: &reqwest::Error) -> Option<&str> {
    if err.is_timeout() {
        return Some("ETIMEDOUT");
    }
    if err.is_connect() {
        return Some("ECONNREFUSED");
    }
    if err.is_request() || err.is_body() || err.is_decode() {
        return Some("ECONNRESET");
    }
    None
}

/// Upstream API client.
///
/// Owns a `reqwest::Client` with a per-request timeout. Each `request()` call
/// forwards to `base_url + _upstream_path(path)`, injects the bearer token,
/// filters hop-by-hop headers, and normalizes transport errors.
pub struct UpstreamClient {
    client: Client,
    base_url: String,
    api_key: String,
    base_path_segment: String,
    request_timeout_ms: u64,
}

impl UpstreamClient {
    /// Create a new upstream client.
    ///
    /// `base_url` is stripped of trailing slashes. Its last path segment is
    /// remembered as `base_path_segment` so the prefix is not duplicated
    /// when forwarding client request paths.
    pub fn new(
        base_url: &str,
        api_key: &str,
        request_timeout_ms: u64,
    ) -> Result<Self, UpstreamError> {
        let base_url = base_url.trim_end_matches('/').to_string();
        let base_path_segment = extract_base_path_segment(&base_url);
        let client = Client::builder()
            .timeout(Duration::from_millis(request_timeout_ms))
            .build()
            .map_err(UpstreamError::Request)?;
        Ok(Self {
            client,
            base_url,
            api_key: api_key.to_string(),
            base_path_segment,
            request_timeout_ms,
        })
    }

    /// Join a client request path with the configured base URL without
    /// duplicating the base URL's own last path segment.
    pub fn upstream_path(&self, path: &str) -> String {
        let (pathname, search) = match path.find('?') {
            Some(idx) => (&path[..idx], &path[idx..]),
            None => (path, ""),
        };
        let mut pathname = strip_base_path(pathname, &self.base_path_segment);
        if !pathname.starts_with('/') {
            pathname = format!("/{}", pathname);
        }
        format!("{}{}", pathname, search)
    }

    /// Forward a request to the upstream NIM endpoint.
    ///
    /// Filters forbidden request headers, injects `Authorization: Bearer`,
    /// sets `Accept: */*` and `Accept-Encoding: gzip`, and applies the
    /// configured timeout. On transport failure, normalizes the error code so
    /// the retry policy can decide. The response body is decoded and buffered
    /// into memory.
    pub async fn request(
        &self,
        method: &str,
        path: &str,
        headers: &[(String, String)],
        body: Option<Vec<u8>>,
    ) -> Result<UpstreamResponse, UpstreamError> {
        let url = format!("{}{}", self.base_url, self.upstream_path(path));

        let mut forward_headers = header::HeaderMap::new();
        for (key, value) in headers {
            let lower = key.to_lowercase();
            if FORBIDDEN_REQUEST_HEADERS
                .iter()
                .any(|&f| f == lower.as_str())
            {
                continue;
            }
            forward_headers.insert(
                header::HeaderName::from_lowercase(key.as_bytes())
                    .map_err(|_| UpstreamError::InvalidHeader(key.clone()))?,
                header::HeaderValue::from_str(value)
                    .map_err(|_| UpstreamError::InvalidHeader(value.clone()))?,
            );
        }

        // The proxy owns authentication; inject the configured bearer token.
        forward_headers.insert(
            header::AUTHORIZATION,
            header::HeaderValue::from_str(&format!("Bearer {}", self.api_key))
                .map_err(|_| UpstreamError::InvalidHeader(self.api_key.clone()))?,
        );
        forward_headers
            .entry(header::ACCEPT)
            .or_insert(header::HeaderValue::from_static("*/*"));
        // Advertise only what this reqwest build can transparently decode.
        // Response Content-Encoding is stripped after decoding before the body
        // is returned to the client.
        forward_headers.insert(
            header::ACCEPT_ENCODING,
            header::HeaderValue::from_static("gzip"),
        );

        let method = method
            .parse::<reqwest::Method>()
            .map_err(|_| UpstreamError::InvalidUrl(format!("invalid method: {method}")))?;

        let mut req = self.client.request(method, &url).headers(forward_headers);
        if let Some(body) = body {
            req = req.body(reqwest::Body::from(body));
        }

        let res = req.send().await.map_err(UpstreamError::Request)?;
        let status = res.status();
        let mut response_headers = Vec::new();
        for (key, value) in res.headers() {
            let lower = key.as_str().to_lowercase();
            if FORBIDDEN_RESPONSE_HEADERS
                .iter()
                .any(|&f| f == lower.as_str())
            {
                continue;
            }
            response_headers.push((
                key.as_str().to_string(),
                value
                    .to_str()
                    .map_err(|_| UpstreamError::InvalidHeader(key.as_str().to_string()))?
                    .to_string(),
            ));
        }

        let body_bytes = res.bytes().await.map_err(UpstreamError::Request)?;

        Ok(UpstreamResponse {
            status_code: status.as_u16(),
            headers: response_headers,
            body: body_bytes.to_vec(),
            ok: status.is_success(),
        })
    }

    /// Per-request timeout in milliseconds.
    pub fn request_timeout_ms(&self) -> u64 {
        self.request_timeout_ms
    }

    /// The base URL's last path segment (e.g. `"v1"` for `.../v1`), or `""` if none.
    pub fn base_path_segment(&self) -> &str {
        &self.base_path_segment
    }
}

/// Upstream HTTP response.
pub struct UpstreamResponse {
    pub status_code: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub ok: bool,
}

/// Extract the last path segment of the base URL (e.g. `http://host/v1` → `v1`).
fn extract_base_path_segment(base_url: &str) -> String {
    let Ok(url) = url::Url::parse(base_url) else {
        return String::new();
    };
    url.path_segments()
        .and_then(|mut segs| segs.next_back())
        .unwrap_or("")
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_base_path_removes_version_prefix() {
        assert_eq!(
            strip_base_path("/v1/chat/completions", "v1"),
            "/chat/completions"
        );
        assert_eq!(strip_base_path("/v1/", "v1"), "/");
        assert_eq!(strip_base_path("/v1", "v1"), "");
    }

    #[test]
    fn strip_base_path_no_prefix_when_not_matching() {
        assert_eq!(
            strip_base_path("/v2/chat/completions", "v1"),
            "/v2/chat/completions"
        );
        assert_eq!(strip_base_path("/models", "v1"), "/models");
    }

    #[test]
    fn strip_base_path_empty_segment() {
        assert_eq!(
            strip_base_path("/chat/completions", ""),
            "/chat/completions"
        );
    }

    #[test]
    fn upstream_path_joins_with_base_url() {
        let client = make_test_client("http://127.0.0.1:8765/v1");
        assert_eq!(
            client.upstream_path("/chat/completions"),
            "/chat/completions"
        );
        assert_eq!(client.upstream_path("/models"), "/models");
    }

    #[test]
    fn upstream_path_strips_duplicate_prefix() {
        let client = make_test_client("http://127.0.0.1:8765/v1");
        // Client sends /v1/chat/completions → upstream should get /chat/completions
        assert_eq!(
            client.upstream_path("/v1/chat/completions"),
            "/chat/completions"
        );
        // Client sends /v1 → upstream gets / (root, not a real resource)
        assert_eq!(client.upstream_path("/v1"), "/");
    }

    #[test]
    fn upstream_path_preserves_query_string() {
        let client = make_test_client("http://127.0.0.1:8765/v1");
        assert_eq!(client.upstream_path("/models?page=2"), "/models?page=2");
    }

    #[test]
    fn extract_error_code_returns_none_for_non_transport_error() {
        // InvalidHeader is not a reqwest::Error, so code() returns None.
        let upstream_err = UpstreamError::InvalidHeader("bad".to_string());
        assert_eq!(upstream_err.code(), None);
    }

    #[tokio::test]
    async fn request_advertises_only_supported_content_encoding() {
        use std::io::{Read, Write};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0; 4096];
            let read = stream.read(&mut request).unwrap();
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                .unwrap();
            String::from_utf8_lossy(&request[..read]).into_owned()
        });

        let client = make_test_client(&format!("http://{addr}/v1"));
        let headers = [("accept-encoding".to_string(), "br, zstd".to_string())];
        let response = client
            .request("GET", "/models", &headers, None)
            .await
            .unwrap();
        assert_eq!(response.body, b"{}");

        let request = server.join().unwrap().to_ascii_lowercase();
        assert!(
            request.contains("\r\naccept-encoding: gzip\r\n"),
            "unexpected request headers: {request}"
        );
    }

    #[tokio::test]
    async fn request_classifies_truncated_response_body_as_retryable() {
        use std::io::{Read, Write};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0; 4096];
            let _ = stream.read(&mut request);
            // Promise a 64-byte body, then close after only two bytes.
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 64\r\nConnection: close\r\n\r\n{}")
                .unwrap();
        });

        let client = make_test_client(&format!("http://{addr}/v1"));
        let err = match client.request("GET", "/models", &[], None).await {
            Ok(_) => panic!("request unexpectedly succeeded"),
            Err(err) => err,
        };
        server.join().unwrap();

        assert!(
            crate::retry::is_retryable_error(err.code(), None),
            "truncated response should be retryable: {err}"
        );
    }

    #[tokio::test]
    async fn request_classifies_connection_closed_before_response_as_retryable() {
        use std::io::Read;

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0; 4096];
            let _ = stream.read(&mut request);
            // Drop the connection without writing an HTTP response.
        });

        let client = make_test_client(&format!("http://{addr}/v1"));
        let err = match client.request("GET", "/models", &[], None).await {
            Ok(_) => panic!("request unexpectedly succeeded"),
            Err(err) => err,
        };
        server.join().unwrap();

        assert!(
            crate::retry::is_retryable_error(err.code(), None),
            "interrupted request should be retryable: {err}"
        );
    }

    fn make_test_client(base_url: &str) -> UpstreamClient {
        UpstreamClient {
            client: Client::new(),
            base_url: base_url.to_string(),
            api_key: "test-key".to_string(),
            base_path_segment: extract_base_path_segment(base_url),
            request_timeout_ms: 5000,
        }
    }
}
