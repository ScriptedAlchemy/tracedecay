//! Blood decides Go interface satisfaction across the generation. Row ordinals
//! keep occurrence IDs and declaration spans tied to the original bindings.

use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};

use tracedecay_code_extraction::{GoMethodSetRowV1, GoTypeTokenV1};
use tracedecay_domain::{CanonicalRelationEdgeV1, EdgeAuthorityV1, NodeKind, RelationEdgeKindV1};

use crate::chunks::CodeIndexGoMethodSetRowV1;
use crate::lineage::LineageSymbolRecordV1;

use super::CodeIndexProductionErrorV1;
use super::binding_facts::split_parent;
use super::module_resolution::BindingIndex;
use super::resident_bytes::edge_endpoint_heap_bytes;
use super::resolution_view::{
    ResolutionFileV1, ResolutionMemoryChangeV1, reserve_resolution_map, reserve_resolution_vec,
};

// String and array offsets are exclusive ends in file, import, fact, token order.
#[repr(C)]
struct GoUnit {
    dir: u64,
    package: u64,
    imports: u64,
    rows: u64,
}

#[repr(C)]
struct GoImport {
    local: u64,
    path: u64,
    project: u64,
}

#[repr(C)]
struct GoFact {
    declaration: u64,
    occurrence: u64,
    simple: u64,
    name: u64,
    receiver: u64,
    kind: u64,
    generic: u64,
    exported: u64,
    params: u64,
    tokens: u64,
}

#[repr(C)]
struct GoPart {
    kind: u64,
    first: u64,
    second: u64,
}

