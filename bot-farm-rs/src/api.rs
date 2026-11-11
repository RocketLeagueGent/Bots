use crate::config::FarmConfig;
use crate::names::NameGen;
use serde_json::{json, Value};
use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::Duration;

const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_BODY_BYTES: usize = 64 * 1024;
pub const ROSTER_PREVIEW_COUNT: usize = 64;

#[derive(Debug)]
pub struct ApiResponse {
    pub status: u16,
    pub content_type: &'static str,
    pub body: Vec<u8>,
}

impl ApiResponse {
    fn json(status: u16, body: Value) -> Self {
        Self {
            status,
            content_type: "application/json; charset=utf-8",
            body: serde_json::to_vec(&body).expect("JSON values always serialize"),
        }
    }

    fn text(status: u16, content_type: &'static str, body: impl Into<Vec<u8>>) -> Self {
        Self {
            status,
            content_type,
            body: body.into(),
        }
    }
}

pub struct LocalApi {
    config: FarmConfig,
    roster: Vec<String>,
}

impl LocalApi {
    pub fn new(config: FarmConfig) -> Self {
        let names = NameGen::new(
            config.name_seed.clone(),
            config.name_prefix.clone(),
            vec![config.leader.clone()],
        )
        .names_for(ROSTER_PREVIEW_COUNT);
        Self::with_roster(config, names)
    }

    pub fn with_roster(config: FarmConfig, roster: Vec<String>) -> Self {
        Self { config, roster }
    }

    pub fn handle(&self, method: &str, path: &str, _body: &[u8]) -> ApiResponse {
        let path = path.split('?').next().unwrap_or(path);
        if method == "OPTIONS" {
            return ApiResponse::text(204, "text/plain; charset=utf-8", Vec::new());
        }

        match (method, path) {
            ("GET", "/") => ApiResponse::text(
                200,
                "text/html; charset=utf-8",
                "<!doctype html><meta charset=utf-8><title>Local bot roster</title><h1>Offline roster preview</h1><pre id=status>Loading…</pre><script>fetch('/status').then(r=>r.json()).then(x=>status.textContent=JSON.stringify(x,null,2))</script>",
            ),
            ("GET", "/status") => ApiResponse::json(
                200,
                json!({
                    "server": format!("{}:{}", self.config.host, self.config.port),
                    "wanted": self.config.requested_bot_count,
                    "online": 0,
                    "botCount": 0,
                    "rosterCount": self.roster.len(),
                    "leader": self.config.leader,
                    "mode": "offline-preview",
                    "connected": false,
                    "bots": [],
                    "players": [],
                    "apiHost": "127.0.0.1",
                    "apiPort": self.config.api_port,
                    "chatCommandPrefix": self.config.chat_prefix,
                    "loginCommand": self.config.login_command,
                }),
            ),
            ("GET", "/server") => ApiResponse::json(
                200,
                json!({
                    "host": self.config.host,
                    "port": self.config.port,
                    "version": self.config.version,
                    "shards": 0,
                    "connected": false,
                }),
            ),
            ("GET", "/players") => ApiResponse::json(
                200,
                json!({"players": [], "total": 0, "bots": 0, "rosterCount": self.roster.len()}),
            ),
            ("GET", "/passwords") => {
                let redacted: serde_json::Map<String, Value> = self
                    .roster
                    .iter()
                    .map(|name| (name.clone(), Value::String("[redacted]".to_owned())))
                    .collect();
                ApiResponse::json(200, Value::Object(redacted))
            }
            ("POST", "/ping") => ApiResponse::json(
                501,
                json!({"ok": false, "error": "network ping is disabled in this local-only build"}),
            ),
            ("GET", _) => ApiResponse::json(404, json!({"error": "not found"})),
            (_, _) => ApiResponse::json(404, json!({"error": "not found"})),
        }
    }

    pub fn serve(self) -> io::Result<()> {
        let listener = TcpListener::bind(self.config.api_addr())?;
        for incoming in listener.incoming() {
            match incoming {
                Ok(mut stream) => {
                    if let Err(error) = self.serve_connection(&mut stream) {
                        if error.kind() != io::ErrorKind::WouldBlock
                            && error.kind() != io::ErrorKind::TimedOut
                        {
                            eprintln!("local API request failed: {error}");
                        }
                    }
                }
                Err(error) => eprintln!("local API accept failed: {error}"),
            }
        }
        Ok(())
    }

