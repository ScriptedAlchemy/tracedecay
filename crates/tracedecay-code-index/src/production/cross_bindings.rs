//! Materialize ordinal answers against the same generation that supplied the
//! facts. One site may bind several cfg variants in a single file.
use std::panic::{AssertUnwindSafe, catch_unwind};

use tracedecay_domain::RelationEdgeKindV1;

use super::binding_facts::{
    BindingFact, Charge, checkpoint_at, is_module_import_language, pack_import, push_fact,
};
use super::resolution_view::{ResolutionFileV1, ResolutionMemoryChangeV1, reserve_resolution_vec};
use super::{CodeIndexExecutionControlV1, CodeIndexProductionErrorV1 as Error, checkpoint};
use crate::chunks::{CROSS_FILE_REFERENCE_BLOCKLIST, is_typescript_family, relation_target_mask};

unsafe extern "C" {
    fn td_cross_bindings(
        words: *const u8,
        words_len: usize,
        facts: *const BindingFact,
        facts_len: usize,
        context: usize,
        check: unsafe extern "C" fn(usize, u64) -> u32,
        emit: unsafe extern "C" fn(usize, usize, usize, usize, usize) -> u32,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

struct Hit {
    key: (usize, usize),
    target: Option<(usize, usize)>,
}

#[derive(Default)]
pub(super) struct CrossBindings(Vec<Hit>);

struct Sink<'a> {
    output: &'a mut Vec<Hit>,
    charge: &'a mut Charge<'a>,
    control: &'a dyn CodeIndexExecutionControlV1,
    workspace: usize,
    failure: Option<Error>,
}

impl Sink<'_> {
    fn guard(&mut self, f: impl FnOnce(&mut Self) -> Result<(), Error>) -> u32 {
        if self.failure.is_some() {
            return 0;
        }
        self.failure = match catch_unwind(AssertUnwindSafe(|| f(self))) {
            Ok(result) => result.err(),
            Err(_) => Some(Error::Contract("cross-file callback panicked".into())),
        };
        u32::from(self.failure.is_none())
    }
}

