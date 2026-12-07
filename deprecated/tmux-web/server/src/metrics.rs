use anyhow::{anyhow, Result};
use ursi_resource_core::protocol::{Request, Response};
use ursi_resource_core::types::ResourceTarget;
use ursi_resource_core::ResourceEngine;

use crate::session::CONNECT_TIMEOUT;

/// 一条进程的内存占用（按 RSS 排序取前几）。
#[derive(Debug, Clone, serde::Serialize)]
pub struct ProcessUsage {
    pub pid: u32,
    pub name: String,
    /// ps 给出的物理内存占比（%）。
    pub mem_percent: f64,
    pub rss_kb: u64,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct DiskUsage {
    pub total_kb: u64,
    pub used_kb: u64,
}

/// 一次远端设备资源采样。
/// CPU 使用率由同一轮里两次 `/proc/stat` 的差值算出；内存已用 = MemTotal - MemAvailable。
#[derive(Debug, Clone, serde::Serialize)]
pub struct HostMetrics {
    pub hostname: String,
    pub cores: u32,
    pub load1: f64,
    pub load5: f64,
    pub load15: f64,
    pub cpu_percent: Option<f64>,
    pub mem_total_kb: u64,
    pub mem_available_kb: u64,
    pub mem_free_kb: u64,
    pub swap_total_kb: u64,
    pub swap_free_kb: u64,
    pub disk: Option<DiskUsage>,
    pub uptime_secs: Option<u64>,
    pub net_rx_bytes: u64,
    pub net_tx_bytes: u64,
    /// 资源引擎复用通道的往返耗时（毫秒）。
    pub latency_ms: Option<f64>,
    pub processes: Vec<ProcessUsage>,
    pub sampled_at: String,
}

/// 远端采样脚本。单项缺失时整条仍要跑完，由本地判空降级。
const REMOTE_SCRIPT: &str = r#"
IFS= read -r stat1 < /proc/stat; printf 'stat1 %s\n' "$stat1"
sleep 0.25
IFS= read -r stat2 < /proc/stat; printf 'stat2 %s\n' "$stat2"
printf 'load %s\n' "$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null)"
printf 'mem %s\n' "$(awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} /^MemFree:/{f=$2} /^SwapTotal:/{st=$2} /^SwapFree:/{sf=$2} END{if (t && a) print t, a, f, st, sf}' /proc/meminfo 2>/dev/null)"
printf 'disk %s\n' "$(df -kP / 2>/dev/null | awk 'NR==2{print $2, $3}')"
read -r up _ < /proc/uptime; printf 'uptime %s\n' "$up"
printf 'net %s\n' "$(awk 'NR>2 { gsub(/^[ \t]+/, ""); split($0, p, ":"); if (p[1] != "lo") { split(p[2], v, " "); rx += v[1]; tx += v[9] } } END { print rx + 0, tx + 0 }' /proc/net/dev 2>/dev/null)"
printf 'cores %s\n' "$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1)"
printf 'host %s\n' "$(hostname 2>/dev/null)"
printf 'procmem\n'
ps -eo pid=,pmem=,rss=,comm= --sort=-rss 2>/dev/null | head -n 5
printf 'end\n'
"#;

const ERROR_TEXT_LIMIT: usize = 400;

/// 一次远端资源采样。指标命令和通道 ping 共用资源引擎的设备连接。
pub async fn sample(resources: &ResourceEngine, target: &ResourceTarget) -> Result<HostMetrics> {
    tokio::time::timeout(CONNECT_TIMEOUT, sample_inner(resources, target))
        .await
        .map_err(|_| anyhow!("采样超时（{}s）", CONNECT_TIMEOUT.as_secs()))?
}

async fn sample_inner(resources: &ResourceEngine, target: &ResourceTarget) -> Result<HostMetrics> {
    let device = target
        .device
        .as_deref()
        .ok_or_else(|| anyhow!("资源采样需要远程设备"))?;
    let exec = resources.dispatch(
        target,
        Request::Exec {
            cwd: "/".to_string(),
            command: "sh".to_string(),
            args: vec!["-lc".to_string(), REMOTE_SCRIPT.to_string()],
            timeout_ms: Some(CONNECT_TIMEOUT.as_millis() as u64),
        },
    );
    let ping = resources.ping(device, &target.ssh_args);
    let (response, ping_result) = tokio::join!(exec, ping);
    let response = response?;
    let latency = ping_result.ok().map(|(ms, _)| ms as f64);
    let output = match response {
        Response::Exec(output) => output,
        other => return Err(anyhow!("资源引擎返回了意外响应：{other:?}")),
    };

    let mut stat_first = None;
    let mut stat_second = None;
    let mut load = None;
    let mut mem = None;
    let mut disk = None;
    let mut uptime = None;
    let mut net = None;
    let mut cores = None;
    let mut hostname = None;
    let mut processes = Vec::new();
    let mut in_processes = false;
    let mut saw_end = false;

    for line in output.stdout.lines() {
        if line == "end" {
            saw_end = true;
            break;
        }
        if line == "procmem" {
            in_processes = true;
            continue;
        }
        if in_processes {
            if let Some(process) = parse_process(line) {
                processes.push(process);
            }
            continue;
        }
        let Some((key, value)) = line.split_once(' ') else {
            continue;
        };
        match key {
            "stat1" => stat_first = Some(parse_cpu_stat(value)),
            "stat2" => stat_second = Some(parse_cpu_stat(value)),
            "load" => load = parse_load(value),
            "mem" => mem = parse_mem(value),
            "disk" => disk = parse_disk(value),
            "uptime" => uptime = value.trim().parse::<f64>().ok().map(|secs| secs as u64),
            "net" => net = parse_net(value),
            "cores" => cores = value.trim().parse::<u32>().ok(),
            "host" => hostname = Some(value.trim().to_string()),
            _ => {}
        }
    }
    if !saw_end {
        let detail: String = output
            .stderr
            .trim()
            .chars()
            .take(ERROR_TEXT_LIMIT)
            .collect();
        return Err(anyhow!(if detail.is_empty() {
            "远端未输出采样结果".to_string()
        } else {
            format!("远端未输出采样结果：{detail}")
        }));
    }

    let (load1, load5, load15) =
        load.ok_or_else(|| anyhow!("远端不是 Linux 或 /proc/loadavg 不可读"))?;
    let (mem_total_kb, mem_available_kb, mem_free_kb, swap_total_kb, swap_free_kb) =
        mem.ok_or_else(|| anyhow!("远端 /proc/meminfo 缺少 MemTotal 或 MemAvailable"))?;
    let (net_rx_bytes, net_tx_bytes) = net.unwrap_or((0, 0));
    let cores = cores.filter(|cores| *cores > 0).unwrap_or(1);
    let hostname = hostname.filter(|name| !name.is_empty()).unwrap_or_default();

    Ok(HostMetrics {
        hostname,
        cores,
        load1,
        load5,
        load15,
        cpu_percent: cpu_busy_percent(stat_first.as_deref(), stat_second.as_deref()),
        mem_total_kb,
        mem_available_kb,
        mem_free_kb,
        swap_total_kb,
        swap_free_kb,
        disk,
        uptime_secs: uptime,
        net_rx_bytes,
        net_tx_bytes,
        latency_ms: latency,
        processes,
        sampled_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    })
}

/// `/proc/stat` 首行去掉 `cpu` 后取前 8 个计数（user..steal）。
fn parse_cpu_stat(line: &str) -> Vec<u64> {
    line.split_whitespace()
        .skip(1)
        .filter_map(|value| value.parse::<u64>().ok())
        .take(8)
        .collect()
}

fn cpu_busy_percent(first: Option<&[u64]>, second: Option<&[u64]>) -> Option<f64> {
    let (first, second) = (first?, second?);
    if first.len() < 5 || first.len() != second.len() {
        return None;
    }
    let total = |values: &[u64]| values.iter().sum::<u64>();
    let total_delta = total(second).checked_sub(total(first))?;
    let idle_delta = (second[3] + second[4]).checked_sub(first[3] + first[4])?;
    if total_delta == 0 {
        return None;
    }
    Some((total_delta - idle_delta) as f64 / total_delta as f64 * 100.0)
}

fn parse_load(value: &str) -> Option<(f64, f64, f64)> {
    let mut parts = value.split_whitespace();
    Some((
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    ))
}

fn parse_mem(value: &str) -> Option<(u64, u64, u64, u64, u64)> {
    let mut parts = value.split_whitespace();
    Some((
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    ))
}

fn parse_disk(value: &str) -> Option<DiskUsage> {
    let mut parts = value.split_whitespace();
    let total_kb = parts.next()?.parse().ok()?;
    let used_kb = parts.next()?.parse().ok()?;
    Some(DiskUsage { total_kb, used_kb })
}

fn parse_net(value: &str) -> Option<(u64, u64)> {
    let mut parts = value.split_whitespace();
    Some((parts.next()?.parse().ok()?, parts.next()?.parse().ok()?))
}

/// ps 行：`pid pmem rss comm`，comm 可能含空格，其余字段按空白切分。
fn parse_process(line: &str) -> Option<ProcessUsage> {
    let mut parts = line.split_whitespace();
    let pid = parts.next()?.parse().ok()?;
    let mem_percent = parts.next()?.parse().ok()?;
    let rss_kb = parts.next()?.parse().ok()?;
    let name = parts.collect::<Vec<_>>().join(" ");
    if name.is_empty() {
        return None;
    }
    Some(ProcessUsage {
        pid,
        name,
        mem_percent,
        rss_kb,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpu_busy_percent_uses_idle_and_iowait() {
        assert_eq!(
            cpu_busy_percent(Some(&[10, 0, 0, 80, 10]), Some(&[20, 0, 0, 90, 10])),
            Some(50.0)
        );
    }

    #[test]
    fn parse_process_accepts_command_names_with_spaces() {
        let process = parse_process("42 3.5 2048 worker process").expect("应解析进程");
        assert_eq!(process.pid, 42);
        assert_eq!(process.name, "worker process");
    }
}
