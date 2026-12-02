//! Command-line interface: argument parsing and usage text.
//!
//! Free of side effects so it can be unit-tested. Configuration precedence is
//! flag > environment/.env > default. Override flags are handed to the binary
//! as raw env values, so `core::config` remains the single place that
//! validates configuration.

use std::collections::HashMap;

use nimguard_core::terminal::{pad_right, visible_length, Styler};
/// Configuration override flags. This single table drives both parsing and the
/// `--help` text, so the two can never drift apart.
pub const OVERRIDE_SPECS: &[OverrideSpec] = &[
    OverrideSpec {
        flag: "--port",
        aliases: &["-p"],
        env: "LISTEN_PORT",
        ty: OverrideType::Int,
        arg: "<n>",
        desc: "Local listen port (default 8765)",
    },
    OverrideSpec {
        flag: "--host",
        aliases: &[],
        env: "LISTEN_HOST",
        ty: OverrideType::String,
        arg: "<addr>",
        desc: "Local bind address (default 127.0.0.1)",
    },
    OverrideSpec {
        flag: "--base-url",
        aliases: &[],
        env: "NIM_BASE_URL",
        ty: OverrideType::Url,
        arg: "<url>",
        desc: "Upstream NVIDIA NIM base URL",
    },
    OverrideSpec {
        flag: "--target-rpm",
        aliases: &[],
        env: "TARGET_RPM",
        ty: OverrideType::Int,
        arg: "<n>",
        desc: "Target dispatch rate (default 30)",
    },
    OverrideSpec {
        flag: "--rpm-ceiling",
        aliases: &[],
        env: "ASSUMED_RPM_CEILING",
        ty: OverrideType::Int,
        arg: "<n>",
        desc: "Assumed upstream RPM ceiling (default 40)",
    },
    OverrideSpec {
        flag: "--safety-margin",
        aliases: &[],
        env: "SAFETY_MARGIN",
        ty: OverrideType::Float,
        arg: "<f>",
        desc: "Headroom below the ceiling, 0..1 (default 0.25)",
    },
    OverrideSpec {
        flag: "--max-in-flight",
        aliases: &[],
        env: "MAX_IN_FLIGHT",
        ty: OverrideType::Int,
        arg: "<n>",
        desc: "Maximum concurrent requests (default 2)",
    },
    OverrideSpec {
        flag: "--max-queued",
        aliases: &[],
        env: "MAX_QUEUED",
        ty: OverrideType::Int,
        arg: "<n>",
        desc: "Queue depth; 0 rejects immediately (default 20)",
    },
    OverrideSpec {
        flag: "--max-retries",
        aliases: &[],
        env: "MAX_RETRIES",
        ty: OverrideType::Int,
        arg: "<n>",
        desc: "Maximum retry attempts (default 3)",
    },
    OverrideSpec {
        flag: "--request-timeout",
        aliases: &[],
        env: "REQUEST_TIMEOUT_MS",
        ty: OverrideType::Int,
        arg: "<ms>",
        desc: "Upstream request timeout (default 60000)",
    },
    OverrideSpec {
        flag: "--log-level",
        aliases: &[],
        env: "LOG_LEVEL",
        ty: OverrideType::Level,
        arg: "<lvl>",
        desc: "debug | info | warn | error (default info)",
    },
];

const LOG_LEVELS: &[&str] = &["debug", "info", "warn", "error"];

const BOOLEAN_FLAGS: &[BooleanFlagSpec] = &[
    BooleanFlagSpec {
        flags: &["-h", "--help"],
        key: "help",
    },
    BooleanFlagSpec {
        flags: &["-V", "--version"],
        key: "version",
    },
    BooleanFlagSpec {
        flags: &["--json"],
        key: "json",
    },
    BooleanFlagSpec {
        flags: &["--text"],
        key: "text",
    },
    BooleanFlagSpec {
        flags: &["--dashboard"],
        key: "dashboard",
    },
    BooleanFlagSpec {
        flags: &["-q", "--quiet"],
        key: "quiet",
    },
];

