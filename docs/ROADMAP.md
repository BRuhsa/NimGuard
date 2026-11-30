# Roadmap

Current version: v1.0.0

## Current

- OpenAI-compatible NVIDIA NIM proxy
- Rolling RPM scheduling
- Concurrency and FIFO queue controls
- 429 cooldown and bounded retries
- Adaptive rate control
- Status endpoint
- Terminal dashboard (Ratatui + crossterm)
- Optional state persistence
- Mock-based test suite
- `cargo build`/`cargo test` workflow

## Known gaps

- Client disconnect cancellation is not guaranteed by tokio.
- Multi-key routing is not implemented.
- Distributed coordination is not implemented.
- Request deduplication is not implemented.
- Eligible response caching is not implemented.
- Priority scheduling is not implemented.

## Next

1. Improve disconnect handling across Rust/tokio versions.
2. Add priority scheduling for shared clients.
3. Add Windows setup scripts.
