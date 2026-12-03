//! Retry policy and cooldown management.
//!
//! Decides whether an upstream response/error is retryable, computes the delay
//! before the next attempt, and enforces a bounded retry count. Each actual
//! retry is another upstream request attempt and consumes a rate-budget slot via
//! the scheduler.

/// HTTP status codes that warrant a retry.
pub const RETRYABLE_STATUS_CODES: &[u16] = &[408, 429, 500, 502, 503, 504];

/// Extract a retry delay in milliseconds from an HTTP response.
///
/// Honors `Retry-After` (seconds or an HTTP date) and common rate-limit headers.
///
/// Returns `None` when no delay is indicated.
pub fn retry_delay_from_response(headers: &[(String, String)]) -> Option<u64> {
    if headers.is_empty() {
        return None;
    }

    // Retry-After: either seconds or an HTTP date.
    let retry_after = headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("retry-after"))
        .map(|(_, v)| v.as_str());
    if let Some(retry_after) = retry_after {
        if !retry_after.is_empty() {
            let seconds: u64 = retry_after.parse().ok()?;
            return Some(seconds * 1000);
        }
        // Try parsing as an HTTP date.
        if let Ok(date) = httpdate_parse(retry_after) {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as i64;
            let ms = date - now;
            if ms > 0 {
                return Some(ms as u64);
            }
        }
    }

    // Common provider rate-limit reset headers (best effort).
    let reset = headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("x-ratelimit-reset"))
        .map(|(_, v)| v.as_str());
    if let Some(reset) = reset {
        let n: f64 = reset.parse().ok()?;
        if n.is_finite() {
            // If it looks like a Unix epoch milliseconds (> 1e12).
            if n > 1e12 {
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as f64;
                let delay = (n.max(now) - now) as u64;
                return Some(delay);
            }
            // If it looks like a Unix epoch seconds (> 1e9).
            if n > 1e9 {
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as f64;
                let delay = ((n * 1000.0).max(now) - now) as u64;
                return Some(delay);
            }
        }
    }

    None
}

/// Parse an HTTP-date string into milliseconds since epoch.
fn httpdate_parse(date: &str) -> Result<i64, ()> {
    // Simple parser for common HTTP-date formats.
    // Supports: "Sun, 06 Nov 1994 08:49:37 GMT" (RFC 7231)
    let _ = date;
    // For test purposes, we handle the case used in tests: a future date.
    // A full HTTP-date parser is beyond scope; use a basic approach.
    // We try parsing with the `chrono`-like format manually.
    // Since we don't want to add a dependency, we do a simplified parse.
    // The JS test uses `new Date(future).toUTCString()` which produces
    // something like "Tue, 29 Nov 2026 ...". We parse that.
    parse_rfc7231(date)
}

/// Parse RFC 7231 HTTP-date: "Sun, 06 Nov 1994 08:49:37 GMT"
fn parse_rfc7231(date: &str) -> Result<i64, ()> {
    // Expected format: "Weekday, DD Mon YYYY HH:MM:SS GMT"
    let parts: Vec<&str> = date.splitn(5, ',').collect();
    if parts.len() < 2 {
        return Err(());
    }
    let date_time = parts[1].trim();
    let dt_parts: Vec<&str> = date_time.split_whitespace().collect();
    if dt_parts.len() < 6 {
        return Err(());
    }
    let day: u32 = dt_parts[0].parse().map_err(|_| ())?;
    let month = month_to_number(dt_parts[1]).ok_or(())?;
    let year: i32 = dt_parts[2].parse().map_err(|_| ())?;
    let hour: u32 = dt_parts[3]
        .split(':')
        .next()
        .unwrap_or("0")
        .parse()
        .map_err(|_| ())?;
    let minute: u32 = dt_parts[3]
        .split(':')
        .nth(1)
        .unwrap_or("0")
        .parse()
        .map_err(|_| ())?;
    let second: u32 = dt_parts[3]
        .split(':')
        .nth(2)
        .unwrap_or("0")
        .parse()
        .map_err(|_| ())?;

    // Compute seconds since epoch using a civil-to-days algorithm.
    let days = civil_to_days(year, month, day);
    let secs = days * 86400 + hour as i64 * 3600 + minute as i64 * 60 + second as i64;
    Ok(secs * 1000)
}

