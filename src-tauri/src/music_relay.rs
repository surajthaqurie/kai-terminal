//! Local relay page that lets the music player control the YouTube embed on
//! macOS and Linux.
//!
//! The YouTube embed accepts postMessage commands (play, pause, seek...) only
//! from the web origin it was given, and reports its state only to it. The
//! desktop app's page has one on Windows (`http://tauri.localhost`), but on
//! macOS and Linux it is `tauri://localhost`, which YouTube rejects. So there
//! the player loads this page from `http://localhost:<port>` instead: it hosts
//! the embed with its own (valid) origin and passes the app's commands to it and
//! the embed's reports back to the app (see `musicService.ts`, `setMusicRelay`).
//!
//! The host name must be `localhost`: YouTube refuses to play inside a page
//! addressed by IP (`127.0.0.1`), answering error 150 ("embedding not allowed").
//! `localhost` may resolve to IPv4 or IPv6, so the server listens on both
//! loopback addresses (one random port). It serves one static page (no data,
//! no state, nothing else), and answers only requests addressed to
//! `localhost:<port>` (a DNS-rebinding page cannot reach it under another name).
//! At most [`MAX_CONNECTIONS`] connections are served at once, each for at most
//! [`CONNECTION_TIME_LIMIT`]; more are closed unanswered.
//!
//! Only the app's own pages may frame it (`frame-ancestors`, [`PARENT_ORIGINS`]),
//! and it talks only to the page that framed it: that page names its origin in
//! the `parent` query parameter, which must be one of [`PARENT_ORIGINS`], and
//! the relay posts to that origin alone and takes commands only from it. In
//! practice the framing page is `tauri://localhost` (macOS / Linux): where the
//! page has a web origin (Windows, `http://tauri.localhost`, and the dev
//! server) the player talks to YouTube directly and never loads the relay.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

pub const RELAY_PATH: &str = "/youtube-relay.html";

/// The app's own page origins: the only pages that may frame the relay and the
/// only origins it posts to. `tauri://localhost` is the app on macOS / Linux
/// (the one that uses the relay); the `tauri.localhost` forms are the app on
/// Windows, listed so the relay keeps working wherever the app's page lives.
pub const PARENT_ORIGINS: [&str; 3] = [
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
];

/// Connections served at the same time; more are closed unanswered. The page
/// is requested once per player load, so a handful is plenty.
pub const MAX_CONNECTIONS: usize = 8;
/// How long one connection may take in all (reading the request and writing
/// the answer), so a client that trickles bytes cannot hold a slot.
pub const CONNECTION_TIME_LIMIT: Duration = Duration::from_secs(5);

/// The relay page. It embeds the YouTube URL from its `src` query parameter
/// (YouTube embed URLs only), with this page's origin as the embed origin.
/// `__KAI_PARENT_ORIGINS__` is replaced by [`PARENT_ORIGINS`] (see [`relay_html`]).
const RELAY_TEMPLATE: &str = r#"<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="referrer" content="strict-origin-when-cross-origin">
<title>Kai music</title>
<style>html,body{margin:0;height:100%;background:#000;overflow:hidden}iframe{border:0;width:100%;height:100%;display:block}</style>
</head>
<body>
<script>
(function () {
  // The page that framed this one, by the origin it names; only the app's own pages.
  var PARENTS = __KAI_PARENT_ORIGINS__;
  var params = new URLSearchParams(location.search);
  var parentOrigin = params.get("parent");
  if (window.parent === window || PARENTS.indexOf(parentOrigin) < 0) return;
  // Tells the app this page loads inside it (its check before relying on it).
  window.parent.postMessage("kai-relay-ready", parentOrigin);
  var YT = ["https://www.youtube-nocookie.com", "https://www.youtube.com"];
  var url;
  try { url = new URL(params.get("src") || ""); } catch (e) { return; }
  if (YT.indexOf(url.origin) < 0 || url.pathname.indexOf("/embed") !== 0) return;
  // Commands are accepted from, and reports sent to, this page's origin.
  url.searchParams.set("origin", location.origin);
  url.searchParams.set("widget_referrer", location.origin);
  var frame = document.createElement("iframe");
  frame.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";
  frame.setAttribute("allowfullscreen", "");
  frame.referrerPolicy = "strict-origin-when-cross-origin";
  var ready = false;
  var queue = [];
  function send(m) { if (frame.contentWindow) frame.contentWindow.postMessage(m, url.origin); }
  frame.addEventListener("load", function () { ready = true; queue.splice(0).forEach(send); });
  window.addEventListener("message", function (e) {
    // App -> embed: commands and the "listening" handshake (strings only).
    if (e.source === window.parent && e.origin === parentOrigin) {
      if (typeof e.data !== "string") return;
      if (ready) send(e.data); else if (queue.length < 100) queue.push(e.data);
      return;
    }
    // Embed -> app: its state reports.
    if (e.source === frame.contentWindow && YT.indexOf(e.origin) >= 0) {
      window.parent.postMessage(e.data, parentOrigin);
    }
  });
  frame.src = url.toString();
  document.body.appendChild(frame);
})();
</script>
</body>
</html>
"#;

/// The relay page, with [`PARENT_ORIGINS`] filled in.
pub fn relay_html() -> &'static str {
    static HTML: OnceLock<String> = OnceLock::new();
    HTML.get_or_init(|| {
        let origins = PARENT_ORIGINS
            .iter()
            .map(|o| format!("\"{o}\""))
            .collect::<Vec<_>>()
            .join(", ");
        RELAY_TEMPLATE.replace("__KAI_PARENT_ORIGINS__", &format!("[{origins}]"))
    })
}

