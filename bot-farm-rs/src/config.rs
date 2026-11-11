use serde::Deserialize;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::path::Path;

pub const FIXED_AUTH_PASSWORD: &str = "1234566";
const DEFAULT_LEADER: &str = "RocketLeagueGent";
const DEFAULT_API_PORT: u16 = 8765;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FarmConfig {
    pub host: String,
    pub port: u16,
    pub version: Option<String>,
    pub leader: String,
    pub requested_bot_count: u64,
    pub name_seed: String,
    pub name_prefix: String,
    pub api_port: u16,
    pub auth_password: String,
    pub register_command: String,
    pub login_command: String,
    pub chat_prefix: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawConfig {
    host: String,
    port: u64,
    #[serde(default)]
    version: Option<String>,
    #[serde(default = "default_leader")]
    leader: String,
    #[serde(default)]
    bot_count: u64,
    #[serde(default = "default_seed")]
    name_seed: serde_json::Value,
    #[serde(default = "default_prefix")]
    name_prefix: String,
    #[serde(default = "default_api_port")]
    api_port: u64,
    #[serde(default = "default_api_host")]
    api_host: String,
    #[serde(default)]
    auth: RawAuth,
    #[serde(default = "default_chat_prefix")]
    chat_command_prefix: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RawAuth {
    password: String,
    register_command: String,
    login_command: String,
}

impl Default for RawAuth {
    fn default() -> Self {
        Self {
            password: FIXED_AUTH_PASSWORD.to_owned(),
            register_command: "register".to_owned(),
            login_command: "login".to_owned(),
        }
    }
}

fn default_leader() -> String {
    DEFAULT_LEADER.to_owned()
}
fn default_seed() -> serde_json::Value {
    serde_json::Value::from(74321)
}
fn default_prefix() -> String {
    "bot".to_owned()
}
fn default_api_port() -> u64 {
    DEFAULT_API_PORT.into()
}
fn default_api_host() -> String {
    "127.0.0.1".to_owned()
}
fn default_chat_prefix() -> String {
    "!".to_owned()
}

impl FarmConfig {
    pub fn from_json(json: &str) -> Result<Self, String> {
        let raw: RawConfig =
            serde_json::from_str(json).map_err(|error| format!("invalid config JSON: {error}"))?;

        if raw.host.trim().is_empty() {
            return Err("host must not be empty".to_owned());
        }
        if !(1..=u16::MAX as u64).contains(&raw.port) {
            return Err("port must be between 1 and 65535".to_owned());
        }
        if !(1..=u16::MAX as u64).contains(&raw.api_port) {
            return Err("apiPort must be between 1 and 65535".to_owned());
        }
        if raw.api_host != "127.0.0.1" {
            return Err("apiHost must be 127.0.0.1; the control API is local-only".to_owned());
        }
        if raw.leader.trim().is_empty() {
            return Err("leader must not be empty".to_owned());
        }
        if raw.auth.password != FIXED_AUTH_PASSWORD {
            return Err("auth.password must match the configured fixed password".to_owned());
        }

        let name_seed = match raw.name_seed {
            serde_json::Value::String(value) => value,
            serde_json::Value::Number(value) => value.to_string(),
            _ => return Err("nameSeed must be a string or number".to_owned()),
        };

        Ok(Self {
            host: raw.host.trim().to_owned(),
            port: raw.port as u16,
            version: raw.version,
            leader: raw.leader,
            requested_bot_count: raw.bot_count,
            name_seed,
            name_prefix: raw.name_prefix,
            api_port: raw.api_port as u16,
            auth_password: raw.auth.password,
            register_command: raw.auth.register_command,
            login_command: raw.auth.login_command,
            chat_prefix: raw.chat_command_prefix,
        })
    }

    pub fn load(path: impl AsRef<Path>) -> Result<Self, String> {
        let json = std::fs::read_to_string(path.as_ref()).map_err(|error| {
            format!("could not read config {}: {error}", path.as_ref().display())
        })?;
        Self::from_json(&json)
    }

    pub fn api_addr(&self) -> SocketAddrV4 {
        SocketAddrV4::new(Ipv4Addr::LOCALHOST, self.api_port)
    }

    #[cfg(test)]
    pub(crate) fn example() -> Self {
        Self::from_json(
            r#"{"host":"localhost","port":25565,"leader":"RocketLeagueGent","botCount":64}"#,
        )
        .unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::{FarmConfig, FIXED_AUTH_PASSWORD};

    #[test]
    fn config_reads_expected_defaults() {
        let cfg = FarmConfig::from_json(
            r#"{
                "host": "Opencode.aternos.me",
                "port": 62877,
                "leader": "RocketLeagueGent",
                "auth": { "password": "1234566", "loginCommand": "login" },
                "chatCommandPrefix": "!"
            }"#,
        )
        .unwrap();

        assert_eq!(cfg.host, "Opencode.aternos.me");
        assert_eq!(cfg.port, 62877);
        assert_eq!(cfg.leader, "RocketLeagueGent");
        assert_eq!(cfg.auth_password, FIXED_AUTH_PASSWORD);
        assert_eq!(cfg.login_command, "login");
        assert_eq!(cfg.chat_prefix, "!");
        assert_eq!(cfg.api_addr().ip().to_string(), "127.0.0.1");
    }

    #[test]
    fn rejects_non_loopback_api_binding() {
        let result =
            FarmConfig::from_json(r#"{"host":"localhost","port":25565,"apiHost":"0.0.0.0"}"#);
        assert!(result.unwrap_err().contains("local-only"));
    }

    #[test]
    fn rejects_invalid_ports_and_passwords() {
        assert!(FarmConfig::from_json(r#"{"host":"x","port":0}"#).is_err());
        assert!(
            FarmConfig::from_json(r#"{"host":"x","port":25565,"auth":{"password":"other"}}"#)
                .is_err()
        );
    }
}
