//! What an answer that follows uses cannot prove.
//!
//! The walk of such an answer follows relations. A use that the extractor did
//! not turn into a relation would be missing without a trace. So look at every
//! place where a followed name stands, and list those that no relation, import
//! or other declaration of the name explains.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};

use napi::Result;
use napi_derive::napi;
use tracedecay_code_index::name_sites::{NameRole, NameSite, NameSites, name_sites};
use tracedecay_code_index::{ParserRegistry, is_test_framework_callback, is_test_marker};
use tracedecay_domain::{CanonicalRelationEdgeV1, RelationEdgeKindV1};

use crate::capture::PreparedFile;
use crate::selector::{GenerationIndex, Operation, Query};
use crate::{Control, facts};

const SITES_SHOWN: usize = 20;

/// A place that holds a followed name and that nothing explains.
#[derive(Clone)]
#[napi(object, object_from_js = false)]
pub struct OpenSite {
    pub path: String,
    pub line: u32,
    pub name: String,
    /// The name comes from this module, which is not in the graph.
    pub specifier: Option<String>,
}

#[napi(object, object_from_js = false)]
#[derive(Default)]
pub struct Account {
    /// The walk stopped before it had seen every declaration it reaches.
    pub truncated: bool,
    /// Files that hold a followed name and that no parser reads in full.
    pub unread: Vec<String>,
    /// The first of the open places. `open` counts all of them.
    pub sites: Vec<OpenSite>,
    pub open: u32,
    /// Names that leave a file as its default export or under another name.
    pub renamed: Vec<String>,
    /// Methods that can be called through a trait, a base class or a value.
    pub dispatched: Vec<String>,
    /// Attributes that can hand a followed declaration to other code.
    pub attributes: Vec<String>,
    /// Reached code without a name, whose own users cannot be looked up.
    pub unnamed: u32,
}

struct Wanted {
    ids: HashSet<usize>,
    homes: HashSet<usize>,
    member: bool,
}

struct Import<'a> {
    local: Option<&'a str>,
    span: (u64, u64),
    specifier: &'a str,
    file: Option<usize>,
    symbol: Option<usize>,
    public: bool,
}

/// Attributes that only inform the compiler or a reader.
fn is_inert(attribute: &str) -> bool {
    // `ignore = "reason"` and `expect(lint)` are named with their arguments.
    let path = attribute
        .split(|next: char| !(next.is_alphanumeric() || matches!(next, '_' | ':')))
        .next()
        .unwrap_or(attribute);
    matches!(
        path.rsplit("::").next().unwrap_or(path),
        "allow"
            | "automatically_derived"
            | "cfg"
            | "cfg_attr"
            | "cold"
            | "deny"
            | "deprecated"
            | "derive"
            | "doc"
            | "expect"
            | "ignore"
            | "inline"
            | "instrument"
            | "must_use"
            | "non_exhaustive"
            | "repr"
            | "should_panic"
            | "target_feature"
            | "track_caller"
            | "warn"
    )
}

fn is_member(kind: &str) -> bool {
    kind.contains("method")
        || kind.contains("field")
        || kind.contains("property")
        || kind.contains("variant")
        || kind.contains("member")
        || kind == "constructor"
}

fn is_name(name: &str) -> bool {
    name.starts_with(|first: char| first.is_alphabetic() || first == '_' || first == '$')
        && name
            .chars()
            .all(|next| next.is_alphanumeric() || next == '_' || next == '$')
}

fn is_script(path: &str) -> bool {
    matches!(
        path.rsplit('.').next().unwrap_or_default(),
        "ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs" | "svelte" | "astro"
    )
}

/// The outcome for one place.
enum Verdict {
    Explained,
    Open,
    /// It depends on whether this module can lead to the declaration.
    From(String),
    Renamed,
}

struct Accountant<'a> {
    index: &'a GenerationIndex,
    calls_only: bool,
    wanted: HashMap<String, Wanted>,
    /// Relations of the files in question by file and end of their evidence.
    relations: HashMap<(usize, u64), Vec<&'a CanonicalRelationEdgeV1>>,
    imports: HashMap<usize, Vec<Import<'a>>>,
    /// Names that a file declares at its top level, and the declarations.
    declared: HashMap<(usize, &'a str), Vec<usize>>,
}

