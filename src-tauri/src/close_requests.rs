//! Asking the page before a terminal window closes (FUNC-02).
//!
//! The title-bar close button and closing the last tab already ask before ending running
//! commands. Closing the window any other way (Alt+F4, the taskbar, the window menu) used to end
//! every shell at once without asking. The backend now holds that close back, tells the page, and
//! lets the page decide. The page might be unable to answer (still loading, crashed), and the
//! user must still be able to close the window then, so a close nobody answers goes ahead after a
//! short wait.
//!
//! When the page does not answer and terminal work is at risk, the window is NOT closed by the
//! timer (running-work protection, REL2-03): the close is approved instead, so the user's next
//! close request goes through. Pressing close again is the explicit confirmation a page that
//! cannot show a dialog cannot ask for. The approval lapses after [`APPROVAL_TTL`], so a close
//! hours later is asked about again.
//!
//! The same bookkeeping serves the app-wide quit (macOS Cmd+Q) under [`APP_QUIT_KEY`].
//!
//! This module is the bookkeeping only (no window types), so it can be tested without a GUI.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Key of the app-wide quit question. `@` cannot appear in a window label, so it never clashes.
pub const APP_QUIT_KEY: &str = "@app";

/// How long an approval from an unanswered question lasts.
pub const APPROVAL_TTL: Duration = Duration::from_secs(30);

/// What to do with a close request for a window.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Decision {
    /// Close now: the question was already put and nobody answered in time.
    Allow,
    /// Hold the close back and ask the page. The number identifies this question.
    Ask(u64),
    /// A question is already open for this window: hold the close back, do not ask again.
    AlreadyAsking,
}

struct Entry {
    question: u64,
    /// The page has acknowledged that it is handling the close.
    answered: bool,
    /// Nobody answered in time: the next close request before this moment goes through.
    approved_until: Option<Instant>,
}

#[derive(Default)]
pub struct CloseRequests {
    inner: Mutex<(u64, HashMap<String, Entry>)>,
}

impl CloseRequests {
    /// A close was requested for `label`.
    pub fn on_close_requested(&self, label: &str) -> Decision {
        self.on_close_requested_at(label, Instant::now())
    }

    /// [`CloseRequests::on_close_requested`] at a given moment (tests).
    pub fn on_close_requested_at(&self, label: &str, now: Instant) -> Decision {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let (counter, entries) = &mut *guard;
        match entries.get(label) {
            Some(entry) if entry.approved_until.is_some_and(|until| now <= until) => {
                entries.remove(label);
                Decision::Allow
            }
            Some(entry) if entry.approved_until.is_none() && !entry.answered => {
                Decision::AlreadyAsking
            }
            _ => {
                *counter += 1;
                entries.insert(
                    label.to_string(),
                    Entry {
                        question: *counter,
                        answered: false,
                        approved_until: None,
                    },
                );
                Decision::Ask(*counter)
            }
        }
    }

    /// The page for `label` received the question and is dealing with it (it shows its own
    /// confirmation, or closes the window itself). The window is no longer held for a timeout.
    pub fn acknowledge(&self, label: &str) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.1.remove(label);
    }

    /// The wait for question `question` is over. When the page never acknowledged it, the close
    /// is approved (the next request for the window goes through) and `true` is returned.
    pub fn approve_if_unanswered(&self, label: &str, question: u64) -> bool {
        self.approve_if_unanswered_at(label, question, Instant::now())
    }

    /// [`CloseRequests::approve_if_unanswered`] at a given moment (tests).
    pub fn approve_if_unanswered_at(&self, label: &str, question: u64, now: Instant) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        match guard.1.get_mut(label) {
            Some(entry)
                if entry.question == question
                    && !entry.answered
                    && entry.approved_until.is_none() =>
            {
                entry.approved_until = Some(now + APPROVAL_TTL);
                true
            }
            _ => false,
        }
    }

    /// The window is gone: forget it.
    pub fn forget(&self, label: &str) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.1.remove(label);
    }
}

