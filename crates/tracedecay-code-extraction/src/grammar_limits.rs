//! Mask component markup without moving script byte offsets or newlines.

use std::borrow::Cow;

use crate::incremental::ParseError;

unsafe extern "C" {
    fn td_component_script(
        svelte: bool,
        source: *const u8,
        source_len: usize,
        output: *mut u8,
        output_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

/// A component format that embeds TypeScript in markup.
#[derive(Clone, Copy)]
pub enum Component {
    Astro,
    Svelte,
}

/// The component with everything but its script blanked.
pub(crate) fn component_script(
    component: Component,
    source: &str,
) -> Result<Cow<'_, str>, ParseError> {
    // SAFETY: the source and exclusive output are disjoint, and Blood retains
    // neither slice beyond the call. An empty output requests a read-only probe.
    let run = |output: &mut [u8]| unsafe {
        let status = td_component_script(
            matches!(component, Component::Svelte),
            source.as_ptr(),
            source.len(),
            output.as_mut_ptr(),
            output.len(),
        );
        (status, blood_last_trap_code())
    };
    match run(&mut []) {
        (1, 0) => return Ok(Cow::Borrowed(source)),
        (2, 0) if !source.is_empty() => {}
        (status, trap) => return Err(ParseError::GrammarFitFailed { status, trap }),
    };
    let mut output = source.as_bytes().to_vec();
    match run(&mut output) {
        (2, 0) => String::from_utf8(output)
            .map(Cow::Owned)
            .map_err(|_| ParseError::PreparedSourceShapeMismatch),
        (status, trap) => Err(ParseError::GrammarFitFailed { status, trap }),
    }
}
