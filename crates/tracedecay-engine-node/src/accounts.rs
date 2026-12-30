//! Where else the names of an answer about uses stand.
//!
//! A relation shows one use, and says nothing about the ones that no parser sees.
//! So every place in the checkout where a followed name stands, in any file and in
//! any form, needs an explanation. The places are found in the text alone. What is
//! not explained is listed for the caller to look at. What explains a place is short:
//!
//! 1. A resolved relation or import of the graph stands there.
//! 2. It is the own name of a declaration.
//! 3. It is a local variable, within its scope. TypeScript and Rust only.
//! 4. The file declares the name itself at its top level, and it is a bare use.
//! 5. It closes a tag, or it is only the type of a function whose calls are asked for.
//! 6. It is part of the path in an import statement of TypeScript, which names a file.
//!
//! In a file that did not parse, only a relation or import that leads to a followed
//! declaration explains a place. The other forms need a tree that can be trusted.

use std::borrow::Cow;
use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;
use std::slice;
use std::sync::OnceLock;

use napi::Result;
use napi_derive::napi;
use tracedecay_code_index::name_sites::{ModuleSpan, NameSites, SourceSite, name_sites};
use tracedecay_code_index::{ParserRegistry, is_test_framework_callback};
use tracedecay_domain::RelationEdgeKindV1;

use crate::capture::Roster;
use crate::declarations::Anchor;
use crate::selector::{GenerationIndex, Operation, Query};
use crate::traversal::Node;
use crate::words::{CheckoutSource, Contents, decode, read};
use crate::{Control, blood, facts, native_error};

/// A place that holds a followed name and that nothing explains.
#[derive(Clone)]
#[napi(object, object_from_js = false)]
pub struct OpenPlace {
    pub path: String,
    /// 0 for a file whose lines cannot be counted.
    pub line: u32,
    pub name: String,
    /// What stands there, in a few words.
    pub form: String,
}

#[napi(object, object_from_js = false)]
#[derive(Default)]
pub struct Account {
    /// The walk stopped before it had seen every declaration it reaches.
    pub truncated: bool,
    /// The places without an explanation, project code first.
    pub places: Vec<OpenPlace>,
    /// How many more there are in files with many of them.
    pub more_places: u32,
    /// Files that could not be read.
    pub unreadable: Vec<String>,
}

#[repr(C)]
struct OpenSite {
    start: usize,
    name: usize,
    line: u32,
    form: u8,
}

#[repr(C)]
struct SourceMode {
    calls: bool,
    data: bool,
    broken: bool,
    indexed: bool,
    open_import: bool,
    parsed: bool,
}

#[repr(C)]
struct AccountReached {
    id: usize,
    file: usize,
    name_end: usize,
    kind_end: usize,
    test_callback: bool,
}

unsafe extern "C" {
    fn td_account_execute(
        truncated: bool,
        reached: *const AccountReached,
        reached_len: usize,
        spellings: *const u8,
        spellings_len: usize,
        slots: *const usize,
        slots_len: usize,
        anchors: *const Anchor,
        anchors_len: usize,
        pairs: *const u64,
        pairs_len: usize,
        classes: *const u8,
        classes_len: usize,
        context: usize,
        spell: usize,
        spans: usize,
        imports: usize,
        visit: usize,
        stride: usize,
        load: usize,
        discard: usize,
        control: usize,
        check: usize,
    ) -> u32;
    fn td_source_scan(
        text: *const u8,
        bytes: usize,
        words: *const u8,
        length: usize,
        ends: *const usize,
        count: usize,
        data: bool,
    ) -> u32;
    fn td_account_visit(
        text: *const u8,
        bytes: usize,
        path: *const u8,
        path_len: usize,
        words: *const u8,
        length: usize,
        ends: *const usize,
        count: usize,
        names: *const AccountName,
        name_count: usize,
        sites: *const SourceSite,
        site_count: usize,
        modules: *const ModuleSpan,
        module_count: usize,
        mode: *const SourceMode,
        edges: *const std::ffi::c_void,
        edge_count: usize,
        imports: *const std::ffi::c_void,
        import_count: usize,
        locals: *const AccountText,
        local_count: usize,
        context: usize,
        finish: usize,
        control: usize,
        check: usize,
    ) -> bool;
}