const NO_PERSISTENCE: &str = "--no-persistence";

pub struct OverrideSpec {
    pub flag: &'static str,
    pub aliases: &'static [&'static str],
    pub env: &'static str,
    pub ty: OverrideType,
    pub arg: &'static str,
    pub desc: &'static str,
}

pub struct BooleanFlagSpec {
    pub flags: &'static [&'static str],
    pub key: &'static str,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OverrideType {
    String,
    Int,
    Float,
    Url,
    Level,
}

#[derive(Debug, Clone, Default)]
pub struct ParseArgsOpts {
    pub help: bool,
    pub version: bool,
    pub json: bool,
    pub text: bool,
    pub dashboard: bool,
    pub quiet: bool,
    pub banner: Option<bool>,
    pub env_file: Option<String>,
    pub overrides: HashMap<String, String>,
    pub unknown: Vec<String>,
    pub errors: Vec<String>,
}

/// All accepted option spellings, used for "did you mean" suggestions.
fn known_flags() -> Vec<&'static str> {
    let mut out: Vec<&'static str> = Vec::new();
    for spec in BOOLEAN_FLAGS {
        out.extend(spec.flags);
    }
    for spec in OVERRIDE_SPECS {
        out.push(spec.flag);
        out.extend(spec.aliases);
    }
    out.push("--env-file");
    out.push("--persistence");
    out.push(NO_PERSISTENCE);
    out
}

/// Standard edit distance, used for typo suggestions.
fn levenshtein(a: &str, b: &str) -> usize {
    let cols = b.len() + 1;
    let mut previous: Vec<usize> = (0..cols).collect();
    for i in 1..=a.len() {
        let mut current = vec![i];
        for j in 1..=b.len() {
            let cost = if a.chars().nth(i - 1) == b.chars().nth(j - 1) {
                0
            } else {
                1
            };
            current.push(usize::min(
                usize::min(previous[j] + 1, current[j - 1] + 1),
                previous[j - 1] + cost,
            ));
        }
        previous = current;
    }
    previous[cols - 1]
}

/// Suggest the closest known flag for a mistyped option, or `None` when nothing
/// is close enough. Short inputs only tolerate a distance of one, to avoid
/// noisy suggestions for stray single characters.
pub fn nearest_flag(input: &str) -> Option<String> {
    let base = input.split('=').next().unwrap_or(input);
    let mut best: Option<&str> = None;
    let mut best_distance = usize::MAX;
    for flag in known_flags() {
        let distance = levenshtein(base, flag);
        if distance < best_distance {
            best_distance = distance;
            best = Some(flag);
        }
    }
    let threshold = if base.len() <= 4 { 1 } else { 2 };
    match best {
        Some(f) if best_distance <= threshold => Some(f.to_string()),
        _ => None,
    }
}

/// Validate and coerce a flag value.
fn coerce_value(flag: &str, ty: OverrideType, raw: &str) -> Result<String, String> {
    match ty {
        OverrideType::String => {
            if raw.is_empty() {
                return Err(format!("{flag} expects a non-empty value"));
            }
            Ok(raw.to_string())
        }
        OverrideType::Int => {
            if !raw.as_bytes().iter().all(|b| b.is_ascii_digit())
                && !(raw.starts_with('-')
                    && raw.len() > 1
                    && raw[1..].as_bytes().iter().all(|b| b.is_ascii_digit()))
            {
                return Err(format!("{flag} expects an integer, got \"{raw}\""));
            }
            Ok(raw.parse::<i64>().unwrap().to_string())
        }
        OverrideType::Float => {
            let n: f64 = raw
                .parse()
                .map_err(|_| format!("{flag} expects a number, got \"{raw}\""))?;
            if !n.is_finite() {
                return Err(format!("{flag} expects a number, got \"{raw}\""));
            }
            Ok(n.to_string())
        }
        OverrideType::Url => {
            url::Url::parse(raw)
                .map_err(|_| format!("{flag} expects a valid http(s) URL, got \"{raw}\""))?;
            Ok(raw.to_string())
        }
        OverrideType::Level => {
            let level = raw.to_lowercase();
            if !LOG_LEVELS.contains(&level.as_str()) {
                return Err(format!(
                    "{flag} expects one of {}, got \"{raw}\"",
                    LOG_LEVELS.join(" | ")
                ));
            }
            Ok(level)
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Json,
    Text,
    Dashboard,
}

impl std::fmt::Display for Mode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Mode::Json => write!(f, "json"),
            Mode::Text => write!(f, "text"),
            Mode::Dashboard => write!(f, "dashboard"),
        }
    }
}

