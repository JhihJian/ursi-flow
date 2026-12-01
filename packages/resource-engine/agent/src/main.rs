use std::env;
use std::process;

use ursi_resource_core::mux::serve_stdio;

#[tokio::main]
async fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!("ursi-agent {}", ursi_resource_core::AGENT_FINGERPRINT);
        return;
    }
    if !args.iter().any(|a| a == "--stdio") {
        eprintln!("usage: ursi-agent [--version | --stdio]");
        process::exit(2);
    }
    let stdin = tokio::io::stdin();
    let stdout = tokio::io::stdout();
    if let Err(err) = serve_stdio(stdin, stdout).await {
        eprintln!("ursi-agent stdio error: {err}");
        process::exit(1);
    }
}
