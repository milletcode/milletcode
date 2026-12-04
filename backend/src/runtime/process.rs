//! Process abstraction trait
//!
//! Defines the interface for interacting with spawned processes,
//! whether they are local or remote.

use anyhow::Result;
use async_trait::async_trait;
use tokio::io::{AsyncRead, AsyncWrite};

use super::ssh::SharedSshHandle;

/// 进程组控制句柄：与 `Box<dyn Process>` 的所有权解耦。
///
/// wait 任务一启动就 `take()` 走 Process 本体，之后的 stop/优雅关闭/回收
/// 再也拿不到它——历史上 claude 的 stop 因此只剩 stdin EOF 这一条路，
/// 长回合中的进程会撑过等待。adapter 在 spawn 时取一份 `control()` 持有
/// 整个生命周期即可随时向整个进程组发信号。
#[derive(Clone)]
pub enum ProcessControl {
    Local { pid: u32 },
    Remote {
        handle: SharedSshHandle,
        pid_file: String,
        agent_tag: String,
    },
}

impl std::fmt::Debug for ProcessControl {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ProcessControl::Local { pid } => write!(f, "ProcessControl::Local {{ pid: {pid} }}"),
            ProcessControl::Remote { pid_file, agent_tag, .. } => write!(
                f,
                "ProcessControl::Remote {{ pid_file: {pid_file}, agent_tag: {agent_tag} }}"
            ),
        }
    }
}

impl ProcessControl {
    /// TERM 整个进程组（含 agent 直接子进程自成的组，即正在跑的工具命令）→ 等待 ≤ grace
    /// → 仍活则 KILL。`force` 跳过 TERM。已经脱离 agent 的守护进程不受影响。
    ///
    /// 返回 true 表示确认进程已退出（或本来就不存在）；false 表示 KILL 已发
    /// 但未能确认（僵尸未回收 / 远端拒绝）。
    pub async fn terminate(&self, force: bool, grace: std::time::Duration) -> Result<bool> {
        match self {
            ProcessControl::Local { pid } => {
                Ok(super::local::terminate_local_pid_and_wait(*pid, grace, force, true).await)
            }
            ProcessControl::Remote { handle, pid_file, agent_tag } => {
                let script = super::ssh::remote_kill_script(pid_file, agent_tag, force, grace);
                // 连接已死时 channel_open 可能悬挂到 TCP keepalive 超时；
                // 远程脚本自身最多耗时 grace+几秒，这里给个上限兜底。
                let out = tokio::time::timeout(
                    grace + std::time::Duration::from_secs(10),
                    super::ssh::exec_capture(handle, &script),
                )
                .await
                .map_err(|_| anyhow::anyhow!("remote terminate timed out: {pid_file}"))??;
                let out = out.trim();
                tracing::info!(pid_file, output = %out, "Remote process group terminate");
                Ok(!out.starts_with("refused"))
            }
        }
    }
}

/// Process trait for interacting with spawned processes
///
/// Provides a unified interface for stdin/stdout streams and process control.
/// Implementations can wrap local child processes or remote SSH channels.
///
/// Streams are extracted via `take_stdin`/`take_stdout` (ownership transfer),
/// allowing the caller to store them independently from the process handle.
#[async_trait]
pub trait Process: Send {
    /// Take the stdin writer out of the process
    ///
    /// Returns a boxed AsyncWrite that can be used to send data to the process.
    /// After calling this, stdin is no longer available on the process.
    fn take_stdin(&mut self) -> Option<Box<dyn AsyncWrite + Send + Unpin>>;

    /// Take the stdout reader out of the process
    ///
    /// Returns a boxed AsyncRead that can be used to read from the process stdout.
    /// After calling this, stdout is no longer available on the process.
    fn take_stdout(&mut self) -> Option<Box<dyn AsyncRead + Send + Unpin>>;

    /// Take the stderr reader out of the process
    ///
    /// Returns None for transports that don't capture stderr (e.g. local spawns
    /// inheriting the platform's stderr); SSH channels expose the remote's
    /// ExtendedData stream here.
    fn take_stderr(&mut self) -> Option<Box<dyn AsyncRead + Send + Unpin>> {
        None
    }

    /// Wait for the process to exit
    ///
    /// Returns the exit code when the process terminates.
    async fn wait(&mut self) -> Result<i32>;

    /// Kill the process
    ///
    /// Sends a termination signal to the process.
    async fn kill(&mut self) -> Result<()>;

    /// Get the process ID
    ///
    /// Returns the PID for local processes or a unique identifier for remote processes.
    fn id(&self) -> u32;

    /// 进程组控制句柄（Local/Remote 实现均提供）。不依赖 Process 所有权，
    /// 在 wait 任务 take() 走 Process 之前取一份即可长期持有。
    fn control(&self) -> Option<ProcessControl> {
        None
    }
}
