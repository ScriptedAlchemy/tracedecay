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
use tracedecay_code_index::name_sites::{NameRole, NameSite, NameSites, name_sites};
use tracedecay_code_index::{ParserRegistry, is_test_framework_callback};
use tracedecay_domain::RelationEdgeKindV1;

use crate::capture::Roster;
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
struct SourceSite {
    start: usize,
    end: usize,
    group: usize,
    original: usize,
    role: u8,
    default_export: bool,
    top: bool,
}

#[repr(C)]
struct ModuleSpan {
    start: usize,
    end: usize,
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
        files: usize,
        symbols: usize,
        pairs: *const u64,
        pairs_len: usize,
        classes: *const u8,
        classes_len: usize,
        context: usize,
        compare: usize,
        prepare: usize,
        group: usize,
        read: usize,
        file: usize,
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
        site_count: usize,
        module_count: usize,
        mode: *const SourceMode,
        edges: *const std::ffi::c_void,
        edge_count: usize,
        imports: *const std::ffi::c_void,
        import_count: usize,
        context: usize,
        fill_sites: usize,
        fill_modules: usize,
        same: usize,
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

#[repr(C)]
struct AccountInput {
    file: usize,
    start: u64,
    end: u64,
    target: usize,
    binding: usize,
    call: bool,
}

struct LocalNames<'a> {
    accountant: &'a Accountant<'a>,
    path: &'a str,
    reading: &'a Reading<'a>,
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
    let out = unsafe { &mut *(context as *mut LocalNames<'_>) };
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<()> {
        for hit in unsafe { rows(ptr, len)? } {
            let name = out
                .accountant
                .wanted
                .get(hit.name)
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
                name: (*name).to_owned(),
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

unsafe extern "C" fn same_name(
    context: usize,
    binding: usize,
    name: usize,
    slot: usize,
    broken: bool,
) -> u32 {
    // SAFETY: the current observation batch borrows the sealed imports and parsed sites.
    let names = unsafe { &*(context as *const LocalNames<'_>) };
    let Some(row) = binding
        .checked_sub(1)
        .and_then(|id| names.accountant.index.sealed.imports().get(id))
    else {
        return 0;
    };
    let local = if broken {
        names.accountant.wanted.get(name).copied()
    } else {
        slot.checked_sub(1)
            .and_then(|id| names.reading.sites.as_ref()?.sites.get(id))
            .map(|site| site.name.as_str())
    };
    match local {
        None => 0,
        Some(word) if row.local_name.as_deref() == Some(word) => 1,
        Some(_) => 2,
    }
}

// SAFETY: `out` must be an initialized, exclusively lent batch of `len` rows.
unsafe fn fill<S, T>(
    parsed: Option<&[S]>,
    offset: usize,
    out: *mut T,
    len: usize,
    row: impl Fn(&S) -> T,
) -> u32 {
    let Some(parsed) = parsed.and_then(|rows| rows.get(offset..)?.get(..len)) else {
        return 0;
    };
    let out = unsafe { slice::from_raw_parts_mut(out, len) };
    for (slot, source) in out.iter_mut().zip(parsed) {
        *slot = row(source);
    }
    1
}

unsafe extern "C" fn fill_sites(
    context: usize,
    offset: usize,
    out: *mut SourceSite,
    len: usize,
) -> u32 {
    // SAFETY: Blood lends the batch and the visit's parsed file until return.
    let names = unsafe { &*(context as *const LocalNames<'_>) };
    let parsed = names.reading.sites.as_ref().map(|s| s.sites.as_slice());
    let site_row = |site: &NameSite| {
        let (role, default_export, top) = match &site.role {
            NameRole::Declaration { default, top } => (1, *default, *top),
            NameRole::Local => (2, false, false),
            NameRole::Closing => (3, false, false),
            NameRole::Export => (4, false, false),
            NameRole::Type => (5, false, false),
            NameRole::Value => (6, false, false),
            NameRole::Import => (7, false, false),
            NameRole::Member { .. } => (8, false, false),
            NameRole::Path => (10, false, false),
            NameRole::Renamed => (11, false, false),
        };
        SourceSite {
            start: site.span.start,
            end: site.span.end,
            group: names.accountant.group(&site.name),
            original: site
                .original
                .as_deref()
                .map_or(0, |word| names.accountant.group(word)),
            role,
            default_export,
            top,
        }
    };
    unsafe { fill(parsed, offset, out, len, site_row) }
}

unsafe extern "C" fn fill_modules(
    context: usize,
    offset: usize,
    out: *mut ModuleSpan,
    len: usize,
) -> u32 {
    // SAFETY: same lifetimes as fill_sites.
    let names = unsafe { &*(context as *const LocalNames<'_>) };
    let parsed = names.reading.sites.as_ref().map(|s| s.modules.as_slice());
    unsafe {
        fill(parsed, offset, out, len, |span| ModuleSpan {
            start: span.start,
            end: span.end,
        })
    }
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

struct Accountant<'a> {
    index: &'a GenerationIndex,
    calls_only: bool,
    wanted: Vec<&'a str>,
    words: Vec<u8>,
    ends: Vec<usize>,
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
    let (pairs, classes, _) = index.graph_inputs();
    let accountant = Accountant {
        index,
        calls_only: !matches!(query.operation, Operation::References | Operation::Impact),
        wanted: Vec::new(),
        words: Vec::new(),
        ends: Vec::new(),
    };
    let mut context = AccountContext {
        accountant,
        files: &files,
        source_count: sources.len(),
        input,
        prepared,
        evidence: None,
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
            files.len(),
            symbols.len(),
            pairs.as_ptr(),
            pairs.len(),
            classes.as_ptr(),
            classes.len(),
            std::ptr::from_mut(&mut context) as usize,
            compare_names as *const () as usize,
            prepare_names as *const () as usize,
            account_group as *const () as usize,
            read_evidence as *const () as usize,
            account_file as *const () as usize,
            visit_file as *const () as usize,
            size_of::<OnceLock<FileReading<'_>>>(),
            load_files as *const () as usize,
            discard_files as *const () as usize,
            std::ptr::from_ref(control) as usize,
            blood::check_control as *const () as usize,
        )
    })?;
    let error = context.error.take();
    // The lazy evidence query still borrows the account through the context.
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
    names: &Accountant<'_>,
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
                        names.words.as_ptr(),
                        names.words.len(),
                        names.ends.as_ptr(),
                        names.ends.len(),
                        data,
                    )
                })?;
                if scan != 1 {
                    let sites = match scan {
                        2 => None,
                        3 => name_sites(input.parsers, path, &text, &names.wanted),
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

unsafe extern "C" fn load_files(context: usize, address: usize, start: usize, count: usize) -> u32 {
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
        read_window(&ctx.input, files, &ctx.accountant, ctx.control, cells)?;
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
    accountant: Accountant<'a>,
    files: &'a [String],
    source_count: usize,
    input: SourceInput<'a>,
    prepared: &'a Roster,
    /// Imports are resolved on the first read, which a refused run never makes.
    evidence: Option<Box<dyn Iterator<Item = Result<AccountInput>> + 'a>>,
    account: &'a mut Account,
    control: &'a Control,
    error: Option<napi::Error>,
}

impl AccountContext<'_> {
    fn file(&self, at: usize) -> Option<usize> {
        if at >= self.source_count {
            return None;
        }
        self.accountant.index.file(self.files.get(at)?)
    }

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

unsafe extern "C" fn compare_names(context: usize, left: usize, right: usize) -> u32 {
    // SAFETY: the caller holds the sealed generation throughout sorting.
    let ctx = unsafe { &*(context as *const AccountContext<'_>) };
    let symbols = &ctx.accountant.index.sealed.symbols().symbols;
    let (Some(a), Some(b)) = (symbols.get(left), symbols.get(right)) else {
        return 0;
    };
    match a.simple_name.cmp(&b.simple_name) {
        std::cmp::Ordering::Less => 1,
        std::cmp::Ordering::Equal => 2,
        std::cmp::Ordering::Greater => 3,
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

unsafe extern "C" fn prepare_names(context: usize, ptr: *const AccountName, count: usize) -> u32 {
    // SAFETY: keep only strings borrowed from the generation after return.
    let ctx = unsafe { &mut *(context as *mut AccountContext<'_>) };
    ctx.provide(0, |ctx| {
        let symbols = &ctx.accountant.index.sealed.symbols().symbols;
        for name in unsafe { rows(ptr, count)? } {
            let symbol = symbols
                .get(name.symbol)
                .ok_or_else(|| native_error("invalid accounting name"))?;
            ctx.accountant.wanted.push(&symbol.simple_name);
            ctx.accountant
                .words
                .extend_from_slice(symbol.simple_name.as_bytes());
            ctx.accountant.ends.push(ctx.accountant.words.len());
        }
        Ok(1)
    })
}

unsafe extern "C" fn account_group(context: usize, id: usize) -> usize {
    // SAFETY: the query lends its symbols and sorted names until return.
    let ctx = unsafe { &mut *(context as *mut AccountContext<'_>) };
    ctx.provide(usize::MAX, |ctx| {
        let symbol = ctx
            .accountant
            .index
            .sealed
            .symbols()
            .symbols
            .get(id)
            .ok_or_else(|| native_error("invalid accounting symbol"))?;
        Ok(ctx
            .accountant
            .wanted
            .binary_search(&symbol.simple_name.as_str())
            .map_or(0, |group| group + 1))
    })
}

unsafe extern "C" fn read_evidence(context: usize, out: *mut AccountInput, len: usize) -> usize {
    // SAFETY: Blood lends the exclusive initialized scratch batch until return.
    let ctx = unsafe { &mut *(context as *mut AccountContext<'_>) };
    if out.is_null() || len == 0 || len > isize::MAX as usize / size_of::<AccountInput>() {
        return usize::MAX;
    }
    ctx.provide(usize::MAX, |ctx| {
        let rows = unsafe { slice::from_raw_parts_mut(out, len) };
        let evidence = match &mut ctx.evidence {
            Some(evidence) => evidence,
            empty => empty.insert(Box::new(Accountant::evidence_rows(
                ctx.accountant.index,
                ctx.prepared,
                ctx.control,
            )?)),
        };
        for (i, slot) in rows.iter_mut().enumerate() {
            let Some(row) = evidence.next() else {
                return Ok(i);
            };
            *slot = row?;
        }
        Ok(len)
    })
}

unsafe extern "C" fn account_file(context: usize, at: usize) -> usize {
    // SAFETY: the driver retains the context only during this query.
    let ctx = unsafe { &mut *(context as *mut AccountContext<'_>) };
    ctx.provide(usize::MAX, |ctx| Ok(ctx.file(at).map_or(0, |id| id + 1)))
}

unsafe extern "C" fn visit_file(
    context: usize,
    cell: usize,
    at: usize,
    slot: usize,
    names: *const AccountName,
    name_count: usize,
    edges: *const std::ffi::c_void,
    edge_count: usize,
    imports: *const std::ffi::c_void,
    import_count: usize,
) -> u32 {
    // SAFETY: the query lends all three slices only for this visit.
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
                let accountant = &ctx.accountant;
                let mode = SourceMode {
                    calls: accountant.calls_only,
                    data: reading.data,
                    broken: reading.broken,
                    indexed: slot != 0,
                    parsed: reading.sites.is_some(),
                    open_import: reading.sites.as_ref().is_some_and(|s| s.open_import),
                };
                let mut out = LocalNames {
                    accountant,
                    path,
                    reading,
                    places: &mut ctx.account.places,
                    omitted: 0,
                    error: None,
                };
                // SAFETY: names, edges and imports are passed back unchanged while
                // the Blood query still owns them. No borrowed slices escape.
                let ok = blood::checked(unsafe {
                    td_account_visit(
                        reading.text.as_ptr(),
                        reading.text.len(),
                        path.as_ptr(),
                        path.len(),
                        accountant.words.as_ptr(),
                        accountant.words.len(),
                        accountant.ends.as_ptr(),
                        accountant.ends.len(),
                        names,
                        name_count,
                        reading.sites.as_ref().map_or(0, |s| s.sites.len()),
                        reading.sites.as_ref().map_or(0, |s| s.modules.len()),
                        &mode,
                        edges,
                        edge_count,
                        imports,
                        import_count,
                        std::ptr::from_mut(&mut out) as usize,
                        fill_sites as *const () as usize,
                        fill_modules as *const () as usize,
                        same_name as *const () as usize,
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

impl Accountant<'_> {
    fn group(&self, word: &str) -> usize {
        self.wanted.binary_search(&word).map_or(0, |id| id + 1)
    }

    fn evidence_rows<'b>(
        index: &'b GenerationIndex,
        prepared: &'b Roster,
        control: &'b Control,
    ) -> Result<impl Iterator<Item = Result<AccountInput>> + 'b> {
        let edges = index
            .relations()
            .enumerate()
            .filter_map(|(i, (edge, source, target))| {
                // Skipped rows never reach the next batch checkpoint.
                if i % 1024 == 0
                    && let Err(error) = control.checkpoint()
                {
                    return Some(Err(error));
                }
                if matches!(
                    edge.kind,
                    RelationEdgeKindV1::Contains | RelationEdgeKindV1::Annotates
                ) {
                    return None;
                }
                Some(Ok(AccountInput {
                    file: index.file_of(source)? + 1,
                    start: edge.evidence_span.start_byte,
                    end: edge.evidence_span.end_byte,
                    target: target + 1,
                    binding: 0,
                    call: edge.kind == RelationEdgeKindV1::Calls,
                }))
            });
        let imports = facts::imports(index, prepared, true, control)?
            .enumerate()
            .map(|(id, import)| {
                let import = import?;
                let target = import
                    .target_symbol
                    .as_ref()
                    .and_then(|id| index.ordinal(id));
                Ok(AccountInput {
                    file: index
                        .file(&import.row.logical_path)
                        .map_or(0, |file| file + 1),
                    start: import.row.span.start_byte,
                    end: import.row.span.end_byte,
                    target: target.map_or(0, |target| target + 1),
                    binding: id + 1,
                    call: false,
                })
            });
        Ok(edges.chain(imports))
    }
}