pub(crate) fn account(
    index: &GenerationIndex,
    prepared: &BTreeMap<String, PreparedFile>,
    query: &Query,
    sources: &[(String, String)],
    control: &Control,
) -> Result<Account> {
    let (rows, truncated) = index.reached(query, control)?;
    let mut account = Account {
        truncated,
        ..Account::default()
    };
    let symbols = &index.sealed.symbols().symbols;
    let mut wanted = HashMap::<String, Wanted>::new();
    let mut followed = HashSet::new();
    let mut dispatched = BTreeSet::new();
    for (id, row) in rows.iter().filter(|(_, row)| row.hop < query.depth.max(1)) {
        let record = &symbols[*id];
        followed.insert(*id);
        if !is_name(&row.name) {
            // The title of a test is no name that code could use.
            if !is_test_framework_callback(record) && query.depth > 1 {
                account.unnamed += 1;
            }
            continue;
        }
        let member = is_member(&row.kind);
        if member && !index.is_inherent_rust_method(*id) {
            dispatched.insert(row.name.clone());
        }
        let entry = wanted.entry(row.name.clone()).or_insert_with(|| Wanted {
            ids: HashSet::new(),
            homes: HashSet::new(),
            member: false,
        });
        entry.member |= member;
        entry.ids.insert(*id);
        entry.homes.extend(index.file_of(*id));
    }
    account.dispatched = dispatched.into_iter().collect();

    let mut attributes = BTreeSet::new();
    for edge in index.sealed.edges() {
        if edge.kind == RelationEdgeKindV1::Annotates
            && let Some(target) = index.ordinal(&edge.to_occurrence)
            && followed.contains(&target)
            && let Some(source) = index.ordinal(&edge.from_occurrence)
            && !is_test_marker(&symbols[source])
            && !is_inert(&symbols[source].simple_name)
        {
            attributes.insert(symbols[source].simple_name.clone());
        }
    }
    account.attributes = attributes.into_iter().collect();

    let names = wanted.keys().map(String::as_str).collect::<BTreeSet<_>>();
    let found = read_sites(sources, &names, control)?;
    let accountant = Accountant::new(index, prepared, query, wanted, control)?;
    let mut renamed = BTreeSet::new();
    for ((path, _), sites) in sources.iter().zip(found) {
        control.checkpoint()?;
        let Some(sites) = sites else { continue };
        let (Some(sites), Some(file)) = (sites, index.file(path)) else {
            account.unread.push(path.clone());
            continue;
        };
        if sites.broken && !sites.sites.is_empty() {
            account.unread.push(path.clone());
        }
        for site in &sites.sites {
            let specifier = match accountant.judge(file, path, site, &sites) {
                Verdict::Explained => continue,
                Verdict::Renamed => {
                    renamed.insert(site.name.clone());
                    continue;
                }
                Verdict::Open => None,
                Verdict::From(specifier) => Some(specifier),
            };
            account.open += 1;
            // The caller judges a module by its name, so it needs each of them.
            if account.sites.len() < SITES_SHOWN || specifier.is_some() {
                account.sites.push(OpenSite {
                    path: path.clone(),
                    line: site.line,
                    name: site.name.clone(),
                    specifier,
                });
            }
        }
    }
    account.renamed = renamed.into_iter().collect();
    Ok(account)
}

/// For each source, nothing when it holds no name, and no sites when no parser reads it.
#[allow(clippy::option_option)]
fn read_sites(
    sources: &[(String, String)],
    names: &BTreeSet<&str>,
    control: &Control,
) -> Result<Vec<Option<Option<NameSites>>>> {
    let parsers = ParserRegistry::new();
    let next = AtomicUsize::new(0);
    let read = || {
        let mut found = Vec::new();
        loop {
            let at = next.fetch_add(1, Ordering::Relaxed);
            let Some((path, source)) = sources.get(at) else {
                return found;
            };
            if control.checkpoint().is_err() {
                return found;
            }
            if names.iter().any(|name| source.contains(name)) {
                found.push((at, name_sites(&parsers, path, source, names)));
            }
        }
    };
    let threads = std::thread::available_parallelism()
        .map_or(4, usize::from)
        .min(8)
        .min(sources.len().max(1));
    let mut rows = vec![None; sources.len()];
    std::thread::scope(|scope| {
        let running = (1..threads).map(|_| scope.spawn(read)).collect::<Vec<_>>();
        let mut done = read();
        for thread in running {
            done.extend(thread.join().unwrap_or_default());
        }
        for (at, sites) in done {
            rows[at] = Some(sites);
        }
    });
    control.checkpoint()?;
    Ok(rows)
}

