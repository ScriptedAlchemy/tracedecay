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
    ordinal: usize,
    line: u32,
}

unsafe extern "C" {
    fn td_open_places(
        starts: *const usize,
        count: usize,
        text: *const u8,
        bytes: usize,
        data: bool,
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
    wanted: BTreeMap<String, Wanted>,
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
    let walk = index.reached_walk(query, control, true)?;
    let truncated = walk.truncated;
    let mut account = Account {
        truncated,
        ..Account::default()
    };
    // Thousands of names would take long and list too much to look at.
    if truncated {
        return Ok(account);
    }
    let symbols = &index.sealed.symbols().symbols;
    let parsers = ParserRegistry::new();
    let texts = sources
        .iter()
        .map(|(path, text)| (path.as_str(), text.as_str()))
        .collect::<HashMap<_, _>>();
    let mut wanted = BTreeMap::<String, Wanted>::new();
    for (node, _) in walk.visited {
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
            wanted,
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
    ) -> Result<u32> {
        let sites = reading
            .sites
            .iter()
            .flat_map(|sites| &sites.sites)
            .map(|site| (site.span.start, site))
            .collect::<HashMap<_, _>>();
        let mut open = Vec::new();
        for (name, wanted) in &self.wanted {
            for place in mentions(&reading.text, name) {
                // `from './name'` names a file. What it takes from there stands beside it.
                if reading
                    .sites
                    .iter()
                    .flat_map(|sites| &sites.modules)
                    .any(|module| module.start <= place.start && place.end <= module.end)
                {
                    continue;
                }
                let site = sites.get(&place.start).filter(|site| site.span == place);
                // Only a module of JavaScript keeps another name to itself.
                let renamed = !is_script(path)
                    && site.is_some_and(|site| site.role == NameRole::Import)
                    && reading.text[place.end..].trim_start().starts_with("as ");
                let explained = !renamed
                    && site.is_some_and(|site| {
                        self.explained(file, path, site, reading.sites.as_ref(), wanted)
                    });
                if !explained {
                    open.push((place.start, name, site.copied()));
                }
            }
        }
        // What an import calls by another name here.
        for site in sites.values().filter(|site| site.original.is_some()) {
            let name = site.original.as_deref().unwrap_or(&site.name);
            if let Some((name, wanted)) = self.wanted.get_key_value(name)
                && !self.explained(file, path, site, reading.sites.as_ref(), wanted)
            {
                open.push((site.span.start, name, Some(site)));
            }
        }
        if open.is_empty() {
            return Ok(0);
        }
        let starts = open.iter().map(|row| row.0).collect::<Vec<_>>();
        let mut selected = [OpenSite::default(); 20];
        let mut totals = [0u32; 2];
        // SAFETY: inputs remain pinned while Blood fills the disjoint result buffers.
        if !blood::checked(unsafe {
            td_open_places(
                starts.as_ptr(),
                starts.len(),
                reading.text.as_ptr(),
                reading.text.len(),
                reading.data,
                selected.as_mut_ptr(),
                selected.len(),
                totals.as_mut_ptr(),
                totals.len(),
            )
        })? {
            return Err(native_error("invalid accounting positions"));
        }
        for hit in selected
            .get(..totals[0] as usize)
            .ok_or_else(|| native_error("invalid accounting count"))?
        {
            let &(start, name, site) = open
                .get(hit.ordinal)
                .ok_or_else(|| native_error("invalid accounting ordinal"))?;
            places.push(OpenPlace {
                path: path.to_owned(),
                line: hit.line,
                name: name.clone(),
                form: form(reading, site, start).to_owned(),
            });
        }
        Ok(totals[1])
    }

    fn explained(
        &self,
        file: Option<usize>,
        path: &str,
        site: &NameSite,
        sites: Option<&NameSites>,
        wanted: &Wanted,
    ) -> bool {
        if let Some(file) = file {
            if self.related(file, site, wanted) {
                return true;
            }
            if site.role == NameRole::Import {
                return self.imported(file, site, wanted);
            }
        }
        let home = file.is_some_and(|file| wanted.homes.contains(&file));
        match &site.role {
            // `export default name` hands it on under any name.
            NameRole::Declaration { default, top } => !default || (*top && !home),
            NameRole::Local => is_script(path) || path.ends_with(".rs"),
            NameRole::Closing => true,
            // Whoever imports it from here names it there.
            NameRole::Export => {
                site.original.is_none()
                    && (home || file.is_some_and(|file| self.takes(file, site, |_| true)))
            }
            NameRole::Type => {
                self.calls_only && wanted.callable && (is_script(path) || path.ends_with(".rs"))
            }
            NameRole::Value => {
                !home
                    && (declares_itself(path, site, sites)
                        || file.is_some_and(|file| {
                            self.takes(file, site, |symbol| !wanted.ids.contains(symbol))
                        }))
            }
            NameRole::Member { .. } | NameRole::Path | NameRole::Import | NameRole::Renamed => {
                false
            }
        }
    }

    /// Whether a relation stands at this place that the answer shows, or one to
    /// another declaration.
    fn related(&self, file: usize, site: &NameSite, wanted: &Wanted) -> bool {
        let start = site.span.start as u64;
        self.relations
            .get(&(file, site.span.end as u64))
            .into_iter()
            .flatten()
            .filter(|edge| edge.evidence_span.start_byte <= start)
            .any(|edge| {
                // Whoever gets a function as a value can call it.
                self.index
                    .ordinal(&edge.to_occurrence)
                    .is_some_and(|target| {
                        !wanted.ids.contains(&target) && !self.inherited.contains(target)
                            || wanted.ids.contains(&target)
                                && (!self.calls_only || edge.kind == RelationEdgeKindV1::Calls)
                    })
            })
    }

    /// The file takes the name from a declaration, and `right` for each it can be.
    fn takes(&self, file: usize, site: &NameSite, right: impl Fn(&usize) -> bool) -> bool {
        let rows = self.imports.get(&file).into_iter().flatten();
        let mut rows = rows
            .filter(|import| import.local == Some(site.name.as_str()))
            .peekable();
        rows.peek().is_some() && rows.all(|import| import.symbol.as_ref().is_some_and(&right))
    }

    fn imported(&self, file: usize, site: &NameSite, wanted: &Wanted) -> bool {
        let start = site.span.start as u64;
        let Some(symbol) = self
            .imports
            .get(&file)
            .into_iter()
            .flatten()
            .find(|import| import.span.0 <= start && start < import.span.1)
            .and_then(|import| import.symbol)
        else {
            return false;
        };
        if !wanted.ids.contains(&symbol) {
            return true;
        }
        // An answer lists the files that import a declaration, but not that its own
        // file does.
        self.calls_only || !wanted.homes.contains(&file)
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
