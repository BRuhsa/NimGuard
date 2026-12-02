//! Configuration loading and validation.
//!
//! Reads settings from an environment map (populated from `.env` by the entry
//! point) and validates them at startup. Invalid settings produce actionable
//! errors rather than silently falling back to permissive values.

use std::collections::HashMap;
use std::path::Path;

use thiserror::Error;
use url::Url;

/// Default configuration values.
pub const DEFAULTS: &[(&str, &str)] = &[
    ("NIM_BASE_URL", "https://integrate.api.nvidia.com/v1"),
    ("LISTEN_HOST", "127.0.0.1"),
    ("LISTEN_PORT", "8765"),
    ("ASSUMED_RPM_CEILING", "40"),
    ("TARGET_RPM", "30"),
    ("SAFETY_MARGIN", "0.25"),
    ("MAX_IN_FLIGHT", "2"),
    ("MAX_QUEUED", "20"),
    ("MAX_RETRIES", "3"),
    ("BASE_BACKOFF_MS", "1000"),
    ("MAX_BACKOFF_MS", "30000"),
    ("REQUEST_TIMEOUT_MS", "60000"),
    ("LOG_LEVEL", "info"),
    ("PERSISTENCE_ENABLED", "false"),
    ("PERSISTENCE_PATH", "./nimguard-state.json"),
];

fn default_val(key: &str) -> Option<&'static str> {
    DEFAULTS.iter().find(|(k, _)| *k == key).map(|(_, v)| *v)
}

/// Resolve an environment value: explicit entry wins, then default, then none.
fn env_val<'a>(env: &'a HashMap<String, String>, key: &str) -> Option<&'a str> {
    env.get(key)
        .map(String::as_str)
        .or_else(|| default_val(key))
}

/// Load an optional `.env` file into `env` without overriding existing vars.
///
/// Missing files are non-fatal. Lines are `KEY=value`; surrounding quotes are
/// stripped; blank lines and `#` comments are skipped.
pub fn load_dot_env(path: &Path, env: &mut HashMap<String, String>) {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(_) => return,
    };
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let eq = match line.find('=') {
            Some(e) => e,
            None => continue,
        };
        let key = line[..eq].trim();
        let mut value = line[eq + 1..].trim();
        // Strip surrounding matching quotes.
        if value.len() >= 2
            && ((value.starts_with('"') && value.ends_with('"'))
                || (value.starts_with('\'') && value.ends_with('\'')))
        {
            value = &value[1..value.len() - 1];
        }
        if !key.is_empty() && !env.contains_key(key) {
            env.insert(key.to_string(), value.to_string());
        }
    }
}

/// Resolved, validated configuration.
#[derive(Debug, Clone)]
pub struct Config {
    pub api_key: Option<String>,
    pub warnings: Vec<String>,
    pub base_url: String,
    pub listen_host: String,
    pub listen_port: u32,
    pub assumed_rpm_ceiling: u32,
    pub safety_margin: f64,
    pub effective_rpm_ceiling: u32,
    pub target_rpm: u32,
    pub max_in_flight: u32,
    pub max_queued: u32,
    pub max_retries: u32,
    pub base_backoff_ms: u32,
    pub max_backoff_ms: u32,
    pub request_timeout_ms: u32,
    pub log_level: String,
    pub persistence_enabled: bool,
    pub persistence_path: String,
}

#[derive(Debug, Error)]
#[error("Configuration validation failed:\n  - {0}")]
pub struct ConfigError(pub String);

fn pos_int(name: &str, value: &str, min: u32, max: Option<u32>) -> Result<u32, String> {
    if value.is_empty() || !value.as_bytes().iter().all(|b| b.is_ascii_digit()) {
        return Err(format!(
            r#"Invalid config {name}: "{value}" must be a positive integer"#
        ));
    }
    let n: u32 = match value.parse() {
        Ok(n) => n,
        Err(_) => {
            return Err(format!(
                r#"Invalid config {name}: "{value}" must be a positive integer"#
            ))
        }
    };
    if n < min {
        return Err(format!(
            r#"Invalid config {name}: "{value}" must be an integer >= {min}"#
        ));
    }
    if let Some(max) = max {
        if n > max {
            return Err(format!(
                r#"Invalid config {name}: "{value}" must be an integer <= {max}"#
            ));
        }
    }
    Ok(n)
}

