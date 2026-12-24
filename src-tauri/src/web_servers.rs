//! The development servers running on this machine right now, for the browser widget's "local servers" bar: listening
//! ports that really answer HTTP, with the title of their page.

use crate::pack_ops::{listening_ports, PortInfo};
use serde::Serialize;
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::time::Duration;

#[derive(Serialize, Clone, Debug)]
pub struct WebServer {
    pub port: u16,
    /// Program that listens, e.g. node.exe
    pub name: String,
    pub pid: u32,
    /// Text of the page's <title>, when it has one
    pub title: String,
    pub status: u16,
    /// Value of the Server header, when there is one
    pub server: String,
}

/// Ports where a development server usually lives: worth asking even when the program is one we do not know.
fn dev_port(p: u16) -> bool {
    matches!(p, 1420..=1430 | 3000..=3999 | 4000..=4999 | 5000..=5999 | 6006 | 8000..=8999 | 9000..=9099)
}

/// Programs that serve pages (or run the tools that do).
fn web_program(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    let base = n.strip_suffix(".exe").unwrap_or(&n);
    ["node", "bun", "deno", "python", "pythonw", "php", "ruby", "java", "dotnet", "go", "cargo", "nginx", "caddy", "httpd", "apache", "uvicorn", "gunicorn", "hugo", "jekyll"].contains(&base)
}

/// Programs that listen on local ports for their own sake: never asked, never offered as a page to open.
pub(crate) fn never_a_page(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    [
        "system", "svchost", "lsass", "services", "wininit", "spoolsv", "vmms", "msedge", "chrome", "firefox", "steam", "anydesk", "nordvpn", "warp", "mdnsresponder", "asussoftware", "applemobile", "maquina", "opencode",
        "claude", "codex", "ollama", "agy", "antigravity", "language_server", "gemini",
    ]
    .iter()
    .any(|k| n.contains(k))
}

/// Text between the first <title> and </title> (ASCII lowercasing keeps the byte offsets of the original).
fn html_title(body: &str) -> String {
    let lower = body.to_ascii_lowercase();
    let Some(open) = lower.find("<title") else { return String::new() };
    let Some(gt) = lower[open..].find('>') else { return String::new() };
    let start = open + gt + 1;
    let Some(len) = lower[start..].find("</title") else { return String::new() };
    let raw = body[start..start + len].split_whitespace().collect::<Vec<_>>().join(" ");
    let text = raw.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&#39;", "'");
    text.chars().take(80).collect()
}

/// Asks one local port for its home page. `None` when it does not answer like a web server.
pub(crate) fn probe_http(port: u16, address: &str) -> Option<(u16, String, String)> {
    let v4 = IpAddr::V4(Ipv4Addr::LOCALHOST);
    let v6 = IpAddr::V6(Ipv6Addr::LOCALHOST);
    // a server bound to everything answers on both loops; one bound to ::1 or 127.0.0.1 only on its own
    let ips: Vec<IpAddr> = match address {
        "::1" => vec![v6],
        "127.0.0.1" => vec![v4],
        _ => vec![v4, v6],
    };
    for ip in ips {
        let Ok(mut sock) = TcpStream::connect_timeout(&SocketAddr::new(ip, port), Duration::from_millis(300)) else { continue };
        let _ = sock.set_read_timeout(Some(Duration::from_millis(700)));
        let _ = sock.set_write_timeout(Some(Duration::from_millis(300)));
        let request = "GET / HTTP/1.1\r\nHost: localhost\r\nAccept: text/html\r\nUser-Agent: Maquina\r\nConnection: close\r\n\r\n";
        if sock.write_all(request.as_bytes()).is_err() {
            continue;
        }
        let mut raw = Vec::new();
        let mut buf = [0u8; 4096];
        while raw.len() < 16 * 1024 {
            match sock.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => raw.extend_from_slice(&buf[..n]),
            }
            // the title lives near the top: no need to wait for the whole page
            if String::from_utf8_lossy(&raw).to_ascii_lowercase().contains("</title") {
                break;
            }
        }
        let text = String::from_utf8_lossy(&raw).to_string();
        let Some(status_line) = text.lines().next().filter(|l| l.starts_with("HTTP/")) else { continue };
        let Some(status) = status_line.split_whitespace().nth(1).and_then(|c| c.parse::<u16>().ok()) else { continue };
        let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
        // an HTTPS-only server refusing a plain request (Go's wording) is not a page we can open over http://
        if status == 400 && body.to_ascii_lowercase().contains("http request to an https server") {
            return None;
        }
        let server = head
            .lines()
            .find(|l| l.to_ascii_lowercase().starts_with("server:"))
            .map(|l| l[7..].trim().to_string())
            .unwrap_or_default();
        return Some((status, html_title(body), server));
    }
    None
}