#[repr(C)]
struct AccountName {
    symbol: usize,
    callable: bool,
    home: bool,
}

/// A string of the sealed generation. A zero address is no string.
#[repr(C)]
struct AccountText {
    address: usize,
    length: usize,
}

impl AccountText {
    fn new(text: &str) -> Self {
        Self {
            address: text.as_ptr() as usize,
            length: text.len(),
        }
    }
}

#[repr(C)]
struct AccountSpan {
    start: u64,
    end: u64,
    role: u32,
}

#[repr(C)]
struct AccountImport {
    file: usize,
    start: u64,
    end: u64,
    target: usize,
    local: AccountText,
}

struct FilePlaces<'a> {
    index: &'a GenerationIndex,
    names: &'a [AccountName],
    path: &'a str,
    places: &'a mut Vec<OpenPlace>,
    omitted: u32,
    error: Option<napi::Error>,
}

unsafe extern "C" fn finish_places(
    context: usize,
    ptr: *const OpenSite,
    len: usize,
    omitted: u32,
) -> u32 {
    // SAFETY: Blood lends the completed prefix to this callback exactly once.
    let out = unsafe { &mut *(context as *mut FilePlaces<'_>) };
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<()> {
        for hit in unsafe { rows(ptr, len)? } {
            let name = out
                .names
                .get(hit.name)
                .and_then(|name| out.index.sealed.symbols().symbols.get(name.symbol))
                .ok_or_else(|| native_error("invalid accounting name"))?;
            let form = match hit.form {
                1 => "a member of something",
                2 => "an import that was not resolved",
                3 => "an export",
                4 => "a default export",
                5 => "a type",
                6 => "a use that is no resolved call",
                7 => "in code that did not parse",
                8 => "text",
                9 => "a comment",
                10 => "a string or comment",
                _ => return Err(native_error("invalid observation form")),
            };
            out.places.push(OpenPlace {
                path: out.path.to_owned(),
                line: hit.line,
                name: name.simple_name.clone(),
                form: form.to_owned(),
            });
        }
        out.omitted = omitted;
        Ok(())
    }))
    .unwrap_or_else(|_| Err(native_error("accounting renderer panicked")));
    out.error = result.err();
    u32::from(out.error.is_none())
}