fn fraction(name: &str, value: &str) -> Result<f64, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(format!(
            r#"Invalid config {name}: "{value}" must be a number between 0 and 1"#
        ));
    }
    let n: f64 = match trimmed.parse() {
        Ok(n) => n,
        Err(_) => {
            return Err(format!(
                r#"Invalid config {name}: "{value}" must be a number between 0 and 1"#
            ))
        }
    };
    if !n.is_finite() || n < 0.0 || n > 1.0 {
        return Err(format!(
            r#"Invalid config {name}: "{value}" must be a number between 0 and 1"#
        ));
    }
    Ok(n)
}

/// Validate and return the resolved configuration.
pub fn load_config(env: &HashMap<String, String>) -> Result<Config, ConfigError> {
    let mut errors: Vec<String> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();

    let get = |key: &str| env_val(env, key).map(|s| s.to_string());

    // ---- NIM_API_KEY ----
    let api_key = get("NIM_API_KEY");
    let ak_is_missing = api_key.as_deref().map_or(true, |k| {
        k.is_empty() || k.contains("your-") || k.contains("placeholder")
    });
    if ak_is_missing {
        errors.push(
            "NIM_API_KEY is required and must be set to a real API key (not a placeholder)"
                .to_string(),
        );
    } else if let Some(k) = &api_key {
        if k.to_ascii_lowercase().starts_with("bearer ") {
            errors.push(
                "NIM_API_KEY must be the raw key value only — it starts with \"Bearer \". Remove the prefix; the proxy adds it when forwarding."
                    .to_string(),
            );
        } else if k
            .chars()
            .any(|c| c.is_whitespace() || c as u32 <= 0x1f || c as u32 == 0x7f)
        {
            errors.push(
                "NIM_API_KEY must not contain whitespace or control characters (check for a stray line break or a copied header line)"
                    .to_string(),
            );
        } else if k.contains("://") {
            errors.push(
                "NIM_API_KEY looks like a URL. The proxy endpoint belongs in your client's base URL field (e.g. http://127.0.0.1:8765/v1); NIM_API_KEY must be the raw \"nvapi-\" key"
                    .to_string(),
            );
        } else {
            // Suspicious-but-legal shapes: warnings only.
            if !k.to_ascii_lowercase().starts_with("bearer ") && !k.starts_with("nvapi-") {
                warnings.push(
                    "NIM_API_KEY does not start with \"nvapi-\" — NVIDIA NIM keys do. Double-check you pasted the key itself, not a URL or a header line."
                        .to_string(),
                );
            }
            if k.matches('.').count() >= 2 {
                warnings.push(
                    "NIM_API_KEY looks like a JWT (dot-separated segments). NVIDIA NIM expects an \"nvapi-\" key; an OAuth access token will be rejected by the gateway."
                        .to_string(),
                );
            }
        }
    }

    // ---- NIM_BASE_URL ----
    let base_url_raw =
        get("NIM_BASE_URL").unwrap_or_else(|| default_val("NIM_BASE_URL").unwrap().to_string());
    let base_url = match Url::parse(&base_url_raw) {
        Ok(u) => {
            if u.scheme() != "http" && u.scheme() != "https" {
                errors.push(format!(
                    r#"NIM_BASE_URL must use http or https, got "{base_url_raw}"#
                ));
            }
            if !u.username().is_empty() || u.password().is_some() {
                errors.push(
                    "NIM_BASE_URL must not contain embedded credentials (user:pass@host)"
                        .to_string(),
                );
            }
            if u.query().is_some() {
                errors.push("NIM_BASE_URL must not contain a query string".to_string());
            }
            u
        }
        Err(_) => {
            errors.push(format!(
                r#"NIM_BASE_URL is not a valid URL: "{base_url_raw}"#
            ));
            // Fallback to avoid cascading parse errors.
            Url::parse("https://integrate.api.nvidia.com/v1").unwrap()
        }
    };

    // ---- listen host / port ----
    let listen_host =
        get("LISTEN_HOST").unwrap_or_else(|| default_val("LISTEN_HOST").unwrap().to_string());
    let listen_port = match pos_int(
        "LISTEN_PORT",
        get("LISTEN_PORT")
            .as_deref()
            .unwrap_or(default_val("LISTEN_PORT").unwrap()),
        1,
        Some(65535),
    ) {
        Ok(n) => n,
        Err(e) => {
            errors.push(e);
            default_val("LISTEN_PORT").unwrap().parse::<u32>().unwrap()
        }
    };

    // ---- rate budget ----
    let assumed_ceiling = match pos_int(
        "ASSUMED_RPM_CEILING",
        get("ASSUMED_RPM_CEILING")
            .as_deref()
            .unwrap_or(default_val("ASSUMED_RPM_CEILING").unwrap()),
        1,
        None,
    ) {
        Ok(n) => n,
        Err(e) => {
            errors.push(e);
            default_val("ASSUMED_RPM_CEILING")
                .unwrap()
                .parse::<u32>()
                .unwrap()
        }
    };
    let target_rpm = match pos_int(
        "TARGET_RPM",
        get("TARGET_RPM")
            .as_deref()
            .unwrap_or(default_val("TARGET_RPM").unwrap()),
        1,
        None,
    ) {
        Ok(n) => n,
        Err(e) => {
            errors.push(e);
            default_val("TARGET_RPM").unwrap().parse::<u32>().unwrap()
        }
    };
    let safety_margin = match fraction(
        "SAFETY_MARGIN",
        get("SAFETY_MARGIN")
            .as_deref()
            .unwrap_or(default_val("SAFETY_MARGIN").unwrap()),
    ) {
        Ok(n) => n,
        Err(e) => {
            errors.push(e);
            default_val("SAFETY_MARGIN")
                .unwrap()
                .parse::<f64>()
                .unwrap()
        }
    };
    let max_in_flight = match pos_int(
        "MAX_IN_FLIGHT",
        get("MAX_IN_FLIGHT")
            .as_deref()
            .unwrap_or(default_val("MAX_IN_FLIGHT").unwrap()),
        1,
        None,
    ) {
        Ok(n) => n,
        Err(e) => {
            errors.push(e);
            default_val("MAX_IN_FLIGHT")
                .unwrap()
                .parse::<u32>()
                .unwrap()
        }
    };
    let max_queued = match pos_int(
        "MAX_QUEUED",
        get("MAX_QUEUED")
            .as_deref()
            .unwrap_or(default_val("MAX_QUEUED").unwrap()),
        0,
        None,
    ) {
        Ok(n) => n,
        Err(e) => {
            errors.push(e);
            default_val("MAX_QUEUED").unwrap().parse::<u32>().unwrap()
        }
    };
    let max_retries = match pos_int(
        "MAX_RETRIES",
        get("MAX_RETRIES")
            .as_deref()
            .unwrap_or(default_val("MAX_RETRIES").unwrap()),
        0,
        None,
    ) {
        Ok(n) => n,
        Err(e) => {
            errors.push(e);
            default_val("MAX_RETRIES").unwrap().parse::<u32>().unwrap()
        }
    };
    let base_backoff_ms = match pos_int(
        "BASE_BACKOFF_MS",
        get("BASE_BACKOFF_MS")
            .as_deref()
            .unwrap_or(default_val("BASE_BACKOFF_MS").unwrap()),
        0,
        None,
    ) {
        Ok(n) => n,
        Err(e) => {
            errors.push(e);
            default_val("BASE_BACKOFF_MS")
                .unwrap()
                .parse::<u32>()
                .unwrap()
        }
    };
    let max_backoff_ms = match pos_int(
        "MAX_BACKOFF_MS",
        get("MAX_BACKOFF_MS")
            .as_deref()
            .unwrap_or(default_val("MAX_BACKOFF_MS").unwrap()),
        1,
        None,
    ) {
        Ok(n) => n,
        Err(e) => {
            errors.push(e);
            default_val("MAX_BACKOFF_MS")
                .unwrap()
                .parse::<u32>()
                .unwrap()
        }
    };
    let request_timeout_ms = match pos_int(
        "REQUEST_TIMEOUT_MS",
        get("REQUEST_TIMEOUT_MS")
            .as_deref()
            .unwrap_or(default_val("REQUEST_TIMEOUT_MS").unwrap()),
        100,
        None,
    ) {
        Ok(n) => n,
        Err(e) => {
            errors.push(e);
            default_val("REQUEST_TIMEOUT_MS")
                .unwrap()
                .parse::<u32>()
                .unwrap()
        }
    };

    // ---- log level ----
    let log_level_raw =
        get("LOG_LEVEL").unwrap_or_else(|| default_val("LOG_LEVEL").unwrap().to_string());
    let log_level = log_level_raw.to_lowercase();
    if !matches!(log_level.as_str(), "debug" | "info" | "warn" | "error") {
        errors.push(format!(
            r#"Invalid config LOG_LEVEL: "{log_level_raw}" must be one of debug, info, warn, error"#
        ));
    }

    // ---- persistence ----
    let persistence_raw = get("PERSISTENCE_ENABLED")
        .unwrap_or_else(|| default_val("PERSISTENCE_ENABLED").unwrap().to_string());
    let persistence_lower = persistence_raw.to_lowercase();
    let (persistence_enabled, persistence_err) = match persistence_lower.as_str() {
        "true" => (true, None),
        "false" => (false, None),
        other => (
            false,
            Some(format!(
                r#"Invalid config PERSISTENCE_ENABLED: "{other}" must be "true" or "false""#
            )),
        ),
    };
    if let Some(e) = persistence_err {
        errors.push(e);
    }
    let persistence_path = get("PERSISTENCE_PATH")
        .unwrap_or_else(|| default_val("PERSISTENCE_PATH").unwrap().to_string());

    // ---- cross-field invariants ----
    let effective_rpm_ceiling = std::cmp::max(
        1,
        (assumed_ceiling as f64 * (1.0 - safety_margin)).floor() as u32,
    );
    if target_rpm > effective_rpm_ceiling {
        errors.push(format!(
            "TARGET_RPM ({target_rpm}) must not exceed the effective ceiling ASSUMED_RPM_CEILING * (1 - SAFETY_MARGIN) = {effective_rpm_ceiling} (ceiling {assumed_ceiling}, safety margin {safety_margin})"
        ));
    }
    if base_backoff_ms > max_backoff_ms && max_backoff_ms > 0 {
        errors.push(format!(
            "BASE_BACKOFF_MS ({base_backoff_ms}) must not exceed MAX_BACKOFF_MS ({max_backoff_ms})"
        ));
    }

    let base_url_str = base_url
        .as_str()
        .strip_suffix('/')
        .unwrap_or(base_url.as_str())
        .to_string();

    if !errors.is_empty() {
        return Err(ConfigError(errors.join("\n  - ")));
    }

    Ok(Config {
        api_key,
        warnings,
        base_url: base_url_str,
        listen_host,
        listen_port,
        assumed_rpm_ceiling: assumed_ceiling,
        safety_margin,
        effective_rpm_ceiling,
        target_rpm,
        max_in_flight,
        max_queued,
        max_retries,
        base_backoff_ms,
        max_backoff_ms,
        request_timeout_ms,
        log_level,
        persistence_enabled,
        persistence_path,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env::temp_dir;

    fn valid_env() -> HashMap<String, String> {
        let mut env = HashMap::new();
        env.insert("NIM_API_KEY".into(), "nvapi-abc123def456".into());
        env
    }

    static TMP_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    fn write_temp_env(contents: &str) -> std::path::PathBuf {
        let n = TMP_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = temp_dir();
        let path = dir.join(format!("nimguard-test-env-{n}.env"));
        std::fs::write(&path, contents).expect("write temp env file");
        path
    }

    #[test]
    fn load_dot_env_skips_missing_file() {
        let mut env = HashMap::new();
        load_dot_env(Path::new("does-not-exist.env"), &mut env);
        assert!(env.is_empty());
    }

    #[test]
    fn load_dot_env_parses_and_strips_quotes() {
        let path = write_temp_env(
            "# comment\n\
             NIM_API_KEY=\"nvapi-quoted\"\n\
             LISTEN_PORT=9000\n\
             \n\
             BADLINE\n\
             KEY_WITH_SPACES = value \n",
        );
        let mut env = HashMap::new();
        load_dot_env(&path, &mut env);
        assert_eq!(env.get("NIM_API_KEY"), Some(&"nvapi-quoted".to_string()));
        assert_eq!(env.get("LISTEN_PORT"), Some(&"9000".to_string()));
        assert_eq!(env.get("KEY_WITH_SPACES"), Some(&"value".to_string()));
        // line without '=' is skipped
        assert!(!env.contains_key("BADLINE"));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn load_dot_env_does_not_override_existing() {
        let path = write_temp_env("NIM_API_KEY=from-file\n");
        let mut env = HashMap::new();
        env.insert("NIM_API_KEY".into(), "nvapi-existing".into());
        load_dot_env(&path, &mut env);
        assert_eq!(env.get("NIM_API_KEY"), Some(&"nvapi-existing".to_string()));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn load_config_defaults() {
        let config = load_config(&valid_env()).unwrap();
        assert_eq!(config.base_url, "https://integrate.api.nvidia.com/v1");
        assert_eq!(config.listen_host, "127.0.0.1");
        assert_eq!(config.listen_port, 8765);
        assert_eq!(config.assumed_rpm_ceiling, 40);
        assert_eq!(config.target_rpm, 30);
        assert_eq!(config.safety_margin, 0.25);
        assert_eq!(config.effective_rpm_ceiling, 30);
        assert_eq!(config.max_in_flight, 2);
        assert_eq!(config.max_queued, 20);
        assert_eq!(config.max_retries, 3);
        assert_eq!(config.base_backoff_ms, 1000);
        assert_eq!(config.max_backoff_ms, 30000);
        assert_eq!(config.request_timeout_ms, 60000);
        assert_eq!(config.log_level, "info");
        assert!(!config.persistence_enabled);
        assert_eq!(config.persistence_path, "./nimguard-state.json");
    }

    #[test]
    fn load_config_rejects_placeholder_api_key() {
        let mut env = valid_env();
        env.insert("NIM_API_KEY".into(), "your-nvidia-nim-api-key-here".into());
        let err = load_config(&env).unwrap_err();
        assert!(err.to_string().contains("NIM_API_KEY is required"));
    }

    #[test]
    fn load_config_rejects_bearer_prefixed_api_key() {
        let mut env = valid_env();
        env.insert("NIM_API_KEY".into(), "Bearer nvapi-abc123".into());
        let err = load_config(&env).unwrap_err();
        assert!(err.to_string().contains("starts with \"Bearer \""));
    }

    #[test]
    fn load_config_rejects_api_key_with_whitespace() {
        let mut env = valid_env();
        env.insert("NIM_API_KEY".into(), "nvapi-abc 123".into());
        let err = load_config(&env).unwrap_err();
        assert!(err.to_string().contains("whitespace or control characters"));
    }

    #[test]
    fn load_config_rejects_url_as_api_key() {
        let mut env = valid_env();
        env.insert("NIM_API_KEY".into(), "https://example.com/key".into());
        let err = load_config(&env).unwrap_err();
        assert!(err.to_string().contains("looks like a URL"));
    }

    #[test]
    fn load_config_rejects_invalid_base_url() {
        let mut env = valid_env();
        env.insert("NIM_BASE_URL".into(), "not-a-url".into());
        let err = load_config(&env).unwrap_err();
        assert!(err.to_string().contains("is not a valid URL"));
    }

    #[test]
    fn load_config_rejects_base_url_with_credentials() {
        let mut env = valid_env();
        env.insert("NIM_BASE_URL".into(), "http://user:pass@host/v1".into());
        let err = load_config(&env).unwrap_err();
        assert!(err.to_string().contains("embedded credentials"));
    }

    #[test]
    fn load_config_rejects_base_url_with_query() {
        let mut env = valid_env();
        env.insert("NIM_BASE_URL".into(), "https://host/v1?x=1".into());
        let err = load_config(&env).unwrap_err();
        assert!(err.to_string().contains("query string"));
    }

    #[test]
    fn load_config_rejects_target_rpm_above_ceiling() {
        let mut env = valid_env();
        env.insert("TARGET_RPM".into(), "40".into());
        // default ceiling 40 * (1-0.25) = 30, target 40 > 30
        let err = load_config(&env).unwrap_err();
        assert!(err.to_string().contains("TARGET_RPM"));
        assert!(err.to_string().contains("must not exceed"));
    }

    #[test]
    fn load_config_rejects_backoff_above_max() {
        let mut env = valid_env();
        env.insert("BASE_BACKOFF_MS".into(), "50000".into());
        env.insert("MAX_BACKOFF_MS".into(), "30000".into());
        let err = load_config(&env).unwrap_err();
        assert!(err.to_string().contains("BASE_BACKOFF_MS"));
        assert!(err.to_string().contains("must not exceed MAX_BACKOFF_MS"));
    }

    #[test]
    fn load_config_rejects_invalid_log_level() {
        let mut env = valid_env();
        env.insert("LOG_LEVEL".into(), "loud".into());
        let err = load_config(&env).unwrap_err();
        assert!(err.to_string().contains("LOG_LEVEL"));
        assert!(err.to_string().contains("must be one of"));
    }

    #[test]
    fn load_config_rejects_invalid_persistence_enabled() {
        let mut env = valid_env();
        env.insert("PERSISTENCE_ENABLED".into(), "yes".into());
        let err = load_config(&env).unwrap_err();
        assert!(err.to_string().contains("PERSISTENCE_ENABLED"));
        assert!(err.to_string().contains("must be \"true\" or \"false\""));
    }

    #[test]
    fn load_config_strips_trailing_slash_from_base_url() {
        let mut env = valid_env();
        env.insert("NIM_BASE_URL".into(), "https://host/v1/".into());
        let config = load_config(&env).unwrap();
        assert_eq!(config.base_url, "https://host/v1");
    }

    #[test]
    fn load_config_warns_on_non_nvapi_key() {
        let mut env = valid_env();
        env.insert("NIM_API_KEY".into(), "sk-abc123".into());
        let config = load_config(&env).unwrap();
        assert!(config
            .warnings
            .iter()
            .any(|w| w.contains("does not start with \"nvapi-\"")));
    }

    #[test]
    fn load_config_warns_on_jwt_like_key() {
        let mut env = valid_env();
        env.insert("NIM_API_KEY".into(), "nvapi-a.b.c".into());
        let config = load_config(&env).unwrap();
        assert!(config
            .warnings
            .iter()
            .any(|w| w.contains("looks like a JWT")));
    }

    #[test]
    fn pos_int_rejects_trailing_junk() {
        assert!(pos_int("PORT", "30abc", 1, None).is_err());
    }

    #[test]
    fn pos_int_rejects_below_min() {
        assert!(pos_int("PORT", "0", 1, None).is_err());
    }

    #[test]
    fn pos_int_rejects_above_max() {
        assert!(pos_int("PORT", "70000", 1, Some(65535)).is_err());
    }

    #[test]
    fn fraction_rejects_out_of_range() {
        assert!(fraction("MARGIN", "1.5").is_err());
        assert!(fraction("MARGIN", "-0.1").is_err());
        assert!(fraction("MARGIN", "").is_err());
        assert!(fraction("MARGIN", "abc").is_err());
    }
}