impl<'a> Accountant<'a> {
    fn new(
        index: &'a GenerationIndex,
        prepared: &'a BTreeMap<String, PreparedFile>,
        query: &Query,
        wanted: HashMap<String, Wanted>,
        control: &'a Control,
    ) -> Result<Self> {
        let mut relations = HashMap::<_, Vec<_>>::new();
        for edge in index.sealed.edges() {
            control.checkpoint()?;
            if matches!(
                edge.kind,
                RelationEdgeKindV1::Contains | RelationEdgeKindV1::Annotates
            ) {
                continue;
            }
            // An answer shows only relations from code it can show.
            if let Some(file) = index
                .ordinal(&edge.from_occurrence)
                .and_then(|source| index.file_of(source))
            {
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
            let Some(&file) = files.get(import.row.logical_path.as_str()) else {
                continue;
            };
            imports.entry(file).or_default().push(Import {
                local: import.row.local_name.as_deref(),
                span: (import.row.span.start_byte, import.row.span.end_byte),
                specifier: &import.row.module_specifier,
                file: import.target_path.and_then(|path| files.get(path).copied()),
                symbol: import
                    .target_symbol
                    .as_ref()
                    .and_then(|id| index.ordinal(id)),
                public: import.row.is_public || import.row.is_glob,
            });
        }
        let mut declared = HashMap::<_, Vec<_>>::new();
        for (id, row) in index.sealed.symbols().symbols.iter().enumerate() {
            if wanted.contains_key(&row.simple_name)
                && row.qualified_name.matches("::").count() == 1
                && let Some(file) = index.file_of(id)
            {
                declared
                    .entry((file, row.simple_name.as_str()))
                    .or_default()
                    .push(id);
            }
        }
        Ok(Self {
            index,
            calls_only: !matches!(query.operation, Operation::References | Operation::Impact),
            wanted,
            relations,
            imports,
            declared,
        })
    }

    fn judge(&self, file: usize, path: &str, site: &NameSite, sites: &NameSites) -> Verdict {
        let name = site.original.as_deref().unwrap_or(&site.name);
        let Some(wanted) = self.wanted.get(name) else {
            return Verdict::Explained;
        };
        if let Some(verdict) = self.related(file, site, wanted) {
            return verdict;
        }
        match &site.role {
            NameRole::Local
            | NameRole::Closing
            | NameRole::Export
            | NameRole::Path
            | NameRole::Declaration { default: false } => Verdict::Explained,
            NameRole::Declaration { default: true } if !wanted.homes.contains(&file) => {
                match self.bound_elsewhere(file, path, site, sites, wanted) {
                    Verdict::Open => Verdict::Renamed,
                    verdict => verdict,
                }
            }
            NameRole::Declaration { default: true } => Verdict::Renamed,
            NameRole::Renamed => match self.import_at(file, site) {
                Some(import)
                    if import
                        .symbol
                        .is_some_and(|symbol| !wanted.ids.contains(&symbol)) =>
                {
                    Verdict::Explained
                }
                _ => Verdict::Renamed,
            },
            NameRole::Import | NameRole::Type if self.calls_only => Verdict::Explained,
            NameRole::Import => match self.import_at(file, site) {
                Some(Import {
                    symbol: Some(symbol),
                    ..
                }) => {
                    // An answer lists the files that import a declaration, but
                    // not that its own file does.
                    if wanted.ids.contains(symbol) && wanted.homes.contains(&file) {
                        Verdict::Open
                    } else {
                        Verdict::Explained
                    }
                }
                Some(import) => Self::unplaced(import),
                None => Verdict::Open,
            },
            NameRole::Member { root } => self.member(file, root.as_deref(), sites, wanted),
            NameRole::Type | NameRole::Value => {
                if self.within_own_declaration(file, site, wanted) {
                    return Verdict::Explained;
                }
                self.bound_elsewhere(file, path, site, sites, wanted)
            }
        }
    }

    /// What the relations at this place say, if there are any.
    fn related(&self, file: usize, site: &NameSite, wanted: &Wanted) -> Option<Verdict> {
        let start = site.span.start as u64;
        let mut explained = false;
        for edge in self
            .relations
            .get(&(file, site.span.end as u64))?
            .iter()
            .filter(|edge| edge.evidence_span.start_byte <= start)
        {
            let ours = self
                .index
                .ordinal(&edge.to_occurrence)
                .is_some_and(|target| wanted.ids.contains(&target));
            // Whoever gets a function as a value can call it.
            if !ours || !self.calls_only || edge.kind == RelationEdgeKindV1::Calls {
                explained = true;
            }
        }
        let type_only = self.calls_only && site.role == NameRole::Type;
        (explained || type_only).then_some(Verdict::Explained)
    }

    fn within_own_declaration(&self, file: usize, site: &NameSite, wanted: &Wanted) -> bool {
        wanted.homes.contains(&file)
            && wanted.ids.iter().any(|&id| {
                self.index.file_of(id) == Some(file)
                    && self.index.location(id).is_some_and(|(_, span)| {
                        span.start_byte <= site.span.start as u64
                            && site.span.end as u64 <= span.end_byte
                    })
            })
    }

    fn import_at(&self, file: usize, site: &NameSite) -> Option<&Import<'a>> {
        let start = site.span.start as u64;
        self.imports
            .get(&file)?
            .iter()
            .find(|import| import.span.0 <= start && start < import.span.1)
    }

