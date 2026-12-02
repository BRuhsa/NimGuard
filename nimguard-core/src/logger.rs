//! Structured logger with two output formats.
//!
//! - `json`: one JSON object per line (files, CI, log shippers).
//! - `text`: human-readable lines for an interactive terminal.
//!
//! The default is `text` on a TTY and `json` otherwise; override with
//! `LOG_FORMAT=json|text`. Sensitive fields (authorization headers, API keys,
//! prompt contents) are intentionally never logged by default.

use std::collections::HashMap;
use std::sync::Mutex;

use crate::terminal::{color_enabled, Styler};

const LEVEL_DEBUG: usize = 0;
const LEVEL_INFO: usize = 1;
const LEVEL_WARN: usize = 2;
const LEVEL_ERROR: usize = 3;

/// Level name -> terminal style name.
const LEVEL_STYLE: &[(&str, &str)] = &[
    ("debug", "gray"),
    ("info", "cyan"),
    ("warn", "yellow"),
    ("error", "red"),
];

/// Optional sink for rendered text lines. When set (by the dashboard),
/// text-mode output is handed to it instead of being written directly to
/// stdout, so the dashboard can keep its pinned region intact.
static TEXT_SINK: Mutex<Option<Box<dyn Fn(String) + Send + Sync>>> = Mutex::new(None);

/// Resolve the minimum level at call time. LOG_LEVEL is read when logging
/// rather than at import, because .env is loaded after the modules load.
pub fn min_level() -> usize {
    let configured = std::env::var("LOG_LEVEL")
        .unwrap_or_else(|_| "info".to_string())
        .to_lowercase();
    match configured.as_str() {
        "debug" => LEVEL_DEBUG,
        "info" => LEVEL_INFO,
        "warn" => LEVEL_WARN,
        "error" => LEVEL_ERROR,
        _ => LEVEL_INFO,
    }
}

/// Resolve the active output format.
pub fn log_format() -> &'static str {
    let configured = std::env::var("LOG_FORMAT")
        .unwrap_or_default()
        .to_lowercase();
    match configured.as_str() {
        "json" => "json",
        "text" => "text",
        _ => {
            // TTY default is handled by the caller (dashboard vs JSON).
            "json"
        }
    }
}

fn pad(n: usize) -> String {
    format!("{n:02}")
}

/// Local wall-clock time as `HH:MM:SS`, formatted directly so output does not
/// depend on ICU/locale behaviour.
fn local_time() -> String {
    let now = std::time::SystemTime::now();
    let (h, m, s) = time_hms(now);
    format!("{}:{}:{}", pad(h), pad(m), pad(s))
}

fn time_hms(t: std::time::SystemTime) -> (usize, usize, usize) {
    let secs = t
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let total_secs = secs % 86400;
    let h = (total_secs / 3600) as usize;
    let m = ((total_secs % 3600) / 60) as usize;
    let s = (total_secs % 60) as usize;
    (h, m, s)
}

/// ISO-8601 UTC timestamp with milliseconds for JSON lines.
fn iso_now() -> String {
    let now = std::time::SystemTime::now();
    let duration = now
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or(std::time::Duration::ZERO);
    let secs = duration.as_secs();
    let millis = duration.subsec_millis();
    // Break down into YMDHMS (UTC).
    let remaining = secs as i64;
    // Days since epoch -> civil date (Howard Hinnant algorithm).
    let days = (remaining / 86400) as i64;
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365; // [0, 399]
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let y = if m <= 2 { y + 1 } else { y };
    let time_of_day = remaining % 86400;
    let hh = (time_of_day / 3600) as usize;
    let mm = ((time_of_day % 3600) / 60) as usize;
    let ss = (time_of_day % 60) as usize;
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        y, m, d, hh, mm, ss, millis
    )
}

fn style_for_level(styler: &Styler, level: &str, text: &str) -> String {
    for (name, code) in LEVEL_STYLE {
        if *name == level {
            return match *code {
                "gray" => styler.gray(text),
                "cyan" => styler.cyan(text),
                "yellow" => styler.yellow(text),
                "red" => styler.red(text),
                "bold" => styler.bold(text),
                _ => styler.bold(text),
            };
        }
    }
    styler.bold(text)
}

