//! Which identifiers each source file of a checkout holds.
//!
//! A search over a large checkout has to find the few files worth parsing.
//! Scanning every file for each question costs hundreds of megabytes of reads.
//! This index reads each file once, keeps the identifiers in it, and reads a
//! file again only after its stamp changed. It answers which files hold a name,
//! and how well the best name in each file fits a search. It cannot tell a
//! declaration from a use, so its answers only choose files.

use std::collections::HashMap;
use std::hash::{BuildHasher, RandomState};
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime};

use napi::bindgen_prelude::{AsyncTask, Uint8Array, Uint32Array};
use napi::{Env, Result, Task};
use napi_derive::napi;
use regex::{Regex, RegexSet};

use tracedecay_process_resources::resident_memory::release_process_allocator_memory_v1;

use crate::blobs::{Blobs, CleanFiles, GitIndex};
mod checkouts;
mod refresh;
mod rows;
mod vocabulary;
use crate::{blood, cancelled, native_error};
use checkouts::Checkouts;
use rows::{FileWords, Mark, Pool};
use vocabulary::Vocabulary;

/// Larger files are not parsed either.
pub(crate) const MAX_FILE_BYTES: u64 = 1024 * 1024;
/// A file changed this recently may change again within one clock tick.
const SETTLING: Duration = Duration::from_secs(2);

/// One of the first lines says that the file is generated.
const HEADER: &str = "generated header";
/// The line has to say it of the file itself, not of what the file works with.
static GENERATED: LazyLock<std::result::Result<RegexSet, regex::Error>> = LazyLock::new(|| {
    RegexSet::new([
        r"(?i)@generated\b",
        r"(?i)\bcode generated\b.*\bdo not (?:edit|modify)\b",
        r"(?i)\bthis (?:file|code|module|source(?: file)?) (?:is|was|has been) (?:\S+ )?(?:auto-?)?generated\b",
        r"^\W*(?:Generated|GENERATED|(?:Auto|AUTO|auto)[- ]?(?:generated|GENERATED)|Automatically generated) (?:by|from|with|using|automatically|file|code|BY|FROM|FILE|CODE)\b",
        r"(?i)^\W*do not (?:edit|modify)(?:\W*$|\W+(?:auto[- ]?)?generated\b|,? (?:this file|manually|by hand|directly)\b)",
    ])
});

/// The number of every word that found no room.
const NO_ROOM: u32 = u32::MAX >> 3;

/// What a file's metadata says about its contents.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
struct Stamp {
    size: u64,
    /// A hash of its times and, where the system has them, its device and inode.
    key: u64,
}

impl Stamp {
    /// The stamp, and when the file changed last.
    #[cfg(unix)]
    fn of(metadata: &std::fs::Metadata, keys: &RandomState) -> (Self, Option<SystemTime>) {
        use std::os::unix::fs::MetadataExt;
        let changed = (metadata.ctime(), metadata.ctime_nsec());
        let place = (metadata.dev(), metadata.ino());
        let modified = (metadata.mtime(), metadata.mtime_nsec());
        let stamp = Self {
            size: metadata.len(),
            key: keys.hash_one((place, modified, changed)),
        };
        let since = u64::try_from(changed.0)
            .ok()
            .zip(u32::try_from(changed.1).ok())
            .map(|(seconds, nanos)| SystemTime::UNIX_EPOCH + Duration::new(seconds, nanos));
        (stamp, since)
    }

    #[cfg(not(unix))]
    fn of(metadata: &std::fs::Metadata, keys: &RandomState) -> (Self, Option<SystemTime>) {
        let modified = metadata.modified().ok();
        let stamp = Self {
            size: metadata.len(),
            key: keys.hash_one(modified),
        };
        (stamp, modified)
    }
}

struct FileRow {
    stamp: Stamp,
    settled: bool,
    version: Option<String>,
    kind: Kind,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Text,
    /// It has NUL bytes.
    Data,
    /// It leads to another place.
    Link,
}