/// How long a close waits for the page to acknowledge the question before it goes ahead.
pub const ANSWER_WAIT: std::time::Duration = std::time::Duration::from_millis(2500);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_request_asks_the_page() {
        let r = CloseRequests::default();
        assert!(matches!(r.on_close_requested("main"), Decision::Ask(_)));
    }

    #[test]
    fn a_second_request_while_waiting_does_not_ask_again() {
        let r = CloseRequests::default();
        assert!(matches!(r.on_close_requested("main"), Decision::Ask(_)));
        assert_eq!(r.on_close_requested("main"), Decision::AlreadyAsking);
        assert_eq!(r.on_close_requested("main"), Decision::AlreadyAsking);
    }

    #[test]
    fn an_acknowledged_question_frees_the_window_for_the_next_request() {
        let r = CloseRequests::default();
        assert!(matches!(r.on_close_requested("main"), Decision::Ask(_)));
        r.acknowledge("main");
        // The user cancelled in the page; pressing close again asks again.
        assert!(matches!(r.on_close_requested("main"), Decision::Ask(_)));
    }

    #[test]
    fn a_page_that_never_answers_cannot_trap_the_window() {
        let r = CloseRequests::default();
        let Decision::Ask(q) = r.on_close_requested("main") else {
            panic!("should ask");
        };
        assert!(r.approve_if_unanswered("main", q));
        // The close that follows goes through, exactly once.
        assert_eq!(r.on_close_requested("main"), Decision::Allow);
        assert!(matches!(r.on_close_requested("main"), Decision::Ask(_)));
    }

    #[test]
    fn a_late_timeout_does_not_approve_a_newer_question_or_an_answered_one() {
        let r = CloseRequests::default();
        let Decision::Ask(first) = r.on_close_requested("main") else {
            panic!("should ask");
        };
        r.acknowledge("main");
        // The old timer fires after the page answered: nothing to approve.
        assert!(!r.approve_if_unanswered("main", first));

        let Decision::Ask(second) = r.on_close_requested("main") else {
            panic!("should ask again");
        };
        assert_ne!(first, second);
        // The old timer must not close a window that is waiting on a newer question.
        assert!(!r.approve_if_unanswered("main", first));
        assert!(r.approve_if_unanswered("main", second));
    }

    #[test]
    fn an_unanswered_approval_lapses_so_a_much_later_close_is_asked_again() {
        let r = CloseRequests::default();
        let t0 = Instant::now();
        let Decision::Ask(q) = r.on_close_requested_at("main", t0) else {
            panic!("should ask");
        };
        assert!(r.approve_if_unanswered_at("main", q, t0));
        // Within the window: the user's second close is the confirmation.
        assert_eq!(
            r.on_close_requested_at("main", t0 + APPROVAL_TTL / 2),
            Decision::Allow
        );

        let Decision::Ask(q) = r.on_close_requested_at("main", t0) else {
            panic!("should ask");
        };
        assert!(r.approve_if_unanswered_at("main", q, t0));
        // Long after: asked again, never closed on an old approval.
        assert!(matches!(
            r.on_close_requested_at("main", t0 + APPROVAL_TTL * 3),
            Decision::Ask(_)
        ));
    }

    #[test]
    fn a_question_is_approved_at_most_once() {
        let r = CloseRequests::default();
        let Decision::Ask(q) = r.on_close_requested("main") else {
            panic!("should ask");
        };
        assert!(r.approve_if_unanswered("main", q));
        assert!(!r.approve_if_unanswered("main", q));
    }

    #[test]
    fn the_app_quit_question_is_kept_apart_from_every_window() {
        let r = CloseRequests::default();
        assert!(matches!(
            r.on_close_requested(APP_QUIT_KEY),
            Decision::Ask(_)
        ));
        assert!(matches!(r.on_close_requested("main"), Decision::Ask(_)));
        // Repeated Cmd+Q while the page is asking: no second question.
        assert_eq!(r.on_close_requested(APP_QUIT_KEY), Decision::AlreadyAsking);
        r.acknowledge(APP_QUIT_KEY);
        assert_eq!(r.on_close_requested("main"), Decision::AlreadyAsking);
    }

    #[test]
    fn windows_are_independent() {
        let r = CloseRequests::default();
        assert!(matches!(r.on_close_requested("main"), Decision::Ask(_)));
        assert!(matches!(r.on_close_requested("term-2"), Decision::Ask(_)));
        r.acknowledge("main");
        assert_eq!(r.on_close_requested("term-2"), Decision::AlreadyAsking);
        r.forget("term-2");
        assert!(matches!(r.on_close_requested("term-2"), Decision::Ask(_)));
    }
}
