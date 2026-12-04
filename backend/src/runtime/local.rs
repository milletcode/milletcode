//! Local process runtime implementation
//!
//! Wraps tokio::process::Child to implement the Process trait.

use anyhow::Result;
use async_trait::async_trait;
use nix::unistd::Pid;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::process::{Child, Command};

use super::{Process, ProcessControl, Runtime};

/// Local process wrapper
pub struct LocalProcess {
    child: Child,
    pid: u32,
}

impl LocalProcess {
    pub fn new(mut child: Child) -> Self {
        let pid = child.id().unwrap_or(0);
        Self { child, pid }
    }
}

#[async_trait]
impl Process for LocalProcess {
    fn take_stdin(&mut self) -> Option<Box<dyn AsyncWrite + Send + Unpin>> {
        self.child.stdin.take().map(|s| Box::new(s) as Box<dyn AsyncWrite + Send + Unpin>)
    }

    fn take_stdout(&mut self) -> Option<Box<dyn AsyncRead + Send + Unpin>> {
        self.child.stdout.take().map(|s| Box::new(s) as Box<dyn AsyncRead + Send + Unpin>)
    }

    fn take_stderr(&mut self) -> Option<Box<dyn AsyncRead + Send + Unpin>> {
        self.child.stderr.take().map(|s| Box::new(s) as Box<dyn AsyncRead + Send + Unpin>)
    }

    async fn wait(&mut self) -> Result<i32> {
        let status = self.child.wait().await?;
        Ok(status.code().unwrap_or(-1))
    }

    async fn kill(&mut self) -> Result<()> {
        // The child is its own group leader (spawn sets process_group(0)), so a
        // negative-pid kill reaches grandchildren too. Fall back to the direct
        // kill if the group signal fails (e.g. pid already gone).
        let group = nix::unistd::Pid::from_raw(-(self.pid as i32));
        if nix::sys::signal::kill(group, nix::sys::signal::Signal::SIGKILL).is_err() {
            self.child.kill().await?;
        }
        Ok(())
    }

    fn id(&self) -> u32 {
        self.pid
    }

    fn control(&self) -> Option<ProcessControl> {
        Some(ProcessControl::Local { pid: self.pid })
    }
}

/// `ps -p <pid> -o command=` 的输出是否含 `needle`（不区分大小写）。ps 探测失败一律视为
/// 不匹配：调用方在匹配时会杀 pid，宁可漏杀不可误杀。
pub(crate) fn local_process_cmdline_contains(pid: u32, needle: &str) -> bool {
    match std::process::Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "command="])
        .output()
    {
        Ok(output) if output.status.success() => {
            String::from_utf8_lossy(&output.stdout).to_lowercase().contains(needle)
        }
        _ => false,
    }
}

/// 向 pid 发信号：`group` 且 pid 是组长时发给整个进程组，否则只发 pid 本身。
/// 本地 spawn 一律自成组长（process_group(0)），组内只有 agent 自己的子树。
fn signal_local(pid: Pid, group: bool, sig: nix::sys::signal::Signal) -> nix::Result<()> {
    let is_leader = nix::unistd::getpgid(Some(pid)).is_ok_and(|pgid| pgid == pid);
    let target = if group && is_leader { Pid::from_raw(-pid.as_raw()) } else { pid };
    nix::sys::signal::kill(target, sig)
}

