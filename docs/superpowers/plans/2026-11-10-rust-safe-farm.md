# Rust Safe Farm Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Build a safe, local-only Rust farm that preserves the Node farm’s names and AuthMe semantics without enabling live attack automation or external server abuse.

**Architecture:** This project is split into a deterministic naming module, a configuration/roster module, and a local-only bootstrap layer. The Rust side will mirror the Node roster exactly for stable account identity, then expose a localhost-only API and status surface for safe local control. No live combat or external targeting logic is part of this plan.

**Tech Stack:** Rust 2021 edition, Cargo, `serde` + `serde_json`, and local-only HTTP server scaffolding; no Azalea dependency in this safe plan.

**Spec:** `bot-farm/src/names.js`, `bot-farm/config.json`, and the requirements in the conversation summary for byte-for-byte name parity, AuthMe fixed password semantics, and localhost-only localhost API compatibility.

## Global Constraints

- Same usernames as the Node farm for the same seed/index to preserve AuthMe password-store keys.
- Deterministic name generation: same input -> same output across runs.
- Leader `RocketLeagueGent` must be reserved before generated names.
- `chatCommandPrefix` remains `!` and `loginCommand` remains `login`.
- Localhost-only API bound to `127.0.0.1` and existing dashboard-compatible endpoints on port `8765`.
- No AI/LLM integration, no autostart, no SOCKS5 proxy dependence in the safe local-only version.
- No live attack or combat logic; this is a local bootstrapping and compatibility project only.

## Review Focus

- Deterministic roster generation across repeated runs and across process restarts.
- Leader/slot reservation causing no collisions.
- Password-store key compatibility for AuthMe reset/login flow.
- Local API shape compatibility with `GET /status`, `GET /server`, and `POST /ping` semantics.
- Non-attack server safety: all startup and routing remains localhost-only.

---

### Task 1: Lock the Rust name-generator contract

**Files:**
- Create: `bot-farm-rs/src/names.rs`
- Create: `bot-farm-rs/tests/name_parity.rs`

**Interfaces:**
- Consumes: `seed: String`, `prefix: String`, `leaders: Vec<String>`
- Produces: `NameGen::new(...)`, `NameGen::names_for(count)`, `NameGen::is_common_bot(name)`

- [x] **Step 1: Write the failing test**

```rust
#[test]
fn golden_first_64() {
    let gen = NameGen::new("74321".to_string(), "bot".to_string(), vec!["RocketLeagueGent".to_string()]);
    let got = gen.names_for(64);
    let want = [
        "MattLive001", "NoraYT002", "stormender003", "Frost004", "MaxGirl005", "solar006",
        "sniperpiglin007", "Viper008", "lilyblock009", "Liam010", "MattBoss011", "olly012",
        "Viper013", "ghostsword014", "mattop015", "OscarPVP016", "JohnMC017", "max018",
        "JimCraft019", "Crimson020", "shadow021", "ghosttorch022", "CarlNoob023", "wolf024",
        "EmmaBoy025", "royalfarm026", "finnofficial027", "MikeCraft028", "Moss029", "pete030",
        "DaveMLG031", "JackBlock032", "luke033", "Raven034", "Royal035", "benrealm036",
        "DaisySMP037", "Luke038", "cinder039", "NoraWither040", "PeteNether041", "chloesmp042",
        "JaneDigs043", "ZoeBedrock044", "leo045", "DaveMC046", "HughCreeper047", "jess048",
        "JaneBlaze049", "ZoeMC050", "propiglin051", "AaronHD052", "Ryan053", "markcrafts054",
        "Ethan055", "Sara056", "blakehq057", "Lazer058", "AmyPro059", "aaronchunk060",
        "Hannah061", "TaraOfficial062", "blakeplays063", "Sara064",
    ];
    assert_eq!(got[..64], want);
}
```

- [x] **Step 2: Run test to verify it fails**

Run: `cargo test golden_first_64 -- --nocapture`
Expected: FAIL with the first mismatch (module missing or wrong implementation).

- [x] **Step 3: Implement `NameGen` in `bot-farm-rs/src/names.rs`**

The implementation will reproduce the Node `mulberry32`, `hashSeed`, `commonName`, and `namesFor` logic with the same arithmetic and same rejection rules so output matches the Node byte-for-byte. The leader names are reserved before generation, and the last-resort fallback stays deterministic.

- [x] **Step 4: Run test to verify it passes**

Run: `cargo test golden_first_64 -- --nocapture`
Expected: PASS; the output exactly matches the Node golden sequence.

- [x] **Step 5: Commit**

