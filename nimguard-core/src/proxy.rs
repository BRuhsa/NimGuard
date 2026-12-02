//! HTTP proxy server — the HTTP surface only.
//!
//! Routes each connection: the local status endpoint, obvious local answers
//! (malformed URLs, browser noise, paths that address only the version
//! prefix), and everything else to the request pipeline in `core::request`,
//! which owns scheduling, retries, forwarding, and exactly-once per-request
//! bookkeeping.

use crate::adaptive::AdaptiveRateController;
use crate::config::Config;
use crate::logger::ChildLogger;
use crate::metrics::Metrics;
use crate::request::{handle_api_request, PipelineResult, ProxyResponse};
use crate::response::{error_envelope, JsonResponse};
use crate::scheduler::Scheduler;
use crate::upstream::UpstreamClient;
use http_body_util::BodyExt as _;
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::tokio::TokioIo;
use std::collections::HashMap;
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::sync::Mutex;

const STATUS_PATH: &str = "/_/status";

/// Response body type used by the proxy.
type Body = http_body_util::Full<bytes::Bytes>;

/// Boxed error type for the hyper service (must be `Error + Send + Sync`).
type BoxError = Box<dyn std::error::Error + Send + Sync>;

/// Future type for the proxy service (explicitly `Send` for `tokio::spawn`).
type ServiceFuture = Pin<Box<dyn Future<Output = Result<Response<Body>, BoxError>> + Send>>;

/// Create the HTTP proxy server.
pub fn create_proxy(
    config: Config,
    scheduler: Scheduler,
    adaptive: AdaptiveRateController,
    upstream: UpstreamClient,
    metrics: Metrics,
    logger: ChildLogger,
) -> Proxy {
    Proxy {
        config,
        scheduler,
        adaptive: Arc::new(Mutex::new(adaptive)),
        upstream: Arc::new(upstream),
        metrics: Arc::new(Mutex::new(metrics)),
        logger: Arc::new(logger),
    }
}

/// The HTTP proxy server. Holds all dependencies needed to handle requests.
///
/// All shared mutable state (`adaptive`, `metrics`) is wrapped in
/// `tokio::sync::Mutex` so concurrent request handlers can safely acquire
/// it. `Scheduler` is already internally synchronized (`Arc` + `std::sync::Mutex`)
/// and is `Clone`, so it can be shared freely.
pub struct Proxy {
    config: Config,
    scheduler: Scheduler,
    adaptive: Arc<Mutex<AdaptiveRateController>>,
    upstream: Arc<UpstreamClient>,
    metrics: Arc<Mutex<Metrics>>,
    logger: Arc<ChildLogger>,
}

impl Proxy {
    /// Build a hyper `Service` from this proxy's shared state.
    pub fn make_service(&self) -> ProxyService {
        ProxyService {
            config: self.config.clone(),
            scheduler: self.scheduler.clone(),
            adaptive: Arc::clone(&self.adaptive),
            upstream: Arc::clone(&self.upstream),
            metrics: Arc::clone(&self.metrics),
            logger: Arc::clone(&self.logger),
        }
    }

    /// Serve on the given address, returning when the server is shut down.
    pub async fn serve(&self, addr: SocketAddr) -> Result<(), std::io::Error> {
        let service = self.make_service();
        let listener = TcpListener::bind(addr).await?;
        loop {
            let (stream, _) = listener.accept().await?;
            let io = TokioIo::new(stream);
            let svc = service.clone();
            tokio::spawn(async move {
                if let Err(err) = http1::Builder::new().serve_connection(io, svc).await {
                    tracing::warn!("connection error: {err}");
                }
            });
        }
    }
}

/// Hyper service wrapping the proxy's shared state.
#[derive(Clone)]
pub(crate) struct ProxyService {
    config: Config,
    scheduler: Scheduler,
    adaptive: Arc<Mutex<AdaptiveRateController>>,
    upstream: Arc<UpstreamClient>,
    metrics: Arc<Mutex<Metrics>>,
    logger: Arc<ChildLogger>,
}

impl hyper::service::Service<Request<Incoming>> for ProxyService {
    type Response = Response<Body>;
    type Error = BoxError;
    type Future = ServiceFuture;

    fn call(&self, req: Request<Incoming>) -> Self::Future {
        let config = self.config.clone();
        let scheduler = self.scheduler.clone();
        let adaptive = Arc::clone(&self.adaptive);
        let upstream = Arc::clone(&self.upstream);
        let metrics = Arc::clone(&self.metrics);
        let logger = Arc::clone(&self.logger);

        Box::pin(async move {
            handle_request(
                req,
                &config,
                &scheduler,
                &adaptive,
                &upstream,
                &metrics,
                &logger,
            )
            .await
        })
    }
}