/// Serialize an error value into a non-throwing representation.
fn serialize_err(value: &serde_json::Value) -> serde_json::Value {
    if let Some(msg) = value.get("message").and_then(|v| v.as_str()) {
        let mut out = serde_json::Map::new();
        out.insert(
            "message".to_string(),
            serde_json::Value::String(msg.to_string()),
        );
        if let Some(stack) = value.get("stack") {
            out.insert("stack".to_string(), stack.clone());
        }
        if let Some(name) = value.get("name") {
            out.insert("name".to_string(), name.clone());
        }
        if let Some(code) = value.get("code") {
            out.insert("code".to_string(), code.clone());
        }
        serde_json::Value::Object(out)
    } else {
        value.clone()
    }
}

/// Render a log record as one human-readable line:
/// `HH:MM:SS LEVEL [component] event key=value ...`
pub fn render_text(
    level: &str,
    fields: &HashMap<String, serde_json::Value>,
    color: bool,
) -> String {
    let styler = Styler::new(color);
    let time = styler.dim(&local_time());
    let label = level.to_uppercase();
    let padded_label = format!("{label:<5}");
    let tag = style_for_level(&styler, level, &padded_label);

    let scope = fields
        .get("component")
        .and_then(|c| c.as_str())
        .map(|c| format!(" [{c}]"))
        .unwrap_or_default();
    let event = fields
        .get("event")
        .map(|e| format!(" {}", styler.bold(&e.as_str().unwrap_or(""))))
        .unwrap_or_default();

    let mut parts: Vec<String> = Vec::new();
    for (key, value) in fields {
        if key == "component" || key == "event" {
            continue;
        }
        let text = match value {
            serde_json::Value::String(s) => {
                if s.contains([' ', '"']) {
                    serde_json::to_string(s).unwrap_or_else(|_| s.clone())
                } else {
                    s.clone()
                }
            }
            serde_json::Value::Object(map) => {
                if let Some(msg) = map.get("message").and_then(|v| v.as_str()) {
                    msg.to_string()
                } else {
                    serde_json::to_string(value).unwrap_or_else(|_| value.to_string())
                }
            }
            serde_json::Value::Array(_) => {
                serde_json::to_string(value).unwrap_or_else(|_| value.to_string())
            }
            _ => value.to_string(),
        };
        parts.push(format!("{key}={text}"));
    }

    let suffix = if parts.is_empty() {
        String::new()
    } else {
        format!(" {}", parts.join(" "))
    };
    format!("{time} {tag}{scope}{event}{suffix}")
}

/// Log a structured event.
pub fn log(level: &str, level_index: usize, fields: &HashMap<String, serde_json::Value>) {
    if level_index < min_level() {
        return;
    }

    if log_format() == "text" {
        let color = color_enabled(true); // caller knows if stdout is a TTY
        let line = render_text(level, fields, color);
        let sink = TEXT_SINK.lock().unwrap();
        if let Some(s) = sink.as_ref() {
            s(line.clone());
        } else {
            println!("{line}");
        }
        drop(sink);
        return;
    }

    // JSON mode: replace Error values with structured representations.
    let mut normalized = serde_json::Map::new();
    for (key, value) in fields {
        normalized.insert(key.clone(), serialize_err(value));
    }
    let mut out = serde_json::Map::new();
    out.insert(
        "level".to_string(),
        serde_json::Value::String(level.to_string()),
    );
    out.insert(
        "timestamp".to_string(),
        serde_json::Value::String(iso_now()),
    );
    for (k, v) in normalized {
        out.insert(k, v);
    }
    let line = serde_json::to_string(&serde_json::Value::Object(out)).unwrap();
    println!("{line}");
}

/// Route text-mode log lines through a sink (the dashboard). Pass `None` to
/// restore direct stdout writes.
pub fn set_text_sink(sink: Option<Box<dyn Fn(String) + Send + Sync>>) {
    *TEXT_SINK.lock().unwrap() = sink;
}

/// Restore direct stdout writes for text-mode log lines.
pub fn reset_text_sink() {
    *TEXT_SINK.lock().unwrap() = None;
}

/// Bind a logger with fixed fields (e.g. component name).
pub struct ChildLogger {
    fields: HashMap<String, serde_json::Value>,
}

impl ChildLogger {
    pub fn new(fields: HashMap<String, serde_json::Value>) -> Self {
        Self { fields }
    }