/// Everything in one file that a followed name stands in.
struct Reading<'a> {
    text: Cow<'a, str>,
    sites: Option<NameSites>,
    /// Lines mean nothing in it.
    data: bool,
    /// A parser reads the language, but did not understand this file.
    broken: bool,
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn account(
    index: &GenerationIndex,
    prepared: &Roster,
    query: &Query,
    sources: Vec<(String, String)>,
    root: &str,
    others: &[String],
    hosted: Option<&[CheckoutSource]>,
    control: &Control,
) -> Result<Account> {
    let symbols = &index.sealed.symbols().symbols;
    let (truncated, reached, spellings) = index.with_reached(query, control, true, |walk| {
        let mut reached = Vec::new();
        let mut spellings = Vec::new();
        for (node, _) in walk.visited() {
            control.checkpoint()?;
            let Node::Symbol(id) = node else {
                return Err(native_error("unexpected accounting file node"));
            };
            let record = &symbols[id];
            spellings.extend_from_slice(record.simple_name.as_bytes());
            let name_end = spellings.len();
            spellings.extend_from_slice(record.kind.as_bytes());
            reached.push(AccountReached {
                id,
                file: index.file_of(id).map_or(0, |file| file + 1),
                name_end,
                kind_end: spellings.len(),
                test_callback: is_test_framework_callback(record),
            });
        }
        Ok((walk.truncated, reached, spellings))
    })?;
    let mut account = Account::default();
    let parsers = ParserRegistry::new();
    let texts = sources
        .iter()
        .map(|(path, text)| (path.as_str(), text.as_str()))
        .collect::<HashMap<_, _>>();
    let files = sources
        .iter()
        .map(|(path, _)| path.clone())
        .chain(others.iter().cloned())
        .collect::<Vec<_>>();
    // Text beside the sources stands outside the index even under an indexed path.
    let slots = files
        .iter()
        .enumerate()
        .map(|(at, path)| {
            control.checkpoint()?;
            Ok(if at < sources.len() {
                index.file(path).map_or(0, |file| file + 1)
            } else {
                0
            })
        })
        .collect::<Result<Vec<_>>>()?;
    let hosted = hosted.map(|files| {
        files
            .iter()
            .map(|file| (file.path.as_str(), file))
            .collect()
    });
    let input = SourceInput {
        parsers: &parsers,
        root: Path::new(root),
        texts,
        hosted,
    };
    let (pairs, classes, anchors) = index.graph_inputs();
    let mut context = AccountContext {
        index,
        calls_only: !matches!(query.operation, Operation::References | Operation::Impact),
        files: &files,
        input,
        prepared,
        imports: None,
        account: &mut account,
        control,
        error: None,
    };
    // SAFETY: the provider and all its inputs outlive this synchronous query.
    // Blood owns the directory and lends only the current file's slices.
    let status = blood::checked(unsafe {
        td_account_execute(
            truncated,
            reached.as_ptr(),
            reached.len(),
            spellings.as_ptr(),
            spellings.len(),
            slots.as_ptr(),
            slots.len(),
            anchors.as_ptr(),
            anchors.len(),
            pairs.as_ptr(),
            pairs.len(),
            classes.as_ptr(),
            classes.len(),
            std::ptr::from_mut(&mut context) as usize,
            spell_symbol as *const () as usize,
            read_spans as *const () as usize,
            read_imports as *const () as usize,
            visit_file as *const () as usize,
            size_of::<OnceLock<FileReading<'_>>>(),
            load_files as *const () as usize,
            discard_files as *const () as usize,
            std::ptr::from_ref(control) as usize,
            blood::check_control as *const () as usize,
        )
    })?;
    let error = context.error.take();
    // The lazy import query still borrows the account through the context.
    drop(context);
    if let Some(error) = error {
        return Err(error);
    }
    match status {
        1 => {}
        2 => account.truncated = true,
        _ => {
            control.checkpoint()?;
            return Err(native_error("invalid accounting directory"));
        }
    }
    Ok(account)
}

enum FileReading<'a> {
    NoMention,
    Unreadable,
    Found(Reading<'a>),
}

struct SourceInput<'a> {
    parsers: &'a ParserRegistry,
    root: &'a Path,
    texts: HashMap<&'a str, &'a str>,
    hosted: Option<HashMap<&'a str, &'a CheckoutSource>>,
}