#[derive(Default)]
struct Words {
    keys: RandomState,
    vocabulary: Arc<Mutex<Vocabulary>>,
    checkouts: Checkouts,
    contents: Pool,
}

/// Text an editor holds that the disk does not have yet.
#[napi(object)]
pub struct Buffer {
    pub path: String,
    pub text: String,
}

/// An invocation-scoped host read, including paths whose bytes were withheld.
#[napi(object)]
pub struct CheckoutSource {
    pub path: String,
    pub bytes: Option<Uint8Array>,
    pub version: Option<String>,
    pub size: u32,
    pub missing: bool,
}

fn is_script(path: &str) -> bool {
    matches!(
        path.rsplit('.').next().unwrap_or_default(),
        "ts" | "tsx"
            | "mts"
            | "cts"
            | "js"
            | "jsx"
            | "mjs"
            | "cjs"
            | "vue"
            | "svelte"
            | "astro"
            | "html"
    )
}

/// `import * as name from 'module'`
static NAMESPACE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r#"import\s*\*\s*as\s+([\w$]+)\s+from\s*['"]([^'"\n]+)['"]"#).ok());

/// Marks the modules that a file of JavaScript can export as a whole, by the last
/// part of their name. What it passes on is not named there.
fn whole_modules(path: &str, source: &str, text: &mut String, ends: &mut Vec<usize>) -> Result<()> {
    if !is_script(path) || !source.contains("* as ") || !source.contains("export") {
        return Ok(());
    }
    let rows = NAMESPACE
        .iter()
        .flat_map(|names| names.captures_iter(source));
    for row in rows {
        let name = &row[1];
        // SAFETY: both UTF-8 spans remain borrowed for the synchronous scan.
        if blood::checked(unsafe {
            td_bare_module(source.as_ptr(), source.len(), name.as_ptr(), name.len())
        })? {
            let mut parts = row[2].trim_end_matches('/').rsplit('/');
            let last = parts.next().unwrap_or_default();
            let stem = last.split('.').next().unwrap_or(last);
            let stem = if stem == "index" {
                parts.next().unwrap_or(stem)
            } else {
                stem
            };
            text.push_str("whole module ");
            text.push_str(stem);
            ends.push(text.len());
        }
    }
    Ok(())
}

unsafe extern "C" {
    fn td_bare_module(source: *const u8, len: usize, name: *const u8, name_len: usize) -> bool;
    fn td_header(source: *const u8, len: usize, callback: u64) -> u32;
}

unsafe extern "C" fn matches_header(line: *const u8, len: usize) -> u32 {
    // SAFETY: Blood lends a subslice of the synchronous td_header input.
    if len == 0 {
        return 1;
    }
    let bytes = unsafe { std::slice::from_raw_parts(line, len) };
    let (Ok(text), Ok(marks)) = (std::str::from_utf8(bytes), GENERATED.as_ref()) else {
        return 0;
    };
    1 + u32::from(marks.is_match(text))
}

fn is_generated(source: &str) -> Result<bool> {
    // SAFETY: source remains immutable until the last regex match returns.
    match blood::checked(unsafe {
        td_header(
            source.as_ptr(),
            source.len(),
            matches_header as *const () as u64,
        )
    })? {
        1 => Ok(false),
        2 => Ok(true),
        _ => Err(native_error("generated header matcher failed")),
    }
}

/// What a file holds, as far as its words are concerned.
pub(crate) enum Contents {
    Text(String),
    /// It has NUL bytes, so it is data, or source with a stray one.
    Data(Vec<u8>),
    /// It exists and cannot be read.
    Unreadable,
}

