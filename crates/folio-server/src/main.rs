use clap::Parser;
use folio_server::{ServerConfig, start_server};
use std::path::PathBuf;

#[derive(Parser)]
#[command(name = "folio", version, about = "Folio 本地知识库")]
struct Cli {
    #[arg(long, default_value_t = 18761)]
    port: u16,
    #[arg(long, default_value = "127.0.0.1")]
    host: String,
    #[arg(long)]
    data_dir: Option<PathBuf>,
    #[arg(long)]
    no_browser: bool,
    #[arg(long)]
    web_dir: Option<PathBuf>,
}
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = Cli::parse();
    let handle = start_server(ServerConfig {
        host: args.host,
        port: args.port,
        data_dir: args.data_dir,
        web_dir: args.web_dir.or_else(|| {
            let dir = PathBuf::from("web/dist");
            dir.is_dir().then_some(dir)
        }),
        base_dir: None,
    })
    .await?;
    let mut url = format!("http://{}/", handle.addr);
    if let Some(code) = &handle.bootstrap_code {
        url.push_str(&format!("?code={code}"));
    }
    println!("Folio 已启动  {url}");
    if !args.no_browser
        && let Err(e) = open::that(&url)
    {
        eprintln!("无法打开浏览器 {e}")
    }
    tokio::signal::ctrl_c().await?;
    handle.shutdown().await?;
    Ok(())
}
