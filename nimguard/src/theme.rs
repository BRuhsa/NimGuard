//! Semantic color theme for the NimGuard TUI.
//!
//! Widgets reference roles, not raw hues, so the whole palette can be
//! re-pointed from one place. `NO_COLOR` (non-empty) forces every role to
//! `Reset`, preserving layout and focus without hue — per tui-design's
//! terminal capability policy.

use ratatui::style::Color;

/// Neon-inspired semantic palette. Brand is a bright cyan; success/warn/error
/// use saturated hues so status is never communicated by color alone — every
/// colored value also carries a label, symbol, or gauge.
#[derive(Clone, Copy, Debug, Default)]
pub struct Theme {
    pub fg: Color,
    pub muted: Color,
    pub brand: Color,
    pub success: Color,
    pub warn: Color,
    pub error: Color,
    pub border: Color,
    pub border_focused: Color,
    /// Background for surface layering (panels, rows).
    pub surface: Color,
    /// Background for the base layer (empty space).
    pub base: Color,
}

impl Theme {
    /// Resolve the active theme. `NO_COLOR` wins and forces every role to
    /// `Reset`, degrading gracefully without hue.
    pub fn resolved() -> Self {
        if std::env::var("NO_COLOR")
            .map(|v| !v.is_empty())
            .unwrap_or(false)
        {
            return Theme::default();
        }
        Self {
            fg: Color::Rgb(229, 229, 229),
            muted: Color::Rgb(139, 139, 139),
            brand: Color::Rgb(0, 255, 255),    // neon cyan
            success: Color::Rgb(46, 255, 145), // neon green
            warn: Color::Rgb(255, 220, 0),     // neon yellow
            error: Color::Rgb(255, 59, 59),    // neon red
            border: Color::Rgb(70, 70, 70),
            border_focused: Color::Rgb(0, 255, 255),
            surface: Color::Rgb(20, 20, 20),
            base: Color::Rgb(10, 10, 10),
        }
    }

    /// Color for a health label.
    pub fn health_color(status: &str) -> Color {
        match status {
            "HEALTHY" => Self::resolved().success,
            "DEGRADED" => Self::resolved().warn,
            _ => Self::resolved().error,
        }
    }
}
