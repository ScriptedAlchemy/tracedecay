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

use napi::bindgen_prelude::Uint8Array;
use napi_derive::napi;
use tracedecay_code_index::ParserRegistry;
use tracedecay_code_index::blood::Text;
use tracedecay_code_index::name_sites::{ModuleSpan, NameSites, SourceSite, name_sites};

use crate::capture::Roster;
use crate::declarations::{Anchor, SymbolLabel, kind_bit};
use crate::selector::{GenerationIndex, Operation, Query};
use crate::tape::{Answer, Rows, Shape, Tape, flag, number, record};
use crate::{Control, Result, blood, facts, native_error};

/// An invocation-scoped host read, including paths whose bytes were withheld.
#[napi(object)]
pub struct CheckoutSource {
    pub path: String,
    pub bytes: Option<Uint8Array>,
    pub version: Option<String>,
    pub size: u32,
    pub missing: bool,
}

/// What a file holds, as far as its words are concerned.
enum Contents {
    Text(String),
    /// It has NUL bytes, so it is data, or source with a stray one.
    Data(Vec<u8>),
    /// It exists and cannot be read.
    Unreadable,
}

fn read(path: &Path) -> Contents {
    let mut options = std::fs::File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // The listing names files. Never follow a link or wait on a pipe.
        const FLAGS: i32 = if cfg!(target_os = "macos") {
            0x0100 | 0x0004
        } else {
            0o400_000 | 0o4_000
        };
        options.custom_flags(FLAGS);
    }
    let mut bytes = Vec::new();
    match options
        .open(path)
        .and_then(|mut file| std::io::Read::read_to_end(&mut file, &mut bytes))
    {
        Ok(_) => decode(bytes),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Contents::Text(String::new()),
        Err(_) => Contents::Unreadable,
    }
}

fn decode(bytes: Vec<u8>) -> Contents {
    let wide = |unit: fn([u8; 2]) -> u16| {
        let units = bytes[2..].as_chunks::<2>().0.iter().copied().map(unit);
        char::decode_utf16(units)
            .map(|next| next.unwrap_or(char::REPLACEMENT_CHARACTER))
            .collect()
    };
    if bytes.starts_with(&[0xff, 0xfe]) {
        return Contents::Text(wide(u16::from_le_bytes));
    }
    if bytes.starts_with(&[0xfe, 0xff]) {
        return Contents::Text(wide(u16::from_be_bytes));
    }
    if bytes.contains(&0) {
        return Contents::Data(bytes);
    }
    // An old encoding spoils a comment, not the names around it.
    Contents::Text(match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(error) => String::from_utf8_lossy(error.as_bytes()).into_owned(),
    })
}

/// A place that holds a followed name and that nothing explains.
pub(crate) struct OpenPlace {
    pub path: String,
    /// 0 for a file whose lines cannot be counted.
    pub line: u32,
    pub name: String,
    /// What stands there, in a few words.
    pub form: String,
}

#[derive(Default)]
pub(crate) struct Account {
    /// The walk stopped before it had seen every declaration it reaches.
    pub truncated: bool,
    /// The places without an explanation, project code first.
    pub places: Vec<OpenPlace>,
    /// How many more there are in files with many of them.
    pub more_places: u32,
    /// Files that could not be read.
    pub unreadable: Vec<String>,
}

impl Account {
    pub(crate) fn publish(&self) -> Result<Answer> {
        let mut tape = Tape::default();
        let mut places = Rows::default();
        for place in &self.places {
            let cells = [
                tape.text(&place.path),
                number(place.line),
                tape.text(&place.name),
                tape.text(&place.form),
            ];
            places.push(&record(Shape::Place, &cells));
        }
        let cells = [
            flag(self.truncated),
            tape.list(&places),
            number(self.more_places),
            tape.texts(&self.unreadable),
        ];
        tape.publish(&record(Shape::Account, &cells))
    }
}

/// Everything Blood calls back for during one query.
#[repr(C)]
struct AccountHost {
    context: usize,
    control: usize,
    check: usize,
    stride: usize,
    spans: usize,
    imports: usize,
    load: usize,
    discard: usize,
    reading: usize,
    transfer: usize,
    place: usize,
}

