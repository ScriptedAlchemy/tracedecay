//! Lend one ordered bucket of same-file candidates to Blood.

use std::collections::HashMap;

use tracedecay_code_extraction::is_test_framework_call_signature;
use tracedecay_domain::{NodeKind, SourceSpan, UnresolvedRef};

use super::{
    ChunkingFailureV1, SymbolRow, encloses_in_function_scope, is_module_constant,
    is_typescript_family, reference_target_kind_is_compatible,
};

const RUST: u32 = 1;
const JAVA: u32 = 2;
const TYPESCRIPT: u32 = 4;

#[repr(C)]
struct LocalTarget {
    group: u64,
    flags: u64,
}

unsafe extern "C" {
    fn td_local_targets(
        language: u32,
        facts: u32,
        targets: *const LocalTarget,
        targets_len: usize,
        keep: *mut u8,
        keep_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Selection {
    Unbound,
    Ambiguous,
    Bound,
}

#[derive(Default)]
pub(super) struct Scratch<'a> {
    groups: HashMap<(&'a str, &'a str), u64>,
    targets: Vec<LocalTarget>,
    keep: Vec<u8>,
}

impl<'a> Scratch<'a> {
    pub(super) fn select(
        &mut self,
        language: &str,
        facts: u32,
        reference: &UnresolvedRef,
        candidates: &[&'a SymbolRow],
        symbols: &[SymbolRow],
        from: Option<SourceSpan>,
    ) -> Result<Selection, ChunkingFailureV1> {
        let language = match language {
            "rust" => RUST,
            "java" => JAVA,
            "swift" => 3,
            name if is_typescript_family(name) => TYPESCRIPT,
            "python" => 5,
            "go" | "php" => 6,
            _ => 0,
        };
        // Only Rust compares group equality across candidates. Assign ranks
        // before filtering so non-adjacent variants share the same identity.
        let rank_groups = language == RUST && candidates.len() > 1;
        self.groups.clear();
        self.targets.clear();
        self.targets.extend(candidates.iter().map(|&target| {
            let group = if rank_groups {
                let key = (target.qualified_name.as_str(), target.kind.as_str());
                let next = self.groups.len() as u64;
                *self.groups.entry(key).or_insert(next)
            } else {
                0
            };
            LocalTarget {
                group,
                flags: target_flags(language, reference, target, symbols, from),
            }
        }));
        self.keep.clear();
        self.keep.resize(candidates.len(), u8::MAX);
        // SAFETY: Blood borrows both disjoint slices synchronously. The trap
        // accessor reads the result of this call on the same thread.
        let (status, trap) = unsafe {
            let status = td_local_targets(
                language,
                facts,
                self.targets.as_ptr(),
                self.targets.len(),
                self.keep.as_mut_ptr(),
                self.keep.len(),
            );
            (status, blood_last_trap_code())
        };
        decode(status, trap, &self.keep).inspect_err(|_| self.keep.clear())
    }

    pub(super) fn selected(&self, index: usize) -> bool {
        self.keep.get(index) == Some(&1)
    }
}

fn target_flags(
    language: u32,
    reference: &UnresolvedRef,
    target: &SymbolRow,
    symbols: &[SymbolRow],
    from: Option<SourceSpan>,
) -> u64 {
    let kind = match NodeKind::from_str(&target.kind) {
        Some(
            NodeKind::Method
            | NodeKind::StructMethod
            | NodeKind::AbstractMethod
            | NodeKind::Constructor,
        ) => 4,
        Some(NodeKind::Struct) => 8,
        Some(NodeKind::Function) => 64,
        _ => 0,
    };
    let compatible = reference_target_kind_is_compatible(reference.reference_kind, &target.kind);
    let mut flags = kind | u64::from(compatible) | (u64::from(target.arity.is_some()) << 4);
    if language == TYPESCRIPT {
        let module_constant = is_module_constant(&target.kind, &target.qualified_name);
        let test_call = target
            .signature
            .as_deref()
            .is_some_and(is_test_framework_call_signature);
        let enclosing = from.is_some_and(|span| encloses_in_function_scope(symbols, target, span));
        flags |= (u64::from(module_constant) << 1)
            | (u64::from(test_call) << 7)
            | (u64::from(enclosing) << 8);
    } else if language == JAVA {
        let incompatible_arity = reference
            .argument_count
            .zip(target.arity)
            .is_some_and(|(arguments, arity)| !arity.accepts(arguments));
        flags |= u64::from(incompatible_arity) << 5;
    }
    flags
}

fn decode(status: u32, trap: i32, keep: &[u8]) -> Result<Selection, ChunkingFailureV1> {
    if trap != 0 || !(1..=3).contains(&status) {
        return Err(ChunkingFailureV1::Contract(format!(
            "Blood local target selection failed (status {status}, trap {trap})"
        )));
    }
    if keep.iter().any(|&byte| byte > 1) {
        return Err(ChunkingFailureV1::Contract(
            "Blood emitted an invalid local target mask".into(),
        ));
    }
    match (status, keep.contains(&1)) {
        (1, false) => Ok(Selection::Unbound),
        (2, false) if !keep.is_empty() => Ok(Selection::Ambiguous),
        (3, true) => Ok(Selection::Bound),
        _ => Err(ChunkingFailureV1::Contract(
            "Blood local target mask disagrees with selection".into(),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::{ChunkingFailureV1, Selection, decode};

    #[test]
    fn only_complete_masks_consistent_with_the_decision_can_bind() {
        assert_eq!(decode(3, 0, &[1, 0]), Ok(Selection::Bound));
        for result in [
            decode(3, 0, &[1, u8::MAX]),
            decode(3, 0, &[0, 0]),
            decode(2, 0, &[0, 1]),
            decode(1, 0, &[1, 0]),
            decode(3, 1, &[1, 0]),
        ] {
            assert!(matches!(result, Err(ChunkingFailureV1::Contract(_))));
        }
    }
}