async fn wait_pid_gone(pid: Pid, timeout: std::time::Duration) -> bool {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if nix::sys::signal::kill(pid, None).is_err() {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

/// 返回 true 表示 pid 不是一个可以安全操作的进程号（0/-1/1 这类负数语义或系统进程）
fn is_unsafe_pid(pid: u32) -> bool {
    pid <= 1 || pid > i32::MAX as u32
}

/// agent 直接子进程里自成的进程组（pgid ≠ agent 组、> 1、≠ 控制台自己的组）。
/// Claude Code 的 Bash 工具给每条命令单独建组，只杀 agent 组会留下正在跑的命令进程；
/// 已经脱离 agent 的守护进程（ppid 已不是 agent）不在名单里，照旧不受影响。
fn child_process_groups(pid: Pid) -> Vec<Pid> {
    let own_pgid = nix::unistd::getpgid(Some(pid)).ok().map(|p| p.as_raw());
    let my_pgrp = nix::unistd::getpgrp().as_raw();
    let Ok(out) = std::process::Command::new("ps").args(["-eo", "pid=,ppid=,pgid="]).output() else {
        return vec![];
    };
    let mut groups: Vec<Pid> = vec![];
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() != 3 {
            continue;
        }
        let (Ok(ppid), Ok(pgid)) = (fields[1].parse::<i32>(), fields[2].parse::<i32>()) else {
            continue;
        };
        if ppid != pid.as_raw() || pgid <= 1 || Some(pgid) == own_pgid || pgid == my_pgrp {
            continue;
        }
        let group = Pid::from_raw(pgid);
        if !groups.contains(&group) {
            groups.push(group);
        }
    }
    groups
}

fn signal_groups(groups: &[Pid], sig: nix::sys::signal::Signal) {
    for g in groups {
        let _ = nix::sys::signal::kill(Pid::from_raw(-g.as_raw()), sig);
    }
}

/// TERM 进程组 → 等待 ≤ grace → KILL 进程组。`force` 跳过 TERM 直接 KILL；
/// `group=false` 只处理 pid 本身（不碰同组其他进程）。
/// `group=true` 时连同 agent 直接子进程自成的进程组一起处理（见 `child_process_groups`）。
/// 返回 true 表示已确认退出（或本来就不存在）。
pub(crate) async fn terminate_local_pid_and_wait(
    pid: u32,
    grace: std::time::Duration,
    force: bool,
    group: bool,
) -> bool {
    if is_unsafe_pid(pid) {
        return true;
    }
    let pid = Pid::from_raw(pid as i32);
    if nix::sys::signal::kill(pid, None).is_err() {
        return true;
    }
    // 必须在任何信号之前收集：agent 一退出，子进程就被过继给 launchd/init，ppid 链就断了
    let child_groups = if group { child_process_groups(pid) } else { vec![] };
    if !force {
        signal_groups(&child_groups, nix::sys::signal::Signal::SIGTERM);
        if signal_local(pid, group, nix::sys::signal::Signal::SIGTERM).is_err() {
            return true;
        }
        if wait_pid_gone(pid, grace).await {
            // agent 自己的退出清理未必带走工具进程组，这里补一刀
            signal_groups(&child_groups, nix::sys::signal::Signal::SIGKILL);
            return true;
        }
        tracing::warn!(pid = pid.as_raw(), grace_ms = grace.as_millis() as u64, "Process ignored SIGTERM, escalating to SIGKILL");
    }
    signal_groups(&child_groups, nix::sys::signal::Signal::SIGKILL);
    let _ = signal_local(pid, group, nix::sys::signal::Signal::SIGKILL);
    wait_pid_gone(pid, std::time::Duration::from_secs(2)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    /// 起一个自成进程组的子进程并立刻丢掉句柄：tokio 的孤儿队列负责回收，
    /// 进程退出后 kill(pid, 0) 才会如实返回 ESRCH（不会卡在僵尸态）。
    fn spawn_orphan(script: &str) -> u32 {
        tokio::process::Command::new("sh")
            .args(["-c", script])
            .process_group(0)
            .spawn()
            .unwrap()
            .id()
            .unwrap()
    }

    fn group_members(pgid: u32) -> Vec<String> {
        let out = std::process::Command::new("pgrep")
            .args(["-g", &pgid.to_string()])
            .output()
            .expect("pgrep runs");
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(|l| l.trim().to_string())
            .collect()
    }

    #[tokio::test]
    async fn plain_process_exits_on_term_within_grace() {
        let pid = spawn_orphan("sleep 30");
        let started = std::time::Instant::now();
        assert!(terminate_local_pid_and_wait(pid, Duration::from_secs(2), false, true).await);
        assert!(started.elapsed() < Duration::from_secs(2), "should not need the full grace");
    }

    #[tokio::test]
    async fn term_ignoring_process_is_killed_after_grace() {
        let pid = spawn_orphan(r#"trap "" TERM; while :; do sleep 1; done"#);
        // 让 shell 先把 trap 装好，否则 TERM 抢在 trap 之前按默认行为直接杀掉
        tokio::time::sleep(Duration::from_millis(300)).await;
        let started = std::time::Instant::now();
        assert!(terminate_local_pid_and_wait(pid, Duration::from_millis(300), false, true).await);
        assert!(started.elapsed() >= Duration::from_millis(300), "must wait out the grace before SIGKILL");
        assert!(nix::sys::signal::kill(Pid::from_raw(pid as i32), None).is_err());
    }

    #[tokio::test]
    async fn whole_group_is_taken_down() {
        let pid = spawn_orphan("sleep 30 & wait");
        tokio::time::sleep(Duration::from_millis(200)).await;
        let before = group_members(pid);
        assert!(before.len() >= 2, "group should hold sh + sleep, got {before:?}");
        assert!(terminate_local_pid_and_wait(pid, Duration::from_secs(1), true, true).await);
        assert!(group_members(pid).is_empty(), "grandchild sleep must not survive");
    }

    #[tokio::test]
    async fn dead_or_unsafe_pid_reports_gone() {
        assert!(terminate_local_pid_and_wait(u32::MAX, Duration::from_secs(1), false, true).await);
        assert!(terminate_local_pid_and_wait(0, Duration::from_secs(1), false, true).await);
    }

    /// agent 直接子进程自成一组（Claude Code Bash 工具的形态）：stop 时这个组也要一起结束。
    /// 用 perl setpgrp 建独立组（macOS 没有 setsid 命令）；没有 perl 的环境跳过。
    /// 每个测试用自己的秒数，并行跑时 pgrep 不会数到别人的 sleeper。
    fn spawn_parent_with_own_group_child(secs: u32) -> Option<u32> {
        std::process::Command::new("perl").arg("-e").arg("0").output().ok()?;
        let script = format!(r#"perl -e 'setpgrp 0,0; exec "sleep", {secs}' & wait"#);
        Some(spawn_orphan(&script))
    }

    fn sleepers(secs: u32) -> Vec<String> {
        let out = std::process::Command::new("pgrep")
            .args(["-f", &format!("^sleep {secs}$")])
            .output()
            .expect("pgrep runs");
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(|l| l.trim().to_string())
            .collect()
    }

    #[tokio::test]
    async fn child_own_group_is_taken_down_with_the_agent() {
        let Some(pid) = spawn_parent_with_own_group_child(37) else { return };
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(sleepers(37).len(), 1, "tool-style child should be alive in its own group");
        assert!(terminate_local_pid_and_wait(pid, Duration::from_secs(1), true, true).await);
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(sleepers(37).is_empty(), "child in its own process group must not survive the stop");
    }

    #[tokio::test]
    async fn child_own_group_is_taken_down_after_graceful_term_too() {
        let Some(pid) = spawn_parent_with_own_group_child(38) else { return };
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(sleepers(38).len(), 1);
        let started = std::time::Instant::now();
        assert!(terminate_local_pid_and_wait(pid, Duration::from_secs(2), false, true).await);
        assert!(started.elapsed() < Duration::from_secs(2), "TERM should suffice");
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(sleepers(38).is_empty(), "child in its own process group must not survive the graceful stop");
    }

    #[tokio::test]
    async fn pid_only_mode_leaves_child_groups_alone() {
        let Some(pid) = spawn_parent_with_own_group_child(39) else { return };
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(sleepers(39).len(), 1);
        assert!(terminate_local_pid_and_wait(pid, Duration::from_secs(1), true, false).await);
        tokio::time::sleep(Duration::from_millis(200)).await;
        let left = sleepers(39);
        assert_eq!(left.len(), 1, "group=false must only touch the pid itself");
        for p in left {
            let _ = std::process::Command::new("kill").args(["-9", &p]).output();
        }
    }
}

/// Local runtime that spawns processes on the local machine
pub struct LocalRuntime;

impl LocalRuntime {
    pub fn new() -> Self {
        Self
    }
}

impl Default for LocalRuntime {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl Runtime for LocalRuntime {
    async fn spawn(
        &self,
        command: &str,
        args: &[&str],
        working_dir: Option<&str>,
        env: Vec<(&str, &str)>,
    ) -> Result<Box<dyn Process>> {
        let mut cmd = Command::new(command);
        cmd.args(args);

        for (key, value) in env {
            cmd.env(key, value);
        }

        if let Some(dir) = working_dir {
            cmd.current_dir(dir);
        }

        // Always pipe stdin/stdout/stderr
        cmd.stdin(std::process::Stdio::piped());
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::piped());

        // Own process group: kill() then takes down the whole tree. npm-shimmed
        // CLIs (e.g. codex) spawn a grandchild vendor binary — killing only the
        // shim pid would orphan it.
        cmd.process_group(0);

        let child = cmd.spawn()?;
        Ok(Box::new(LocalProcess::new(child)))
    }
}
