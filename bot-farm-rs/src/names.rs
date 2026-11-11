// names.rs — exact Rust port of bot-farm/src/names.js ("common" style).
//
// The name IS the key into passwords.json: if the Rust farm generates even one
// different name from the Node farm, that bot looks brand-new to AuthMe and
// must /register again. So every arithmetic detail of the JS is reproduced
// bit-for-bit:
//
//   * mulberry32 runs entirely in 32-bit integer space; JS does the same via
//     Math.imul / |0 / >>>0, whose bit patterns are exactly wrapping u32 ops.
//   * rnd() returns (t >>> 0) / 2^32 — an exact f64; we do the same division.
//   * hashSeed folds (seed, index, attempt) into one u32, same FNV-ish mix.
//   * commonName draws one shape + words from the stream IN ORDER, strips
//     digits from the base, appends the zero-padded ordinal, and lowercases
//     every third name (i % 3 == 2) — all as in JS.
//
// Verified against the Node implementation by golden tests (cargo test).

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

const FIRST: &[&str] = &[
    "aaron", "alex", "amy", "andy", "ben", "beth", "blake", "brian", "carl", "cass", "chloe",
    "chris", "daisy", "dana", "dave", "dylan", "emma", "eric", "ethan", "eve", "finn", "gabe",
    "gary", "grace", "hannah", "harry", "hugh", "ian", "iris", "jack", "jake", "jane", "jay",
    "jess", "jim", "john", "katie", "kevin", "kim", "kyle", "lana", "laura", "leo", "liam", "lily",
    "luke", "mark", "matt", "max", "mia", "mike", "nate", "nick", "nora", "olly", "oscar", "paul",
    "pete", "rosa", "ryan", "sam", "sara", "sean", "seth", "tara", "tim", "tom", "tyler", "vlad",
    "will", "zoe",
];

const HOBBY: &[&str] = &[
    "craft", "mine", "build", "dig", "pvp", "tnt", "redstone", "creeper", "ender", "nether",
    "bedrock", "obsidian", "diamond", "emerald", "pickaxe", "sword", "farm", "cave", "sky",
    "storm", "blaze", "wither", "ghast", "piglin", "steve", "block", "chunk", "realm", "vault",
    "spade", "torch", "beacon", "elytra", "shulker", "slime", "arrow", "shield", "axe", "boat",
];

const HANDLE: &[&str] = &[
    "shadow", "ninja", "sniper", "slayer", "dark", "ice", "fire", "frost", "ghost", "wolf", "hawk",
    "viper", "raven", "blaze", "neon", "cyber", "epic", "pro", "n00b", "noob", "lazer", "zephyr",
    "crimson", "azure", "storm", "pixel", "quartz", "onyx", "cinder", "moss", "venom", "lunar",
    "solar", "royal", "savage", "stealth", "winter", "thunder", "glacier", "eclipse",
];

const SUFFIX_ABBR: &[&str] = &[
    "yt", "mc", "tv", "gg", "hd", "op", "mlg", "lol", "pvp", "smp", "hq", "mcpe",
];

const SUFFIX_WORD: &[&str] = &[
    "plays", "gaming", "live", "pro", "king", "queen", "boss", "kid", "boy", "girl", "crafts",
    "digs", "noob", "real", "official",
];

const YEARS: &[&str] = &[
    "2007", "2008", "2009", "2010", "2011", "2012", "2013", "2014", "2015", "2016", "2017", "2018",
    "2019", "2020", "2021", "2022", "2023", "2024",
];

/// mulberry32: identical to the JS (see module docs). All ops are bit-exact
/// transcriptions of Math.imul / |0 / >>>0 semantics.
pub struct Mulberry32 {
    a: u32,
}

impl Mulberry32 {
    pub fn new(seed: u32) -> Self {
        Self { a: seed }
    }

    /// Next float in [0, 1), exactly as JS `((t ^ (t >>> 14)) >>> 0) / 4294967296`.
    pub fn next(&mut self) -> f64 {
        self.a = self.a.wrapping_add(0x6D2B79F5);
        let t = (self.a ^ (self.a >> 15)).wrapping_mul(1u32 | self.a);
        let t = (t.wrapping_add((t ^ (t >> 7)).wrapping_mul(61u32 | t))) ^ t;
        ((t ^ (t >> 14)) as f64) / 4294967296.0
    }
}

/// Fold (seed, index, attempt) into one u32 — same mix as JS hashSeed.
/// `seed` is the JS `String(seed)` form (config nameSeed may be a number).
pub fn hash_seed(seed: &str, i: u64, attempt: u32) -> u32 {
    // h = (2166136261 ^ Math.imul(i + 1, 374761393)) >>> 0
    let mut h = 2166136261u32 ^ (i as u32).wrapping_add(1).wrapping_mul(374761393);
    // h = Math.imul(h ^ (attempt + 1), 16777619) >>> 0
    h = h.wrapping_add(0); // keep intent visible; next line does the mix
    h = (h ^ attempt.wrapping_add(1)).wrapping_mul(16777619);
    for b in seed.bytes() {
        h = (h ^ b as u32).wrapping_mul(16777619);
    }
    h
}

