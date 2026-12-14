use crate::cli::HookResponseCommand;
use tracedecay_runtime_core::config::ProfileRoot;

#[tracing::instrument(name = "cli.hook.dispatch", level = "trace", skip_all)]
pub(crate) async fn handle_hook_command(
    profile: ProfileRoot,
    command: HookResponseCommand,
) -> tracedecay_domain::errors::Result<i32> {
    handle_hook_command_inner(profile, command).await
}

fn handle_hook_command_inner(
    profile: ProfileRoot,
    command: HookResponseCommand,
) -> std::pin::Pin<
    Box<dyn std::future::Future<Output = tracedecay_domain::errors::Result<i32>> + Send + 'static>,
> {
    // Erase the deeply nested hook-dispatch future before it reaches the
    // measured wrapper so every profiling feature can compute its layout.
    Box::pin(async move {
        let runtime = tracedecay::hook_runtime(profile.clone());
        let code = match command {
            HookResponseCommand::Stop => tracedecay_agent_hosts::hooks::hook_stop(&runtime).await,
            HookResponseCommand::ClaudeSessionStart => {
                tracedecay_agent_hosts::hooks::hook_claude_session_start(&runtime).await
            }
            HookResponseCommand::ClaudePostToolUse => {
                tracedecay_agent_hosts::hooks::hook_claude_post_tool_use(&runtime).await
            }
            HookResponseCommand::ClaudePostCompact => {
                tracedecay_agent_hosts::hooks::hook_claude_post_compact(&runtime).await
            }
            HookResponseCommand::KiroPromptSubmit => {
                tracedecay_agent_hosts::hooks::hook_kiro_prompt_submit(&runtime).await
            }
            HookResponseCommand::CursorPostToolUse => {
                tracedecay_agent_hosts::hooks::hook_cursor_post_tool_use(&runtime).await
            }
            HookResponseCommand::CursorSessionStart => {
                tracedecay_agent_hosts::hooks::hook_cursor_session_start(&runtime).await
            }
            HookResponseCommand::CursorPreCompact => {
                tracedecay_agent_hosts::hooks::hook_cursor_pre_compact(&runtime).await
            }
            HookResponseCommand::CodexSessionStart => {
                tracedecay_agent_hosts::hooks::hook_codex_session_start(&runtime).await
            }
            HookResponseCommand::CodexUserPromptSubmit => {
                tracedecay_agent_hosts::hooks::hook_codex_user_prompt_submit(&runtime).await
            }
            HookResponseCommand::CodexPostToolUse => {
                tracedecay_agent_hosts::hooks::hook_codex_post_tool_use(&runtime).await
            }
            HookResponseCommand::CodexPostCompact => {
                tracedecay_agent_hosts::hooks::hook_codex_post_compact(&runtime).await
            }
            HookResponseCommand::HermesTerminalReceipt => {
                tracedecay_agent_hosts::hooks::hook_hermes_terminal_receipt(&runtime).await
            }
            HookResponseCommand::KimiEvent => {
                tracedecay_agent_hosts::hooks::hook_kimi_event(&runtime).await
            }
            HookResponseCommand::OpenCodeEvent => {
                tracedecay_agent_hosts::hooks::hook_opencode_event(&runtime).await
            }
            HookResponseCommand::OpenCodeToolAfter => {
                tracedecay_agent_hosts::hooks::hook_opencode_tool_after(&runtime).await
            }
            HookResponseCommand::PiEvent => {
                tracedecay_agent_hosts::hooks::hook_pi_event(&runtime).await
            }
            HookResponseCommand::DroidEvent => {
                tracedecay_agent_hosts::hooks::hook_droid_event(&runtime).await
            }
        };
        Ok(code)
    })
}