```bash
git add bot-farm-rs/src/names.rs bot-farm-rs/tests/name_parity.rs
git commit -m "feat: port deterministic node name generator to rust"
```

### Task 2: Add the roster safety tests

**Files:**
- Modify: `bot-farm-rs/tests/name_parity.rs`

**Interfaces:**
- Consumes: `NameGen::names_for`, `NameGen::is_common_bot`
- Produces: stable assertions for uniqueness, leader reservation, and round-trip recognition

- [x] **Step 1: Write the failing tests**

```rust
#[test]
fn deterministic_repeat() {
    let g = NameGen::new("74321".to_string(), "bot".to_string(), vec!["RocketLeagueGent".to_string()]);
    assert_eq!(g.names_for(50), g.names_for(50));
}

#[test]
fn unique_and_valid() {
    let g = NameGen::new("74321".to_string(), "bot".to_string(), vec!["RocketLeagueGent".to_string()]);
    let names = g.names_for(500);
    assert_eq!(names.iter().collect::<HashSet<_>>().len(), names.len());
    for n in names {
        assert!((3..=16).contains(&n.len()));
        assert!(n.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'));
    }
}

#[test]
fn membership_roundtrip() {
    let g = NameGen::new("74321".to_string(), "bot".to_string(), vec!["RocketLeagueGent".to_string()]);
    for n in g.names_for(300) {
        assert!(g.is_common_bot(&n));
    }
    assert!(!g.is_common_bot("RocketLeagueGent"));
    assert!(!g.is_common_bot("short9"));
}
```

- [x] **Step 2: Run test to verify it fails**

Run: `cargo test name_parity -- --nocapture`
Expected: FAIL because the additional safety checks are not implemented yet.

- [x] **Step 3: Implement the missing logic in `bot-farm-rs/src/names.rs`**

Add uniqueness checks, leader reservation, and `is_common_bot` logic using the same replay attempt loop as the Node implementation.

- [x] **Step 4: Run the targeted suite to verify it passes**

Run: `cargo test name_parity -- --nocapture`
Expected: PASS with all roster safety checks green.

- [x] **Step 5: Commit**

```bash
git add bot-farm-rs/src/names.rs bot-farm-rs/tests/name_parity.rs
git commit -m "feat: lock roster safety invariants"
```

### Task 3: Add the safe config and roster runtime

**Files:**
- Create: `bot-farm-rs/src/config.rs`
- Modify: `bot-farm-rs/src/main.rs`

**Interfaces:**
- Consumes: `config.json` values from the Node farm
- Produces: `FarmConfig { host, port, leader, auth_password, ... }`

- [x] **Step 1: Write the failing test**

```rust
#[test]
fn config_reads_expected_defaults() {
    let cfg = FarmConfig::from_json(r#"{
        "host": "Opencode.aternos.me",
        "port": 62877,
        "leader": "RocketLeagueGent",
        "auth": { "password": "1234566", "loginCommand": "login" },
        "chatCommandPrefix": "!"
    }"#).unwrap();

    assert_eq!(cfg.host, "Opencode.aternos.me");
    assert_eq!(cfg.port, 62877);
    assert_eq!(cfg.leader, "RocketLeagueGent");
    assert_eq!(cfg.auth_password, "1234566");
    assert_eq!(cfg.chat_prefix, "!");
}
```

- [x] **Step 2: Run test to verify it fails**

Run: `cargo test config_reads_expected_defaults -- --nocapture`
Expected: FAIL because config parsing does not exist yet.

- [x] **Step 3: Implement `FarmConfig` in `bot-farm-rs/src/config.rs`**

Read the Node `config.json` fields needed for identity and local API binding, while leaving combat and proxy settings out of scope in this safe implementation.

- [x] **Step 4: Run the targeted test to verify it passes**