unsafe extern "C" {
    fn td_go_satisfaction(
        text: *const u8,
        text_len: usize,
        files: *const GoUnit,
        files_len: usize,
        imports: *const GoImport,
        imports_len: usize,
        rows: *const GoFact,
        rows_len: usize,
        tokens: *const GoPart,
        tokens_len: usize,
        context: usize,
        callback: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

type Charge<'a> =
    dyn FnMut(ResolutionMemoryChangeV1) -> Result<(), CodeIndexProductionErrorV1> + 'a;

enum Declaration<'a> {
    Unpacked(&'a LineageSymbolRecordV1),
    Packed(u64),
}

#[derive(Default)]
struct Input<'a> {
    text: Vec<u8>,
    declarations: u64,
    files: Vec<GoUnit>,
    imports: Vec<GoImport>,
    rows: Vec<GoFact>,
    tokens: Vec<GoPart>,
    bindings: Vec<&'a CodeIndexGoMethodSetRowV1>,
}

fn append(
    text: &mut Vec<u8>,
    value: &str,
    charge: &mut Charge<'_>,
) -> Result<u64, CodeIndexProductionErrorV1> {
    reserve_resolution_vec(text, value.len(), charge)?;
    text.extend_from_slice(value.as_bytes());
    Ok(text.len() as u64)
}

impl<'a> Input<'a> {
    fn push_type(
        &mut self,
        tokens: &[GoTypeTokenV1],
        charge: &mut Charge<'_>,
    ) -> Result<(), CodeIndexProductionErrorV1> {
        reserve_resolution_vec(&mut self.tokens, tokens.len() + 1, charge)?;
        for token in tokens {
            let (kind, first, second) = match token {
                GoTypeTokenV1::Text(text) => (1, text.as_str(), ""),
                GoTypeTokenV1::Local(name) => (2, name.as_str(), ""),
                GoTypeTokenV1::Qualified { package, name } => (3, package.as_str(), name.as_str()),
            };
            self.tokens.push(GoPart {
                kind,
                first: append(&mut self.text, first, charge)?,
                second: append(&mut self.text, second, charge)?,
            });
        }
        let end = self.text.len() as u64;
        self.tokens.push(GoPart {
            kind: 0,
            first: end,
            second: end,
        });
        Ok(())
    }

    fn push_row(
        &mut self,
        bound: &'a CodeIndexGoMethodSetRowV1,
        slot: &mut Declaration<'_>,
        charge: &mut Charge<'_>,
    ) -> Result<(), CodeIndexProductionErrorV1> {
        reserve_resolution_vec(&mut self.rows, 1, charge)?;
        reserve_resolution_vec(&mut self.bindings, 1, charge)?;
        let (kind, name, receiver, generic) = match &bound.row {
            GoMethodSetRowV1::NamedType => (0, "", "", false),
            GoMethodSetRowV1::Field { name } => (1, name.as_str(), "", false),
            GoMethodSetRowV1::Receiver {
                type_name,
                method,
                generic,
            } => (2, method.name.as_str(), type_name.as_str(), *generic),
            GoMethodSetRowV1::Promotes { .. } => (3, "", "", false),
            GoMethodSetRowV1::InterfaceMethod { method } => (4, method.name.as_str(), "", false),
            GoMethodSetRowV1::Embeds { .. } => (5, "", "", false),
            GoMethodSetRowV1::GenericInterface => (6, "", "", false),
            GoMethodSetRowV1::EmptyInterface => (7, "", "", false),
        };
        let exported = name.chars().next().is_some_and(char::is_uppercase);
        let (declaration, occurrence, simple) = match *slot {
            Declaration::Unpacked(symbol) => {
                let id = self.declarations;
                self.declarations += 1;
                *slot = Declaration::Packed(id);
                let occurrence = append(&mut self.text, bound.occurrence.as_str(), charge)?;
                let simple = append(&mut self.text, &symbol.simple_name, charge)?;
                (id, occurrence, simple)
            }
            Declaration::Packed(id) => {
                let end = self.text.len() as u64;
                (id, end, end)
            }
        };
        let name = append(&mut self.text, name, charge)?;
        let receiver = append(&mut self.text, receiver, charge)?;
        let params = match &bound.row {
            GoMethodSetRowV1::Receiver { method, .. }
            | GoMethodSetRowV1::InterfaceMethod { method } => {
                for ty in method.params.iter().chain(&method.results) {
                    self.push_type(ty, charge)?;
                }
                method.params.len() as u64
            }
            GoMethodSetRowV1::Promotes { embedded } | GoMethodSetRowV1::Embeds { embedded } => {
                self.push_type(embedded, charge)?;
                0
            }
            _ => 0,
        };
        self.rows.push(GoFact {
            declaration,
            occurrence,
            simple,
            name,
            receiver,
            kind,
            generic: u64::from(generic),
            exported: u64::from(exported),
            params,
            tokens: self.tokens.len() as u64,
        });
        self.bindings.push(bound);
        Ok(())
    }

    fn pack<T: ResolutionFileV1>(
        files: &'a [T],
        modules: &BindingIndex,
        charge: &mut Charge<'_>,
    ) -> Result<Self, CodeIndexProductionErrorV1> {
        let mut input = Self::default();
        for (file_index, file) in files
            .iter()
            .enumerate()
            .filter(|(_, file)| file.language() == "go")
        {
            let file = file.binding()?;
            if file.go_method_sets().is_empty() {
                continue;
            }
            reserve_resolution_vec(&mut input.files, 1, charge)?;
            let package = file
                .symbols()
                .iter()
                .find(|symbol| symbol.kind == NodeKind::GoPackage.as_str())
                .map_or("", |symbol| symbol.simple_name.as_str());
            let dir = append(&mut input.text, split_parent(file.logical_path()).0, charge)?;
            let package = append(&mut input.text, package, charge)?;
            for (ordinal, import) in file
                .imports()
                .iter()
                .enumerate()
                .filter(|(_, row)| !row.is_glob && !row.is_public)
            {
                let Some(local) = import.local_name.as_deref() else {
                    continue;
                };
                reserve_resolution_vec(&mut input.imports, 1, charge)?;
                let target = modules.import(file_index, ordinal)?.target;
                let project = files
                    .get(target as usize)
                    .map(|file| split_parent(file.logical_path()).0);
                let path = project.unwrap_or(&import.module_specifier);
                input.imports.push(GoImport {
                    local: append(&mut input.text, local, charge)?,
                    path: append(&mut input.text, path, charge)?,
                    project: u64::from(project.is_some()),
                });
            }
            let mut symbols = HashMap::new();
            let mut map_bytes = 0;
            for symbol in file.symbols() {
                reserve_resolution_map(&mut symbols, &mut |change| {
                    change.apply_with(&mut map_bytes, |_| charge(change))
                })?;
                symbols.insert(&symbol.occurrence, Declaration::Unpacked(symbol));
            }
            for bound in file.go_method_sets() {
                if let Some(slot) = symbols.get_mut(&bound.occurrence) {
                    input.push_row(bound, slot, charge)?;
                }
            }
            drop(symbols);
            if map_bytes != 0 {
                charge(ResolutionMemoryChangeV1::Release(map_bytes))?;
            }
            input.files.push(GoUnit {
                dir,
                package,
                imports: input.imports.len() as u64,
                rows: input.rows.len() as u64,
            });
        }
        Ok(input)
    }
}

struct Sink<'a> {
    bindings: &'a [&'a CodeIndexGoMethodSetRowV1],
    charge: &'a mut Charge<'a>,
    edges: Vec<CanonicalRelationEdgeV1>,
    failure: Option<CodeIndexProductionErrorV1>,
}