fn read_window<'a>(
    input: &SourceInput<'a>,
    files: &[String],
    words: &[u8],
    ends: &[usize],
    control: &Control,
    rows: &[OnceLock<FileReading<'a>>],
) -> Result<()> {
    blood::readers(
        files.len(),
        || control.checkpoint().map(|()| true),
        |_, range| {
            for at in range {
                let path = &files[at];
                let (text, data) = match input.texts.get(path.as_str()) {
                    Some(text) => (Cow::Borrowed(*text), false),
                    None => match match &input.hosted {
                        None => read(&input.root.join(path)),
                        Some(files) => files
                            .get(path.as_str())
                            .and_then(|file| file.bytes.as_ref())
                            .map_or(Contents::Unreadable, |bytes| decode(bytes.to_vec())),
                    } {
                        Contents::Text(text) => (Cow::Owned(text), false),
                        Contents::Data(bytes) => {
                            // UTF-16 without a mark, or source with a stray NUL.
                            let bytes = bytes
                                .into_iter()
                                .filter(|byte| *byte != 0)
                                .collect::<Vec<_>>();
                            (
                                Cow::Owned(String::from_utf8_lossy(&bytes).into_owned()),
                                true,
                            )
                        }
                        Contents::Unreadable => {
                            rows[at]
                                .set(FileReading::Unreadable)
                                .map_err(|_| native_error("duplicate checkout read"))?;
                            continue;
                        }
                    },
                };
                // SAFETY: all spans are immutable for this synchronous scan.
                let scan = blood::checked(unsafe {
                    td_source_scan(
                        text.as_ptr(),
                        text.len(),
                        words.as_ptr(),
                        words.len(),
                        ends.as_ptr(),
                        ends.len(),
                        data,
                    )
                })?;
                if scan != 1 {
                    let sites = match scan {
                        2 => None,
                        3 => {
                            let mut checkpoint = Ok(());
                            let sites =
                                name_sites(input.parsers, path, &text, words, ends, &mut || {
                                    checkpoint = control.checkpoint();
                                    checkpoint.is_ok()
                                });
                            checkpoint?;
                            sites.map_err(native_error)?
                        }
                        _ => return Err(native_error("invalid source scan")),
                    };
                    let broken = sites.as_ref().is_some_and(|sites| sites.broken);
                    let sites = sites.filter(|_| !broken);
                    rows[at]
                        .set(FileReading::Found(Reading {
                            text,
                            sites,
                            data,
                            broken,
                        }))
                        .map_err(|_| native_error("duplicate checkout read"))?;
                } else {
                    rows[at]
                        .set(FileReading::NoMention)
                        .map_err(|_| native_error("duplicate checkout read"))?;
                }
            }
            Ok(())
        },
    )?;
    control.checkpoint()
}

