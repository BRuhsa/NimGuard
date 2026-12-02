//! Terminal rendering helpers: color policy, ANSI styling, alignment, and
//! width detection.
//!
//! Stdlib-only and free of side effects so it can be unit-tested.
//!
//! The color policy is deliberately conservative: color is emitted only for an
//! interactive stream, is disabled whenever `NO_COLOR` is set, and can be
//! forced on with `FORCE_COLOR`.

const ANSI_RESET: &str = "\u{1b}[0m";

/// Decide whether ANSI color should be emitted for a stream.
///
/// Precedence:
///   1. `FORCE_COLOR` set to anything other than `""` or `"0"` forces color on.
///   2. `NO_COLOR` set to a non-empty value forces color off.
///   3. Otherwise, color is on only when `is_tty` is true.
pub fn color_enabled(is_tty: bool) -> bool {
    if let Ok(force) = std::env::var("FORCE_COLOR") {
        if !force.is_empty() && force != "0" {
            return true;
        }
    }
    if let Ok(no_color) = std::env::var("NO_COLOR") {
        if !no_color.is_empty() {
            return false;
        }
    }
    is_tty
}

/// A set of styling functions bound to one color decision. When color is
/// disabled every function is the identity, so callers can style
/// unconditionally and keep plain output byte-identical.
#[derive(Clone, Copy, Debug, Default)]
pub struct Styler {
    pub color: bool,
}

impl Styler {
    pub fn new(color: bool) -> Self {
        Self { color }
    }

    fn style(&self, code: &str, text: &str) -> String {
        if self.color && !text.is_empty() {
            format!("\u{1b}[{}m{}{}", code, text, ANSI_RESET)
        } else {
            text.to_string()
        }
    }

    pub fn bold(&self, text: &str) -> String {
        self.style("1", text)
    }
    pub fn dim(&self, text: &str) -> String {
        self.style("2", text)
    }
    pub fn red(&self, text: &str) -> String {
        self.style("31", text)
    }
    pub fn green(&self, text: &str) -> String {
        self.style("32", text)
    }
    pub fn yellow(&self, text: &str) -> String {
        self.style("33", text)
    }
    pub fn blue(&self, text: &str) -> String {
        self.style("34", text)
    }
    pub fn magenta(&self, text: &str) -> String {
        self.style("35", text)
    }
    pub fn cyan(&self, text: &str) -> String {
        self.style("36", text)
    }
    pub fn gray(&self, text: &str) -> String {
        self.style("90", text)
    }
}

/// Remove ANSI escape sequences from a string.
pub fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\u{1b}' {
            // CSI sequence: ESC [ <params> <final byte>
            if chars.peek() == Some(&'[') {
                chars.next(); // consume '['
                while let Some(&c) = chars.peek() {
                    chars.next();
                    if c.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(ch);
    }
    out
}

/// Length of a string as it appears on screen (ANSI codes excluded).
pub fn visible_length(text: &str) -> usize {
    strip_ansi(text).chars().count()
}

/// Pad a (possibly styled) string on the right to a visible width.
pub fn pad_right(text: &str, width: usize) -> String {
    let value = text.to_string();
    let pad = width.saturating_sub(visible_length(&value));
    if pad > 0 {
        format!("{}{}", value, " ".repeat(pad))
    } else {
        value
    }
}

/// Resolve the terminal width, falling back to `COLUMNS` and then a default.
pub fn term_width(columns: Option<usize>, fallback: usize) -> usize {
    if let Some(c) = columns {
        if c > 0 {
            return c;
        }
    }
    if let Ok(env) = std::env::var("COLUMNS") {
        if let Ok(n) = env.parse::<usize>() {
            if n > 0 {
                return n;
            }
        }
    }
    fallback
}

/// A horizontal rule for visual separation.
pub fn rule(width: usize, ch: char) -> String {
    ch.to_string().repeat(width)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn color_enabled_defaults_to_tty_flag() {
        assert!(!color_enabled(false));
        assert!(color_enabled(true));
    }

    #[test]
    fn color_enabled_no_color_forces_off() {
        std::env::set_var("NO_COLOR", "1");
        assert!(!color_enabled(true));
        std::env::remove_var("NO_COLOR");
    }

    #[test]
    fn color_enabled_force_color_forces_on() {
        std::env::set_var("NO_COLOR", "1");
        std::env::set_var("FORCE_COLOR", "1");
        assert!(color_enabled(false));
        std::env::remove_var("NO_COLOR");
        std::env::remove_var("FORCE_COLOR");
    }

    #[test]
    fn color_enabled_force_color_zero_is_off() {
        std::env::set_var("FORCE_COLOR", "0");
        // FORCE_COLOR=0 means "don't force on"; TTY still enables color.
        assert!(color_enabled(true));
        assert!(!color_enabled(false));
        std::env::remove_var("FORCE_COLOR");
    }

    #[test]
    fn styler_is_identity_when_color_disabled() {
        let s = Styler::new(false);
        assert_eq!(s.bold("hi"), "hi");
        assert_eq!(s.red("err"), "err");
        assert_eq!(s.dim("x"), "x");
    }

    #[test]
    fn styler_ansi_when_color_enabled() {
        let s = Styler::new(true);
        assert!(s.red("err").contains("\u{1b}[31m"));
        assert!(s.red("err").ends_with("\u{1b}[0m"));
        assert!(s.bold("hi").contains("\u{1b}[1m"));
    }

    #[test]
    fn strip_ansi_removes_csi_sequences() {
        assert_eq!(strip_ansi("\u{1b}[31mhello\u{1b}[0m"), "hello");
        assert_eq!(strip_ansi("plain"), "plain");
        assert_eq!(strip_ansi(""), "");
        assert_eq!(strip_ansi("\u{1b}[1;31mbold red\u{1b}[0m"), "bold red");
    }

    #[test]
    fn visible_length_excludes_ansi() {
        assert_eq!(visible_length("hello"), 5);
        assert_eq!(visible_length("\u{1b}[31mhi\u{1b}[0m"), 2);
        assert_eq!(visible_length(""), 0);
    }

    #[test]
    fn pad_right_pads_to_visible_width() {
        assert_eq!(pad_right("hi", 5), "hi   ");
        // Styled text counts only visible length.
        assert_eq!(
            pad_right("\u{1b}[31mhi\u{1b}[0m", 5),
            "\u{1b}[31mhi\u{1b}[0m   "
        );
        // No padding when already wide enough.
        assert_eq!(pad_right("longer", 3), "longer");
    }

    #[test]
    fn term_width_falls_back() {
        assert_eq!(term_width(None, 80), 80);
        assert_eq!(term_width(Some(120), 80), 120);
        assert_eq!(term_width(Some(0), 80), 80);
    }

    #[test]
    fn term_width_respects_columns_env() {
        std::env::set_var("COLUMNS", "132");
        assert_eq!(term_width(None, 80), 132);
        std::env::remove_var("COLUMNS");
    }

    #[test]
    fn rule_repeats_char() {
        assert_eq!(rule(5, '-'), "-----");
        assert_eq!(rule(0, '─'), "");
    }
}
