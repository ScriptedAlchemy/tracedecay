//! Index sealed module answers by the originating file and row.
//! File and row ordinals address the same buffer Blood fills.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;

use serde_json::Value;
use tracedecay_code_extraction::{TypeScriptReceiverV1, TypeScriptTypeRowV1};
use tracedecay_domain::{SymbolOccurrenceId, blank_json_comments};

use super::binding_facts::{
    BindingFact, BindingRequest, Charge, checkpoint_at, is_module_import_language,
    pack_typescript_facts, split_parent,
};
use super::module_facts::{needs_import_answers, pack_module_facts};
use super::resolution_view::{ResolutionFileV1, ResolutionMemoryChangeV1, reserve_resolution_vec};
use super::{CodeIndexExecutionControlV1, CodeIndexProductionErrorV1 as Error, checkpoint};
use crate::chunks::is_typescript_family;
use crate::lineage::LineageSymbolRecordV1;

// Exclusive ends. Each path precedes its key/value pairs in text, followed
// after the last file by the sorted, distinct module queries.
#[repr(C)]
struct TsUnit {
    index: u64,
    kind: u64,
    path: u64,
    values: u64,
}

#[repr(C)]
struct TsValue {
    kind: u64,
    key: u64,
    value: u64,
}

#[repr(C)]
struct TsQuery {
    path: u64,
    specifier: u64,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub(super) struct BindingAnswer {
    status: u64,
    pub(super) target: u64,
    pub(super) file: u64,
    symbol: u64,
}

impl BindingAnswer {
    pub(super) fn occurrence<T: ResolutionFileV1>(
        &self,
        files: &[T],
    ) -> Result<Option<SymbolOccurrenceId>, Error> {
        // The complete table is validated against this immutable file set before publication.
        if !matches!(self.status, 1 | 5) {
            return Ok(None);
        }
        Ok(Some(
            files[self.file as usize].binding()?.symbols()[self.symbol as usize]
                .occurrence
                .clone(),
        ))
    }

    pub(super) fn is_receiver(&self) -> bool {
        self.status >= 5
    }

    pub(super) fn missing_import(&self) -> bool {
        self.status == 3
    }

