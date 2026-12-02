//! Optional persistence of rate-accounting state.
//!
//! Persists only safe-to-resume information: dispatch timestamps (so the
//! rolling-window rate limiter retains continuity across restarts), metrics
//! counters, and adaptive controller state.
//!
//! Queued/in-flight requests are NOT persisted: after a crash it is uncertain
//! whether the upstream completed them, so they must not be blindly replayed.
//! Callers must resubmit those requests themselves.

use serde::{de::DeserializeOwned, Serialize};

const STATE_VERSION: u64 = 1;

/// Payload written to disk: version, timestamp, and the state blob.
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
struct PersistencePayload<T> {
    version: u64,
    timestamp: u64,
    state: T,
}

/// Load persisted state, or return `None` if none / unreadable.
///
/// A missing or unreadable/corrupt state file is treated as "no state":
/// a bad persistence file must never disrupt startup.
pub async fn load_state<T>(path: &str) -> Option<T>
where
    T: DeserializeOwned,
{
    let text = tokio::fs::read_to_string(path).await.ok()?;
    let payload: PersistencePayload<T> = serde_json::from_str(&text).ok()?;
    if payload.version != STATE_VERSION {
        return None;
    }
    Some(payload.state)
}

/// Save state atomically (write to temp, then rename).
pub async fn save_state<T>(path: &str, state: T) -> std::io::Result<()>
where
    T: Serialize,
{
    let payload = PersistencePayload {
        version: STATE_VERSION,
        timestamp: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64,
        state,
    };
    let tmp = format!("{}.tmp", path);
    let json = serde_json::to_string_pretty(&payload)?;
    tokio::fs::write(&tmp, json).await?;
    tokio::fs::rename(&tmp, path).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Serialize;

    #[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq, Eq)]
    struct TestState {
        timestamps: Vec<u64>,
        attempts: u64,
        completions: u64,
    }

    #[tokio::test]
    async fn save_state_then_load_state_round_trips() {
        let dir = tempfile_dir();
        let path = format!("{}/state.json", dir);
        let state = TestState {
            timestamps: vec![1000, 2000, 3000],
            attempts: 5,
            completions: 3,
        };

        save_state(&path, state.clone()).await.unwrap();
        let loaded: Option<TestState> = load_state(&path).await;
        assert_eq!(loaded, Some(state));
    }

    #[tokio::test]
    async fn load_state_returns_none_when_no_file() {
        let dir = tempfile_dir();
        let path = format!("{}/missing.json", dir);
        let loaded: Option<TestState> = load_state(&path).await;
        assert_eq!(loaded, None);
    }

    #[tokio::test]
    async fn load_state_returns_none_for_corrupt_file() {
        let dir = tempfile_dir();
        let path = format!("{}/corrupt.json", dir);
        tokio::fs::write(&path, "not json at all").await.unwrap();
        let loaded: Option<TestState> = load_state(&path).await;
        assert_eq!(loaded, None);
    }

    #[tokio::test]
    async fn load_state_returns_none_for_unknown_version() {
        let dir = tempfile_dir();
        let path = format!("{}/wrongver.json", dir);
        let payload = PersistencePayload {
            version: 99,
            timestamp: 0,
            state: TestState {
                timestamps: vec![],
                attempts: 0,
                completions: 0,
            },
        };
        tokio::fs::write(&path, serde_json::to_string(&payload).unwrap())
            .await
            .unwrap();
        let loaded: Option<TestState> = load_state(&path).await;
        assert_eq!(loaded, None);
    }

    #[tokio::test]
    async fn save_state_is_atomic_no_tmp_left_behind() {
        let dir = tempfile_dir();
        let path = format!("{}/atomic.json", dir);
        let state = TestState {
            timestamps: vec![1],
            attempts: 1,
            completions: 0,
        };

        save_state(&path, state).await.unwrap();

        // No .tmp file should remain after a successful save.
        let tmp_path = format!("{}.tmp", path);
        assert!(!tokio::fs::try_exists(&tmp_path).await.unwrap());
    }

    fn tempfile_dir() -> String {
        // Use a unique temp dir per test to avoid cross-test interference.
        let dir =
            std::env::temp_dir().join(format!("nimguard-persist-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.to_string_lossy().to_string()
    }
}
