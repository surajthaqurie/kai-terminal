use serde::Serialize;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum TerminalError {
    #[error("PTY creation failed: {0}")]
    PtyCreationFailed(String),

    #[error("Session not found: {0}")]
    SessionNotFound(String),

    #[error("Invalid session state: {0}")]
    InvalidState(String),

    #[error("Write failed: {0}")]
    WriteFailed(String),

    #[error("IO Error: {0}")]
    IoError(String),

    #[error("Shell executable not found: {0}")]
    ShellNotFound(String),

    #[error("Invalid working directory: {0}")]
    InvalidDirectory(String),

    #[error("Autostart configuration failed: {0}")]
    AutostartFailed(String),

    /// An operation that would end terminal sessions was refused: work is at risk that the user
    /// has not agreed to end (see `running_work.rs`). The page asks, then tries again.
    #[error("Commands are still running in Kai: {} running, {} not checked", .0.running.len(), .0.unknown.len())]
    WorkAtRisk(crate::running_work::WorkReport),
}

impl Serialize for TerminalError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        match self {
            // Machine-readable, so the page can put the question to the user.
            TerminalError::WorkAtRisk(report) => serializer.serialize_str(&format!(
                "{}{}",
                crate::running_work::WORK_AT_RISK_PREFIX,
                serde_json::to_string(report).unwrap_or_else(|_| "{}".to_string())
            )),
            _ => serializer.serialize_str(&self.to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::running_work::{Activity, WorkReport};

    #[test]
    fn a_work_at_risk_refusal_reaches_the_page_as_its_report() {
        let report = WorkReport::from_activities([("a", Activity::Running)]);
        let json = serde_json::to_string(&TerminalError::WorkAtRisk(report)).unwrap();
        assert_eq!(
            json,
            r#""work-at-risk:{\"sessions\":1,\"running\":[\"a\"],\"unknown\":[]}""#
        );
    }

    #[test]
    fn other_errors_still_serialize_as_their_message() {
        let json = serde_json::to_string(&TerminalError::IoError("boom".into())).unwrap();
        assert_eq!(json, r#""IO Error: boom""#);
    }
}