pub(crate) fn read(path: &Path) -> Contents {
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

pub(crate) fn decode(bytes: Vec<u8>) -> Contents {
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

/// What reading one file of a refresh needs.
struct Reader<'a> {
    root: &'a Path,
    paths: &'a [String],
    keys: &'a RandomState,
    buffers: &'a HashMap<&'a str, &'a str>,
    clean: Option<&'a CleanFiles<'a>>,
    hosted: Option<&'a HashMap<&'a str, &'a CheckoutSource>>,
    stop: &'a blood::JobCell,
    now: SystemTime,
}

impl Reader<'_> {
    /// The text of a file whose words are not known, and a row for it. The
    /// stamp comes first, so a change during the read shows up next time.
    fn source(
        &self,
        path: &str,
        key: u64,
        known: &Checkouts,
        blobs: &mut Option<Blobs>,
    ) -> Result<Option<(FileRow, Option<String>)>> {
        let mut row = FileRow {
            stamp: Stamp::default(),
            settled: false,
            version: None,
            kind: Kind::Text,
        };
        if let Some(&text) = self.buffers.get(path) {
            row.stamp.size = text.len() as u64;
            return Ok(Some((row, Some(text.to_owned()))));
        }
        if let Some(hosted) = self.hosted {
            let Some(input) = hosted.get(path) else {
                return Ok(Some((row, None)));
            };
            if let Some(version) = &input.version
                && known.known(key, Some(version), Stamp::default())?
            {
                return Ok(None);
            }
            row.version.clone_from(&input.version);
            row.stamp.size = u64::from(input.size);
            return Ok(Some(match &input.bytes {
                Some(bytes) => match decode(bytes.to_vec()) {
                    Contents::Text(text) => (row, Some(text)),
                    Contents::Data(_) => {
                        row.kind = Kind::Data;
                        (row, Some(String::new()))
                    }
                    Contents::Unreadable => (row, None),
                },
                None if input.missing => (row, Some(String::new())),
                None => (row, None),
            }));
        }
        let file = self.root.join(path);
        let metadata = std::fs::symlink_metadata(&file).ok();
        // Git still lists a file that was deleted. It holds nothing.
        let (stamp, changed) = metadata.as_ref().map_or(
            (Stamp::default(), Some(SystemTime::UNIX_EPOCH)),
            |metadata| Stamp::of(metadata, self.keys),
        );
        if known.known(key, None, stamp)? {
            return Ok(None);
        }
        row.stamp = stamp;
        row.settled = changed.is_some_and(|changed| {
            self.now
                .duration_since(changed)
                .is_ok_and(|age| age >= SETTLING)
        });
        if metadata.as_ref().is_none_or(|metadata| !metadata.is_file()) {
            if metadata.is_some() {
                row.kind = Kind::Link;
            }
            return Ok(Some((row, Some(String::new()))));
        }
        if stamp.size > MAX_FILE_BYTES {
            return Ok(Some((row, None)));
        }
        let known = blobs
            .as_mut()
            .zip(metadata.as_ref())
            .map(|(blobs, metadata)| blobs.read(path, metadata))
            .transpose()?
            .flatten();
        Ok(Some(match known.map_or_else(|| read(&file), decode) {
            Contents::Text(text) => (row, Some(text)),
            Contents::Data(_) => {
                row.kind = Kind::Data;
                (row, Some(String::new()))
            }
            Contents::Unreadable => (row, None),
        }))
    }
}

/// Files by their place in the refreshed list, with one entry per file in each list.
#[napi(object, object_from_js = false)]
pub struct Ranked {
    pub files: Uint32Array,
    /// The best score of any word in the file.
    pub scores: Uint8Array,
    /// The best score of a name that seems declared there, or 0.
    pub declared: Uint8Array,
    /// 1 when each part stands in some word of the file.
    pub every: Uint8Array,
}

#[napi(object, object_from_js = false)]
pub struct Holders {
    pub files: Uint32Array,
    /// The sum of 1 for a word in the title of a test, 2 for what seems to be a
    /// member or a variable, and 4 for a name after a keyword that declares.
    pub evidence: Uint8Array,
}

#[derive(Default)]
struct Shared {
    words: Mutex<Words>,
    /// The refreshes that run or wait, by the caller's number.
    running: Arc<Mutex<blood::RefreshDirectory>>,
}