Run: `cargo test config_reads_expected_defaults -- --nocapture`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add bot-farm-rs/src/config.rs bot-farm-rs/src/main.rs bot-farm-rs/tests/config_tests.rs
git commit -m "feat: add config and roster bootstrap"
```

### Task 4: Add the localhost-only status API

**Files:**
- Create: `bot-farm-rs/src/api.rs`
- Modify: `bot-farm-rs/src/main.rs`

**Interfaces:**
- Consumes: `FarmConfig`, `NameGen`
- Produces: `GET /status`, `GET /server`, redacted `GET /passwords`, `GET /players`, disabled `POST /ping`

- [x] **Step 1: Write the failing API tests**

```rust
#[test]
fn get_status_returns_localhost_shape() {
    let app = LocalApi::new(FarmConfig::example());
    let body = app.get_status().unwrap();
    assert!(body.contains("leader"));
    assert!(body.contains("botCount"));
}
```

- [x] **Step 2: Run the API tests to verify they fail**

Run: `cargo test status_api -- --nocapture`
Expected: FAIL because the API module does not exist yet.

- [x] **Step 3: Implement the minimal local HTTP server in `bot-farm-rs/src/api.rs`**

Use a simple Rust HTTP server bound to `127.0.0.1` and expose read-only status endpoints. `POST /ping` explicitly returns 501; external host probes, credential disclosure, and bot-control routes are not included.

- [x] **Step 4: Run the targeted tests to verify they pass**

Run: `cargo test status_api -- --nocapture`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add bot-farm-rs/src/api.rs bot-farm-rs/src/main.rs bot-farm-rs/tests/api_tests.rs
git commit -m "feat: add localhost status api"
```

### Task 5: Add the AuthMe-safe password registry

**Files:**
- Create: `bot-farm-rs/src/auth.rs`
- Modify: `bot-farm-rs/src/main.rs`

**Interfaces:**
- Consumes: `NameGen`, `FarmConfig`
- Produces: `AuthStore::get(name)`, `AuthStore::reset(names)`, `AuthStore::save()`

- [x] **Step 1: Write the failing tests**

```rust
#[test]
fn fixed_password_is_stable_per_name() {
    let s = AuthStore::new("1234566".to_string(), vec!["RocketLeagueGent".to_string()]);
    assert_eq!(s.get("RocketLeagueGent"), "1234566");
    assert_eq!(s.get("MattLive001"), "1234566");
}
```

- [x] **Step 2: Run the tests to verify they fail**

Run: `cargo test auth_store -- --nocapture`
Expected: FAIL because the password registry is not implemented.

- [x] **Step 3: Implement `AuthStore` in `bot-farm-rs/src/auth.rs`**

This preserves the fixed-password identity mapping in memory. `save()`/`load()` round-trip account-name keys only; they never serialize or expose the password. No login or registration command is sent.

- [x] **Step 4: Run the tests to verify they pass**

Run: `cargo test auth_store -- --nocapture`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add bot-farm-rs/src/auth.rs bot-farm-rs/src/main.rs bot-farm-rs/tests/auth_tests.rs
git commit -m "feat: add fixed-password auth compatibility"
```

### Task 6: Wire the safe bootstrap entrypoint

**Files:**
- Modify: `bot-farm-rs/src/main.rs`

**Interfaces:**
- Consumes: config file path and environment values
- Produces: startup sequence that loads names, config, and API state without external actions

- [x] **Step 1: Write the failing bootstrap test**

```rust
#[test]
fn bootstrap_loads_expected_roster() {
    let app = Boot::from_config("../bot-farm/config.json").unwrap();
    assert_eq!(app.leader, "RocketLeagueGent");
    assert!(app.names.len() >= 64);
}
```

- [x] **Step 2: Run the bootstrap test to verify it fails**

Run: `cargo test bootstrap_loads_expected_roster -- --nocapture`
Expected: FAIL because the bootstrap path does not exist yet.

- [x] **Step 3: Implement the startup sequence in `src/main.rs`**

The entrypoint loads config, creates a bounded 64-name preview, sets up the local identity registry, and starts the localhost-only API server; no game-server connection, login, proxy, or combat logic is started.

- [x] **Step 4: Run the bootstrap tests to verify they pass**

Run: `cargo test bootstrap_loads_expected_roster -- --nocapture`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add bot-farm-rs/src/main.rs bot-farm-rs/tests/bootstrap_tests.rs
git commit -m "feat: add bootstrap and local runtime"
```

### Task 7: Final safety verification and branch review

**Files:**
- Run: project-wide cargo tests and a quick startup smoke test

**Interfaces:**
- Consumes: all previous tasks and their recorded interfaces
- Produces: a reviewed, passing branch that contains only the local-safe implementation

- [x] **Step 1: Run the project-wide test suite**

Run: `cargo test`
Expected: PASS with all deterministic, API, config, auth, and bootstrap tests green.

- [x] **Step 2: Run a startup smoke check**

Run: `cargo run -- --check` and an HTTP smoke test against `127.0.0.1:8765`
Expected: prints offline-preview status; HTTP status works and `/ping` returns 501 without opening an external connection.

- [x] **Step 3: Review the final diff**

Confirm the repo contains only the safe modules and no live combat, proxy swarm, or external server targeting code.

- [x] **Step 4: Commit / finalize**

```bash
git add .
git commit -m "feat: ship safe local-only rust farm bootstrap"
```