unsafe extern "C" fn load_files(
    context: usize,
    address: usize,
    start: usize,
    count: usize,
    words: *const u8,
    words_len: usize,
    ends: *const usize,
    ends_len: usize,
) -> u32 {
    // SAFETY: Blood grants count aligned, uninitialized cells at the supplied
    // stride. No reader outlives read_window, including on admission failure.
    let ctx = unsafe { &mut *(context as *mut AccountContext<'_>) };
    let ptr = address as *mut OnceLock<FileReading<'_>>;
    for offset in 0..count {
        unsafe { ptr.add(offset).write(OnceLock::new()) };
    }
    let ok = ctx.provide(0, |ctx| {
        let files = ctx
            .files
            .get(start..)
            .and_then(|tail| tail.get(..count))
            .ok_or_else(|| native_error("invalid accounting window"))?;
        let cells = unsafe { slice::from_raw_parts(ptr, count) };
        // SAFETY: Blood lends the packed names until every reader has joined.
        let (words, ends) = unsafe { (rows(words, words_len)?, rows(ends, ends_len)?) };
        read_window(&ctx.input, files, words, ends, ctx.control, cells)?;
        Ok(1)
    });
    if ok == 0 {
        // A failed load never transfers its initialized cells to Blood.
        unsafe { discard_files(address, count) };
    }
    ok
}

unsafe extern "C" fn discard_files(address: usize, count: usize) {
    // SAFETY: every cell was initialized before dispatch. OnceLock drops
    // only completed reads. The driver releases the allocation separately.
    let cells =
        std::ptr::slice_from_raw_parts_mut(address as *mut OnceLock<FileReading<'_>>, count);
    unsafe { std::ptr::drop_in_place(cells) };
}

struct AccountContext<'a> {
    index: &'a GenerationIndex,
    calls_only: bool,
    files: &'a [String],
    input: SourceInput<'a>,
    prepared: &'a Roster,
    /// Imports are resolved on the first read, which a refused run never makes.
    imports: Option<Box<dyn Iterator<Item = Result<AccountImport>> + 'a>>,
    account: &'a mut Account,
    control: &'a Control,
    error: Option<napi::Error>,
}

impl AccountContext<'_> {
    fn provide<T>(&mut self, failure: T, work: impl FnOnce(&mut Self) -> Result<T>) -> T {
        match catch_unwind(AssertUnwindSafe(|| {
            self.control.checkpoint()?;
            work(self)
        }))
        .unwrap_or_else(|_| Err(native_error("accounting provider panicked")))
        {
            Ok(value) => value,
            Err(error) => {
                self.error = Some(error);
                failure
            }
        }
    }
}

// SAFETY: callers must borrow only initialized, immutable rows lent by the
// current synchronous Blood callback, and end all borrows before returning.
unsafe fn rows<'a, T>(ptr: *const T, count: usize) -> Result<&'a [T]> {
    if count == 0 {
        return Ok(&[]);
    }
    if ptr.is_null() || count > isize::MAX as usize / size_of::<T>() {
        return Err(native_error("invalid accounting slice"));
    }
    Ok(unsafe { slice::from_raw_parts(ptr, count) })
}

// SAFETY: callers must hold the only reference to a batch of initialized
// scratch rows for the current synchronous Blood callback.
unsafe fn batch<'a, T>(ptr: *mut T, count: usize) -> Result<&'a mut [T]> {
    if ptr.is_null() || count == 0 || count > isize::MAX as usize / size_of::<T>() {
        return Err(native_error("invalid accounting batch"));
    }
    Ok(unsafe { slice::from_raw_parts_mut(ptr, count) })
}

unsafe extern "C" fn spell_symbol(
    context: usize,
    id: usize,
    out: *mut AccountText,
    len: usize,
) -> u32 {
    // SAFETY: the query holds the sealed generation, and so its strings, until return.
    let ctx = unsafe { &mut *(context as *mut AccountContext<'_>) };
    ctx.provide(0, |ctx| {
        let symbol = ctx
            .index
            .sealed
            .symbols()
            .symbols
            .get(id)
            .ok_or_else(|| native_error("invalid accounting symbol"))?;
        for slot in unsafe { batch(out, len)? } {
            *slot = AccountText::new(&symbol.simple_name);
        }
        Ok(1)
    })
}

unsafe extern "C" fn read_spans(
    context: usize,
    first: usize,
    out: *mut AccountSpan,
    len: usize,
) -> u32 {
    // SAFETY: Blood lends the exclusive initialized scratch batch until return.
    let ctx = unsafe { &mut *(context as *mut AccountContext<'_>) };
    ctx.provide(0, |ctx| {
        let edges = ctx
            .index
            .sealed
            .edges()
            .get(first..)
            .ok_or_else(|| native_error("invalid accounting relation"))?;
        for (slot, edge) in unsafe { batch(out, len)? }.iter_mut().zip(edges) {
            *slot = AccountSpan {
                start: edge.evidence_span.start_byte,
                end: edge.evidence_span.end_byte,
                role: match edge.kind {
                    RelationEdgeKindV1::Calls => 1,
                    RelationEdgeKindV1::Contains => 2,
                    RelationEdgeKindV1::Annotates => 3,
                    RelationEdgeKindV1::Uses
                    | RelationEdgeKindV1::TypeOf
                    | RelationEdgeKindV1::Returns
                    | RelationEdgeKindV1::Receives => 4,
                    RelationEdgeKindV1::Implements | RelationEdgeKindV1::Extends => 5,
                },
            };
        }
        Ok(1)
    })
}

unsafe extern "C" fn read_imports(context: usize, out: *mut AccountImport, len: usize) -> usize {
    // SAFETY: Blood lends the exclusive initialized scratch batch until return.
    let ctx = unsafe { &mut *(context as *mut AccountContext<'_>) };
    ctx.provide(usize::MAX, |ctx| {
        let imports = match &mut ctx.imports {
            Some(imports) => imports,
            empty => empty.insert(Box::new(import_rows(ctx.index, ctx.prepared, ctx.control)?)),
        };
        for (i, slot) in unsafe { batch(out, len)? }.iter_mut().enumerate() {
            let Some(row) = imports.next() else {
                return Ok(i);
            };
            *slot = row?;
        }
        Ok(len)
    })
}

unsafe extern "C" fn visit_file(
    context: usize,
    cell: usize,
    at: usize,
    slot: usize,
    words: *const u8,
    words_len: usize,
    ends: *const usize,
    ends_len: usize,
    names: *const AccountName,
    name_count: usize,
    edges: *const std::ffi::c_void,
    edge_count: usize,
    imports: *const std::ffi::c_void,
    import_count: usize,
    locals: *const AccountText,
    local_count: usize,
) -> u32 {
    // SAFETY: the query lends every slice only for this visit.
    let ctx = unsafe { &mut *(context as *mut AccountContext<'_>) };
    ctx.provide(0, |ctx| {
        let path = ctx
            .files
            .get(at)
            .ok_or_else(|| native_error("invalid accounting file"))?;
        // SAFETY: this cell belongs to the joined window until discard_files.
        let reading = unsafe { &*(cell as *const OnceLock<FileReading<'_>>) };
        match reading
            .get()
            .ok_or_else(|| native_error("missing accounting file"))?
        {
            FileReading::NoMention => {}
            FileReading::Unreadable => ctx.account.unreadable.push(path.clone()),
            FileReading::Found(reading) => {
                let mode = SourceMode {
                    calls: ctx.calls_only,
                    data: reading.data,
                    broken: reading.broken,
                    indexed: slot != 0,
                    parsed: reading.sites.is_some(),
                    open_import: reading.sites.as_ref().is_some_and(|s| s.open_import),
                };
                let (sites, modules) = reading
                    .sites
                    .as_ref()
                    .map(|s| (s.sites.as_slice(), s.modules.as_slice()))
                    .unwrap_or_default();
                let mut out = FilePlaces {
                    index: ctx.index,
                    names: unsafe { rows(names, name_count)? },
                    path,
                    places: &mut ctx.account.places,
                    omitted: 0,
                    error: None,
                };
                // SAFETY: the joined window owns the syntax rows and Blood owns
                // the names, edges and imports for this synchronous visit.
                let ok = blood::checked(unsafe {
                    td_account_visit(
                        reading.text.as_ptr(),
                        reading.text.len(),
                        path.as_ptr(),
                        path.len(),
                        words,
                        words_len,
                        ends,
                        ends_len,
                        names,
                        name_count,
                        sites.as_ptr(),
                        sites.len(),
                        modules.as_ptr(),
                        modules.len(),
                        &mode,
                        edges,
                        edge_count,
                        imports,
                        import_count,
                        locals,
                        local_count,
                        std::ptr::from_mut(&mut out) as usize,
                        finish_places as *const () as usize,
                        std::ptr::from_ref(ctx.control) as usize,
                        blood::check_control as *const () as usize,
                    )
                })?;
                if let Some(error) = out.error {
                    return Err(error);
                }
                if !ok {
                    ctx.control.checkpoint()?;
                    return Err(native_error("invalid source observations"));
                }
                ctx.account.more_places = ctx.account.more_places.saturating_add(out.omitted);
            }
        }
        Ok(1)
    })
}

fn import_rows<'a>(
    index: &'a GenerationIndex,
    prepared: &'a Roster,
    control: &'a Control,
) -> Result<impl Iterator<Item = Result<AccountImport>> + 'a> {
    Ok(
        facts::imports(index, prepared, true, control)?.map(|import| {
            let import = import?;
            let target = import
                .target_symbol
                .as_ref()
                .and_then(|id| index.ordinal(id));
            Ok(AccountImport {
                file: index
                    .file(&import.row.logical_path)
                    .map_or(0, |file| file + 1),
                start: import.row.span.start_byte,
                end: import.row.span.end_byte,
                target: target.map_or(0, |target| target + 1),
                local: import.row.local_name.as_deref().map_or(
                    AccountText {
                        address: 0,
                        length: 0,
                    },
                    AccountText::new,
                ),
            })
        }),
    )
}
