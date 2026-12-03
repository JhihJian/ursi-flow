use std::io;

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let stdin = io::stdin();
    let stdout = io::stdout();
    let stderr = io::stderr();
    let code = todo_cli::run_cli(&args, stdin.lock(), &mut stdout.lock(), &mut stderr.lock()).await;
    std::process::exit(code);
}
