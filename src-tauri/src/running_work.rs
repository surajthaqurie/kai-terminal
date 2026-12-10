//! Running-work protection (REL2-01, REL2-02, REL2-03).
//!
//! One policy for every operation that can end terminal sessions as a side effect: switching a
//! terminal's shell, installing an update (Kai quits so the installer can replace it) and
//! quitting. Each live session is classified by what it is doing:
//!
//! - [`Activity::Idle`]: the shell is at its prompt. Ending it loses nothing that a new shell in
//!   the same folder would not give back, so it never needs a question.
//! - [`Activity::Running`]: a command is running in it. Ending it ends that work.
//! - [`Activity::Unknown`]: Kai could not tell (no process id, the OS query failed). This is
//!   never taken to mean idle: it is protected exactly like running work.
//!
//! An operation that would end Running or Unknown sessions needs the user's explicit
//! confirmation first. A confirmation names the sessions it was given for, and it is checked
//! again at the moment the operation runs ([`decide`]): work that finished in the meantime needs
//! no new question, work that started does.
//!
//! This module has no Tauri types, so it is unit-tested without a GUI.

use serde::Serialize;
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};

/// What a live terminal session is doing, as far as Kai can tell.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Activity {
    /// At its prompt: nothing but the shell itself.
    Idle,
    /// A command is running in it.
    Running,
    /// The check could not tell. Protected like [`Activity::Running`].
    Unknown,
}

/// The live sessions an operation would end, sorted by what they are doing.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkReport {
    /// How many live sessions were looked at, idle ones included.
    pub sessions: usize,
    /// Sessions with a command running.
    pub running: Vec<String>,
    /// Sessions whose state could not be determined.
    pub unknown: Vec<String>,
}

impl WorkReport {
    /// Sorts `(session id, activity)` pairs into a report. Ids keep their given order.
    pub fn from_activities<I, S>(activities: I) -> Self
    where
        I: IntoIterator<Item = (S, Activity)>,
        S: Into<String>,
    {
        let mut report = WorkReport::default();
        for (id, activity) in activities {
            report.sessions += 1;
            match activity {
                Activity::Idle => {}
                Activity::Running => report.running.push(id.into()),
                Activity::Unknown => report.unknown.push(id.into()),
            }
        }
        report
    }

    /// Whether ending these sessions could end someone's work.
    pub fn at_risk(&self) -> bool {
        !self.running.is_empty() || !self.unknown.is_empty()
    }

    /// The sessions a confirmation has to cover: running ones, then unknown ones.
    pub fn at_risk_ids(&self) -> impl Iterator<Item = &String> {
        self.running.iter().chain(self.unknown.iter())
    }

    /// Whether a confirmation given for `acknowledged` still covers this report: every session
    /// at risk now is one the user agreed to end.
    pub fn covered_by(&self, acknowledged: &[String]) -> bool {
        let agreed: HashSet<&str> = acknowledged.iter().map(String::as_str).collect();
        self.at_risk_ids().all(|id| agreed.contains(id.as_str()))
    }
}

/// What an operation that would end sessions may do right now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    /// Nothing is at risk, or the user already agreed to end all of it.
    Proceed,
    /// Work is at risk that the user has not agreed to end: ask, and do nothing yet.
    Confirm(WorkReport),
}

/// The policy itself. `report` is the state NOW; `acknowledged` the sessions the user agreed to
/// end (`None`: nobody has been asked yet).
pub fn decide(report: WorkReport, acknowledged: Option<&[String]>) -> Verdict {
    if !report.at_risk() || report.covered_by(acknowledged.unwrap_or(&[])) {
        Verdict::Proceed
    } else {
        Verdict::Confirm(report)
    }
}

/// Start of the error text the page recognizes as "ask the user, then try again" (the rest is
/// the report as JSON). See `parseWorkAtRisk` in `src/services/runningWork.ts`.
pub const WORK_AT_RISK_PREFIX: &str = "work-at-risk:";

/// A one-way switch: exactly one caller ever wins [`Once::claim`]. Used so the app's shutdown
/// (hide windows, stop services, reap shells, exit) runs once however many quit requests race.
#[derive(Debug, Default)]
pub struct Once(AtomicBool);

impl Once {
    /// `true` for the first caller only.
    pub fn claim(&self) -> bool {
        !self.0.swap(true, Ordering::SeqCst)
    }

    /// Whether someone has claimed it.
    pub fn is_claimed(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// At most one operation of a kind at a time (an update launch).
#[derive(Debug, Default)]
pub struct Exclusive(AtomicBool);

impl Exclusive {
    /// Starts the operation, or `None` when one is already in progress. Dropping the guard ends
    /// it; [`ExclusiveGuard::keep`] leaves it marked forever (the app is about to quit).
    pub fn try_begin(&self) -> Option<ExclusiveGuard<'_>> {
        self.0
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| ExclusiveGuard {
                flag: &self.0,
                keep: false,
            })
    }

    /// Whether an operation is in progress.
    pub fn is_active(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// See [`Exclusive::try_begin`].
#[derive(Debug)]
pub struct ExclusiveGuard<'a> {
    flag: &'a AtomicBool,
    keep: bool,
}

impl ExclusiveGuard<'_> {
    /// The operation reached its point of no return: never release it.
    pub fn keep(mut self) {
        self.keep = true;
    }
}