/// One index serves every checkout and every question of a process.
#[napi]
#[derive(Default)]
pub struct WordIndex {
    shared: Arc<Shared>,
}

pub struct RefreshJob {
    shared: Arc<Shared>,
    root: String,
    paths: Vec<String>,
    buffers: Vec<Buffer>,
    git: Option<GitIndex>,
    hosted: Option<Vec<CheckoutSource>>,
    stop: blood::RefreshControl,
    budget: Option<Duration>,
}

impl Task for RefreshJob {
    type Output = WordView;
    type JsValue = WordView;

    fn compute(&mut self) -> Result<WordView> {
        let view = self.shared.words.lock().map_err(native_error)?.refresh(
            &self.root,
            &self.paths,
            &self.buffers,
            self.git.as_ref(),
            self.hosted.as_deref(),
            self.stop.cell(),
            self.budget.map(|budget| Instant::now() + budget),
        );
        self.stop.finish()?;
        let view = view?;
        if view.changed > 1000 {
            // The checkout tasks have joined and released their source buffers.
            let _ = release_process_allocator_memory_v1();
        }
        if self.stop.cell().is_cancelled()? {
            return Err(cancelled());
        }
        Ok(view)
    }

    fn resolve(&mut self, _: Env, output: WordView) -> Result<WordView> {
        Ok(output)
    }
}

#[napi]
impl WordIndex {
    #[napi(constructor)]
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        Self::default()
    }

    /// Brings a checkout up to date with its listed files and answers with a view
    /// of them. Paths are relative to `root`. A buffer replaces the file on disk.
    /// `ticket` names this refresh for `cancel`. After `budgetMs` the view tells in
    /// `pending` how many files are missing from it. The next refresh reads those.
    /// With `git`, unchanged files are read from Git's objects.
    /// A hosted refresh uses only the supplied bytes and editor buffers.
    #[allow(clippy::too_many_arguments)]
    #[napi(ts_return_type = "Promise<WordView>")]
    pub fn refresh(
        &self,
        root: String,
        paths: Vec<String>,
        ticket: u32,
        buffers: Option<Vec<Buffer>>,
        budget_ms: Option<u32>,
        git: Option<GitIndex>,
        hosted: Option<Vec<CheckoutSource>>,
    ) -> Result<AsyncTask<RefreshJob>> {
        let stop = blood::RefreshControl::register(Arc::clone(&self.shared.running), ticket)?;
        Ok(AsyncTask::new(RefreshJob {
            shared: Arc::clone(&self.shared),
            root,
            paths,
            buffers: buffers.unwrap_or_default(),
            git,
            hosted,
            stop,
            budget: budget_ms.map(|budget| Duration::from_millis(budget.into())),
        }))
    }

    /// Stops one refresh. The files it has read stay.
    #[napi]
    pub fn cancel(&self, ticket: u32) -> Result<()> {
        self.shared
            .running
            .lock()
            .map_err(native_error)?
            .cancel(ticket)
    }

    #[napi]
    pub fn clear(&self) -> Result<()> {
        let words = std::mem::take(&mut *self.shared.words.lock().map_err(native_error)?);
        // Dropping millions of words takes a moment, which the caller need not wait for.
        std::thread::spawn(move || {
            drop(words);
            let _ = release_process_allocator_memory_v1();
        });
        Ok(())
    }
}

/// The words of the listed files at one moment. A later refresh does not change it.
#[napi]
pub struct WordView {
    vocabulary: Arc<Mutex<Vocabulary>>,
    files: Vec<Option<FileWords>>,
    sizes: Vec<u32>,
    /// How many files were read for this view.
    #[napi(readonly)]
    pub changed: u32,
    /// How many of those came from Git's objects instead of the disk.
    #[napi(readonly)]
    pub from_git: u32,
    left_out: Vec<u32>,
    data: Vec<u32>,
    links: Vec<u32>,
    /// How many files the time did not suffice for. Their names are not known.
    #[napi(readonly)]
    pub pending: u32,
    /// About how much memory the whole index holds.
    #[napi(readonly)]
    pub bytes: f64,
}

