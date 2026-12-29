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

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::sync::OnceLock;

use napi::Result;
use napi_derive::napi;
use tracedecay_code_index::name_sites::{NameRole, NameSite, NameSites, mentions, name_sites};
use tracedecay_code_index::{ParserRegistry, is_test_framework_callback};
use tracedecay_domain::{CanonicalRelationEdgeV1, RelationEdgeKindV1};

use crate::capture::Roster;
use crate::selector::{GenerationIndex, Operation, Query};
use crate::traversal::Node;
use crate::words::{CheckoutSource, Contents, decode, is_minified, read};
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
#[derive(Clone, Copy, Default)]
struct OpenSite {
    start: usize,
    name: usize,
    line: u32,
    parsed: bool,
}

#[repr(C)]
#[derive(Default)]
struct Mention {
    start: usize,
    name: usize,
    role: u8,
    module_path: bool,
    renamed: bool,
    home: bool,
    callable: bool,
    scoped: bool,
    original: bool,
    default_export: bool,
    top: bool,
    related_call: bool,
    related_use: bool,
    unrelated: bool,
    resolved: bool,
    other: bool,
    declared_here: bool,
}

#[repr(C)]
struct AccountBatch {
    calls: bool,
    data: bool,
    last: bool,
}

unsafe extern "C" {
    fn td_open_places(
        batch: *const Mention,
        count: usize,
        text: *const u8,
        bytes: usize,
        mode: *const AccountBatch,
        sites: *mut OpenSite,
        capacity: usize,
        totals: *mut u32,
        totals_len: usize,
    ) -> bool;
}
const MAX_PARSED: usize = 1024 * 1024;

struct Wanted {
    /// Only functions. A type is used by what looks like no call.
    callable: bool,
    ids: HashSet<usize>,
    homes: HashSet<usize>,
}

struct Import<'a> {
    local: Option<&'a str>,
    span: (u64, u64),
    symbol: Option<usize>,
}

/// Names with other letters are not looked for, which the index does not split into words.
fn is_name(name: &str) -> bool {
    name.starts_with(|first: char| first.is_ascii_alphabetic() || first == '_' || first == '$')
        && name
            .bytes()
            .all(|next| next.is_ascii_alphanumeric() || next == b'_' || next == b'$')
}

/// Everything in one file that a followed name stands in.
struct Reading {
    text: String,
    sites: Option<NameSites>,
    /// Lines mean nothing in it.
    data: bool,
    /// A parser reads the language, but did not understand this file.
    broken: bool,
}

struct Accountant<'a> {
    index: &'a GenerationIndex,
    calls_only: bool,
    wanted: Vec<(String, Wanted)>,
    /// The same methods in the interfaces and base classes of their types. A call of
    /// one can run a followed method.
    inherited: blood::OrdinalSet,
    /// Relations by file and end of their evidence.
    relations: HashMap<(usize, u64), Vec<&'a CanonicalRelationEdgeV1>>,
    imports: HashMap<usize, Vec<Import<'a>>>,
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
    let (truncated, wanted) = index.with_reached(query, control, true, |walk| {
        let mut wanted = BTreeMap::<String, Wanted>::new();
        for (node, _) in walk.visited() {
            control.checkpoint()?;
            let Node::Symbol(id) = node else {
                return Err(native_error("unexpected accounting file node"));
            };
            let Some(file) = index.file_of(id) else {
                continue;
            };
            let record = &symbols[id];
            if is_test_framework_callback(record) || !is_name(&record.simple_name) {
                continue;
            }
            let entry = wanted
                .entry(record.simple_name.clone())
                .or_insert_with(|| Wanted {
                    callable: true,
                    ids: HashSet::new(),
                    homes: HashSet::new(),
                });
            entry.callable &= record.kind.contains("function") || record.kind.contains("method");
            entry.ids.insert(id);
            entry.homes.insert(file);
        }

        Ok((walk.truncated, wanted))
    })?;
    let mut account = Account {
        truncated,
        ..Account::default()
    };
    // Thousands of names would take long and list too much to look at.
    if truncated {
        return Ok(account);
    }
    let parsers = ParserRegistry::new();
    let texts = sources
        .iter()
        .map(|(path, text)| (path.as_str(), text.as_str()))
        .collect::<HashMap<_, _>>();
    let names = wanted.keys().map(String::as_str).collect::<BTreeSet<_>>();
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
    let found = read_all(
        &parsers,
        Path::new(root),
        &files,
        &texts,
        &names,
        hosted.as_ref(),
        control,
    )?;
    let accountant = Accountant::new(index, prepared, query, wanted, control)?;
    for (at, (path, reading)) in files.iter().zip(&found).enumerate() {
        control.checkpoint()?;
        let reading = match reading {
            FileReading::NoMention => continue,
            FileReading::Unreadable => {
                account.unreadable.push(path.clone());
                continue;
            }
            FileReading::Found(reading) => reading,
        };
        let file = (at < sources.len()).then(|| index.file(path)).flatten();
        account.more_places = account.more_places.saturating_add(accountant.judge(
            path,
            file,
            reading,
            &mut account.places,
            control,
        )?);
    }
    Ok(account)
}