/// Resolve the output presentation mode.
///
/// Precedence: explicit `--json`/`--text` win, then `--quiet` (no banner and no
/// dashboard), then `--dashboard`, then `LOG_FORMAT`, then the TTY default
/// (dashboard on an interactive terminal, JSON otherwise).
pub fn resolve_mode(opts: &ParseArgsOpts, tty: bool, env_format: &str) -> Mode {
    if opts.json {
        return Mode::Json;
    }
    if opts.text {
        return Mode::Text;
    }
    // --quiet means "no startup banner or dashboard"; logs still flow.
    if opts.quiet {
        return if tty { Mode::Text } else { Mode::Json };
    }
    if opts.dashboard {
        return if tty { Mode::Dashboard } else { Mode::Text };
    }
    match env_format {
        "json" => Mode::Json,
        "text" => Mode::Text,
        _ => {
            if tty {
                Mode::Dashboard
            } else {
                Mode::Json
            }
        }
    }
}

/// Parse command-line arguments.
pub fn parse_args(argv: &[String]) -> ParseArgsOpts {
    let mut opts = ParseArgsOpts::default();

    let mut i = 0;
    while i < argv.len() {
        let mut arg = argv[i].as_str();

        // Everything after `--` is positional; the proxy takes none, so report it.
        if arg == "--" {
            opts.unknown.extend(argv[i + 1..].iter().cloned());
            break;
        }

        // Support the --flag=value form for long options.
        let mut inline: Option<&str> = None;
        if arg.starts_with("--") {
            if let Some(eq) = arg.find('=') {
                inline = Some(&arg[eq + 1..]);
                arg = &arg[..eq];
            }
        }

        let boolean_key = BOOLEAN_FLAGS
            .iter()
            .find(|spec| spec.flags.iter().any(|&f| f == arg))
            .map(|spec| spec.key);
        if let Some(key) = boolean_key {
            match key {
                "help" => opts.help = true,
                "version" => opts.version = true,
                "json" => opts.json = true,
                "text" => opts.text = true,
                "dashboard" => opts.dashboard = true,
                "quiet" => opts.quiet = true,
                _ => {}
            }
            i += 1;
            continue;
        }

        if arg == NO_PERSISTENCE {
            opts.overrides
                .insert("PERSISTENCE_ENABLED".to_string(), "false".to_string());
            i += 1;
            continue;
        }

        if arg == "--no-banner" {
            opts.banner = Some(false);
            i += 1;
            continue;
        }

        // Value flags.
        let entry = OVERRIDE_SPECS
            .iter()
            .chain(std::iter::empty::<&OverrideSpec>())
            .find(|spec| spec.flag == arg || spec.aliases.contains(&arg));
        if let Some(spec) = entry {
            let value = match inline {
                Some(v) => v,
                None => {
                    i += 1;
                    if i >= argv.len() {
                        opts.errors.push(format!("{arg} expects a value"));
                        continue;
                    }
                    argv[i].as_str()
                }
            };
            match coerce_value(arg, spec.ty, value) {
                Ok(v) => {
                    opts.overrides.insert(spec.env.to_string(), v);
                }
                Err(e) => {
                    opts.errors.push(e);
                }
            }
            i += 1;
            continue;
        }

        if arg == "--env-file" {
            let value = match inline {
                Some(v) => v,
                None => {
                    i += 1;
                    if i >= argv.len() {
                        opts.errors.push("--env-file expects a value".to_string());
                        continue;
                    }
                    argv[i].as_str()
                }
            };
            opts.env_file = Some(value.to_string());
            i += 1;
            continue;
        }

        if arg == "--persistence" {
            let value = match inline {
                Some(v) => v,
                None => {
                    i += 1;
                    if i >= argv.len() {
                        opts.errors
                            .push("--persistence expects a value".to_string());
                        continue;
                    }
                    argv[i].as_str()
                }
            };
            opts.overrides
                .insert("PERSISTENCE_ENABLED".to_string(), "true".to_string());
            opts.overrides
                .insert("PERSISTENCE_PATH".to_string(), value.to_string());
            i += 1;
            continue;
        }

        opts.unknown.push(match inline {
            Some(v) => format!("{arg}={v}"),
            None => arg.to_string(),
        });
        i += 1;
    }

    opts
}