fn cap(w: &str) -> String {
    let mut c = w.chars();
    match c.next() {
        Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
        None => String::new(),
    }
}

fn pick<'a>(r: &mut Mulberry32, arr: &[&'a str]) -> &'a str {
    let idx = (r.next() * arr.len() as f64).floor() as usize;
    arr[idx.min(arr.len() - 1)]
}

fn pick_abbr(r: &mut Mulberry32) -> String {
    pick(r, SUFFIX_ABBR).to_uppercase()
}

fn pick_word<'a>(r: &mut Mulberry32) -> &'a str {
    pick(r, SUFFIX_WORD)
}

fn year<'a>(r: &mut Mulberry32) -> &'a str {
    pick(r, YEARS)
}

/// One candidate name for index `i` (JS commonName).
fn common_name(r: &mut Mulberry32, i: u64) -> String {
    let shape = (r.next() * 6.0).floor() as i64;
    let mut base = match shape {
        0 => cap(pick(r, FIRST)) + &cap(pick(r, HOBBY)),
        1 => cap(pick(r, HANDLE)),
        2 => cap(pick(r, FIRST)) + &pick_abbr(r),
        3 => pick(r, HANDLE).to_string() + pick(r, HOBBY),
        4 => cap(pick(r, FIRST)) + &cap(pick_word(r)),
        _ => cap(pick(r, FIRST)),
    };
    // base = base.replace(/\d/g, '') — the handle list contains 'n00b'.
    base.retain(|c| !c.is_ascii_digit());
    let tag = format!("{:03}", i + 1);
    if i % 3 == 2 {
        format!("{}{}", base.to_lowercase(), tag)
    } else {
        format!("{}{}", base, tag)
    }
}

/// Is `cand` a length-valid name that the probe loop would have accepted?
fn acceptable(cand: &str, taken: &HashSet<String>) -> bool {
    cand.len() >= 3 && cand.len() <= 16 && !taken.contains(cand)
}

pub struct NameGen {
    seed: String,
    prefix: String,
    leader_names: Vec<String>,
    /// memo for is_common_bot, mirroring JS memo.byCommon (cleared > 8192).
    memo: Mutex<HashMap<String, bool>>,
}

impl NameGen {
    /// `name_seed` is the JS-String() form of config.nameSeed (e.g. "74321").
    pub fn new(name_seed: String, name_prefix: String, leaders: Vec<String>) -> Self {
        Self {
            seed: name_seed,
            prefix: name_prefix,
            leader_names: leaders.into_iter().filter(|l| !l.is_empty()).collect(),
            memo: Mutex::new(HashMap::new()),
        }
    }

    fn name_for(&self, i: u64, taken: &mut HashSet<String>) -> String {
        for attempt in 0..64u32 {
            let mut r = Mulberry32::new(hash_seed(&self.seed, i, attempt));
            let cand = common_name(&mut r, i);
            if acceptable(&cand, taken) {
                return cand;
            }
        }
        // Deterministic last resort (JS: `${namePrefix || 'Bot'}${i}` + bump).
        let mut n = format!("{}{}", self.prefix, i);
        let mut bump = 0u32;
        while taken.contains(&n) {
            bump += 1;
            n = format!("{}{}_{}", self.prefix, i, bump);
        }
        n
    }

    /// The first `count` names in index order — same output as Node's
    /// namesFor(config, count). Leader names are claimed up front.
    pub fn names_for(&self, count: usize) -> Vec<String> {
        let mut taken: HashSet<String> = self.leader_names.iter().cloned().collect();
        let mut out = Vec::with_capacity(count);
        for i in 0..count as u64 {
            let n = self.name_for(i, &mut taken);
            taken.insert(n.clone());
            out.push(n);
        }
        out
    }

    /// O(1)-ish membership test (JS isCommonBot): parse the trailing ordinal,
    /// regenerate the expected name for that index, compare.
    pub fn is_common_bot(&self, name: &str) -> bool {
        if let Some(hit) = self.memo.lock().unwrap().get(name) {
            return *hit;
        }
        let result = self.replay_is_common(name);
        let mut memo = self.memo.lock().unwrap();
        if memo.len() > 8192 {
            memo.clear();
        }
        memo.insert(name.to_string(), result);
        result
    }