    fn unplaced(import: &Import<'_>) -> Verdict {
        if import.specifier.starts_with('.') || import.file.is_some() {
            Verdict::Open
        } else {
            Verdict::From(import.specifier.to_owned())
        }
    }

    /// `root.name` can only mean a function or a class when `root` is a module.
    fn member(
        &self,
        file: usize,
        root: Option<&str>,
        sites: &NameSites,
        wanted: &Wanted,
    ) -> Verdict {
        if wanted.member || sites.loads_modules {
            return Verdict::Open;
        }
        let Some(root) = root else {
            return Verdict::Explained;
        };
        let mut verdict = Verdict::Explained;
        for import in self.imports.get(&file).into_iter().flatten() {
            if import.local != Some(root) || import.symbol.is_some() {
                continue;
            }
            match import.file {
                None => verdict = Self::unplaced(import),
                Some(module) => {
                    let forwards = self
                        .imports
                        .get(&module)
                        .is_some_and(|rows| rows.iter().any(|row| row.public));
                    if wanted.homes.contains(&module) || forwards {
                        return Verdict::Open;
                    }
                }
            }
        }
        verdict
    }

    /// Whether the bare name means something else in this file.
    fn bound_elsewhere(
        &self,
        file: usize,
        path: &str,
        site: &NameSite,
        sites: &NameSites,
        wanted: &Wanted,
    ) -> Verdict {
        let mut imported = false;
        let mut verdict = Verdict::Explained;
        for import in self.imports.get(&file).into_iter().flatten() {
            if import.local != Some(site.name.as_str()) {
                continue;
            }
            imported = true;
            match import.symbol {
                Some(symbol) if wanted.ids.contains(&symbol) => return Verdict::Open,
                Some(_) => {}
                None => match Self::unplaced(import) {
                    Verdict::Open => return Verdict::Open,
                    unplaced => verdict = unplaced,
                },
            }
        }
        if imported {
            return verdict;
        }
        if wanted.homes.contains(&file) {
            return Verdict::Open;
        }
        if is_script(path) {
            // A module sees only what it declares or imports.
            return Verdict::Explained;
        }
        let own = path.ends_with(".rs")
            && self.declared.contains_key(&(file, site.name.as_str()))
            && !sites
                .sites
                .iter()
                .any(|other| other.name == site.name && other.role == NameRole::Import);
        if own {
            Verdict::Explained
        } else {
            Verdict::Open
        }
    }
}