impl Sink<'_> {
    fn accept(&mut self, interface: u64, named: u64) -> Result<(), CodeIndexProductionErrorV1> {
        let Some(&interface) = self.bindings.get(interface as usize).filter(|bound| {
            matches!(
                bound.row,
                GoMethodSetRowV1::InterfaceMethod { .. } | GoMethodSetRowV1::Embeds { .. }
            )
        }) else {
            return Err(CodeIndexProductionErrorV1::Contract(
                "invalid Go interface row".into(),
            ));
        };
        let Some(&named) = self
            .bindings
            .get(named as usize)
            .filter(|bound| matches!(bound.row, GoMethodSetRowV1::NamedType))
        else {
            return Err(CodeIndexProductionErrorV1::Contract(
                "invalid Go implementor row".into(),
            ));
        };
        reserve_resolution_vec(&mut self.edges, 1, self.charge)?;
        (self.charge)(ResolutionMemoryChangeV1::Retain(edge_endpoint_heap_bytes(
            &named.occurrence,
            &interface.occurrence,
        )))?;
        self.edges.push(CanonicalRelationEdgeV1 {
            from_occurrence: named.occurrence.clone(),
            to_occurrence: interface.occurrence.clone(),
            kind: RelationEdgeKindV1::Implements,
            authority: EdgeAuthorityV1::NameResolved,
            evidence_span: named.span,
        });
        Ok(())
    }
}

unsafe extern "C" fn emit(context: usize, interface: u64, named: u64) -> u32 {
    // SAFETY: Blood invokes callbacks serially while the caller lends the sink.
    let sink = unsafe { &mut *(context as *mut Sink<'_>) };
    let result = catch_unwind(AssertUnwindSafe(|| sink.accept(interface, named)));
    let error = match result {
        Ok(Ok(())) => return 1,
        Ok(Err(error)) => error,
        Err(_) => CodeIndexProductionErrorV1::Contract("Go satisfaction callback panicked".into()),
    };
    sink.failure.get_or_insert(error);
    0
}

pub(super) fn go_satisfaction_charged<T: ResolutionFileV1>(
    files: &[T],
    modules: &BindingIndex,
    charge: &mut Charge<'_>,
) -> Result<Vec<CanonicalRelationEdgeV1>, CodeIndexProductionErrorV1> {
    const { assert!(size_of::<usize>() == size_of::<u64>()) };
    let mut temporary = 0;
    let packed = Input::pack(files, modules, &mut |change| {
        change.apply_with(&mut temporary, |_| charge(change))
    });
    let result = packed.and_then(|input| resolve(&input, charge));
    let released = if temporary == 0 {
        Ok(())
    } else {
        charge(ResolutionMemoryChangeV1::Release(temporary))
    };
    let edges = result?;
    released?;
    Ok(edges)
}

fn resolve(
    input: &Input<'_>,
    charge: &mut Charge<'_>,
) -> Result<Vec<CanonicalRelationEdgeV1>, CodeIndexProductionErrorV1> {
    let mut sink = Sink {
        bindings: &input.bindings,
        charge,
        edges: Vec::new(),
        failure: None,
    };
    // SAFETY: The repr(C) tables and sink live through this synchronous call.
    // Blood retains no pointers and calls emit with the GoSeal signature.
    let (status, trap) = unsafe {
        let status = td_go_satisfaction(
            input.text.as_ptr(),
            input.text.len(),
            input.files.as_ptr(),
            input.files.len(),
            input.imports.as_ptr(),
            input.imports.len(),
            input.rows.as_ptr(),
            input.rows.len(),
            input.tokens.as_ptr(),
            input.tokens.len(),
            &mut sink as *mut Sink<'_> as usize,
            emit as *const () as usize,
        );
        (status, blood_last_trap_code())
    };
    if let Some(error) = sink.failure {
        return Err(error);
    }
    if trap != 0 || status != 1 {
        return Err(CodeIndexProductionErrorV1::Contract(format!(
            "Go satisfaction failed (status {status}, trap {trap})"
        )));
    }
    Ok(sink.edges)
}