unsafe extern "C" fn check(address: usize, bytes: u64) -> u32 {
    // SAFETY: the call is synchronous and callbacks are serialized.
    let sink = unsafe { &mut *(address as *mut Sink<'_>) };
    sink.guard(|s| {
        checkpoint(s.control)?;
        if bytes > 0 {
            let bytes = bytes as usize;
            (s.charge)(ResolutionMemoryChangeV1::Retain(bytes))?;
            s.workspace = bytes;
        }
        Ok(())
    })
}

unsafe extern "C" fn emit(
    address: usize,
    source: usize,
    ordinal: usize,
    file: usize,
    symbol: usize,
) -> u32 {
    // SAFETY: as for check. Validate the ordinals before publishing the table.
    let sink = unsafe { &mut *(address as *mut Sink<'_>) };
    sink.guard(|s| {
        checkpoint_at(s.output.len(), s.control)?;
        reserve_resolution_vec(s.output, 1, s.charge)?;
        let target = ((file, symbol) != (usize::MAX, usize::MAX)).then_some((file, symbol));
        s.output.push(Hit {
            key: (source, ordinal),
            target,
        });
        Ok(())
    })
}

fn manifest_value(signature: Option<&str>, key: &str) -> Option<String> {
    // A CRLF checkout leaves a trailing CR on the extracted TOML pair.
    let pair = toml::from_str::<toml::Value>(signature?.trim_end()).ok()?;
    Some(pair.get(key)?.as_str()?.to_owned())
}

fn pack<T: ResolutionFileV1>(
    files: &[T],
    imports: bool,
    words: &mut Vec<u8>,
    facts: &mut Vec<BindingFact>,
    charge: &mut Charge<'_>,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<(), Error> {
    let mut languages = Vec::new();
    for (i, file) in files.iter().enumerate() {
        checkpoint_at(i, control)?;
        let language = file.language();
        if is_module_import_language(language) || languages.contains(&language) {
            continue;
        }
        let rows = file.binding()?;
        let needed = if imports {
            language == "rust" && !rows.imports().is_empty()
        } else {
            let ts = is_typescript_family(language);
            let mut found = false;
            for (ordinal, row) in rows.unresolved_references().iter().enumerate() {
                checkpoint_at(ordinal, control)?;
                if !row.ambiguous_local && (!ts || row.reference_name.contains("::")) {
                    found = true;
                    break;
                }
            }
            found
        };
        if needed {
            reserve_resolution_vec(&mut languages, 1, charge)?;
            languages.push(language);
        }
    }
    if languages.is_empty() {
        return Ok(());
    }
    let mut push = |tag, fields: [&str; 4], numbers| {
        push_fact(words, facts, tag, fields, numbers, charge, control)
    };
    for name in CROSS_FILE_REFERENCE_BLOCKLIST {
        push(7, [name, "", "", ""], [0; 3])?;
    }
    for (index, file) in files.iter().enumerate() {
        checkpoint_at(index, control)?;
        let language = file.language();
        let path = file.logical_path();
        let manifest = path.rsplit('/').next() == Some("Cargo.toml");
        let rust = language == "rust";
        if !(languages.contains(&language) || manifest && languages.contains(&"rust")) {
            continue;
        }
        let rows = file.binding()?;
        let package = if manifest {
            rows.symbols()
                .iter()
                .find(|s| s.simple_name == "name" && s.qualified_name.ends_with("::package::name"))
                .and_then(|s| manifest_value(s.signature.as_deref(), "name"))
        } else {
            None
        };
        push(
            0,
            [path, language, package.as_deref().unwrap_or(""), ""],
            [index as u64, u64::from(package.is_some()), 0],
        )?;
        for symbol in rows.symbols() {
            if manifest
                && symbol.simple_name == "path"
                && symbol.qualified_name.ends_with("::bin::path")
                && let Some(bin) = manifest_value(symbol.signature.as_deref(), "path")
            {
                push(6, [&bin, "", "", ""], [0; 3])?;
            }
            let tuple = rust
                && symbol.kind == "struct"
                && rows
                    .callable_arities()
                    .binary_search_by(|a| a.occurrence.cmp(&symbol.occurrence))
                    .is_ok();
            push(
                1,
                [
                    if rust { symbol.occurrence.as_str() } else { "" },
                    &symbol.simple_name,
                    &symbol.qualified_name,
                    &symbol.kind,
                ],
                [
                    relation_target_mask(&symbol.kind),
                    u64::from(symbol.visibility == "public"),
                    u64::from(tuple),
                ],
            )?;
        }
        if rust {
            for (i, edge) in rows.edges().iter().enumerate() {
                checkpoint_at(i, control)?;
                if edge.kind == RelationEdgeKindV1::Contains {
                    push(
                        5,
                        [
                            edge.from_occurrence.as_str(),
                            edge.to_occurrence.as_str(),
                            "",
                            "",
                        ],
                        [0; 3],
                    )?;
                }
            }
        }
        for row in rows.imports() {
            pack_import(row, imports && rust, &mut push)?;
        }
        if !imports {
            for (ordinal, row) in rows.unresolved_references().iter().enumerate() {
                checkpoint_at(ordinal, control)?;
                if row.ambiguous_local
                    || (is_typescript_family(language) && !row.reference_name.contains("::"))
                {
                    continue;
                }
                push(
                    3,
                    [&row.reference_name, "", "", ""],
                    [row.kind as u64, ordinal as u64, 0],
                )?;
            }
        }
    }
    Ok(())
}

impl CrossBindings {
    pub(super) fn resolve<T: ResolutionFileV1>(
        files: &[T],
        imports: bool,
        charge: &mut Charge<'_>,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<Self, Error> {
        const { assert!(size_of::<usize>() == size_of::<u64>()) };
        let mut output = Self::default();
        let mut temporary = 0;
        let result = (|| {
            let mut words = Vec::new();
            let mut facts = Vec::new();
            pack(
                files,
                imports,
                &mut words,
                &mut facts,
                &mut |delta| delta.apply_with(&mut temporary, |_| charge(delta)),
                control,
            )?;
            if facts.is_empty() {
                return Ok(());
            }
            let mut sink = Sink {
                output: &mut output.0,
                charge,
                control,
                workspace: 0,
                failure: None,
            };
            // SAFETY: the repr(C) tables are immutable for the call, with one
            // exclusive sink that Blood only uses for synchronous callbacks.
            let (status, trap) = unsafe {
                let address = std::ptr::from_mut(&mut sink) as usize;
                let status = td_cross_bindings(
                    words.as_ptr(),
                    words.len(),
                    facts.as_ptr(),
                    facts.len(),
                    address,
                    check,
                    emit,
                );
                (status, blood_last_trap_code())
            };
            temporary = temporary
                .checked_add(sink.workspace)
                .ok_or_else(|| Error::Contract("cross-file workspace overflow".into()))?;
            if let Some(error) = sink.failure {
                return Err(error);
            }
            if status != 1 || trap != 0 {
                return Err(Error::Contract(format!(
                    "cross-file resolution failed (status {status}, trap {trap})"
                )));
            }
            Ok(())
        })();
        let released = charge(ResolutionMemoryChangeV1::Release(temporary));
        result?;
        released?;
        let mut previous: Option<&Hit> = None;
        for (i, hit) in output.0.iter().enumerate() {
            checkpoint_at(i, control)?;
            let (source, ordinal) = hit.key;
            let invalid =
                || Error::Contract(format!("invalid cross-file answer at {source}:{ordinal}"));
            let file = files.get(source).ok_or_else(invalid)?;
            let rows = file.binding()?;
            let length = if imports {
                rows.imports().len()
            } else {
                rows.unresolved_references().len()
            };
            if ordinal >= length
                || previous.is_some_and(|p| {
                    p.key > hit.key
                        || p.key == hit.key
                            && (imports
                                || hit.target.is_none()
                                || p.target.map(|t| t.0) != hit.target.map(|t| t.0))
                })
            {
                return Err(invalid());
            }
            if let Some((target, symbol)) = hit.target {
                let candidate = files.get(target).ok_or_else(invalid)?;
                if candidate.language() != file.language()
                    || candidate.binding()?.symbols().get(symbol).is_none()
                    || (!imports && target == source)
                {
                    return Err(invalid());
                }
            } else if imports {
                return Err(invalid());
            }
            previous = Some(hit);
        }
        Ok(output)
    }
    pub(super) fn targets(
        &self,
        file: usize,
        ordinal: usize,
    ) -> impl Iterator<Item = Option<(usize, usize)>> + '_ {
        let key = (file, ordinal);
        let start = self.0.partition_point(|row| row.key < key);
        self.0[start..]
            .iter()
            .take_while(move |row| row.key == key)
            .map(|row| row.target)
    }
}