    fn replay_is_common(&self, name: &str) -> bool {
        // ^([A-Za-z]+)(\d{3,})$
        let b = name.as_bytes();
        let mut split = None;
        for idx in 0..b.len() {
            if b[idx].is_ascii_digit() {
                split = Some(idx);
                break;
            }
        }
        let s = match split {
            Some(s) => s,
            None => return false,
        };
        if s == 0 || b.len() - s < 3 {
            return false;
        }
        if !b[..s].iter().all(|c| c.is_ascii_alphabetic()) {
            return false;
        }
        if !b[s..].iter().all(|c| c.is_ascii_digit()) {
            return false;
        }
        let ordinal: u64 = match name[s..].parse::<u64>() {
            Ok(v) => v,
            Err(_) => return false, // JS Number.isSafeInteger fail on absurd digits
        };
        if ordinal == 0 {
            return false;
        }
        let i = ordinal - 1;
        if i > u32::MAX as u64 {
            return false; // beyond anything we could have generated
        }
        let taken: HashSet<String> = self.leader_names.iter().cloned().collect();
        for attempt in 0..64u32 {
            let mut r = Mulberry32::new(hash_seed(&self.seed, i, attempt));
            let cand = common_name(&mut r, i);
            if acceptable(&cand, &taken) {
                return cand == name;
            }
        }
        false
    }

    /// JS isOwnBot for the common style.
    pub fn is_own_bot(&self, name: &str) -> bool {
        !name.is_empty() && self.is_common_bot(name)
    }
}

// Silence "unused" warnings for helpers only used by styles we don't run
// (kept for parity with the JS source, which ships both style pools).
#[allow(dead_code)]
fn _unused_styles(r: &mut Mulberry32) -> String {
    let _ = year(r);
    String::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    // Golden values produced by the NODE implementation (names.js) with
    // config.json's nameSeed=74321 / nameStyle=common / leader=RocketLeagueGent.
    // If these ever fail, the Rust farm would hand AuthMe different accounts.
    const GOLDEN_FIRST_64: &[&str] = &[
        "MattLive001",
        "NoraYT002",
        "stormender003",
        "Frost004",
        "MaxGirl005",
        "solar006",
        "sniperpiglin007",
        "Viper008",
        "lilyblock009",
        "Liam010",
        "MattBoss011",
        "olly012",
        "Viper013",
        "ghostsword014",
        "mattop015",
        "OscarPVP016",
        "JohnMC017",
        "max018",
        "JimCraft019",
        "Crimson020",
        "shadow021",
        "ghosttorch022",
        "CarlNoob023",
        "wolf024",
        "EmmaBoy025",
        "royalfarm026",
        "finnofficial027",
        "MikeCraft028",
        "Moss029",
        "pete030",
        "DaveMLG031",
        "JackBlock032",
        "luke033",
        "Raven034",
        "Royal035",
        "benrealm036",
        "DaisySMP037",
        "Luke038",
        "cinder039",
        "NoraWither040",
        "PeteNether041",
        "chloesmp042",
        "JaneDigs043",
        "ZoeBedrock044",
        "leo045",
        "DaveMC046",
        "HughCreeper047",
        "jess048",
        "JaneBlaze049",
        "ZoeMC050",
        "propiglin051",
        "AaronHD052",
        "Ryan053",
        "markcrafts054",
        "Ethan055",
        "Sara056",
        "blakehq057",
        "Lazer058",
        "AmyPro059",
        "aaronchunk060",
        "Hannah061",
        "TaraOfficial062",
        "blakeplays063",
        "Sara064",
    ];

    fn gen() -> NameGen {
        NameGen::new(
            "74321".to_string(),
            "bot".to_string(),
            vec!["RocketLeagueGent".to_string()],
        )
    }

    #[test]
    fn deterministic_repeat() {
        let g = gen();
        let a = g.names_for(50);
        let b = g.names_for(50);
        assert_eq!(a, b, "names must be a pure function of (seed, index)");
    }

    #[test]
    fn unique_and_valid() {
        let g = gen();
        let names = g.names_for(500);
        let set: HashSet<&String> = names.iter().collect();
        assert_eq!(set.len(), names.len(), "duplicate names generated");
        for n in &names {
            assert!((3..=16).contains(&n.len()), "bad length: {n}");
            assert!(
                n.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'),
                "bad chars: {n}"
            );
        }
    }

    #[test]
    fn never_collides_with_leader() {
        let g = gen();
        for n in g.names_for(300) {
            assert_ne!(n, "RocketLeagueGent");
        }
    }

    #[test]
    fn membership_roundtrip() {
        let g = gen();
        for n in g.names_for(300) {
            assert!(g.is_common_bot(&n), "roster name not recognised: {n}");
        }
        assert!(!g.is_common_bot("NotOneOfUs42"));
        assert!(!g.is_common_bot("RocketLeagueGent"));
        assert!(!g.is_common_bot("short9"));
    }

    #[test]
    fn golden_first_64() {
        if GOLDEN_FIRST_64.is_empty() {
            return; // placeholder until golden values are pasted in
        }
        let g = gen();
        let got = g.names_for(GOLDEN_FIRST_64.len());
        for (i, (want, have)) in GOLDEN_FIRST_64.iter().zip(got.iter()).enumerate() {
            assert_eq!(want, have, "mismatch at index {i}");
        }
    }
}