/// The development servers running on this machine: listening ports that answer HTTP. Only ports and programs that look
/// like a dev server are asked (never databases, remote desktop tools, VPNs…).
#[tauri::command]
pub async fn web_servers() -> Result<Vec<WebServer>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let own = std::process::id();
        let candidates: Vec<PortInfo> = listening_ports()?
            .into_iter()
            .filter(|p| p.port >= 1024 && p.pid != own && !never_a_page(&p.name) && (dev_port(p.port) || web_program(&p.name)))
            .collect();
        let mut found: Vec<WebServer> = std::thread::scope(|scope| {
            let handles: Vec<_> = candidates
                .iter()
                .map(|p| scope.spawn(move || probe_http(p.port, &p.address).map(|(status, title, server)| WebServer { port: p.port, name: p.name.clone(), pid: p.pid, title, status, server })))
                .collect();
            handles.into_iter().filter_map(|h| h.join().ok().flatten()).collect()
        });
        found.sort_by_key(|w| w.port);
        found.dedup_by_key(|w| w.port);
        Ok(found)
    })
    .await
    .map_err(|e| format!("Error interno: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn titles_are_read_from_pages() {
        assert_eq!(html_title("<html><head><TITLE data-x>\n  Mi   app &amp; más \n</TITLE></head>"), "Mi app & más");
        assert_eq!(html_title("<html>sin título</html>"), "");
        assert_eq!(html_title("<title>sin cierre"), "");
    }

    #[test]
    fn only_dev_looking_things_are_candidates() {
        assert!(dev_port(5173) && dev_port(3000) && dev_port(8080) && dev_port(1420));
        assert!(!dev_port(7070) && !dev_port(27036) && !dev_port(9222));
        assert!(web_program("node.exe") && web_program("python.exe") && web_program("Bun.exe"));
        assert!(!web_program("steam.exe") && !web_program("nodemon-helper.exe"));
        assert!(never_a_page("AnyDesk.exe") && never_a_page("msedgewebview2.exe") && never_a_page("System"));
    }

    #[test]
    fn a_real_web_server_is_found_with_its_title_and_a_non_http_one_is_not() {
        let web = TcpListener::bind("127.0.0.1:0").unwrap();
        let web_port = web.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut s, _)) = web.accept() {
                let mut b = [0u8; 1024];
                let _ = s.read(&mut b);
                let body = "<!doctype html><title>Control de gastos</title><h1>hola</h1>";
                let _ = s.write_all(format!("HTTP/1.1 200 OK\r\nServer: vite\r\ncontent-length: {}\r\n\r\n{body}", body.len()).as_bytes());
            }
        });
        let other = TcpListener::bind("127.0.0.1:0").unwrap();
        let other_port = other.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut s, _)) = other.accept() {
                let mut b = [0u8; 1024];
                let _ = s.read(&mut b);
                let _ = s.write_all(b"-ERR unknown command\r\n");
            }
        });
        let found = probe_http(web_port, "127.0.0.1").expect("answers HTTP");
        assert_eq!(found.0, 200);
        assert_eq!(found.1, "Control de gastos");
        assert_eq!(found.2, "vite");
        assert!(probe_http(other_port, "127.0.0.1").is_none());
    }

    #[test]
    fn a_server_bound_to_ipv6_only_is_found_too() {
        let Ok(web) = TcpListener::bind("[::1]:0") else { return };
        let port = web.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut s, _)) = web.accept() {
                let mut b = [0u8; 1024];
                let _ = s.read(&mut b);
                let _ = s.write_all(b"HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n");
            }
        });
        // "0.0.0.0" says nothing about where it listens, so both loops are tried
        assert_eq!(probe_http(port, "0.0.0.0").map(|r| r.0), Some(404));
    }
}