/// The page's Content-Security-Policy: only YouTube may be framed in it, and
/// only the app's own pages may frame it.
pub fn csp() -> String {
    format!(
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; \
frame-src https://www.youtube-nocookie.com https://www.youtube.com; frame-ancestors {}",
        PARENT_ORIGINS.join(" ")
    )
}

/// Counts the connections being served; a slot is given back when its guard drops.
#[derive(Debug)]
pub struct ConnectionSlots {
    max: usize,
    used: AtomicUsize,
}

pub struct SlotGuard(Arc<ConnectionSlots>);

impl Drop for SlotGuard {
    fn drop(&mut self) {
        self.0.used.fetch_sub(1, Ordering::AcqRel);
    }
}

impl ConnectionSlots {
    pub fn new(max: usize) -> Arc<Self> {
        Arc::new(Self {
            max,
            used: AtomicUsize::new(0),
        })
    }

    /// A slot, or `None` when all `max` are taken.
    pub fn try_acquire(self: &Arc<Self>) -> Option<SlotGuard> {
        // Taken first, handed back if that went past the cap (only the accept thread takes).
        let guard = SlotGuard(Arc::clone(self));
        (self.used.fetch_add(1, Ordering::AcqRel) < self.max).then_some(guard)
    }
}

static RELAY_PORT: OnceLock<Result<u16, String>> = OnceLock::new();

/// The relay page's URL, starting the server on first use.
pub fn relay_url() -> Result<String, String> {
    let port = RELAY_PORT.get_or_init(start).clone()?;
    Ok(format!("http://localhost:{port}{RELAY_PATH}"))
}

fn start() -> Result<u16, String> {
    let v4 = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
    let port = v4.local_addr().map_err(|e| e.to_string())?.port();
    // One budget for both listeners.
    let slots = ConnectionSlots::new(MAX_CONNECTIONS);
    serve(v4, port, Arc::clone(&slots))?;
    // Same port on IPv6 loopback, where `localhost` resolves there first.
    // Optional: a system without IPv6 still has the IPv4 listener.
    if let Ok(v6) = TcpListener::bind(("::1", port)) {
        let _ = serve(v6, port, slots);
    }
    Ok(port)
}

fn serve(listener: TcpListener, port: u16, slots: Arc<ConnectionSlots>) -> Result<(), String> {
    std::thread::Builder::new()
        .name("kai-music-relay".into())
        .spawn(move || {
            for stream in listener.incoming().flatten() {
                // Past the cap the connection is dropped (closed) unanswered.
                let Some(slot) = slots.try_acquire() else {
                    continue;
                };
                let _ = std::thread::Builder::new()
                    .name("kai-music-relay-conn".into())
                    .spawn(move || {
                        let _slot = slot;
                        handle(stream, port);
                    });
            }
        })
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// The response for a raw HTTP request (the request line and headers).
pub fn respond(request: &str, port: u16) -> Vec<u8> {
    let mut lines = request.split("\r\n");
    let first = lines.next().unwrap_or("");
    let mut parts = first.split(' ');
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");
    let path = target.split('?').next().unwrap_or("");
    let expected_host = format!("localhost:{port}");
    let host_ok = lines.any(|l| {
        l.split_once(':').is_some_and(|(k, v)| {
            k.trim().eq_ignore_ascii_case("host") && v.trim().eq_ignore_ascii_case(&expected_host)
        })
    });
    if method != "GET" || path != RELAY_PATH || !host_ok {
        return b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec();
    }
    let mut out = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\n\
Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n\
Referrer-Policy: strict-origin-when-cross-origin\r\nContent-Security-Policy: {}\r\n\
Connection: close\r\n\r\n",
        relay_html().len(),
        csp()
    )
    .into_bytes();
    out.extend_from_slice(relay_html().as_bytes());
    out
}