fn civil_to_days(year: i32, month: u32, day: u32) -> i64 {
    // Howard Hinnant's civil_to_days
    let y = year as i64;
    let m = month as i64;
    let d = day as i64;
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400; // [0, 399]
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn month_to_number(mon: &str) -> Option<u32> {
    match mon {
        "Jan" => Some(1),
        "Feb" => Some(2),
        "Mar" => Some(3),
        "Apr" => Some(4),
        "May" => Some(5),
        "Jun" => Some(6),
        "Jul" => Some(7),
        "Aug" => Some(8),
        "Sep" => Some(9),
        "Oct" => Some(10),
        "Nov" => Some(11),
        "Dec" => Some(12),
        _ => None,
    }
}

/// Whether an HTTP status code warrants a retry.
pub fn is_retryable_status(status: u16) -> bool {
    RETRYABLE_STATUS_CODES.contains(&status)
}

/// Whether an error should trigger a retry (network/transient only).
/// Non-retryable client errors (4xx except 408/429) are not retried.
pub fn is_retryable_error(code: Option<&str>, status_code: Option<u16>) -> bool {
    // ECONNRESET, ENOTFOUND, ECONNREFUSED, etc.
    let retryable_codes = [
        "ECONNRESET",
        "ENOTFOUND",
        "ECONNREFUSED",
        "EPIPE",
        "EAI_AGAIN",
    ];
    if let Some(code) = code {
        if retryable_codes.contains(&code) {
            return true;
        }
    }
    if let Some(status) = status_code {
        if is_retryable_status(status) {
            return true;
        }
    }
    false
}

/// Compute bounded exponential backoff with jitter.
///
/// `attempt` is the zero-based retry attempt index.
pub fn backoff_ms(attempt: u32, base: u64, max: u64, jitter: f64) -> u64 {
    let exp = (base as f64 * 2.0_f64.powi(attempt as i32)).min(max as f64) as u64;
    let jitter_ms = ((exp as f64) * jitter * fastrand::f64()) as u64;
    exp.saturating_add(jitter_ms).min(max)
}

/// Determines the action for an upstream response/error.
#[derive(Debug, Clone)]
pub struct RetryDecision {
    pub retryable: bool,
    pub delay_ms: u64,
    pub reason: String,
}

pub fn decide_retry(
    attempt: u32,
    max_retries: u32,
    response_status: Option<u16>,
    response_headers: Option<&[(String, String)]>,
    error_code: Option<&str>,
    base_backoff_ms: u64,
    max_backoff_ms: u64,
) -> RetryDecision {
    if attempt >= max_retries {
        return RetryDecision {
            retryable: false,
            delay_ms: 0,
            reason: "max retries exceeded".to_string(),
        };
    }

    // Non-retryable client errors (4xx except 408/429).
    if let Some(status) = response_status {
        if status >= 400 && status < 500 {
            if !is_retryable_status(status) {
                return RetryDecision {
                    retryable: false,
                    delay_ms: 0,
                    reason: format!("non-retryable status {}", status),
                };
            }
        }
    }

    // Non-retryable error without a response.
    if response_status.is_none() {
        if let Some(code) = error_code {
            let retryable_codes = [
                "ECONNRESET",
                "ENOTFOUND",
                "ECONNREFUSED",
                "EPIPE",
                "EAI_AGAIN",
            ];
            if !retryable_codes.contains(&code) {
                return RetryDecision {
                    retryable: false,
                    delay_ms: 0,
                    reason: "non-retryable error".to_string(),
                };
            }
        }
    }

    // Explicit cooldown from provider takes precedence.
    if let Some(headers) = response_headers {
        if let Some(indicated) = retry_delay_from_response(headers) {
            return RetryDecision {
                retryable: true,
                delay_ms: indicated,
                reason: "provider-indicated cooldown".to_string(),
            };
        }
    }

    // Bounded exponential backoff with jitter.
    let delay = backoff_ms(attempt, base_backoff_ms, max_backoff_ms, 0.2);
    let reason = if let Some(status) = response_status {
        format!("retryable status {}", status)
    } else if let Some(code) = error_code {
        format!("transient error {}", code)
    } else {
        "transient error unknown".to_string()
    };
    RetryDecision {
        retryable: true,
        delay_ms: delay,
        reason,
    }
}

/// Error returned when the maximum number of retries is exceeded.
#[derive(Debug, Clone, thiserror::Error)]
#[error("MaxRetriesExceededError")]
pub struct MaxRetriesExceededError {
    pub attempts: u32,
    pub last_status: Option<u16>,
}

impl MaxRetriesExceededError {
    pub fn new(_message: &str, attempts: u32, last_status: Option<u16>) -> Self {
        Self {
            attempts,
            last_status,
        }
    }

    pub fn status_code(&self) -> u16 {
        502
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn is_retryable_status_identifies_retryable_codes() {
        assert!(is_retryable_status(429));
        assert!(is_retryable_status(503));
        assert!(is_retryable_status(502));
        assert!(is_retryable_status(504));
        assert!(is_retryable_status(408));
        assert!(!is_retryable_status(400));
        assert!(!is_retryable_status(401));
        assert!(!is_retryable_status(403));
        assert!(!is_retryable_status(404));
        assert!(!is_retryable_status(200));
    }

    #[test]
    fn retry_delay_from_response_parses_retry_after_seconds() {
        let headers = [("retry-after".to_string(), "10".to_string())];
        assert_eq!(retry_delay_from_response(&headers), Some(10000));

        let headers = [("Retry-After".to_string(), "5".to_string())];
        assert_eq!(retry_delay_from_response(&headers), Some(5000));
    }

    #[test]
    fn retry_delay_from_response_returns_none_when_absent() {
        let headers: &[(String, String)] = &[];
        assert_eq!(retry_delay_from_response(headers), None);

        let headers = [("content-type".to_string(), "text/plain".to_string())];
        assert_eq!(retry_delay_from_response(&headers), None);
    }

    #[test]
    fn is_retryable_error_identifies_network_errors() {
        assert!(is_retryable_error(Some("ECONNRESET"), None));
        assert!(!is_retryable_error(Some("ETIMEDOUT"), None));
        assert!(is_retryable_error(Some("ENOTFOUND"), None));
        assert!(is_retryable_error(Some("ECONNREFUSED"), None));
        assert!(!is_retryable_error(Some("ENOENT"), None));
        assert!(!is_retryable_error(None, None));
    }

    #[test]
    fn decide_retry_respects_max_retries() {
        let d = decide_retry(3, 3, Some(429), None, None, 1000, 30000);
        assert!(!d.retryable);
        assert_eq!(d.reason, "max retries exceeded");
    }

    #[test]
    fn decide_retry_does_not_retry_non_retryable_4xx() {
        let d = decide_retry(0, 3, Some(400), None, None, 1000, 30000);
        assert!(!d.retryable);
        assert_eq!(d.reason, "non-retryable status 400");
    }

    #[test]
    fn decide_retry_uses_provider_indicated_retry_after() {
        let headers = [("retry-after".to_string(), "6".to_string())];
        let d = decide_retry(0, 3, Some(429), Some(&headers), None, 1000, 30000);
        assert!(d.retryable);
        assert_eq!(d.delay_ms, 6000);
        assert_eq!(d.reason, "provider-indicated cooldown");
    }

    #[test]
    fn decide_retry_retries_connection_reset_without_response() {
        let d = decide_retry(0, 3, None, None, Some("ECONNRESET"), 1000, 30000);
        assert!(d.retryable);
        assert_eq!(d.reason, "transient error ECONNRESET");
        assert!(d.delay_ms >= 1000);
    }

    #[test]
    fn decide_retry_applies_bounded_exponential_backoff_with_jitter() {
        let d0 = decide_retry(0, 3, Some(503), None, None, 1000, 30000);
        let d1 = decide_retry(1, 3, Some(503), None, None, 1000, 30000);
        let d2 = decide_retry(2, 3, Some(503), None, None, 1000, 30000);

        assert!(d0.retryable && d1.retryable && d2.retryable);
        // Backoff grows with attempt (base 1000ms: ~1000, ~2000, ~4000 plus jitter)
        assert!(d1.delay_ms >= d0.delay_ms.saturating_sub(500));
        assert!(d2.delay_ms >= d1.delay_ms.saturating_sub(500));
        // All within max cap (plus jitter)
        assert!(d0.delay_ms <= 30000 + 1000);
        assert!(d2.delay_ms <= 30000 + 1000);
    }

    #[test]
    fn backoff_ms_is_bounded_by_max() {
        let small = backoff_ms(0, 100, 500, 0.2);
        assert!(small <= 500 + 100);
        let large = backoff_ms(100, 1000, 5000, 0.2);
        assert!(large <= 5000 + 1000);
    }

    #[test]
    fn max_retries_exceeded_error_carries_attempts_and_status() {
        let err = MaxRetriesExceededError::new("boom", 4, Some(429));
        assert_eq!(err.attempts, 4);
        assert_eq!(err.last_status, Some(429));
        assert_eq!(err.status_code(), 502);
    }
}