    pub fn debug(&self, extra: &HashMap<String, serde_json::Value>) {
        let mut merged = self.fields.clone();
        for (k, v) in extra {
            merged.insert(k.clone(), v.clone());
        }
        log("debug", LEVEL_DEBUG, &merged);
    }

    pub fn info(&self, extra: &HashMap<String, serde_json::Value>) {
        let mut merged = self.fields.clone();
        for (k, v) in extra {
            merged.insert(k.clone(), v.clone());
        }
        log("info", LEVEL_INFO, &merged);
    }

    pub fn warn(&self, extra: &HashMap<String, serde_json::Value>) {
        let mut merged = self.fields.clone();
        for (k, v) in extra {
            merged.insert(k.clone(), v.clone());
        }
        log("warn", LEVEL_WARN, &merged);
    }

    pub fn error(&self, extra: &HashMap<String, serde_json::Value>) {
        let mut merged = self.fields.clone();
        for (k, v) in extra {
            merged.insert(k.clone(), v.clone());
        }
        log("error", LEVEL_ERROR, &merged);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn render_text_produces_one_readable_line() {
        let mut fields = HashMap::new();
        fields.insert("component".to_string(), serde_json::json!("app"));
        fields.insert("event".to_string(), serde_json::json!("listening"));
        fields.insert("address".to_string(), serde_json::json!("127.0.0.1:8765"));
        let line = render_text("info", &fields, false);
        assert!(
            regex_match(
                &line,
                r"^\d{2}:\d{2}:\d{2} INFO {2}\[app\] listening address=127\.0\.0\.1:8765$"
            ),
            "unexpected line: {line}"
        );
    }

    #[test]
    fn render_text_quotes_spaced_values_and_renders_errors() {
        let mut fields = HashMap::new();
        fields.insert("event".to_string(), serde_json::json!("x"));
        fields.insert("reason".to_string(), serde_json::json!("slow down"));
        let quoted = render_text("warn", &fields, false);
        assert!(quoted.contains(r#"reason="slow down"#), "{quoted}");

        let mut err_fields = HashMap::new();
        err_fields.insert("event".to_string(), serde_json::json!("boom"));
        err_fields.insert("error".to_string(), serde_json::json!({"message": "bad"}));
        let err_line = render_text("error", &err_fields, false);
        assert!(err_line.contains("error=bad"), "{err_line}");

        let colored = render_text("error", &err_fields, true);
        assert!(colored.contains("\u{1b}[31m"), "error level should be red");

        let plain = render_text("error", &err_fields, false);
        assert!(!plain.contains('\u{1b}'), "no ANSI codes without color");
    }

    #[test]
    fn log_format_honors_env() {
        // These tests mutate LOG_FORMAT; restore after.
        let previous = std::env::var("LOG_FORMAT").ok();

        std::env::set_var("LOG_FORMAT", "json");
        assert_eq!(log_format(), "json");

        std::env::set_var("LOG_FORMAT", "text");
        assert_eq!(log_format(), "text");

        std::env::remove_var("LOG_FORMAT");
        let fallback = log_format();
        assert!(fallback == "text" || fallback == "json");

        if let Some(p) = previous {
            std::env::set_var("LOG_FORMAT", p);
        } else {
            std::env::remove_var("LOG_FORMAT");
        }
    }

    #[test]
    fn min_level_defaults_to_info() {
        std::env::remove_var("LOG_LEVEL");
        assert_eq!(min_level(), LEVEL_INFO);
    }

    #[test]
    fn min_level_reads_env() {
        let previous = std::env::var("LOG_LEVEL").ok();
        std::env::set_var("LOG_LEVEL", "debug");
        assert_eq!(min_level(), LEVEL_DEBUG);
        std::env::set_var("LOG_LEVEL", "error");
        assert_eq!(min_level(), LEVEL_ERROR);
        if let Some(p) = previous {
            std::env::set_var("LOG_LEVEL", p);
        } else {
            std::env::remove_var("LOG_LEVEL");
        }
    }

    /// Approximate a regex anchor/escape match for simple patterns without the
    /// `regex` crate.
    fn regex_match(text: &str, pattern: &str) -> bool {
        use regex::Regex;
        Regex::new(pattern)
            .ok()
            .map(|re| re.is_match(text))
            .unwrap_or(false)
    }
}