    fn serve_connection(&self, stream: &mut TcpStream) -> io::Result<()> {
        stream.set_read_timeout(Some(Duration::from_secs(5)))?;
        let mut request = Vec::with_capacity(4096);
        let mut chunk = [0u8; 4096];
        let header_end = loop {
            if request.len() >= MAX_HEADER_BYTES {
                return write_response(
                    stream,
                    ApiResponse::json(431, json!({"error":"headers too large"})),
                );
            }
            let count = stream.read(&mut chunk)?;
            if count == 0 {
                return Ok(());
            }
            request.extend_from_slice(&chunk[..count]);
            if let Some(position) = find_bytes(&request, b"\r\n\r\n") {
                break position + 4;
            }
        };

        let headers = std::str::from_utf8(&request[..header_end])
            .map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidData, "request headers are not UTF-8")
            })?
            .to_owned();
        let mut lines = headers.split("\r\n");
        let mut request_line = lines.next().unwrap_or_default().split_ascii_whitespace();
        let method = request_line.next().unwrap_or_default().to_owned();
        let path = request_line.next().unwrap_or("/").to_owned();
        let mut content_length = 0usize;
        for line in lines {
            if let Some((name, value)) = line.split_once(':') {
                if name.eq_ignore_ascii_case("content-length") {
                    content_length = value.trim().parse().map_err(|_| {
                        io::Error::new(io::ErrorKind::InvalidData, "invalid content length")
                    })?;
                }
                if name.eq_ignore_ascii_case("transfer-encoding") {
                    return write_response(
                        stream,
                        ApiResponse::json(400, json!({"error":"transfer encoding unsupported"})),
                    );
                }
            }
        }
        if content_length > MAX_BODY_BYTES {
            return write_response(
                stream,
                ApiResponse::json(413, json!({"error":"body too large"})),
            );
        }

        let expected = header_end + content_length;
        while request.len() < expected {
            let count = stream.read(&mut chunk)?;
            if count == 0 {
                return write_response(
                    stream,
                    ApiResponse::json(400, json!({"error":"incomplete request body"})),
                );
            }
            request.extend_from_slice(&chunk[..count]);
        }

        let response = self.handle(&method, &path, &request[header_end..expected]);
        write_response(stream, response)
    }
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn write_response(stream: &mut TcpStream, response: ApiResponse) -> io::Result<()> {
    let reason = match response.status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        404 => "Not Found",
        413 => "Payload Too Large",
        431 => "Request Header Fields Too Large",
        501 => "Not Implemented",
        _ => "Error",
    };
    write!(
        stream,
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        response.status,
        reason,
        response.content_type,
        response.body.len()
    )?;
    stream.write_all(&response.body)
}

#[cfg(test)]
mod tests {
    use super::LocalApi;
    use crate::config::FarmConfig;

    #[test]
    fn status_api_returns_offline_local_shape() {
        let api = LocalApi::new(FarmConfig::example());
        let response = api.handle("GET", "/status", b"");
        assert_eq!(response.status, 200);
        let body: serde_json::Value = serde_json::from_slice(&response.body).unwrap();
        assert_eq!(body["leader"], "RocketLeagueGent");
        assert_eq!(body["botCount"], 0);
        assert_eq!(body["mode"], "offline-preview");
        assert_eq!(body["apiHost"], "127.0.0.1");
    }

    #[test]
    fn network_and_control_routes_are_not_available() {
        let api = LocalApi::new(FarmConfig::example());
        assert_eq!(api.handle("POST", "/ping", b"{}").status, 501);
        assert_eq!(api.handle("POST", "/attack", b"{}").status, 404);
    }

    #[test]
    fn server_and_player_routes_report_no_connections() {
        let api = LocalApi::new(FarmConfig::example());
        let server: serde_json::Value =
            serde_json::from_slice(&api.handle("GET", "/server", b"").body).unwrap();
        let players: serde_json::Value =
            serde_json::from_slice(&api.handle("GET", "/players", b"").body).unwrap();
        assert_eq!(server["connected"], false);
        assert_eq!(players["total"], 0);
        assert_eq!(players["players"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn password_compatibility_route_never_returns_credentials() {
        let api = LocalApi::new(FarmConfig::example());
        let response = api.handle("GET", "/passwords", b"");
        let body = String::from_utf8(response.body).unwrap();
        assert!(body.contains("MattLive001"));
        assert!(body.contains("[redacted]"));
        assert!(!body.contains("1234566"));
    }
}
