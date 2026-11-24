# Roadmap

## Current

- OpenAI-compatible NVIDIA NIM proxy
- Rolling RPM scheduling
- Concurrency and FIFO queue controls
- 429 cooldown and bounded retries
- Adaptive rate control
- Status endpoint
- Terminal dashboard
- Optional state persistence
- Mock-based test suite
- Ink interactive terminal dashboard

## Known gaps

- Client disconnect cancellation is not guaranteed by Node.js undici.
- Multi-key routing is not implemented.
- Distributed coordination is not implemented.
- Request deduplication is not implemented.
- Eligible response caching is not implemented.
- Priority scheduling is not implemented.

## Next

1. Improve disconnect handling across Node.js versions.
2. Add Windows setup scripts.
3. Add priority scheduling for shared clients.