enum FileReading {
    NoMention,
    Unreadable,
    Found(Reading),
}

/// Each completed read fills one row. An unfilled cell is a scheduler error.
fn read_all(
    parsers: &ParserRegistry,
    root: &Path,
    files: &[String],
    texts: &HashMap<&str, &str>,
    names: &BTreeSet<&str>,
    hosted: Option<&HashMap<&str, &CheckoutSource>>,
    control: &Control,
) -> Result<Vec<FileReading>> {
    let holds = |text: &str| {
        names
            .iter()
            .any(|name| mentions(text, name).next().is_some())
    };
    let rows = (0..files.len())
        .map(|_| OnceLock::new())
        .collect::<Vec<_>>();
    blood::readers(
        files.len(),
        false,
        || control.checkpoint().map(|()| true),
        |_, range| {
            for at in range {
                let path = &files[at];
                let (text, data) = match texts.get(path.as_str()) {
                    Some(text) => ((*text).to_owned(), false),
                    None => match match hosted {
                        None => read(&root.join(path)),
                        Some(files) => files
                            .get(path.as_str())
                            .and_then(|file| file.bytes.as_ref())
                            .map_or(Contents::Unreadable, |bytes| decode(bytes.to_vec())),
                    } {
                        Contents::Text(text) => (text, false),
                        Contents::Data(bytes) => {
                            // UTF-16 without a mark, or source with a stray NUL.
                            let bytes = bytes
                                .into_iter()
                                .filter(|byte| *byte != 0)
                                .collect::<Vec<_>>();
                            (String::from_utf8_lossy(&bytes).into_owned(), true)
                        }
                        Contents::Unreadable => {
                            rows[at]
                                .set(FileReading::Unreadable)
                                .map_err(|_| native_error("duplicate checkout read"))?;
                            continue;
                        }
                    },
                };
                if holds(&text) {
                    // The graph reads neither, so nothing there could be explained.
                    let sites = if data || text.len() > MAX_PARSED || is_minified(&text) {
                        None
                    } else {
                        name_sites(parsers, path, &text, names)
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
    control.checkpoint()?;
    rows.into_iter()
        .map(|row| {
            row.into_inner()
                .ok_or_else(|| native_error("missing checkout read"))
        })
        .collect()
}

impl<'a> Accountant<'a> {
    fn new(
        index: &'a GenerationIndex,
        prepared: &'a Roster,
        query: &Query,
        wanted: BTreeMap<String, Wanted>,
        control: &'a Control,
    ) -> Result<Self> {
        let mut relations = HashMap::<_, Vec<_>>::new();
        let mut owners = Vec::new();
        let mut bases = Vec::new();
        let mut candidates = Vec::new();
        for (edge, source, target) in index.relations() {
            control.checkpoint()?;
            let link = blood::TypeLink {
                owner: source,
                target,
            };
            match edge.kind {
                RelationEdgeKindV1::Contains => {
                    let member = &index.sealed.symbols().symbols[target];
                    if let Some(group) = wanted.get(&member.simple_name) {
                        if group.ids.contains(&target) {
                            owners.push(source);
                        } else {
                            candidates.push(link);
                        }
                    }
                    continue;
                }
                RelationEdgeKindV1::Implements | RelationEdgeKindV1::Extends => bases.push(link),
                RelationEdgeKindV1::Annotates => continue,
                _ => {}
            }
            // An answer shows only relations from code it can show.
            if let Some(file) = index.file_of(source) {
                relations
                    .entry((file, edge.evidence_span.end_byte))
                    .or_default()
                    .push(edge);
            }
        }
        let files = index
            .sealed
            .snapshot()
            .files
            .iter()
            .enumerate()
            .map(|(at, row)| (row.logical_path.as_str(), at))
            .collect::<HashMap<_, _>>();
        let mut imports = HashMap::<_, Vec<_>>::new();
        for import in facts::imports(index, prepared, true, control)? {
            let import = import?;
            if let Some(&file) = files.get(import.row.logical_path.as_str()) {
                imports.entry(file).or_default().push(Import {
                    local: import.row.local_name.as_deref(),
                    span: (import.row.span.start_byte, import.row.span.end_byte),
                    symbol: import
                        .target_symbol
                        .as_ref()
                        .and_then(|id| index.ordinal(id)),
                });
            }
        }
        Ok(Self {
            inherited: blood::OrdinalSet::inherited(
                index.sealed.symbols().symbols.len(),
                &owners,
                &bases,
                &candidates,
                control,
            )?,
            index,
            calls_only: !matches!(query.operation, Operation::References | Operation::Impact),
            wanted: wanted.into_iter().collect(),
            relations,
            imports,
        })
    }

    /// Adds the places of the file that nothing explains, and returns how many more
    /// there are. `file` is its place in the graph, when the graph holds it.
    fn judge(
        &self,
        path: &str,
        file: Option<usize>,
        reading: &Reading,
        places: &mut Vec<OpenPlace>,
        control: &Control,
    ) -> Result<u32> {
        let sites = reading
            .sites
            .iter()
            .flat_map(|sites| &sites.sites)
            .map(|site| (site.span.start, site))
            .collect::<HashMap<_, _>>();
        let mut selected = [OpenSite::default(); 20];
        let mut totals = [0u32; 2];
        let mut batch = Vec::<Mention>::with_capacity(128);
        let mut submit = |batch: &mut Vec<Mention>, last: bool| -> Result<()> {
            control.checkpoint()?;
            // SAFETY: Blood borrows this batch synchronously. Only the bounded
            // prefix and counts survive, with no pointers into the batch.
            if !blood::checked(unsafe {
                td_open_places(
                    batch.as_ptr(),
                    batch.len(),
                    reading.text.as_ptr(),
                    reading.text.len(),
                    &AccountBatch {
                        calls: self.calls_only,
                        data: reading.data,
                        last,
                    },
                    selected.as_mut_ptr(),
                    selected.len(),
                    totals.as_mut_ptr(),
                    totals.len(),
                )
            })? {
                return Err(native_error("invalid accounting evidence"));
            }
            batch.clear();
            Ok(())
        };
        let mut record = |name: usize,
                          start: usize,
                          site: Option<&NameSite>,
                          module_path: bool,
                          renamed: bool|
         -> Result<()> {
            let mut fact = Mention {
                start,
                name,
                module_path,
                renamed,
                ..Mention::default()
            };
            if let Some(site) = site {
                self.evidence(
                    file,
                    path,
                    site,
                    reading.sites.as_ref(),
                    &self.wanted[name].1,
                    &mut fact,
                );
            }
            if reading.broken
                && let Some(file) = file
            {
                self.partial_evidence(file, &mut fact);
            }
            batch.push(fact);
            if batch.len() == 128 {
                submit(&mut batch, false)?;
            }
            Ok(())
        };
        for (id, (name, _)) in self.wanted.iter().enumerate() {
            for place in mentions(&reading.text, name) {
                let module_path = reading
                    .sites
                    .iter()
                    .flat_map(|sites| &sites.modules)
                    .any(|module| module.start <= place.start && place.end <= module.end);
                let site = sites
                    .get(&place.start)
                    .copied()
                    .filter(|site| site.span == place);
                let renamed = !is_script(path)
                    && site.is_some_and(|site| site.role == NameRole::Import)
                    && reading.text[place.end..].trim_start().starts_with("as ");
                record(id, place.start, site, module_path, renamed)?;
            }
        }
        for site in sites.values() {
            if let Some(original) = &site.original
                && let Ok(id) = self.wanted.binary_search_by(|(name, _)| name.cmp(original))
            {
                record(id, site.span.start, Some(site), false, false)?;
            }
        }
        submit(&mut batch, true)?;
        for hit in selected
            .get(..totals[0] as usize)
            .ok_or_else(|| native_error("invalid accounting count"))?
        {
            let (name, _) = self
                .wanted
                .get(hit.name)
                .ok_or_else(|| native_error("invalid accounting name"))?;
            let site = if hit.parsed {
                sites.get(&hit.start).copied()
            } else {
                None
            };
            places.push(OpenPlace {
                path: path.to_owned(),
                line: hit.line,
                name: name.clone(),
                form: form(reading, site, hit.start).to_owned(),
            });
        }
        Ok(totals[1])
    }

    // A broken syntax tree cannot identify locals or aliases. Only exact
    // spans from canonical evidence can establish what the answer shows.
    fn partial_evidence(&self, file: usize, fact: &mut Mention) {
        let (name, wanted) = &self.wanted[fact.name];
        let start = fact.start as u64;
        let end = start + name.len() as u64;
        fact.role = 9;
        fact.home = wanted.homes.contains(&file);
        for edge in self
            .relations
            .get(&(file, end))
            .into_iter()
            .flatten()
            .filter(|edge| edge.evidence_span.start_byte <= start)
        {
            if let Some(target) = self.index.ordinal(&edge.to_occurrence)
                && self
                    .wanted
                    .iter()
                    .any(|(_, group)| group.ids.contains(&target))
            {
                fact.related_call |= edge.kind == RelationEdgeKindV1::Calls;
                fact.related_use = true;
            }
        }
        fact.resolved = self.imports.get(&file).into_iter().flatten().any(|import| {
            import.local == Some(name.as_str())
                && import.span.0 <= start
                && import.span.1 == end
                && import.symbol.is_some_and(|id| wanted.ids.contains(&id))
        });
    }

    // Preserve separate observations for calls, references and other targets.
    // The provider never suppresses a mention based on the query mode.
    fn evidence(
        &self,
        file: Option<usize>,
        path: &str,
        site: &NameSite,
        sites: Option<&NameSites>,
        wanted: &Wanted,
        fact: &mut Mention,
    ) {
        fact.callable = wanted.callable;
        fact.scoped = is_script(path) || path.ends_with(".rs");
        fact.original = site.original.is_some();
        fact.role = match &site.role {
            NameRole::Declaration { default, top } => {
                fact.default_export = *default;
                fact.top = *top;
                1
            }
            NameRole::Local => 2,
            NameRole::Closing => 3,
            NameRole::Export => 4,
            NameRole::Type => 5,
            NameRole::Value => 6,
            NameRole::Import => 7,
            NameRole::Member { .. } | NameRole::Path | NameRole::Renamed => 8,
        };
        fact.home = file.is_some_and(|id| wanted.homes.contains(&id));
        let start = site.span.start as u64;
        if let Some(file) = file {
            for edge in self
                .relations
                .get(&(file, site.span.end as u64))
                .into_iter()
                .flatten()
                .filter(|edge| edge.evidence_span.start_byte <= start)
            {
                if let Some(target) = self.index.ordinal(&edge.to_occurrence) {
                    if wanted.ids.contains(&target) {
                        fact.related_call |= edge.kind == RelationEdgeKindV1::Calls;
                        fact.related_use = true;
                    } else {
                        fact.unrelated |= !self.inherited.contains(target);
                    }
                }
            }
            let mut imports = self.imports.get(&file).into_iter().flatten();
            match site.role {
                NameRole::Import => {
                    if let Some(target) = imports
                        .find(|row| row.span.0 <= start && start < row.span.1)
                        .and_then(|row| row.symbol)
                    {
                        fact.resolved = true;
                        fact.other = !wanted.ids.contains(&target);
                    }
                }
                NameRole::Export | NameRole::Value => {
                    let mut local = imports
                        .filter(|row| row.local == Some(site.name.as_str()))
                        .peekable();
                    fact.other = true;
                    fact.resolved = local.peek().is_some()
                        && local.all(|row| {
                            if let Some(symbol) = row.symbol {
                                fact.other &= !wanted.ids.contains(&symbol);
                                true
                            } else {
                                false
                            }
                        });
                }
                _ => {}
            }
        }
        if site.role == NameRole::Value && !fact.home && !fact.related_call && !fact.unrelated {
            fact.declared_here = declares_itself(path, site, sites);
        }
    }
}

/// The file declares the name at its top level and takes it from nowhere else.
fn declares_itself(path: &str, site: &NameSite, sites: Option<&NameSites>) -> bool {
    let known = is_script(path) || [".rs", ".py", ".go"].iter().any(|end| path.ends_with(end));
    known
        && site.original.is_none()
        && sites.is_some_and(|sites| {
            let same = || sites.sites.iter().filter(|other| other.name == site.name);
            !sites.open_import
                && same().any(|other| matches!(other.role, NameRole::Declaration { top: true, .. }))
                && !same().any(|other| matches!(other.role, NameRole::Import | NameRole::Renamed))
        })
}

fn is_script(path: &str) -> bool {
    [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]
        .iter()
        .any(|end| path.ends_with(end))
}

/// What stands at a place, for whoever decides about it.
fn form(reading: &Reading, site: Option<&NameSite>, start: usize) -> &'static str {
    match site.map(|site| &site.role) {
        Some(NameRole::Member { .. }) => "a member of something",
        Some(NameRole::Import | NameRole::Path) => "an import that was not resolved",
        Some(NameRole::Renamed | NameRole::Export) => "an export",
        Some(NameRole::Declaration { .. }) => "a default export",
        Some(NameRole::Type) => "a type",
        Some(_) => "a use that is no resolved call",
        None if reading.broken => "in code that did not parse",
        None if reading.sites.is_none() => "text",
        None => {
            let line = reading.text[..start].rfind('\n').map_or(0, |at| at + 1);
            let before = reading.text[line..start].trim_start();
            if before.contains("//")
                || before.contains("/*")
                || before.starts_with(['*', '#'])
                || before.contains(" #")
            {
                "a comment"
            } else {
                "a string or comment"
            }
        }
    }
}