impl Drop for ExclusiveGuard<'_> {
    fn drop(&mut self) {
        if !self.keep {
            self.flag.store(false, Ordering::SeqCst);
        }
    }
}

/// App-wide lifecycle state, managed by Tauri.
#[derive(Debug, Default)]
pub struct Lifecycle {
    /// Claimed by the one shutdown that runs.
    pub shutdown: Once,
    /// Held while an update installer is being launched.
    pub update: Exclusive,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn no_sessions_is_no_work() {
        let r = WorkReport::from_activities(Vec::<(String, Activity)>::new());
        assert_eq!(r, WorkReport::default());
        assert!(!r.at_risk());
        assert_eq!(decide(r, None), Verdict::Proceed);
    }

    #[test]
    fn idle_shells_are_not_at_risk() {
        let r = WorkReport::from_activities([("a", Activity::Idle), ("b", Activity::Idle)]);
        assert_eq!(r.sessions, 2);
        assert!(!r.at_risk());
        assert_eq!(decide(r, None), Verdict::Proceed);
    }

    #[test]
    fn running_work_needs_confirmation() {
        let r = WorkReport::from_activities([("a", Activity::Idle), ("b", Activity::Running)]);
        assert!(r.at_risk());
        assert_eq!(r.running, ids(&["b"]));
        assert!(matches!(decide(r, None), Verdict::Confirm(_)));
    }

    #[test]
    fn unknown_state_is_protected_like_running_work() {
        let r = WorkReport::from_activities([("a", Activity::Unknown)]);
        assert!(r.at_risk());
        assert_eq!(r.unknown, ids(&["a"]));
        assert!(matches!(decide(r, None), Verdict::Confirm(_)));
    }

    #[test]
    fn several_sessions_are_all_counted() {
        let r = WorkReport::from_activities([
            ("a", Activity::Running),
            ("b", Activity::Idle),
            ("c", Activity::Unknown),
            ("d", Activity::Running),
        ]);
        assert_eq!(r.sessions, 4);
        assert_eq!(r.running, ids(&["a", "d"]));
        assert_eq!(r.unknown, ids(&["c"]));
        assert_eq!(
            r.at_risk_ids().cloned().collect::<Vec<_>>(),
            ids(&["a", "d", "c"])
        );
    }

    #[test]
    fn a_confirmation_covers_exactly_the_work_it_was_given_for() {
        let r = WorkReport::from_activities([("a", Activity::Running), ("b", Activity::Unknown)]);
        assert_eq!(decide(r.clone(), Some(&ids(&["a", "b"]))), Verdict::Proceed);
        // Agreeing to end `a` says nothing about `b`.
        assert!(matches!(
            decide(r.clone(), Some(&ids(&["a"]))),
            Verdict::Confirm(_)
        ));
        assert!(matches!(decide(r, Some(&[])), Verdict::Confirm(_)));
    }

    #[test]
    fn work_that_finished_while_asking_needs_no_new_question() {
        // The user agreed to end `a` and `b`; `b` finished meanwhile.
        let now = WorkReport::from_activities([("a", Activity::Running), ("b", Activity::Idle)]);
        assert_eq!(decide(now, Some(&ids(&["a", "b"]))), Verdict::Proceed);
    }

    #[test]
    fn work_that_started_while_asking_is_asked_about_again() {
        // The user agreed to end `a`; `c` started a command while the question was open.
        let now = WorkReport::from_activities([("a", Activity::Running), ("c", Activity::Running)]);
        match decide(now, Some(&ids(&["a"]))) {
            Verdict::Confirm(report) => assert_eq!(report.running, ids(&["a", "c"])),
            other => panic!("expected a new question, got {other:?}"),
        }
    }

    #[test]
    fn the_report_serializes_for_the_page() {
        let r = WorkReport::from_activities([("a", Activity::Running), ("b", Activity::Unknown)]);
        let json = serde_json::to_string(&r).unwrap();
        assert_eq!(json, r#"{"sessions":2,"running":["a"],"unknown":["b"]}"#);
    }

    #[test]
    fn once_is_claimed_by_exactly_one_caller() {
        let once = Once::default();
        assert!(!once.is_claimed());
        assert!(once.claim());
        assert!(!once.claim());
        assert!(!once.claim());
        assert!(once.is_claimed());
    }

    #[test]
    fn once_is_claimed_once_under_a_race() {
        let once = std::sync::Arc::new(Once::default());
        let winners: usize = (0..16)
            .map(|_| {
                let once = std::sync::Arc::clone(&once);
                std::thread::spawn(move || once.claim())
            })
            .collect::<Vec<_>>()
            .into_iter()
            .map(|h| usize::from(h.join().unwrap()))
            .sum();
        assert_eq!(winners, 1);
    }

    #[test]
    fn exclusive_refuses_a_second_operation_while_one_runs() {
        let gate = Exclusive::default();
        let first = gate.try_begin().expect("first starts");
        assert!(gate.is_active());
        assert!(gate.try_begin().is_none(), "a duplicate is refused");
        drop(first);
        // A failed operation releases the gate, so the user can try again.
        assert!(!gate.is_active());
        assert!(gate.try_begin().is_some());
    }

    #[test]
    fn exclusive_kept_past_the_point_of_no_return() {
        let gate = Exclusive::default();
        gate.try_begin().expect("starts").keep();
        assert!(gate.is_active());
        assert!(gate.try_begin().is_none());
    }
}