impl ParseArgsOpts {
    /// Read the package version (used by `--version` and the startup banner).
    /// Never throws: an unreadable package manifest degrades to a placeholder.
    pub fn read_version() -> String {
        format!("v{}", env!("CARGO_PKG_VERSION"))
    }
}

/// Usage text printed by `--help`.
pub fn usage(color: bool) -> String {
    let styler = Styler::new(color);
    let heading = |text: &str| styler.bold(text);

    let mut lines: Vec<String> = Vec::new();
    lines.push(format!(
        "{} v{} ΓÇö rate-limit proxy for NVIDIA NIM",
        styler.bold("NimGuard"),
        env!("CARGO_PKG_VERSION")
    ));
    lines.push(String::new());
    lines.push(heading("Usage:"));
    lines.push("  nguard [options]".to_string());
    lines.push(String::new());
    lines.push(heading("Flags:"));

    let flag_rows: Vec<(&str, &str)> = vec![
        ("-h, --help", "Show this help and exit"),
        ("-V, --version", "Print the version and exit"),
        (
            "--dashboard",
            "Pinned bottom dashboard: banner, live counters, heatmap (TTY default)",
        ),
        (
            "--json",
            "Log one JSON object per line (files, CI, log shippers)",
        ),
        (
            "--text",
            "Scrolling human-readable log lines (no dashboard)",
        ),
        (
            "-q, --quiet",
            "No startup banner or dashboard; logs still flow",
        ),
        (
            "--env-file <path>",
            "Load configuration from <path> (default: .env)",
        ),
    ];
    lines.push(render_rows(&flag_rows, &styler));
    lines.push(String::new());
    lines.push(heading(
        "Configuration overrides (these win over .env and the environment):",
    ));

    let mut override_rows: Vec<(String, String)> = Vec::new();
    for spec in OVERRIDE_SPECS {
        let flags: Vec<String> = spec
            .aliases
            .iter()
            .copied()
            .chain(std::iter::once(spec.flag))
            .map(|f| f.to_string())
            .collect();
        override_rows.push((
            format!("{} {}", flags.join(", "), spec.arg),
            spec.desc.to_string(),
        ));
    }
    override_rows.push((
        "--persistence <path>".to_string(),
        "Persist safe state to <path> (enables persistence)".to_string(),
    ));
    override_rows.push((
        "--no-persistence".to_string(),
        "Disable persistence".to_string(),
    ));
    lines.push(render_rows_pairs(&override_rows, &styler));
    lines.push(String::new());
    lines.push(heading(
        "Environment (see .env.example; the flags above override these):",
    ));
    lines.push(
        "  NIM_API_KEY          Required. NVIDIA NIM API key; never logged or committed."
            .to_string(),
    );
    lines.push(
        "  NIM_BASE_URL         Upstream base URL (default https://integrate.api.nvidia.com/v1)"
            .to_string(),
    );
    lines.push("  LISTEN_HOST, LISTEN_PORT".to_string());
    lines.push("                       Local endpoint (default 127.0.0.1:8765)".to_string());
    lines.push("  TARGET_RPM, ASSUMED_RPM_CEILING, SAFETY_MARGIN".to_string());
    lines.push("                       Rate budget".to_string());
    lines.push(
        "  MAX_IN_FLIGHT, MAX_QUEUED, MAX_RETRIES, BASE_BACKOFF_MS, MAX_BACKOFF_MS".to_string(),
    );
    lines.push("                       Concurrency, queue, and retry limits".to_string());
    lines.push("  REQUEST_TIMEOUT_MS   Upstream request timeout (default 60000)".to_string());
    lines.push("  LOG_LEVEL, LOG_FORMAT".to_string());
    lines.push("                       Logging verbosity and format (text | json)".to_string());
    lines.push("  PERSISTENCE_ENABLED, PERSISTENCE_PATH".to_string());
    lines.push("                       Optional state persistence".to_string());
    lines.push(String::new());
    lines.push(heading("Examples:"));
    lines.push("  nguard                        Start with the pinned dashboard".to_string());
    lines.push("  nguard --text              Scrolling log lines instead".to_string());
    lines.push("  nguard --port 9000         Run on a different port".to_string());
    lines.push("  nguard --log-level debug --target-rpm 15".to_string());
    lines.push("  nguard --json              Emit JSON logs for tooling".to_string());
    lines.push("  curl http://127.0.0.1:8765/_/status".to_string());
    lines.push(String::new());

    lines.join("\n")
}

