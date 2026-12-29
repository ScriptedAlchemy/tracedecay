//! Typed boundary to Blood's symbol-lineage choice.

use super::{LineageKindV1, LineageResolutionErrorV1};

unsafe extern "C" {
    fn td_choose_lineage(
        exact: u32,
        content: *const u8,
        content_len: usize,
        prior_group: u64,
        current_group: u64,
        eligible_group: u64,
        chosen: *mut u64,
        chosen_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Decision {
    None,
    Unchanged,
    ExactChanged,
    Moved(usize),
    Renamed(usize),
    AmbiguousContent,
    ContentOnly,
    CountMismatch,
    QualifiedStructure,
    AmbiguousGroup,
}

fn contract(message: impl Into<String>) -> LineageResolutionErrorV1 {
    LineageResolutionErrorV1::Contract(message.into())
}

fn count(value: usize, name: &str) -> Result<u64, LineageResolutionErrorV1> {
    u64::try_from(value).map_err(|_| contract(format!("lineage {name} count exceeds u64")))
}

pub(super) fn exact_kind(unchanged: bool) -> Result<LineageKindV1, LineageResolutionErrorV1> {
    match choose(if unchanged { 1 } else { 2 }, &[], 0, 0, 0)? {
        Decision::Unchanged => Ok(LineageKindV1::Unchanged),
        Decision::ExactChanged => Ok(LineageKindV1::StructuralContinuity),
        _ => Err(contract(
            "lineage choice contradicted an exact identity match",
        )),
    }
}

pub(super) fn choose(
    exact: u32,
    content: &[u8],
    prior_group: usize,
    current_group: usize,
    eligible_group: usize,
) -> Result<Decision, LineageResolutionErrorV1> {
    let prior_group = count(prior_group, "prior group")?;
    let current_group = count(current_group, "current group")?;
    let eligible_group = count(eligible_group, "eligible group")?;
    let mut chosen = [u64::MAX];
    // SAFETY: both slices outlive this synchronous call, and Blood writes at
    // most the single chosen slot borrowed here.
    let (status, trap) = unsafe {
        let status = td_choose_lineage(
            exact,
            content.as_ptr(),
            content.len(),
            prior_group,
            current_group,
            eligible_group,
            chosen.as_mut_ptr(),
            chosen.len(),
        );
        (status, blood_last_trap_code())
    };
    if trap != 0 {
        return Err(contract(format!("Blood lineage choice trapped ({trap})")));
    }
    match status {
        0 => Err(contract("Blood lineage choice refused input")),
        1 => Ok(Decision::None),
        2 => Ok(Decision::Unchanged),
        3 => Ok(Decision::ExactChanged),
        4 => Ok(Decision::Moved(selected(content.len(), chosen[0])?)),
        5 => Ok(Decision::Renamed(selected(content.len(), chosen[0])?)),
        6 => Ok(Decision::AmbiguousContent),
        7 => Ok(Decision::ContentOnly),
        8 => Ok(Decision::CountMismatch),
        9 => Ok(Decision::QualifiedStructure),
        10 => Ok(Decision::AmbiguousGroup),
        status => Err(contract(format!(
            "Blood lineage choice returned unknown status {status}"
        ))),
    }
}

fn selected(content_len: usize, chosen: u64) -> Result<usize, LineageResolutionErrorV1> {
    let selected = usize::try_from(chosen)
        .map_err(|_| contract("Blood lineage choice selected an unrepresentable index"))?;
    if selected >= content_len {
        return Err(contract(
            "Blood lineage choice selected an unknown content index",
        ));
    }
    Ok(selected)
}
