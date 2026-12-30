//! Index sealed module answers by the originating file and row.
//! File and row ordinals address the same buffer Blood fills.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;

use tracedecay_domain::SymbolOccurrenceId;

use super::binding_facts::{
    BindingFact, BindingRequest, Charge, checkpoint_at, is_module_import_language,
    pack_typescript_facts, push_fact, split_parent,
};
use super::module_facts::{needs_import_answers, pack_module_facts};
use super::resolution_view::{ResolutionMemoryChangeV1, reserve_resolution_vec};
use super::{CodeIndexExecutionControlV1, CodeIndexProductionErrorV1 as Error, checkpoint};
use crate::chunks::{IndexedFileV1, is_typescript_family};

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub(super) struct BindingAnswer {
    status: u64,
    pub(super) target: u64,
    pub(super) file: u64,
    symbol: u64,
}

impl BindingAnswer {
    pub(super) fn occurrence(
        &self,
        files: &[Arc<IndexedFileV1>],
    ) -> Result<Option<SymbolOccurrenceId>, Error> {
        // The complete table is validated against this immutable file set before publication.
        if !matches!(self.status, 1 | 5) {
            return Ok(None);
        }
        Ok(Some(
            files[self.file as usize].symbols[self.symbol as usize]
                .occurrence
                .clone(),
        ))
    }

    pub(super) fn is_receiver(&self) -> bool {
        self.status >= 5
    }
}