fn render_rows(rows: &[(&str, &str)], styler: &Styler) -> String {
    let width = rows
        .iter()
        .map(|(label, _)| visible_length(label))
        .max()
        .unwrap_or(0);
    let mut out = String::new();
    for (i, (label, desc)) in rows.iter().enumerate() {
        if i > 0 {
            out.push('\n');
        }
        out.push_str(&format!(
            "  {}  {}",
            styler.cyan(&pad_right(label, width)),
            desc
        ));
    }
    out
}

fn render_rows_pairs(rows: &[(String, String)], styler: &Styler) -> String {
    let width = rows
        .iter()
        .map(|(label, _)| visible_length(label))
        .max()
        .unwrap_or(0);
    let mut out = String::new();
    for (i, (label, desc)) in rows.iter().enumerate() {
        if i > 0 {
            out.push('\n');
        }
        out.push_str(&format!(
            "  {}  {}",
            styler.cyan(&pad_right(label, width)),
            desc
        ));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opts_eq(actual: &ParseArgsOpts, expected: &ParseArgsOpts) {
        assert_eq!(actual.help, expected.help);
        assert_eq!(actual.version, expected.version);
        assert_eq!(actual.json, expected.json);
        assert_eq!(actual.text, expected.text);
        assert_eq!(actual.dashboard, expected.dashboard);
        assert_eq!(actual.quiet, expected.quiet);
        assert_eq!(actual.env_file, expected.env_file);
        assert_eq!(actual.overrides, expected.overrides);
        assert_eq!(actual.unknown, expected.unknown);
        assert_eq!(actual.errors, expected.errors);
    }

    #[test]
    fn parse_args_defaults_to_running_the_server() {
        let opts = parse_args(&[]);
        let expected = ParseArgsOpts::default();
        opts_eq(&opts, &expected);
    }

    #[test]
    fn parse_args_accepts_help_and_version_flags() {
        assert!(parse_args(&["-h".into()]).help);
        assert!(parse_args(&["--help".into()]).help);
        assert!(parse_args(&["-V".into()]).version);
        assert!(parse_args(&["--version".into()]).version);
    }

    #[test]
    fn parse_args_accepts_log_format_flags() {
        assert!(parse_args(&["--json".into()]).json);
        assert!(parse_args(&["--text".into()]).text);
        assert!(parse_args(&["--dashboard".into()]).dashboard);
        let both = parse_args(&["--json".into(), "--text".into()]);
        assert!(both.json);
        assert!(both.text);
    }

    #[test]
    fn resolve_mode_picks_presentation_mode_with_clear_precedence() {
        assert_eq!(
            resolve_mode(
                &ParseArgsOpts {
                    json: true,
                    ..Default::default()
                },
                true,
                ""
            ),
            Mode::Json
        );
        assert_eq!(
            resolve_mode(
                &ParseArgsOpts {
                    text: true,
                    ..Default::default()
                },
                true,
                ""
            ),
            Mode::Text
        );
        assert_eq!(
            resolve_mode(
                &ParseArgsOpts {
                    dashboard: true,
                    ..Default::default()
                },
                true,
                ""
            ),
            Mode::Dashboard
        );
        assert_eq!(
            resolve_mode(
                &ParseArgsOpts {
                    quiet: true,
                    ..Default::default()
                },
                true,
                ""
            ),
            Mode::Text
        );
        assert_eq!(
            resolve_mode(
                &ParseArgsOpts {
                    quiet: true,
                    ..Default::default()
                },
                false,
                ""
            ),
            Mode::Json
        );
        assert_eq!(
            resolve_mode(
                &ParseArgsOpts {
                    dashboard: true,
                    ..Default::default()
                },
                false,
                ""
            ),
            Mode::Text
        );
        assert_eq!(
            resolve_mode(&ParseArgsOpts::default(), true, "json"),
            Mode::Json
        );
        assert_eq!(
            resolve_mode(&ParseArgsOpts::default(), true, "text"),
            Mode::Text
        );
        assert_eq!(
            resolve_mode(&ParseArgsOpts::default(), true, ""),
            Mode::Dashboard
        );
        assert_eq!(
            resolve_mode(&ParseArgsOpts::default(), false, ""),
            Mode::Json
        );
    }

    #[test]
    fn parse_args_maps_override_flags_to_env_values() {
        let opts = parse_args(&[
            "--port".into(),
            "9000".into(),
            "--target-rpm=15".into(),
            "--log-level".into(),
            "DEBUG".into(),
        ]);
        assert_eq!(opts.overrides.get("LISTEN_PORT"), Some(&"9000".to_string()));
        assert_eq!(opts.overrides.get("TARGET_RPM"), Some(&"15".to_string()));
        assert_eq!(opts.overrides.get("LOG_LEVEL"), Some(&"debug".to_string()));
        assert!(opts.errors.is_empty());
    }

    #[test]
    fn parse_args_accepts_short_aliases_and_address_flags() {
        let opts = parse_args(&[
            "-p".into(),
            "9001".into(),
            "--host".into(),
            "0.0.0.0".into(),
            "--base-url".into(),
            "http://localhost:1234/v1".into(),
        ]);
        assert_eq!(opts.overrides.get("LISTEN_PORT"), Some(&"9001".to_string()));
        assert_eq!(
            opts.overrides.get("LISTEN_HOST"),
            Some(&"0.0.0.0".to_string())
        );
        assert_eq!(
            opts.overrides.get("NIM_BASE_URL"),
            Some(&"http://localhost:1234/v1".to_string())
        );
        assert!(opts.errors.is_empty());
    }

    #[test]
    fn parse_args_handles_persistence_and_env_file() {
        let enabled = parse_args(&["--persistence".into(), "./state.json".into()]);
        assert_eq!(
            enabled.overrides.get("PERSISTENCE_ENABLED"),
            Some(&"true".to_string())
        );
        assert_eq!(
            enabled.overrides.get("PERSISTENCE_PATH"),
            Some(&"./state.json".to_string())
        );

        let disabled = parse_args(&["--no-persistence".into()]);
        assert_eq!(
            disabled.overrides.get("PERSISTENCE_ENABLED"),
            Some(&"false".to_string())
        );

        let env_file = parse_args(&["--env-file".into(), ".env.test".into()]);
        assert_eq!(env_file.env_file, Some(".env.test".to_string()));
    }

    #[test]
    fn parse_args_sets_quiet_for_quiet_and_banner_for_no_banner() {
        assert!(parse_args(&["-q".into()]).quiet);
        assert!(parse_args(&["--quiet".into()]).quiet);
        assert_eq!(parse_args(&["--no-banner".into()]).banner, Some(false));
        assert_eq!(parse_args(&["--no-banner".into()]).quiet, false);
    }

    #[test]
    fn parse_args_reports_invalid_override_values_as_errors() {
        let opts = parse_args(&[
            "--port".into(),
            "abc".into(),
            "--log-level".into(),
            "loud".into(),
            "--safety-margin".into(),
            "x".into(),
        ]);
        assert_eq!(opts.errors.len(), 3);
        assert!(opts.errors[0].contains("--port expects an integer"));
        assert!(opts.errors[1].contains("--log-level expects one of"));
        assert!(opts.errors[2].contains("--safety-margin expects a number"));
        assert!(opts.overrides.is_empty());
    }

    #[test]
    fn parse_args_reports_a_missing_flag_value() {
        let opts = parse_args(&["--port".into()]);
        assert_eq!(opts.errors, vec!["--port expects a value".to_string()]);
        assert!(opts.overrides.is_empty());
    }

    #[test]
    fn parse_args_collects_unknown_options_instead_of_ignoring_them() {
        let opts = parse_args(&["--nope".into(), "-x".into()]);
        assert_eq!(opts.unknown, vec!["--nope".to_string(), "-x".to_string()]);
        assert!(!opts.help);
        assert!(!opts.json);
    }

    #[test]
    fn parse_args_preserves_the_eq_value_form_when_reporting_unknown_options() {
        let opts = parse_args(&["--nope=1".into()]);
        assert_eq!(opts.unknown, vec!["--nope=1".to_string()]);
    }

    #[test]
    fn parse_args_treats_arguments_after_as_positional() {
        let opts = parse_args(&["--json".into(), "--".into(), "extra".into()]);
        assert!(opts.json);
        assert_eq!(opts.unknown, vec!["extra".to_string()]);
    }

    #[test]
    fn nearest_flag_suggests_a_close_spelling_or_nothing_when_far_off() {
        assert_eq!(nearest_flag("--por"), Some("--port".to_string()));
        assert_eq!(
            nearest_flag("--targt-rpm"),
            Some("--target-rpm".to_string())
        );
        assert_eq!(nearest_flag("--zzzzzzzz"), None);
    }

    #[test]
    fn usage_documents_flags_overrides_and_environment() {
        let text = usage(false);
        for expected in [
            "Usage:",
            "Flags:",
            "Configuration overrides",
            "Environment",
            "Examples:",
            "--help",
            "--version",
            "--json",
            "--text",
            "--dashboard",
            "--port",
            "--target-rpm",
            "--log-level",
            "--env-file",
            "--quiet",
            "NIM_API_KEY",
            "LOG_FORMAT",
            "TARGET_RPM",
        ] {
            assert!(text.contains(expected), "usage should mention {expected}");
        }
    }

    #[test]
    fn usage_is_colorized_only_when_asked() {
        assert!(
            !usage(false).contains('\u{1b}'),
            "plain help must have no ANSI codes"
        );
        assert!(
            usage(true).contains('\u{1b}'),
            "colored help should have ANSI codes"
        );
    }

    #[test]
    fn read_version_matches_package() {
        let v = ParseArgsOpts::read_version();
        assert!(!v.is_empty());
        assert!(v.starts_with('v'));
        assert_eq!(v, format!("v{}", env!("CARGO_PKG_VERSION")));
    }
}