impl WordView {
    fn marks(&self, parts: &[String], filter: bool) -> Result<Vec<Mark>> {
        self.vocabulary
            .lock()
            .map_err(native_error)?
            .marks(parts, filter)
    }

    fn rows(&self) -> impl Iterator<Item = (u32, &FileWords)> {
        self.files
            .iter()
            .enumerate()
            .filter_map(|(index, words)| Some((u32::try_from(index).ok()?, words.as_ref()?)))
    }
}

#[napi]
impl WordView {
    /// The files that are too large, cannot be read or found no room.
    #[napi]
    pub fn left_out(&self) -> Uint32Array {
        self.left_out.clone().into()
    }

    /// The files with NUL bytes, whose words are not in the index.
    #[napi]
    pub fn data(&self) -> Uint32Array {
        self.data.clone().into()
    }

    /// The listed links and other entries that are no files.
    #[napi]
    pub fn links(&self) -> Uint32Array {
        self.links.clone().into()
    }

    /// The size of each listed file in bytes.
    #[napi]
    pub fn sizes(&self) -> Uint32Array {
        self.sizes.clone().into()
    }

    /// The files with an identifier that fits the lowercase `parts`, and the
    /// score of the best one in each.
    #[napi]
    pub fn rank(&self, parts: Vec<String>) -> Result<Ranked> {
        let marks = self.marks(&parts, false)?;
        let (mut files, mut scores, mut declared, mut every) =
            (Vec::new(), Vec::new(), Vec::new(), Vec::new());
        for (index, words) in self.rows() {
            let hit = words.rank(&marks, parts.len(), false)?;
            if hit.best != 0 {
                files.push(index);
                scores.push(hit.best);
                declared.push(hit.declared);
                every.push(hit.every);
            }
        }
        Ok(Ranked {
            files: files.into(),
            scores: scores.into(),
            declared: declared.into(),
            every: every.into(),
        })
    }

    /// The files that hold each of the first eight lowercase `parts` in some identifier.
    #[napi]
    pub fn holding_parts(&self, parts: Vec<String>) -> Result<Uint32Array> {
        let parts = &parts[..parts.len().min(8)];
        let marks = self.marks(parts, true)?;
        let mut files = Vec::new();
        for (index, words) in self.rows() {
            if words.rank(&marks, parts.len(), true)?.every != 0 {
                files.push(index);
            }
        }
        Ok(files.into())
    }

    /// For each of `names`, the files that hold it as a whole identifier.
    #[napi]
    pub fn holders(&self, names: Vec<String>) -> Result<Vec<Holders>> {
        let mut vocabulary = self.vocabulary.lock().map_err(native_error)?;
        let numbers = names
            .iter()
            .map(|name| vocabulary.find(name))
            .collect::<Result<Vec<_>>>()?;
        drop(vocabulary);
        let mut held = numbers
            .iter()
            .flatten()
            .map(|&number| (number, (Vec::new(), Vec::new())))
            .collect::<HashMap<_, _>>();
        let mut wanted = held.keys().copied().collect::<Vec<_>>();
        wanted.sort_unstable();
        let mut hits = vec![0; wanted.len()];
        if !wanted.is_empty() {
            for (index, words) in self.rows() {
                words.evidence(&wanted, &mut hits)?;
                for (&number, &hit) in wanted.iter().zip(&hits) {
                    if hit != 8
                        && let Some((files, evidence)) = held.get_mut(&number)
                    {
                        files.push(index);
                        evidence.push(hit);
                    }
                }
            }
        }
        Ok(numbers
            .into_iter()
            .map(|number| {
                let (files, evidence) = number
                    .and_then(|number| held.get(&number).cloned())
                    .unwrap_or_default();
                Holders {
                    files: files.into(),
                    evidence: evidence.into(),
                }
            })
            .collect())
    }
}
