use crate::api::{LocalApi, ROSTER_PREVIEW_COUNT};
use crate::auth::AuthStore;
use crate::config::FarmConfig;
use crate::names::NameGen;
use serde_json::{json, Value};
use std::io;
use std::path::Path;

pub struct Boot {
    pub config: FarmConfig,
    pub names: Vec<String>,
    pub auth: AuthStore,
}

impl Boot {
    pub fn from_config(path: impl AsRef<Path>) -> Result<Self, String> {
        let config = FarmConfig::load(path)?;
        let names = NameGen::new(
            config.name_seed.clone(),
            config.name_prefix.clone(),
            vec![config.leader.clone()],
        )
        .names_for(ROSTER_PREVIEW_COUNT);
        let auth = AuthStore::new(config.auth_password.clone(), names.clone());
        Ok(Self {
            config,
            names,
            auth,
        })
    }

    pub fn online_count(&self) -> usize {
        0
    }

    pub fn summary(&self) -> Value {
        json!({
            "mode": "offline-preview",
            "connected": false,
            "leader": self.config.leader,
            "requestedBotCount": self.config.requested_bot_count,
            "rosterPreviewCount": self.names.len(),
            "online": 0,
            "api": format!("http://{}/", self.config.api_addr()),
        })
    }

    pub fn serve(self) -> io::Result<()> {
        LocalApi::with_roster(self.config, self.names).serve()
    }
}

#[cfg(test)]
mod tests {
    use super::Boot;

    #[test]
    fn bootstrap_loads_expected_roster_without_connecting() {
        let boot = Boot::from_config("../bot-farm/config.json").unwrap();
        assert_eq!(boot.config.leader, "RocketLeagueGent");
        assert_eq!(boot.names.len(), 64);
        assert_eq!(boot.names[0], "MattLive001");
        assert_eq!(boot.auth.account_names().count(), 64);
        assert_eq!(boot.online_count(), 0);
    }
}
