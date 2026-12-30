//! Pack sealed TypeScript imports and JSON manifest facts for one Blood call.
//! Only the targets for distinct (importer, raw specifier) pairs survive it.

use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;

use serde_json::Value;
use tracedecay_code_extraction::{TypeScriptReceiverV1, TypeScriptTypeRowV1};
use tracedecay_domain::blank_json_comments;

use super::module_resolution::split_parent;
use super::resolution_view::{
    ResolutionFileV1, ResolutionMemoryChangeV1, reserve_resolution_map, reserve_resolution_vec,
};
use super::{
    CodeIndexExecutionControlV1, CodeIndexProductionErrorV1 as Error,
    UninterruptibleCodeIndexControlV1, checkpoint,
};
use crate::chunks::is_typescript_family;
use crate::lineage::LineageSymbolRecordV1;

/// Where a specifier lands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ModuleTargetV1 {
    File(usize),
    External,
    Unresolved,
}

type Charge<'a> = dyn FnMut(ResolutionMemoryChangeV1) -> Result<(), Error> + 'a;

// Exclusive ends. Each path precedes its key/value pairs in text, followed
// after the last file by the queries in answer order.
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

unsafe extern "C" {
    fn td_ts_modules(
        text: *const u8,
        text_len: usize,
        files: *const TsUnit,
        files_len: usize,
        values: *const TsValue,
        values_len: usize,
        queries: *const TsQuery,
        queries_len: usize,
        answers: *mut u64,
        answers_len: usize,
        context: usize,
        check: unsafe extern "C" fn(usize, u64) -> u32,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

const EXTERNAL: u64 = u64::MAX;
const UNRESOLVED: u64 = u64::MAX - 1;
const UNWRITTEN: u64 = u64::MAX - 2;

struct ResolutionContext<'a> {
    charge: &'a mut Charge<'a>,
    control: &'a dyn CodeIndexExecutionControlV1,
    failure: Option<Error>,
}

unsafe extern "C" fn check(context: usize, bytes: u64) -> u32 {
    // SAFETY: Blood calls serially with the context borrowed for this resolution.
    let context = unsafe { &mut *(context as *mut ResolutionContext<'_>) };
    if context.failure.is_some() {
        return 0;
    }
    let result = catch_unwind(AssertUnwindSafe(|| {
        if bytes == 0 {
            checkpoint(context.control)
        } else {
            (context.charge)(ResolutionMemoryChangeV1::Retain(bytes as usize))
        }
    }));
    context.failure = match result {
        Ok(result) => result.err(),
        Err(_) => Some(Error::Contract(
            "TypeScript module callback panicked".into(),
        )),
    };
    u32::from(context.failure.is_none())
}

fn checkpoint_at(index: usize, control: &dyn CodeIndexExecutionControlV1) -> Result<(), Error> {
    if index.is_multiple_of(64) {
        checkpoint(control)?;
    }
    Ok(())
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
        answers: &mut [u64],
        charge: &mut Charge<'_>,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<(), Error> {
        const { assert!(size_of::<usize>() == size_of::<u64>()) };
        let mut context = ResolutionContext {
            charge,
            control,
            failure: None,
        };
        // SAFETY: Blood borrows the repr(C) tables and callback context
        // synchronously and writes one slot per query in the disjoint answers.
        let (status, trap) = unsafe {
            let status = td_ts_modules(
                self.text.as_ptr(),
                self.text.len(),
                self.files.as_ptr(),
                self.files.len(),
                self.values.as_ptr(),
                self.values.len(),
                self.queries.as_ptr(),
                self.queries.len(),
                answers.as_mut_ptr(),
                answers.len(),
                std::ptr::from_mut(&mut context) as usize,
                check,
            );
            (status, blood_last_trap_code())
        };
        if let Some(error) = context.failure {
            return Err(error);
        }
        if status != 1 || trap != 0 {
            return Err(Error::Contract(format!(
                "TypeScript module resolution failed (status {status}, trap {trap})"
            )));
        }
        Ok(())
    }
}

type QueryKeys<'a> = Vec<(&'a str, &'a str)>;
type SpecifierTargets = Vec<(Box<str>, ModuleTargetV1)>;

pub(super) struct TypeScriptModuleIndexV1 {
    targets: HashMap<Box<str>, SpecifierTargets>,
}

impl TypeScriptModuleIndexV1 {
    pub(super) fn new<T: ResolutionFileV1>(files: &[T]) -> Result<Self, Error> {
        Self::new_charged(files, &mut |_| Ok(()), &UninterruptibleCodeIndexControlV1)
    }

    pub(super) fn new_charged<T: ResolutionFileV1>(
        files: &[T],
        charge: &mut Charge<'_>,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<Self, Error> {
        let mut temporary = 0;
        let queries = resolve_queries(
            files,
            &mut |change| change.apply_with(&mut temporary, |_| charge(change)),
            control,
        );
        let result = queries.and_then(|(keys, answers)| {
            let mut targets = HashMap::new();
            let mut answers = answers.into_iter();
            for group in keys.chunk_by(|a, b| a.0 == b.0) {
                let path = group[0].0;
                let mut rows = Vec::new();
                reserve_resolution_vec(&mut rows, group.len(), charge)?;
                for (index, &(_, specifier)) in group.iter().enumerate() {
                    checkpoint_at(index, control)?;
                    let target = match answers.next() {
                        Some(EXTERNAL) => ModuleTargetV1::External,
                        Some(UNRESOLVED) => ModuleTargetV1::Unresolved,
                        Some(id) if files.get(id as usize).is_some_and(|file| {
                            is_typescript_family(file.language())
                        }) => ModuleTargetV1::File(id as usize),
                        invalid => return Err(Error::Contract(format!(
                            "invalid TypeScript module answer {invalid:?} for {path:?}, {specifier:?}"
                        ))),
                    };
                    charge(ResolutionMemoryChangeV1::Retain(specifier.len()))?;
                    rows.push((Box::from(specifier), target));
                }
                reserve_resolution_map(&mut targets, charge)?;
                charge(ResolutionMemoryChangeV1::Retain(path.len()))?;
                targets.insert(Box::from(path), rows);
            }
            Ok(Self { targets })
        });
        let released = if temporary == 0 {
            Ok(())
        } else {
            charge(ResolutionMemoryChangeV1::Release(temporary))
        };
        let index = result?;
        released?;
        Ok(index)
    }

    pub(super) fn resolve_specifier(
        &self,
        from_path: &str,
        specifier: &str,
    ) -> Result<ModuleTargetV1, Error> {
        self.targets
            .get(from_path)
            .and_then(|rows| {
                rows.binary_search_by(|(key, _)| key.as_ref().cmp(specifier))
                    .ok()
                    .map(|index| rows[index].1)
            })
            .ok_or_else(|| {
                Error::Contract(format!(
                    "missing TypeScript module query for {from_path:?}, {specifier:?}"
                ))
            })
    }
}

fn resolve_queries<'a, T: ResolutionFileV1>(
    files: &'a [T],
    charge: &mut Charge<'_>,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<(QueryKeys<'a>, Vec<u64>), Error> {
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
    if keys.is_empty() {
        return Ok((keys, Vec::new()));
    }
    checkpoint(control)?;
    keys.sort_unstable();
    keys.dedup();
    checkpoint(control)?;
    let mut answers = Vec::new();
    reserve_resolution_vec(&mut answers, keys.len(), charge)?;
    answers.resize(keys.len(), UNWRITTEN);
    let mut packed_bytes = 0;
    let mut charge_packed =
        |change: ResolutionMemoryChangeV1| change.apply_with(&mut packed_bytes, |_| charge(change));
    let input = Input::pack(files, &keys, &mut charge_packed, control)?;
    let result = input.resolve(&mut answers, &mut charge_packed, control);
    drop(input);
    let released = charge(ResolutionMemoryChangeV1::Release(packed_bytes));
    result?;
    released?;
    Ok((keys, answers))
}