unsafe extern "C" {
    fn td_ts_bindings(
        manifest_words: *const u8,
        manifest_words_len: usize,
        manifests: *const BindingFact,
        manifests_len: usize,
        words: *const u8,
        words_len: usize,
        facts: *const BindingFact,
        facts_len: usize,
        answers: *mut BindingAnswer,
        answers_len: usize,
        context: usize,
        check: unsafe extern "C" fn(usize, u64) -> u32,
    ) -> u32;
    fn td_module_bindings(
        words: *const u8,
        words_len: usize,
        facts: *const BindingFact,
        facts_len: usize,
        answers: *mut BindingAnswer,
        answers_len: usize,
        context: usize,
        check: unsafe extern "C" fn(usize, u64) -> u32,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

const EXTERNAL: u64 = u64::MAX;
const UNRESOLVED: u64 = u64::MAX - 1;
const UNWRITTEN: BindingAnswer = BindingAnswer {
    status: u64::MAX,
    target: u64::MAX,
    file: u64::MAX,
    symbol: u64::MAX,
};

struct ResolutionContext<'a> {
    charge: &'a mut Charge<'a>,
    control: &'a dyn CodeIndexExecutionControlV1,
    peak_bytes: usize,
    failure: Option<Error>,
}

unsafe extern "C" fn check(context: usize, bytes: u64) -> u32 {
    // SAFETY: Blood calls serially with the context borrowed for this resolution.
    let context = unsafe { &mut *(context as *mut ResolutionContext<'_>) };
    if context.failure.is_some() {
        return 0;
    }
    let result = catch_unwind(AssertUnwindSafe(|| {
        let bytes = bytes as usize;
        if bytes == 0 {
            return checkpoint(context.control);
        }
        if bytes > context.peak_bytes {
            (context.charge)(ResolutionMemoryChangeV1::Retain(bytes - context.peak_bytes))?;
            context.peak_bytes = bytes;
        }
        Ok(())
    }));
    context.failure = match result {
        Ok(result) => result.err(),
        Err(_) => Some(Error::Contract("module binding callback panicked".into())),
    };
    u32::from(context.failure.is_none())
}

/// Run one synchronous Blood export with the callback context it borrows.
fn call_blood(
    operation: &str,
    charge: &mut Charge<'_>,
    control: &dyn CodeIndexExecutionControlV1,
    export: impl FnOnce(usize) -> u32,
) -> Result<(), Error> {
    const { assert!(size_of::<usize>() == size_of::<u64>()) };
    let mut context = ResolutionContext {
        charge,
        control,
        peak_bytes: 0,
        failure: None,
    };
    let status = export(std::ptr::from_mut(&mut context) as usize);
    // SAFETY: This reads the trap of the export that just returned on this thread.
    let trap = unsafe { blood_last_trap_code() };
    if let Some(error) = context.failure {
        return Err(error);
    }
    if status != 1 || trap != 0 {
        return Err(Error::Contract(format!(
            "{operation} failed (status {status}, trap {trap})"
        )));
    }
    Ok(())
}

/// Top-level pairs that Blood reads from a compiler configuration and a
/// package manifest. Entry points keep this order when Blood probes them.
const SETTING_KEYS: [&[&str]; 2] = [
    &["extends", "compilerOptions"],
    &[
        "name", "exports", "main", "module", "types", "typings", "source", "browser", "scripts",
    ],
];

/// One path row per manifest, then the source text of each pair it declares.
/// The extractor records a top-level pair as the signature of a const.
fn pack_manifests(
    files: &[Arc<IndexedFileV1>],
    words: &mut Vec<u8>,
    facts: &mut Vec<BindingFact>,
    charge: &mut Charge<'_>,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<(), Error> {
    let mut push = |tag, fields: [&str; 4], package| {
        push_fact(words, facts, tag, fields, [package, 0, 0], charge, control)
    };
    for (index, file) in files.iter().enumerate() {
        checkpoint_at(index, control)?;
        if file.language.as_str() != "json" {
            continue;
        }
        let path = file.logical_path.as_str();
        let package = match split_parent(path).1 {
            "package.json" => 1,
            "jsconfig.json" => 0,
            name if name.starts_with("tsconfig") && name.ends_with(".json") => 0,
            _ => continue,
        };
        push(0, [path, "", "", ""], package)?;
        for key in SETTING_KEYS[package as usize] {
            let pair = file
                .symbols
                .iter()
                .find(|symbol| symbol.kind == "const" && symbol.simple_name == *key)
                .and_then(|symbol| symbol.signature.as_deref());
            if let Some(pair) = pair {
                push(1, [key, pair, "", ""], 0)?;
            }
        }
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Group {
    TypeScript,
    Modules,
}

struct FileAnswers {
    file: usize,
    start: usize,
    references: usize,
    end: usize,
}

pub(super) struct BindingIndex {
    offsets: Vec<FileAnswers>,
    answers: Vec<BindingAnswer>,
}

impl BindingIndex {
    pub(super) fn references(
        files: &[Arc<IndexedFileV1>],
        group: Group,
        charge: &mut Charge<'_>,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<Self, Error> {
        Self::resolve(files, group, BindingRequest::References, charge, control)
    }
    pub(super) fn imports(
        files: &[Arc<IndexedFileV1>],
        group: Group,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<Self, Error> {
        Self::resolve(
            files,
            group,
            BindingRequest::Imports,
            &mut |_| Ok(()),
            control,
        )
    }

    fn resolve(
        files: &[Arc<IndexedFileV1>],
        group: Group,
        request: BindingRequest,
        charge: &mut Charge<'_>,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<Self, Error> {
        let mut offsets = Vec::new();
        let mut count = 0_usize;
        for (index, file) in files.iter().enumerate() {
            checkpoint_at(index, control)?;
            let language = file.language.as_str();
            let included = match group {
                Group::TypeScript => is_typescript_family(language),
                Group::Modules if request == BindingRequest::Imports => language == "python",
                Group::Modules => is_module_import_language(language),
            };
            if !included {
                continue;
            }
            // Interface matching consumes Go imports even in files without calls.
            let imports = if needs_import_answers(file, request == BindingRequest::Imports) {
                file.imports.len()
            } else {
                0
            };
            let length = if request == BindingRequest::References {
                file.unresolved_references.len()
            } else {
                0
            };
            if imports == 0 && length == 0 {
                continue;
            }
            let overflow = || Error::Contract("module answer count overflowed".into());
            let references = count.checked_add(imports).ok_or_else(overflow)?;
            let end = references.checked_add(length).ok_or_else(overflow)?;
            reserve_resolution_vec(&mut offsets, 1, charge)?;
            offsets.push(FileAnswers {
                file: index,
                start: count,
                references,
                end,
            });
            count = end;
        }
        let mut answers = Vec::new();
        if count == 0 {
            return Ok(Self { offsets, answers });
        }
        reserve_resolution_vec(&mut answers, count, charge)?;
        answers.resize(count, UNWRITTEN);
        let mut temporary = 0;
        let result = {
            let mut charge_temp = |change: ResolutionMemoryChangeV1| {
                change.apply_with(&mut temporary, |_| charge(change))
            };
            match group {
                Group::TypeScript => {
                    resolve_typescript(files, request, &mut answers, &mut charge_temp, control)
                }
                Group::Modules => (|| {
                    let mut words = Vec::new();
                    let mut facts = Vec::new();
                    pack_module_facts(
                        files,
                        request == BindingRequest::Imports,
                        &mut words,
                        &mut facts,
                        &mut charge_temp,
                        control,
                    )?;
                    call_blood("module binding", &mut charge_temp, control, |context| {
                        // SAFETY: Blood borrows the repr(C) tables synchronously
                        // and writes only to the disjoint answer slice.
                        unsafe {
                            td_module_bindings(
                                words.as_ptr(),
                                words.len(),
                                facts.as_ptr(),
                                facts.len(),
                                answers.as_mut_ptr(),
                                answers.len(),
                                context,
                                check,
                            )
                        }
                    })
                })(),
            }
        };
        let released = if temporary == 0 {
            Ok(())
        } else {
            charge(ResolutionMemoryChangeV1::Release(temporary))
        };
        result?;
        released?;
        let index = Self { offsets, answers };
        index.validate(files, group, control)?;
        Ok(index)
    }

    fn validate(
        &self,
        files: &[Arc<IndexedFileV1>],
        group: Group,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<(), Error> {
        for rows in &self.offsets {
            let file = rows.file;
            let compatible = |id: u64| {
                files.get(id as usize).filter(|candidate| match group {
                    Group::TypeScript => is_typescript_family(candidate.language.as_str()),
                    Group::Modules => candidate.language.as_str() == files[file].language.as_str(),
                })
            };
            for (ordinal, answer) in self.answers[rows.start..rows.end].iter().enumerate() {
                let index = rows.start + ordinal;
                checkpoint_at(index, control)?;
                let valid_target = if group == Group::Modules {
                    if index < rows.references {
                        matches!(answer.status, 1 | 3)
                            && (answer.target == UNRESOLVED || compatible(answer.target).is_some())
                            && (files[file].language.as_str() != "go" || answer.status == 3)
                    } else {
                        answer.status <= 1 && answer.target == UNRESOLVED
                    }
                } else if index < rows.references {
                    match answer.target {
                        EXTERNAL => matches!(answer.status, 2 | 3),
                        UNRESOLVED => answer.status == 3,
                        target => matches!(answer.status, 1 | 3) && compatible(target).is_some(),
                    }
                } else {
                    answer.status <= 8 && answer.target == UNRESOLVED
                };
                let valid_symbol = if matches!(answer.status, 1 | 5) {
                    match compatible(answer.file) {
                        Some(file) => (answer.symbol as usize) < file.symbols.len(),
                        None => false,
                    }
                } else {
                    answer.file == u64::MAX && answer.symbol == u64::MAX
                };
                if !valid_target || !valid_symbol {
                    return Err(Error::Contract(format!(
                        "invalid {group:?} answer {answer:?} at slot {index} for file {file}"
                    )));
                }
            }
        }
        Ok(())
    }

    pub(super) fn import(&self, file: usize, ordinal: usize) -> Result<BindingAnswer, Error> {
        self.answer(file, ordinal, |rows| rows.start..rows.references)
    }
    pub(super) fn reference(&self, file: usize, ordinal: usize) -> Result<BindingAnswer, Error> {
        self.answer(file, ordinal, |rows| rows.references..rows.end)
    }
    fn answer(
        &self,
        file: usize,
        ordinal: usize,
        range: impl FnOnce(&FileAnswers) -> std::ops::Range<usize>,
    ) -> Result<BindingAnswer, Error> {
        self.offsets
            .binary_search_by_key(&file, |rows| rows.file)
            .ok()
            .and_then(|i| self.answers[range(&self.offsets[i])].get(ordinal))
            .copied()
            .ok_or_else(|| {
                Error::Contract(format!("missing module answer {ordinal} for file {file}"))
            })
    }
}

fn resolve_typescript(
    files: &[Arc<IndexedFileV1>],
    request: BindingRequest,
    answers: &mut [BindingAnswer],
    charge: &mut Charge<'_>,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<(), Error> {
    let mut words = Vec::new();
    let mut facts = Vec::new();
    // Manifests matter only when some row names a module.
    let mut manifest_words = Vec::new();
    let mut manifests = Vec::new();
    if pack_typescript_facts(files, request, &mut words, &mut facts, charge, control)? {
        pack_manifests(files, &mut manifest_words, &mut manifests, charge, control)?;
    }
    call_blood("TypeScript binding", charge, control, |context| {
        // SAFETY: Blood borrows the repr(C) tables synchronously and writes
        // only to the disjoint answer slice.
        unsafe {
            td_ts_bindings(
                manifest_words.as_ptr(),
                manifest_words.len(),
                manifests.as_ptr(),
                manifests.len(),
                words.as_ptr(),
                words.len(),
                facts.as_ptr(),
                facts.len(),
                answers.as_mut_ptr(),
                answers.len(),
                context,
                check,
            )
        }
    })
}

#[cfg(test)]
mod tests {
    use super::{Error, ResolutionContext, ResolutionMemoryChangeV1, check};
    use crate::production::UninterruptibleCodeIndexControlV1;

    #[test]
    fn sequential_stages_share_the_peak_budget_and_preserve_refusal() {
        let mut live = 0;
        let mut charge = |change: ResolutionMemoryChangeV1| {
            change.apply_with(&mut live, |next| {
                if next > 128 {
                    return Err(Error::ResidentMemoryRefused("stage budget".into()));
                }
                Ok(())
            })
        };
        let mut context = ResolutionContext {
            charge: &mut charge,
            control: &UninterruptibleCodeIndexControlV1,
            peak_bytes: 0,
            failure: None,
        };
        let address = std::ptr::from_mut(&mut context) as usize;
        // SAFETY: The callbacks use this live context serially.
        unsafe {
            for bytes in [8, 96, 64, 0, 128, 128] {
                assert_eq!(check(address, bytes), 1);
            }
            assert_eq!(check(address, 129), 0);
            assert_eq!(check(address, 0), 0);
        }
        assert!(matches!(
            context.failure,
            Some(Error::ResidentMemoryRefused(_))
        ));
        assert_eq!(live, 128);
    }
}