/// The lengths of a reading and what its reader learned about the text.
#[repr(C)]
struct AccountReading {
    slot: usize,
    path: usize,
    text: usize,
    sites: usize,
    modules: usize,
    /// Lines mean nothing in it.
    data: bool,
    /// A parser reads the language, but did not understand this file.
    broken: bool,
    parsed: bool,
    open_import: bool,
}

unsafe extern "C" {
    fn td_account_execute(
        truncated: bool,
        calls: bool,
        reached: *mut usize,
        reached_len: usize,
        anchors: *const Anchor,
        anchors_len: usize,
        labels: *const SymbolLabel,
        labels_len: usize,
        pairs: *const u64,
        pairs_len: usize,
        classes: *const u8,
        classes_len: usize,
        files: usize,
        host: *const AccountHost,
        omitted: *mut u32,
        omitted_len: usize,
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
}

#[repr(C)]
struct AccountSpan {
    start: u64,
    end: u64,
    kind: u64,
}

#[repr(C)]
struct AccountImport {
    file: usize,
    start: u64,
    end: u64,
    target: usize,
    local: Text,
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
    let (truncated, mut reached) = index.followed(query, control)?;
    // Text supplied with the query wins over the same path in the checkout.
    let mut held = hosted
        .unwrap_or_default()
        .iter()
        .map(|file| (file.path.as_str(), Held::Checkout(file.bytes.as_deref())))
        .collect::<HashMap<_, _>>();
    held.extend(
        sources
            .iter()
            .map(|(path, text)| (path.as_str(), Held::Source(text.as_str()))),
    );
    let input = SourceInput {
        parsers: ParserRegistry::new(),
        root: Path::new(root),
        sources: &sources,
        others,
        held,
        hosted: hosted.is_some(),
    };
    let files = sources.len() + others.len();
    let mut account = Account::default();
    let (pairs, classes, anchors) = index.graph_inputs();
    let labels = index.labels();
    let mut context = AccountContext {
        index,
        input,
        prepared,
        imports: None,
        account: &mut account,
        control,
        error: None,
    };
    let host = AccountHost {
        context: std::ptr::from_mut(&mut context) as usize,
        control: std::ptr::from_ref(control) as usize,
        check: blood::check_control as *const () as usize,
        stride: size_of::<OnceLock<FileReading<'_>>>(),
        spans: read_spans as *const () as usize,
        imports: read_imports as *const () as usize,
        load: load_files as *const () as usize,
        discard: discard_files as *const () as usize,
        reading: describe_reading as *const () as usize,
        transfer: transfer_reading as *const () as usize,
        place: push_place as *const () as usize,
    };
    let mut omitted = 0;
    // SAFETY: the provider and all its inputs outlive this synchronous query.
    // Blood owns the directory and the reading it is observing.
    let status = blood::checked(unsafe {
        td_account_execute(
            truncated,
            !matches!(query.operation, Operation::References | Operation::Impact),
            reached.as_mut_ptr(),
            reached.len(),
            anchors.as_ptr(),
            anchors.len(),
            labels.as_ptr(),
            labels.len(),
            pairs.as_ptr(),
            pairs.len(),
            classes.as_ptr(),
            classes.len(),
            files,
            &host,
            &mut omitted,
            1,
        )
    })?;
    let error = context.error.take();
    // The lazy import query still borrows the account through the context.
    drop(context);
    if let Some(error) = error {
        return Err(error);
    }
    match status {
        1 => account.more_places = omitted,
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

/// Everything in one file that a followed name stands in.
struct Reading<'a> {
    text: Cow<'a, str>,
    data: bool,
    /// Without a parser for the language, only the text counts.
    sites: Option<NameSites>,
}

#[derive(Clone, Copy)]
enum Held<'a> {
    Source(&'a str),
    /// Without bytes when the host could not or would not read the file.
    Checkout(Option<&'a [u8]>),
}

struct SourceInput<'a> {
    parsers: ParserRegistry,
    root: &'a Path,
    sources: &'a [(String, String)],
    others: &'a [String],
    held: HashMap<&'a str, Held<'a>>,
    /// The host read the checkout, so nothing here opens a file.
    hosted: bool,
}

impl<'a> SourceInput<'a> {
    /// Files count in reading order, the sources before the others.
    fn path(&self, at: usize) -> Result<&'a str> {
        self.sources
            .get(at)
            .map(|(path, _)| path)
            .or_else(|| self.others.get(at.checked_sub(self.sources.len())?))
            .map(String::as_str)
            .ok_or_else(|| native_error("invalid accounting file"))
    }

    fn text(&self, path: &str) -> Option<(Cow<'a, str>, bool)> {
        let contents = match self.held.get(path) {
            Some(Held::Source(text)) => return Some((Cow::Borrowed(*text), false)),
            Some(Held::Checkout(bytes)) => {
                bytes.map_or(Contents::Unreadable, |bytes| decode(bytes.to_vec()))
            }
            None if self.hosted => Contents::Unreadable,
            None => read(&self.root.join(path)),
        };
        match contents {
            Contents::Text(text) => Some((Cow::Owned(text), false)),
            Contents::Data(mut bytes) => {
                // UTF-16 without a mark, or source with a stray NUL.
                bytes.retain(|byte| *byte != 0);
                let text = String::from_utf8_lossy(&bytes).into_owned();
                Some((Cow::Owned(text), true))
            }
            Contents::Unreadable => None,
        }
    }

    fn read(
        &self,
        at: usize,
        words: &[u8],
        ends: &[usize],
        control: &Control,
    ) -> Result<FileReading<'a>> {
        let path = self.path(at)?;
        let Some((text, data)) = self.text(path) else {
            return Ok(FileReading::Unreadable);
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
        let sites = match scan {
            1 => return Ok(FileReading::NoMention),
            2 => None,
            3 => {
                let mut checkpoint = Ok(());
                let sites = name_sites(&self.parsers, path, &text, words, ends, &mut || {
                    checkpoint = control.checkpoint();
                    checkpoint.is_ok()
                });
                checkpoint?;
                sites.map_err(native_error)?
            }
            _ => return Err(native_error("invalid source scan")),
        };
        Ok(FileReading::Found(Reading { text, data, sites }))
    }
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
    // stride. No reader outlives blood::readers, including on admission failure.
    let ctx = unsafe { &mut *(context as *mut AccountContext<'_>) };
    let ptr = address as *mut OnceLock<FileReading<'_>>;
    for offset in 0..count {
        unsafe { ptr.add(offset).write(OnceLock::new()) };
    }
    let ok = ctx.provide(0, |ctx| {
        let cells = unsafe { slice::from_raw_parts(ptr, count) };
        // SAFETY: Blood lends the packed names until every reader has joined.
        let (words, ends) = unsafe { (rows(words, words_len)?, rows(ends, ends_len)?) };
        let (input, control) = (&ctx.input, ctx.control);
        blood::readers(
            count,
            || control.checkpoint().map(|()| true),
            |_, range| {
                for at in range {
                    cells[at]
                        .set(input.read(start + at, words, ends, control)?)
                        .map_err(|_| native_error("duplicate checkout read"))?;
                }
                Ok(())
            },
        )?;
        control.checkpoint()?;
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
    input: SourceInput<'a>,
    prepared: &'a Roster,
    /// Imports are resolved on the first read, which a refused run never makes.
    imports: Option<Box<dyn Iterator<Item = Result<AccountImport>> + 'a>>,
    account: &'a mut Account,
    control: &'a Control,
    error: Option<crate::Error>,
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

// SAFETY: callers must pass a buffer that the current synchronous Blood
// callback lends exclusively, initialized for len rows.
unsafe fn fill<T: Copy>(ptr: *mut T, len: usize, rows: &[T]) -> Result<()> {
    if len != rows.len() {
        return Err(native_error("invalid accounting transfer"));
    }
    if len != 0 {
        unsafe { batch(ptr, len)? }.copy_from_slice(rows);
    }
    Ok(())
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
                kind: kind_bit(edge.kind),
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

unsafe extern "C" fn describe_reading(
    context: usize,
    cell: usize,
    file: usize,
    out: *mut AccountReading,
    len: usize,
) -> u32 {
    // SAFETY: Blood lends the exclusive initialized row until return.
    let ctx = unsafe { &mut *(context as *mut AccountContext<'_>) };
    ctx.provide(0, |ctx| {
        let path = ctx.input.path(file)?;
        // SAFETY: this cell belongs to the joined window until discard_files.
        let reading = unsafe { &*(cell as *const OnceLock<FileReading<'_>>) };
        let reading = match reading.get() {
            Some(FileReading::Found(reading)) => reading,
            Some(FileReading::NoMention) => return Ok(1),
            Some(FileReading::Unreadable) => {
                ctx.account.unreadable.push(path.to_owned());
                return Ok(1);
            }
            None => return Err(native_error("missing accounting file")),
        };
        // A broken file has no rows that can be trusted.
        let broken = reading.sites.as_ref().is_some_and(|sites| sites.broken);
        let sites = reading.sites.as_ref().filter(|_| !broken);
        // Text beside the sources stands outside the index even under an indexed path.
        let slot = if file < ctx.input.sources.len() {
            ctx.index.file(path).map_or(0, |file| file + 1)
        } else {
            0
        };
        let out = unsafe { batch(out, len)? };
        let [row] = out else {
            return Err(native_error("invalid accounting batch"));
        };
        *row = AccountReading {
            slot,
            path: path.len(),
            text: reading.text.len(),
            sites: sites.map_or(0, |sites| sites.sites.len()),
            modules: sites.map_or(0, |sites| sites.modules.len()),
            data: reading.data,
            broken,
            parsed: sites.is_some(),
            open_import: sites.is_some_and(|sites| sites.open_import),
        };
        Ok(2)
    })
}

unsafe extern "C" fn transfer_reading(
    context: usize,
    cell: usize,
    file: usize,
    path: *mut u8,
    path_len: usize,
    text: *mut u8,
    text_len: usize,
    sites: *mut SourceSite,
    site_count: usize,
    modules: *mut ModuleSpan,
    module_count: usize,
) -> u32 {
    // SAFETY: Blood lends four disjoint initialized buffers until return.
    let ctx = unsafe { &mut *(context as *mut AccountContext<'_>) };
    ctx.provide(0, |ctx| {
        // SAFETY: every reader has joined, so the driver holds the only
        // reference. Taking the value frees it here, before the observation.
        let reading = unsafe { &mut *(cell as *mut OnceLock<FileReading<'_>>) };
        let Some(FileReading::Found(reading)) = reading.take() else {
            return Err(native_error("missing accounting file"));
        };
        let rows = reading
            .sites
            .filter(|sites| !sites.broken)
            .unwrap_or_default();
        unsafe {
            fill(path, path_len, ctx.input.path(file)?.as_bytes())?;
            fill(text, text_len, reading.text.as_bytes())?;
            fill(sites, site_count, &rows.sites)?;
            fill(modules, module_count, &rows.modules)?;
        }
        Ok(1)
    })
}

unsafe extern "C" fn push_place(
    context: usize,
    file: usize,
    line: u32,
    name: *const u8,
    name_len: usize,
    form: *const u8,
    form_len: usize,
) -> u32 {
    // SAFETY: Blood lends both texts only for this callback.
    let ctx = unsafe { &mut *(context as *mut AccountContext<'_>) };
    ctx.provide(0, |ctx| {
        let (name, form) = unsafe { (rows(name, name_len)?, rows(form, form_len)?) };
        ctx.account.places.push(OpenPlace {
            path: ctx.input.path(file)?.to_owned(),
            line,
            name: str::from_utf8(name).map_err(native_error)?.to_owned(),
            form: str::from_utf8(form).map_err(native_error)?.to_owned(),
        });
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
                local: import.row.local_name.as_deref().into(),
            })
        }),
    )
}
