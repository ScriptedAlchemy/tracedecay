use super::daemon::{admin_cli_result, admin_cli_result_mismatch};
use tracedecay_contracts::retrieval::{
    AdminCliGainHistoryV1, AdminCliResultV1, AdminCliSurfaceRequestV1,
};
use tracedecay_runtime_core::config::ProfileRoot;

/// Convert estimated tokens saved into a USD estimate using Sonnet input pricing.
/// Sonnet is the default agent target; output-token savings are not relevant
/// for retrieval savings.
///
/// Pure lookup against the deterministic bundled pricing authority.
pub(crate) fn estimate_dollars_saved(saved_tokens: u64) -> Option<f64> {
    let table = tracedecay_session_memory::provider_pricing::load_table();
    let price = tracedecay_session_memory::provider_pricing::resolve_model_price(
        table,
        "claude",
        "claude-sonnet-4-6",
    )?;
    Some((saved_tokens as f64) * price.prompt_per_mtok / 1_000_000.0)
}

#[tracing::instrument(name = "cli.gain.read", level = "trace", skip_all)]
pub async fn handle_gain(
    profile: &ProfileRoot,
    all: bool,
    history: bool,
    range: &str,
    json_output: bool,
) -> tracedecay_domain::errors::Result<()> {
    handle_gain_inner(profile, all, history, range, json_output).await
}

fn handle_gain_inner<'a>(
    profile: &ProfileRoot,
    all: bool,
    history: bool,
    range: &'a str,
    json_output: bool,
) -> std::pin::Pin<
    Box<dyn std::future::Future<Output = tracedecay_domain::errors::Result<()>> + Send + 'a>,
> {
    // Erase the deeply nested gain-read future before it reaches the measured
    // wrapper so every profiling feature can compute its layout.
    let profile = profile.clone();
    Box::pin(async move {
        let profile = &profile;
        let since = tracedecay_session_memory::provider_usage::provider_usage_range_start(range)
            .map_err(|message| tracedecay_domain::errors::TraceDecayError::Config { message })?;
        let since = i64::try_from(since).map_err(|_| {
            tracedecay_domain::errors::TraceDecayError::Config {
                message: "savings range exceeds the supported timestamp domain".to_owned(),
            }
        })?;
        let project_filter: Option<String> = if all {
            None
        } else {
            let project = std::env::current_dir().map_err(|error| {
                tracedecay_domain::errors::TraceDecayError::Config {
                    message: format!("cannot determine the project for gain: {error}"),
                }
            })?;
            Some(project.into_os_string().into_string().map_err(|_| {
                tracedecay_domain::errors::TraceDecayError::Config {
                    message: "gain requires a UTF-8 project path".to_owned(),
                }
            })?)
        };

        let result = admin_cli_result(
            profile,
            None,
            AdminCliSurfaceRequestV1::GainQuery {
                project_arg: project_filter.as_ref().map(std::path::PathBuf::from),
                since,
                history,
            },
        )
        .await?;
        if history {
            let AdminCliResultV1::GainHistory(AdminCliGainHistoryV1 { history: rows }) = result
            else {
                return Err(admin_cli_result_mismatch("gain_query history"));
            };
            if json_output {
                let arr: Vec<_> = rows
                    .iter()
                    .map(|r| {
                        serde_json::json!({
                            "day": r.day,
                            "range": range,
                            "project": project_filter.as_deref().unwrap_or("ALL"),
                            "saved_tokens": r.saved_tokens,
                            "calls": r.calls,
                            "raw_saved_tokens": r.raw_saved_tokens,
                            "baseline_calls": r.baseline_calls,
                            "capped_calls": r.capped_calls,
                            "baseline_cap_tokens": r.baseline_cap_tokens,
                            "hook_response_estimated_tokens": r.hook_response_estimated_tokens,
                            "hook_response_calls": r.hook_response_calls,
                            "usd": estimate_dollars_saved(r.saved_tokens),
                        })
                    })
                    .collect();
                println!("{}", serde_json::to_string_pretty(&arr)?);
            } else {
                crate::display::print_gain_history(
                    project_filter.as_deref().unwrap_or("ALL projects"),
                    range,
                    &rows,
                    estimate_dollars_saved,
                );
            }
            return Ok(());
        }

        let AdminCliResultV1::GainTotal(total) = result else {
            return Err(admin_cli_result_mismatch("gain_query"));
        };
        let usd = estimate_dollars_saved(total.saved_tokens);

        if json_output {
            let out = serde_json::json!({
                "range": range,
                "project": project_filter.as_deref().unwrap_or("ALL"),
                "saved_tokens": total.saved_tokens,
                "calls": total.calls,
                "usd": usd,
                "raw_saved_tokens": total.raw_saved_tokens,
                "baseline_calls": total.baseline_calls,
                "capped_calls": total.capped_calls,
                "baseline_cap_tokens": total.baseline_cap_tokens,
                "hook_response_estimated_tokens": total.hook_response_estimated_tokens,
                "hook_response_calls": total.hook_response_calls,
            });
            println!("{}", serde_json::to_string_pretty(&out)?);
        } else {
            crate::display::print_gain_total(
                project_filter.as_deref().unwrap_or("ALL projects"),
                range,
                &total,
                usd,
            );
        }
        Ok(())
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::estimate_dollars_saved;

    #[test]
    fn dollars_uses_sonnet_input_price_by_default() {
        // 1_000_000 tokens × $3 / MTok = $3.00 (Sonnet input price)
        let usd = estimate_dollars_saved(1_000_000);
        assert!((usd.unwrap() - 3.0).abs() < 0.01);
    }
}
