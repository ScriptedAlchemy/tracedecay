//! Shared CLI error construction for catalogued application commands.

use tracedecay_domain::errors::TraceDecayError;

pub(crate) fn config_error(error: impl std::fmt::Display) -> TraceDecayError {
    TraceDecayError::Config {
        message: error.to_string(),
    }
}