    pub(super) fn possible_receiver_gap(&self) -> bool {
        matches!(self.status, 0 | 7 | 8)
    }
}

unsafe extern "C" {
    fn td_ts_bindings(
        text: *const u8,
        text_len: usize,
        files: *const TsUnit,
        files_len: usize,
        values: *const TsValue,
        values_len: usize,
        queries: *const TsQuery,
        queries_len: usize,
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

#[derive(Default)]
struct Input {
    text: Vec<u8>,
    files: Vec<TsUnit>,
    values: Vec<TsValue>,
    queries: Vec<TsQuery>,
}

/// The extractor records each top-level pair as a const signature. Incomplete
/// or malformed pairs contribute no settings.
fn pair_value(
    symbols: &[Arc<LineageSymbolRecordV1>],
    key: &str,
    charge: &mut Charge<'_>,
) -> Result<Option<Value>, Error> {
    let Some(signature) = symbols
        .iter()
        .find(|symbol| symbol.kind == "const" && symbol.simple_name == key)
        .and_then(|symbol| symbol.signature.as_deref())
    else {
        return Ok(None);
    };
    let bytes = signature.len() + 2;
    charge(ResolutionMemoryChangeV1::Retain(bytes))?;
    let mut json = String::with_capacity(bytes);
    json.push('{');
    if signature.contains("//") || signature.contains("/*") {
        charge(ResolutionMemoryChangeV1::Retain(signature.len()))?;
        json.push_str(&blank_json_comments(signature));
        charge(ResolutionMemoryChangeV1::Release(signature.len()))?;
    } else {
        json.push_str(signature);
    }
    json.push('}');
    let value = serde_json::from_str::<Value>(&json)
        .ok()
        .and_then(|mut object| object.get_mut(key).map(Value::take));
    drop(json);
    charge(ResolutionMemoryChangeV1::Release(bytes))?;
    Ok(value)
}

impl Input {
    fn append(&mut self, value: &str, charge: &mut Charge<'_>) -> Result<u64, Error> {
        reserve_resolution_vec(&mut self.text, value.len(), charge)?;
        self.text.extend_from_slice(value.as_bytes());
        Ok(self.text.len() as u64)
    }

    fn setting(
        &mut self,
        kind: u64,
        key: &str,
        value: &str,
        charge: &mut Charge<'_>,
    ) -> Result<(), Error> {
        reserve_resolution_vec(&mut self.values, 1, charge)?;
        let key = self.append(key, charge)?;
        let value = self.append(value, charge)?;
        self.values.push(TsValue { kind, key, value });
        Ok(())
    }

    fn string_leaves(
        &mut self,
        kind: u64,
        key: &str,
        value: &Value,
        charge: &mut Charge<'_>,
    ) -> Result<(), Error> {
        fn visit(
            value: &Value,
            emit: &mut impl FnMut(&str) -> Result<(), Error>,
        ) -> Result<(), Error> {
            match value {
                Value::String(text) => emit(text),
                Value::Array(items) => items.iter().try_for_each(|item| visit(item, emit)),
                Value::Object(fields) => fields.values().try_for_each(|field| visit(field, emit)),
                _ => Ok(()),
            }
        }

        let first = self.values.len();
        visit(value, &mut |text| {
            if matches!(kind, 3 | 7) && self.values.len() != first {
                self.setting(0, "", text, charge)
            } else {
                self.setting(kind, key, text, charge)
            }
        })
    }

    fn package(
        &mut self,
        symbols: &[Arc<LineageSymbolRecordV1>],
        charge: &mut Charge<'_>,
    ) -> Result<(), Error> {
        if let Some(Value::String(name)) = pair_value(symbols, "name", charge)? {
            self.setting(1, "", &name, charge)?;
        }
        match pair_value(symbols, "exports", charge)? {
            Some(Value::Object(fields)) if fields.keys().any(|key| key.starts_with('.')) => {
                for (subpath, target) in &fields {
                    if subpath == "." {
                        self.string_leaves(2, "", target, charge)?;
                    } else if subpath.starts_with("./") {
                        self.string_leaves(3, subpath, target, charge)?;
                    }
                }
            }
            Some(other) => self.string_leaves(2, "", &other, charge)?,
            None => {}
        }
        for key in ["main", "module", "types", "typings", "source", "browser"] {
            if let Some(Value::String(entry)) = pair_value(symbols, key, charge)? {
                self.setting(2, "", &entry, charge)?;
            }
        }
        if let Some(Value::Object(scripts)) = pair_value(symbols, "scripts", charge)? {
            for script in scripts.values().filter_map(Value::as_str) {
                self.setting(4, "", script, charge)?;
            }
        }
        Ok(())
    }

    fn config(
        &mut self,
        symbols: &[Arc<LineageSymbolRecordV1>],
        charge: &mut Charge<'_>,
    ) -> Result<(), Error> {
        if let Some(extends) = pair_value(symbols, "extends", charge)? {
            self.string_leaves(5, "", &extends, charge)?;
        }
        let Some(options) = pair_value(symbols, "compilerOptions", charge)? else {
            return Ok(());
        };
        if let Some(Value::String(base)) = options.get("baseUrl") {
            self.setting(6, "", base, charge)?;
        }
        if let Some(Value::Object(paths)) = options.get("paths") {
            for (pattern, targets) in paths {
                self.string_leaves(7, pattern, targets, charge)?;
            }
        }
        for (kind, key) in [(8, "rootDir"), (9, "outDir")] {
            if let Some(Value::String(path)) = options.get(key) {
                self.setting(kind, "", path, charge)?;
            }
        }
        for (kind, key) in [(10, "noEmit"), (11, "emitDeclarationOnly")] {
            if let Some(Value::Bool(true)) = options.get(key) {
                self.setting(kind, "", "", charge)?;
            }
        }
        Ok(())
    }

    fn pack<T: ResolutionFileV1>(
        files: &[T],
        keys: &[(&str, &str)],
        charge: &mut Charge<'_>,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<Self, Error> {
        let mut input = Self::default();
        for (index, file) in files.iter().enumerate() {
            checkpoint_at(index, control)?;
            let path = file.logical_path();
            let kind = match file.language() {
                language if is_typescript_family(language) => 0,
                "json" => match split_parent(path).1 {
                    "package.json" => 1,
                    "jsconfig.json" => 2,
                    name if name.starts_with("tsconfig") && name.ends_with(".json") => 2,
                    _ => continue,
                },
                _ => continue,
            };
            reserve_resolution_vec(&mut input.files, 1, charge)?;
            let path = input.append(path, charge)?;
            if kind == 1 {
                input.package(file.binding()?.symbols(), charge)?;
            } else if kind == 2 {
                input.config(file.binding()?.symbols(), charge)?;
            }
            input.files.push(TsUnit {
                index: index as u64,
                kind,
                path,
                values: input.values.len() as u64,
            });
        }
        reserve_resolution_vec(&mut input.queries, keys.len(), charge)?;
        for (index, &(path, specifier)) in keys.iter().enumerate() {
            checkpoint_at(index, control)?;
            let path = input.append(path, charge)?;
            let specifier = input.append(specifier, charge)?;
            input.queries.push(TsQuery { path, specifier });
        }
        Ok(input)
    }

    fn resolve(
        &self,
        group: Group,
        words: &[u8],
        facts: &[BindingFact],
        answers: &mut [BindingAnswer],
        charge: &mut Charge<'_>,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<(), Error> {
        const { assert!(size_of::<usize>() == size_of::<u64>()) };
        let mut context = ResolutionContext {
            charge,
            control,
            peak_bytes: 0,
            failure: None,
        };
        // SAFETY: Blood borrows the repr(C) tables and callback context
        // synchronously and writes only to the disjoint answer slice.
        let (status, trap) = unsafe {
            let address = std::ptr::from_mut(&mut context) as usize;
            let status = match group {
                Group::Modules => td_module_bindings(
                    words.as_ptr(),
                    words.len(),
                    facts.as_ptr(),
                    facts.len(),
                    answers.as_mut_ptr(),
                    answers.len(),
                    address,
                    check,
                ),
                Group::TypeScript => td_ts_bindings(
                    self.text.as_ptr(),
                    self.text.len(),
                    self.files.as_ptr(),
                    self.files.len(),
                    self.values.as_ptr(),
                    self.values.len(),
                    self.queries.as_ptr(),
                    self.queries.len(),
                    words.as_ptr(),
                    words.len(),
                    facts.as_ptr(),
                    facts.len(),
                    answers.as_mut_ptr(),
                    answers.len(),
                    address,
                    check,
                ),
            };
            (status, blood_last_trap_code())
        };
        if let Some(error) = context.failure {
            return Err(error);
        }
        if status != 1 || trap != 0 {
            return Err(Error::Contract(format!(
                "{group:?} binding resolution failed (status {status}, trap {trap})"
            )));
        }
        Ok(())
    }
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
    pub(super) fn references<T: ResolutionFileV1>(
        files: &[T],
        group: Group,
        charge: &mut Charge<'_>,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<Self, Error> {
        Self::resolve(files, group, BindingRequest::References, charge, control)
    }
    pub(super) fn imports<T: ResolutionFileV1>(
        files: &[T],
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

    fn resolve<T: ResolutionFileV1>(
        files: &[T],
        group: Group,
        request: BindingRequest,
        charge: &mut Charge<'_>,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<Self, Error> {
        let mut offsets = Vec::new();
        let mut count = 0_usize;
        for (index, file) in files.iter().enumerate() {
            checkpoint_at(index, control)?;
            let language = file.language();
            let included = match group {
                Group::TypeScript => is_typescript_family(language),
                Group::Modules if request == BindingRequest::Imports => language == "python",
                Group::Modules => is_module_import_language(language),
            };
            if !included {
                continue;
            }
            let facts = file.binding()?;
            // Interface matching consumes Go imports even in files without calls.
            let imports = if needs_import_answers(facts, request == BindingRequest::Imports) {
                facts.imports().len()
            } else {
                0
            };
            let length = if request == BindingRequest::References {
                facts.unresolved_references().len()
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
                    Input::default().resolve(
                        group,
                        &words,
                        &facts,
                        &mut answers,
                        &mut charge_temp,
                        control,
                    )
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

    fn validate<T: ResolutionFileV1>(
        &self,
        files: &[T],
        group: Group,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<(), Error> {
        for rows in &self.offsets {
            let file = rows.file;
            let compatible = |id: u64| {
                files.get(id as usize).filter(|candidate| match group {
                    Group::TypeScript => is_typescript_family(candidate.language()),
                    Group::Modules => candidate.language() == files[file].language(),
                })
            };
            for (ordinal, answer) in self.answers[rows.start..rows.end].iter().enumerate() {
                let index = rows.start + ordinal;
                checkpoint_at(index, control)?;
                let valid_target = if group == Group::Modules {
                    if index < rows.references {
                        matches!(answer.status, 1 | 3)
                            && (answer.target == UNRESOLVED || compatible(answer.target).is_some())
                            && (files[file].language() != "go" || answer.status == 3)
                    } else {
                        matches!(answer.status, 0 | 1 | 3) && answer.target == UNRESOLVED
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
                        Some(file) => (answer.symbol as usize) < file.binding()?.symbols().len(),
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

fn resolve_typescript<T: ResolutionFileV1>(
    files: &[T],
    request: BindingRequest,
    answers: &mut [BindingAnswer],
    charge: &mut Charge<'_>,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<(), Error> {
    let mut keys = Vec::new();
    for (index, file) in files.iter().enumerate() {
        checkpoint_at(index, control)?;
        if !is_typescript_family(file.language()) {
            continue;
        }
        let facts = file.binding()?;
        reserve_resolution_vec(&mut keys, facts.imports().len(), charge)?;
        for (index, binding) in facts.imports().iter().enumerate() {
            checkpoint_at(index, control)?;
            keys.push((
                binding.logical_path.as_str(),
                binding.module_specifier.as_str(),
            ));
        }
        if request == BindingRequest::Imports {
            continue;
        }
        for (index, row) in facts.typescript_types().iter().enumerate() {
            checkpoint_at(index, control)?;
            if let TypeScriptTypeRowV1::ReceiverCall {
                receiver:
                    TypeScriptReceiverV1::ModuleExport {
                        module_specifier, ..
                    },
                ..
            } = &row.row
            {
                reserve_resolution_vec(&mut keys, 1, charge)?;
                keys.push((file.logical_path(), module_specifier.as_str()));
            }
        }
    }
    checkpoint(control)?;
    keys.sort_unstable();
    keys.dedup();
    checkpoint(control)?;
    let input = if keys.is_empty() {
        Input::default()
    } else {
        Input::pack(files, &keys, charge, control)?
    };
    let mut words = Vec::new();
    let mut facts = Vec::new();
    pack_typescript_facts(
        files, request, &keys, &mut words, &mut facts, charge, control,
    )?;
    input.resolve(Group::TypeScript, &words, &facts, answers, charge, control)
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