/// Handle one HTTP request: route it, run the pipeline, write the response.
async fn handle_request(
    req: Request<Incoming>,
    config: &Config,
    scheduler: &Scheduler,
    adaptive: &Arc<Mutex<AdaptiveRateController>>,
    upstream: &Arc<UpstreamClient>,
    metrics: &Arc<Mutex<Metrics>>,
    logger: &Arc<ChildLogger>,
) -> Result<Response<Body>, BoxError> {
    let method = req.method().to_string();
    let path = req.uri().path().to_string();

    // --- Status endpoint (local observability) ---
    if path == STATUS_PATH && method == "GET" {
        return handle_status(config, scheduler, adaptive, metrics).await;
    }

    // Only forward paths that look like API endpoints; reject others to avoid
    // becoming an open forward proxy.
    if !path.starts_with('/') {
        return error_response(
            404,
            "Malformed request URL.",
            "invalid_request_error",
            "not_found",
        );
    }

    // Browser noise: opening the status URL in a browser also fetches these.
    // Answer locally instead of spending a dispatch slot, a rate-budget token,
    // and a round trip on them.
    if path == "/" || path == "/favicon.ico" {
        return error_response(
            404,
            &format!("No resource at {path}."),
            "invalid_request_error",
            "not_found",
        );
    }

    // A path that addresses only the base URL's version segment (/v1 or
    // /v1/) maps to the upstream root, which is never a resource on an
    // OpenAI-compatible server. Answer locally in the shape an SDK can parse.
    let upstream_client = upstream.as_ref();
    let resource = upstream_client.upstream_path(&path);
    if resource == "" || resource == "/" {
        let mut fields = HashMap::new();
        fields.insert("event".to_string(), serde_json::json!("local_not_found"));
        fields.insert("path".to_string(), serde_json::json!(path));
        logger.info(&fields);
        let prefix = if upstream_client.base_path_segment().is_empty() {
            String::new()
        } else {
            format!("/{}", upstream_client.base_path_segment())
        };
        return error_response(
            404,
            &format!(
                "No resource at {path}. API requests use {prefix}/chat/completions or {prefix}/models; proxy status is at {STATUS_PATH}."
            ),
            "invalid_request_error",
            "not_found",
        );
    }

    // --- Forward to the request pipeline ---
    // Read the full request body into memory.
    let body_bytes = match req.collect().await {
        Ok(collected) => Some(collected.to_bytes().to_vec()),
        Err(_) => None,
    };

    let result = {
        let mut adaptive_guard = adaptive.lock().await;
        let mut metrics_guard = metrics.lock().await;
        handle_api_request(
            scheduler,
            &mut *adaptive_guard,
            &mut *metrics_guard,
            upstream_client,
            config.max_retries,
            &method,
            &path,
            body_bytes,
        )
        .await
    };

    match result {
        PipelineResult::Response(resp) => Ok(build_response(resp)),
        PipelineResult::ClientGone => {
            // Client disconnected while queued; no response should be sent.
            Ok(Response::builder()
                .status(StatusCode::BAD_REQUEST)
                .body(Body::default())
                .unwrap())
        }
    }
}

/// Handle the `/_/status` observability endpoint.
async fn handle_status(
    config: &Config,
    scheduler: &Scheduler,
    adaptive: &Arc<Mutex<AdaptiveRateController>>,
    metrics: &Arc<Mutex<Metrics>>,
) -> Result<Response<Body>, BoxError> {
    let scheduler_state = scheduler.snapshot();
    let adaptive_state = {
        let guard = adaptive.lock().await;
        guard.snapshot()
    };
    let metrics_state = {
        let guard = metrics.lock().await;
        guard.snapshot()
    };

    let body = serde_json::json!({
        "ok": true,
        "config": {
            "targetRpm": config.target_rpm,
            "maxInFlight": config.max_in_flight,
            "maxQueued": config.max_queued,
            "listenHost": config.listen_host,
            "listenPort": config.listen_port,
            "assumedRpmCeiling": config.assumed_rpm_ceiling,
            "effectiveRpmCeiling": config.effective_rpm_ceiling,
            "safetyMargin": config.safety_margin,
            "maxRetries": config.max_retries,
        },
        "scheduler": serde_json::to_value(&scheduler_state).unwrap_or_default(),
        "adaptive": serde_json::to_value(&adaptive_state).unwrap_or_default(),
        "metrics": serde_json::to_value(&metrics_state).unwrap_or_default(),
    });

    let json = serde_json::to_vec(&body).unwrap_or_default();
    Ok(Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "application/json")
        .header("content-length", json.len())
        .body(Body::from(json))
        .unwrap())
}

