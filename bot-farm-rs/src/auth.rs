use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

#[derive(Deserialize, Serialize)]
struct SavedRegistry {
    accounts: Vec<String>,
    #[serde(default)]
    credentials: String,
}

/// Local identity-key registry. The fixed password remains in memory only;
/// serialization persists account names, never credential values.
pub struct AuthStore {
    fixed_password: String,
    accounts: BTreeSet<String>,
}

impl AuthStore {
    pub fn new(fixed_password: String, names: Vec<String>) -> Self {
        Self {
            fixed_password,
            accounts: names.into_iter().filter(|name| valid_name(name)).collect(),
        }
    }

    /// Record a known account key and return the configured fixed password.
    /// This does not send or persist the password.
    pub fn get(&mut self, name: &str) -> Option<&str> {
        if !valid_name(name) {
            return None;
        }
        self.accounts.insert(name.to_owned());
        Some(&self.fixed_password)
    }

    /// Replace the key set with the supplied roster, dropping stale keys.
    pub fn reset<I>(&mut self, names: I) -> usize
    where
        I: IntoIterator<Item = String>,
    {
        self.accounts = names.into_iter().filter(|name| valid_name(name)).collect();
        self.accounts.len()
    }

    /// Restore account keys using the configured in-memory password. Any
    /// credential fields in the saved document are ignored.
    pub fn load(fixed_password: String, saved: &str) -> Result<Self, String> {
        let registry: SavedRegistry = serde_json::from_str(saved)
            .map_err(|error| format!("invalid auth registry: {error}"))?;
        Ok(Self::new(fixed_password, registry.accounts))
    }

    /// Serialize only account keys; secret values are deliberately omitted.
    pub fn save(&self) -> Result<String, serde_json::Error> {
        serde_json::to_string_pretty(&SavedRegistry {
            accounts: self.accounts.iter().cloned().collect(),
            credentials: "not persisted".to_owned(),
        })
    }

    pub fn account_names(&self) -> impl Iterator<Item = &str> {
        self.accounts.iter().map(String::as_str)
    }
}

fn valid_name(name: &str) -> bool {
    (3..=16).contains(&name.len())
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

#[cfg(test)]
mod tests {
    use super::AuthStore;

    #[test]
    fn auth_store_fixed_password_is_stable_per_name_and_save_redacts_it() {
        let mut store = AuthStore::new("1234566".to_owned(), vec!["RocketLeagueGent".to_owned()]);
        assert_eq!(store.get("RocketLeagueGent"), Some("1234566"));
        assert_eq!(store.get("MattLive001"), Some("1234566"));

        let saved = store.save().unwrap();
        assert!(saved.contains("RocketLeagueGent"));
        assert!(saved.contains("MattLive001"));
        assert!(!saved.contains("1234566"));
    }

    #[test]
    fn auth_store_reset_replaces_account_keys_and_rejects_empty_names() {
        let mut store = AuthStore::new("1234566".to_owned(), vec!["old".to_owned()]);
        assert_eq!(store.reset(["new".to_owned(), String::new()]), 1);
        assert!(!store.account_names().any(|name| name == "old"));
        assert_eq!(store.get("new"), Some("1234566"));
    }

    #[test]
    fn auth_store_roundtrips_account_keys_without_persisting_passwords() {
        let store = AuthStore::new(
            "1234566".to_owned(),
            vec!["RocketLeagueGent".to_owned(), "MattLive001".to_owned()],
        );
        let saved = store.save().unwrap();
        let restored = AuthStore::load("1234566".to_owned(), &saved).unwrap();
        assert_eq!(
            restored.account_names().collect::<Vec<_>>(),
            vec!["MattLive001", "RocketLeagueGent"]
        );
        assert!(!saved.contains("1234566"));
    }
}
