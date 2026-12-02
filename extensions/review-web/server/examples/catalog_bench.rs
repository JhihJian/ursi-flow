use std::time::Instant;
fn main() {
    let root = format!("{}/.pi/agent/sessions", std::env::var("HOME").unwrap());
    for _ in 0..2 {
        let t = Instant::now();
        let entries = review_catalog::scan_root(std::path::Path::new(&root)).unwrap();
        println!("scan_root: {} 个会话 {:.1}ms", entries.len(), t.elapsed().as_secs_f64() * 1000.0);
    }
}