/// Build an error JSON response with an OpenAI-compatible envelope.
fn error_response(
    status_code: u16,
    message: &str,
    r#type: &str,
    code: &str,
) -> Result<Response<Body>, BoxError> {
    let envelope = error_envelope(message, Some(r#type), Some(code), None);
    let json = JsonResponse::new(status_code, &envelope).unwrap();
    Ok(Response::builder()
        .status(
            StatusCode::from_u16(json.status_code)
                .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        )
        .header("content-type", json.content_type)
        .header("content-length", json.content_length)
        .body(Body::from(json.body))
        .unwrap())
}

/// Build a hyper `Response` from a `ProxyResponse`.
fn build_response(resp: ProxyResponse) -> Response<Body> {
    let mut builder = Response::builder().status(
        StatusCode::from_u16(resp.status_code)
            .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
    );

    for (key, value) in &resp.headers {
        builder = builder.header(key, value);
    }

    builder.body(Body::from(resp.body)).unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scheduler::{FakeClock, Scheduler};
    use crate::upstream::UpstreamClient;
    use reqwest::Client;
    use std::collections::HashMap;
    use std::net::SocketAddr;

    fn make_test_config() -> Config {
        Config {
            api_key: Some("test-key".to_string()),
            warnings: Vec::new(),
            base_url: "http://127.0.0.1:9999/v1".to_string(),
            listen_host: "127.0.0.1".to_string(),
            listen_port: 0,
            assumed_rpm_ceiling: 1000,
            safety_margin: 0.25,
            effective_rpm_ceiling: 750,
            target_rpm: 1000,
            max_in_flight: 10,
            max_queued: 100,
            max_retries: 3,
            base_backoff_ms: 100,
            max_backoff_ms: 5000,
            request_timeout_ms: 10000,
            log_level: "error".to_string(),
            persistence_enabled: false,
            persistence_path: "./nimguard-state.json".to_string(),
        }
    }

    fn make_test_proxy() -> Proxy {
        let config = make_test_config();
        let clock = crate::scheduler::SystemClock;
        let scheduler = Scheduler::new(clock.clone(), 1000, 100, 10, 60000);
        let adaptive = AdaptiveRateController::new(1000, None, None, None, None, None);
        let upstream = UpstreamClient::new("http://127.0.0.1:9999/v1", "test-key", 5000).unwrap();
        let metrics = Metrics::new(clock);
        let logger = ChildLogger::new(HashMap::new());
        create_proxy(config, scheduler, adaptive, upstream, metrics, logger)
    }

    #[test]
    fn create_proxy_constructs() {
        let _proxy = make_test_proxy();
    }

    async fn start_proxy_server(proxy: &Proxy) -> SocketAddr {
        let addr: SocketAddr = "127.0.0.1:0".parse().unwrap();
        let listener = TcpListener::bind(addr).await.unwrap();
        let bound_addr = listener.local_addr().unwrap();

        let service = proxy.make_service();
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let io = TokioIo::new(stream);
                let svc = service.clone();
                tokio::spawn(async move {
                    if let Err(err) = http1::Builder::new().serve_connection(io, svc).await {
                        tracing::warn!("connection error: {err}");
                    }
                });
            }
        });

        // Give the server a moment to start accepting connections.
        tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
        bound_addr
    }

    #[tokio::test]
    async fn status_endpoint_returns_observability() {
        let proxy = make_test_proxy();
        let addr = start_proxy_server(&proxy).await;

        let client = Client::new();
        let uri = format!("http://{addr}{STATUS_PATH}");
        let res = client.get(uri).send().await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let body = res.bytes().await.unwrap();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["ok"], true);
        assert!(json["config"].is_object());
        assert!(json["scheduler"].is_object());
        assert!(json["adaptive"].is_object());
        assert!(json["metrics"].is_object());
    }

    #[tokio::test]
    async fn root_and_favicon_return_404_locally() {
        let proxy = make_test_proxy();
        let addr = start_proxy_server(&proxy).await;

        let client = Client::new();
        for path in ["/", "/favicon.ico"] {
            let uri = format!("http://{addr}{path}");
            let res = client.get(uri).send().await.unwrap();
            assert_eq!(res.status(), StatusCode::NOT_FOUND, "path {path}");
            let body = res.bytes().await.unwrap();
            let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(json["error"]["code"], "not_found");
        }
    }

    #[tokio::test]
    async fn version_prefix_only_returns_404_locally() {
        let proxy = make_test_proxy();
        let addr = start_proxy_server(&proxy).await;

        let client = Client::new();
        for path in ["/v1", "/v1/"] {
            let uri = format!("http://{addr}{path}");
            let res = client.get(uri).send().await.unwrap();
            assert_eq!(res.status(), StatusCode::NOT_FOUND, "path {path}");
            let body = res.bytes().await.unwrap();
            let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(json["error"]["code"], "not_found");
        }
    }
}
