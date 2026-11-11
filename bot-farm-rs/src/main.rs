use bot_farm::runtime::Boot;
use std::path::{Path, PathBuf};

fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), String> {
    let mut args = std::env::args().skip(1);
    let mut config_path: Option<PathBuf> = None;
    let mut check_only = false;

    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--help" | "-h" => {
                println!("Usage: bot-farm [--config <path>] [--check]\n\nOffline-only deterministic roster preview and localhost status API.\nNo game-server connections or bot actions are performed.");
                return Ok(());
            }
            "--config" => {
                let path = args.next().ok_or("--config requires a path")?;
                config_path = Some(PathBuf::from(path));
            }
            "--check" => check_only = true,
            _ => return Err(format!("unknown argument: {arg}; try --help")),
        }
    }

    let config_path = config_path.unwrap_or_else(default_config_path);
    let boot = Boot::from_config(&config_path)?;
    if check_only {
        println!("{}", serde_json::to_string_pretty(&boot.summary()).unwrap());
        return Ok(());
    }

    println!(
        "Offline roster preview ready at http://{}/ (no game-server connection)",
        boot.config.api_addr()
    );
    boot.serve()
        .map_err(|error| format!("local API failed: {error}"))
}

fn default_config_path() -> PathBuf {
    [
        Path::new("../bot-farm/config.json"),
        Path::new("bot-farm/config.json"),
    ]
    .into_iter()
    .find(|path| path.is_file())
    .unwrap_or_else(|| Path::new("../bot-farm/config.json"))
    .to_owned()
}