fn handle(mut stream: TcpStream, port: u16) {
    let deadline = Instant::now() + CONNECTION_TIME_LIMIT;
    let left = || {
        deadline
            .checked_duration_since(Instant::now())
            .filter(|d| !d.is_zero())
    };
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    // Read the request head only (it carries no body we need), bounded in size and time.
    while buf.len() < 16 * 1024 && !buf.windows(4).any(|w| w == b"\r\n\r\n") {
        let Some(time) = left() else { return };
        if stream.set_read_timeout(Some(time)).is_err() {
            return;
        }
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    }
    let Some(time) = left() else { return };
    let _ = stream.set_write_timeout(Some(time));
    let request = String::from_utf8_lossy(&buf);
    let _ = stream.write_all(&respond(&request, port));
    let _ = stream.flush();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn get(path: &str, host: &str) -> String {
        String::from_utf8(respond(
            &format!("GET {path} HTTP/1.1\r\nHost: {host}\r\n\r\n"),
            4321,
        ))
        .unwrap()
    }

    #[test]
    fn serves_only_the_relay_page_to_its_own_host() {
        let ok = get("/youtube-relay.html?src=x", "localhost:4321");
        assert!(ok.starts_with("HTTP/1.1 200 OK"));
        assert!(ok.contains("Content-Security-Policy: default-src 'none'"));
        assert!(ok.ends_with(relay_html()));
        assert!(get("/other", "localhost:4321").starts_with("HTTP/1.1 404"));
        // Only the name YouTube accepts.
        assert!(get("/youtube-relay.html", "127.0.0.1:4321").starts_with("HTTP/1.1 404"));
        // DNS rebinding: another host name pointing at the loopback address.
        assert!(get("/youtube-relay.html", "evil.example:4321").starts_with("HTTP/1.1 404"));
        let post = respond(
            "POST /youtube-relay.html HTTP/1.1\r\nHost: localhost:4321\r\n\r\n",
            4321,
        );
        assert!(String::from_utf8(post).unwrap().starts_with("HTTP/1.1 404"));
    }

    #[test]
    fn only_the_apps_own_pages_may_frame_the_relay() {
        let ok = get("/youtube-relay.html?src=x", "localhost:4321");
        let csp = ok
            .lines()
            .find_map(|l| l.strip_prefix("Content-Security-Policy: "))
            .unwrap();
        assert!(
            csp.ends_with(
                "; frame-ancestors tauri://localhost http://tauri.localhost https://tauri.localhost"
            ),
            "{csp}"
        );
        assert_eq!(csp.matches("frame-ancestors").count(), 1);
    }

    #[test]
    fn the_relay_talks_only_to_the_app_page_that_framed_it() {
        let html = relay_html();
        assert!(!html.contains("__KAI_PARENT_ORIGINS__"));
        assert!(html.contains(
            r#"var PARENTS = ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"];"#
        ));
        // Nothing is ever posted to whichever page happens to frame it.
        assert!(!html.contains(r#""*""#));
        let to_parent: Vec<_> = html
            .lines()
            .filter(|l| l.contains("window.parent.postMessage("))
            .collect();
        assert_eq!(to_parent.len(), 2, "ready line and the embed's reports");
        for line in to_parent {
            assert!(line.contains(", parentOrigin);"), "{line}");
        }
        // Commands are taken only from that page and its origin.
        assert!(html.contains("e.source === window.parent && e.origin === parentOrigin"));
    }

    #[test]
    fn connection_slots_are_capped_and_given_back() {
        let slots = ConnectionSlots::new(2);
        let a = slots.try_acquire().unwrap();
        let _b = slots.try_acquire().unwrap();
        assert!(slots.try_acquire().is_none());
        drop(a);
        assert!(slots.try_acquire().is_some());
    }

    #[test]
    fn a_busy_relay_closes_extra_connections_unanswered() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        serve(listener, port, ConnectionSlots::new(2)).unwrap();
        let request = || {
            let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
            s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
            let _ = write!(
                s,
                "GET {RELAY_PATH} HTTP/1.1\r\nHost: localhost:{port}\r\n\r\n"
            );
            let mut body = String::new();
            let _ = s.read_to_string(&mut body); // a reset counts as no answer
            body
        };
        // Two clients that connect and say nothing hold both slots ...
        let idle: Vec<_> = (0..2)
            .map(|_| TcpStream::connect(("127.0.0.1", port)).unwrap())
            .collect();
        // ... so a third gets no answer at all, and no thread.
        assert_eq!(request(), "");
        // Their slots come back once they go.
        drop(idle);
        let deadline = Instant::now() + Duration::from_secs(5);
        while !request().starts_with("HTTP/1.1 200 OK") {
            assert!(Instant::now() < deadline, "slots were not given back");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    #[test]
    fn the_real_server_answers_on_loopback() {
        let url = relay_url().unwrap();
        let port: u16 = url
            .trim_start_matches("http://localhost:")
            .split('/')
            .next()
            .unwrap()
            .parse()
            .unwrap();
        let fetch = |addr: &str| {
            let mut s = TcpStream::connect((addr, port)).unwrap();
            write!(
                s,
                "GET {RELAY_PATH} HTTP/1.1\r\nHost: localhost:{port}\r\n\r\n"
            )
            .unwrap();
            let mut body = String::new();
            s.read_to_string(&mut body).unwrap();
            body
        };
        let body = fetch("127.0.0.1");
        assert!(body.starts_with("HTTP/1.1 200 OK"));
        assert!(body.contains("youtube-nocookie"));
        // IPv6 loopback too, where the system has it.
        if TcpStream::connect(("::1", port)).is_ok() {
            assert!(fetch("::1").starts_with("HTTP/1.1 200 OK"));
        }
        // Same server on a second call.
        assert_eq!(relay_url().unwrap(), url);
    }
}
