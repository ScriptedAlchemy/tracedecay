//! Which identifiers each source file of a checkout holds.
//!
//! A search over a large checkout has to find the few files worth parsing.
//! Scanning every file for each question costs hundreds of megabytes of reads.
//! This index reads each file once, keeps the identifiers in it, and reads a
//! file again only after its stamp changed. It answers which files hold a name,
//! and how well the best name in each file fits a search. It cannot tell a
//! declaration from a use, so its answers only choose files.

use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasher, BuildHasherDefault, Hasher, RandomState};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use napi::bindgen_prelude::{AsyncTask, Uint8Array, Uint32Array};
use napi::{Env, Result, Task};
use napi_derive::napi;
use regex::{Regex, RegexSet};
use tracedecay_code_index::name_sites::mentions;

use tracedecay_process_resources::resident_memory::release_process_allocator_memory_v1;

use crate::blobs::{Blobs, CleanFiles, GitIndex};
use crate::tokens::{BINDS, DECLARES, TITLE, USES, identifiers};
use crate::{blood, cancelled, native_error};

/// Larger files are not parsed either.
pub(crate) const MAX_FILE_BYTES: u64 = 1024 * 1024;
/// The index holds at most this many entries, about 128 MiB. T3 Code has six
/// million in 35,000 files.
const MAX_ENTRIES: usize = 32 * 1024 * 1024;
const MAX_TEXT_BYTES: usize = 64 * 1024 * 1024;
const MAX_CHECKOUTS: usize = 16;
/// A file changed this recently may change again within one clock tick.
const SETTLING: Duration = Duration::from_secs(2);
const LONGEST_WORD: usize = 512;
/// How many files a thread takes at once.
const CHUNK: usize = 32;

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

/// The key of a word is its hash already.
#[derive(Default)]
struct KeyHasher(u64);

impl Hasher for KeyHasher {
    fn write(&mut self, _: &[u8]) {}

    fn write_u64(&mut self, key: u64) {
        self.0 = key;
    }

    fn finish(&self) -> u64 {
        self.0
    }
}

fn word_key(word: &str) -> u64 {
    // Folding both halves of the product lets every bit reach every other.
    let mix = |key: u64, bits: u64| {
        let product = u128::from(key ^ bits ^ 0xf39c_c060_5ced_c835) * 0x9e37_79b9_7f4a_7c15;
        (product as u64) ^ (product >> 64) as u64
    };
    word.as_bytes()
        .chunks(8)
        .fold(mix(0, word.len() as u64), |key, chunk| {
            let mut bytes = [0; 8];
            bytes[..chunk.len()].copy_from_slice(chunk);
            mix(key, u64::from_le_bytes(bytes))
        })
}

/// Every word once, in one piece of text.
#[derive(Default)]
struct Vocabulary {
    numbers: HashMap<u64, u32, BuildHasherDefault<KeyHasher>>,
    text: String,
    ends: Vec<u32>,
}

/// The number of every word that found no room.
const NO_ROOM: u32 = u32::MAX >> 3;

impl Vocabulary {
    fn text(&self, number: u32) -> &str {
        let at = number as usize;
        let start = at.checked_sub(1).map_or(0, |before| self.ends[before]);
        &self.text[start as usize..self.ends[at] as usize]
    }

    fn texts(&self) -> impl Iterator<Item = &str> {
        (0..self.ends.len()).map(|number| self.text(number as u32))
    }

    fn find(&self, word: &str) -> Option<u32> {
        let number = *self.numbers.get(&word_key(word))?;
        (self.text(number) == word).then_some(number)
    }

    fn number(&mut self, word: &str) -> u32 {
        let key = word_key(word);
        if let Some(&number) = self.numbers.get(&key) {
            // Two words with one key are next to impossible. The later finds no room.
            return if self.text(number) == word {
                number
            } else {
                NO_ROOM
            };
        }
        let number = u32::try_from(self.ends.len()).unwrap_or(NO_ROOM);
        if number >= NO_ROOM || self.text.len() + word.len() > MAX_TEXT_BYTES {
            return NO_ROOM;
        }
        self.text.push_str(word);
        self.ends.push(self.text.len() as u32);
        self.numbers.insert(key, number);
        number
    }

    fn bytes(&self) -> usize {
        table_bytes::<(u64, u32)>(self.numbers.capacity())
            + self.text.capacity()
            + self.ends.capacity() * size_of::<u32>()
    }
}

/// A hash table fills at most seven eighths of its slots.
fn table_bytes<Row>(capacity: usize) -> usize {
    capacity * 8 / 7 * (size_of::<Row>() + 1)
}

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

/// Word number and evidence, as `number << 3 | evidence`, one per word and in
/// order. Files with the same words share one list, in every checkout.
type FileWords = Arc<[u32]>;

struct FileRow {
    stamp: Stamp,
    settled: bool,
    version: Option<String>,
    seen: u32,
    /// Absent when the words are not known.
    words: Option<FileWords>,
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

/// The rows of a checkout by a hash of each path. That two of a million paths
/// share one has odds of one in thirty million.
type FileRows = HashMap<u64, FileRow, BuildHasherDefault<KeyHasher>>;

#[derive(Default)]
struct Checkout {
    files: FileRows,
    turn: u32,
    used: u64,
}

#[derive(Default)]
struct Words {
    keys: RandomState,
    vocabulary: Arc<Mutex<Vocabulary>>,
    contents: HashSet<FileWords>,
    entries: usize,
    checkouts: HashMap<String, Checkout>,
    clock: u64,
}

/// What one thread read, numbered by its own list of words.
#[derive(Default)]
struct Batch {
    vocabulary: Vocabulary,
    files: Vec<(u64, FileRow, Option<Vec<u32>>)>,
    from_git: usize,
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

/// Its lines are far longer than people write them.
pub(crate) fn is_minified(source: &str) -> bool {
    source.len() > 4096
        && source.len() / (source.bytes().filter(|byte| *byte == b'\n').count() + 1) > 400
}

/// `import * as name from 'module'`
static NAMESPACE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r#"import\s*\*\s*as\s+([\w$]+)\s+from\s*['"]([^'"\n]+)['"]"#).ok());

/// Marks the modules that a file of JavaScript can export as a whole, by the last
/// part of their name. What it passes on is not named there.
fn whole_modules(path: &str, source: &str) -> Vec<String> {
    if !is_script(path) || !source.contains("* as ") || !source.contains("export") {
        return Vec::new();
    }
    // The name stands somewhere without a dot behind it.
    let bare = |name: &str| {
        mentions(source, name).any(|place| {
            let line = source[..place.start].rfind('\n').map_or(0, |at| at + 1);
            !source[place.end..].trim_start().starts_with('.')
                && !source[line..place.start].trim_start().starts_with("import")
        })
    };
    let rows = NAMESPACE
        .iter()
        .flat_map(|names| names.captures_iter(source));
    rows.filter(|row| bare(&row[1]))
        .map(|row| {
            let mut parts = row[2].trim_end_matches('/').rsplit('/');
            let last = parts.next().unwrap_or_default();
            let stem = last.split('.').next().unwrap_or(last);
            let stem = if stem == "index" {
                parts.next().unwrap_or(stem)
            } else {
                stem
            };
            format!("whole module {stem}")
        })
        .collect()
}

unsafe extern "C" {
    fn td_header(source: *const u8, len: usize, callback: u64) -> u32;
    fn td_readers(files: u64, available: u64, context: u64, callback: u64) -> u64;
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

/// Every word of a text, by its characters alone. The reader of code above can lose
/// its place, and a proof that a name stands nowhere else cannot depend on it.
fn every_word<'a>(source: &'a str, mut found: impl FnMut(&'a str)) {
    let bytes = source.as_bytes();
    let part = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_' || byte >= 128;
    let mut at = 0;
    while at < bytes.len() {
        if !part(bytes[at]) {
            at += 1;
            continue;
        }
        let start = at;
        let mut plain = true;
        while at < bytes.len() && part(bytes[at]) {
            plain &= bytes[at] < 128;
            at += 1;
        }
        let word = &source[start..at];
        // `\nused` is a line break and `used`.
        let escaped = start > 0 && bytes[start - 1] == b'\\' && bytes[start] < 128;
        let rest = if escaped { &word[1..] } else { word };
        for word in [word, rest].into_iter().take(1 + usize::from(escaped)) {
            if plain {
                found(word);
            } else {
                word.split(|next: char| !(next.is_alphanumeric() || next == '_'))
                    .for_each(&mut found);
            }
        }
    }
}

/// One thread's share of a refresh.
struct Reader<'a> {
    root: &'a Path,
    paths: &'a [String],
    known: &'a FileRows,
    keys: &'a RandomState,
    buffers: &'a HashMap<&'a str, &'a str>,
    clean: Option<&'a CleanFiles<'a>>,
    hosted: Option<&'a HashMap<&'a str, &'a CheckoutSource>>,
    next: &'a AtomicUsize,
    stop: &'a AtomicBool,
    /// When to go on with what there is.
    until: Option<Instant>,
    now: SystemTime,
}

struct Lanes<'a> {
    reader: &'a Reader<'a>,
    batches: [OnceLock<Result<Batch>>; 8],
}

unsafe extern "C" fn read_lane(context: u64, lane: u64) -> u32 {
    // SAFETY: Blood joins the complete scope before returning. All shared
    // inputs are Sync, and only this lane writes its result cell.
    let lanes = unsafe { &*(context as *const Lanes<'_>) };
    let Some(output) = lanes.batches.get(lane as usize) else {
        return 0;
    };
    let result = catch_unwind(AssertUnwindSafe(|| lanes.reader.run()))
        .unwrap_or_else(|_| Err(native_error("word index worker panicked")));
    u32::from(output.set(result).is_ok())
}

fn shared_context<T: Sync>(value: &T) -> u64 {
    std::ptr::from_ref(value) as u64
}

impl Reader<'_> {
    fn batches(&self) -> Result<Vec<Batch>> {
        let lanes = Lanes {
            reader: self,
            batches: std::array::from_fn(|_| OnceLock::new()),
        };
        let available = std::thread::available_parallelism().map_err(native_error)?;
        // SAFETY: the shared reference survives all scoped callbacks.
        let count = blood::checked(unsafe {
            td_readers(
                self.paths.len() as u64,
                available.get() as u64,
                shared_context(&lanes),
                read_lane as *const () as u64,
            )
        })? as usize;
        if count == 0 || count > lanes.batches.len() {
            return Err(native_error("invalid Blood reader count"));
        }
        lanes
            .batches
            .into_iter()
            .take(count)
            .map(|cell| {
                cell.into_inner()
                    .ok_or_else(|| native_error("missing word index batch"))?
            })
            .collect()
    }

    fn run(&self) -> Result<Batch> {
        let mut batch = Batch::default();
        let mut blobs = self.clean.map(|files| Blobs::new(files, self.root));
        // For each word, where the current file's list has it. `places` says
        // which file wrote that, so nothing has to be cleared between files.
        let mut places = Vec::<(usize, usize)>::new();
        let mut file = 0;
        loop {
            // Stop only before taking files, so every file that was taken was checked.
            if self.until.is_some_and(|until| Instant::now() >= until)
                || self.stop.load(Ordering::Relaxed)
            {
                return Ok(batch);
            }
            // Take a few at a time, so threads rarely meet.
            let from = self.next.fetch_add(CHUNK, Ordering::Relaxed);
            if from >= self.paths.len() {
                return Ok(batch);
            }
            for path in self.paths.iter().skip(from).take(CHUNK) {
                let key = self.keys.hash_one(path);
                let Some((row, source)) = self.source(path, key, &mut blobs) else {
                    continue;
                };
                let words = source
                    .map(|source| -> Result<Vec<u32>> {
                        file += 1;
                        let mut words = Vec::new();
                        let mut record = |word: &str, evidence: u32| {
                            let number = batch.vocabulary.number(word);
                            if number == NO_ROOM {
                                words.push(NO_ROOM << 3);
                                return;
                            }
                            if number as usize == places.len() {
                                places.push((0, 0));
                            }
                            let place = &mut places[number as usize];
                            if place.0 == file {
                                let seen: &mut u32 = &mut words[place.1];
                                *seen |= evidence;
                            } else {
                                *place = (file, words.len());
                                words.push(number << 3 | evidence);
                            }
                        };
                        identifiers(path, &source, &mut record);
                        every_word(&source, |word| {
                            if !word.is_empty() && word.len() <= LONGEST_WORD {
                                record(word, USES);
                            }
                        });
                        for module in whole_modules(path, &source) {
                            record(&module, USES);
                        }
                        if is_generated(&source)? {
                            record(HEADER, USES);
                        }
                        Ok(words)
                    })
                    .transpose()?;
                batch.files.push((key, row, words));
            }
            batch.from_git = blobs.as_ref().map_or(0, |blobs| blobs.taken);
        }
    }

    /// The text of a file whose words are not known, and a row for it. The
    /// stamp comes first, so a change during the read shows up next time.
    fn source(
        &self,
        path: &str,
        key: u64,
        blobs: &mut Option<Blobs>,
    ) -> Option<(FileRow, Option<String>)> {
        let mut row = FileRow {
            stamp: Stamp::default(),
            settled: false,
            version: None,
            seen: 0,
            words: None,
            kind: Kind::Text,
        };
        if let Some(&text) = self.buffers.get(path) {
            row.stamp.size = text.len() as u64;
            return Some((row, Some(text.to_owned())));
        }
        if let Some(hosted) = self.hosted {
            let Some(input) = hosted.get(path) else {
                return Some((row, None));
            };
            if let Some(version) = &input.version
                && self.known.get(&key).and_then(|row| row.version.as_ref()) == Some(version)
            {
                return None;
            }
            row.version.clone_from(&input.version);
            row.stamp.size = u64::from(input.size);
            return Some(match &input.bytes {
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
            });
        }
        let file = self.root.join(path);
        let metadata = std::fs::symlink_metadata(&file).ok();
        // Git still lists a file that was deleted. It holds nothing.
        let (stamp, changed) = metadata.as_ref().map_or(
            (Stamp::default(), Some(SystemTime::UNIX_EPOCH)),
            |metadata| Stamp::of(metadata, self.keys),
        );
        if self
            .known
            .get(&key)
            .is_some_and(|row| row.settled && row.stamp == stamp)
        {
            return None;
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
            return Some((row, Some(String::new())));
        }
        if stamp.size > MAX_FILE_BYTES {
            return Some((row, None));
        }
        let known = blobs
            .as_mut()
            .zip(metadata.as_ref())
            .and_then(|(blobs, metadata)| blobs.read(path, metadata));
        Some(match known.map_or_else(|| read(&file), decode) {
            Contents::Text(text) => (row, Some(text)),
            Contents::Data(_) => {
                row.kind = Kind::Data;
                (row, Some(String::new()))
            }
            Contents::Unreadable => (row, None),
        })
    }
}

impl Words {
    /// Reads the listed files that changed. An interruption keeps what was read.
    #[allow(clippy::too_many_arguments)]
    fn refresh(
        &mut self,
        root: &str,
        paths: &[String],
        buffers: &[Buffer],
        git: Option<&GitIndex>,
        hosted: Option<&[CheckoutSource]>,
        stop: &AtomicBool,
        until: Option<Instant>,
    ) -> Result<WordView> {
        self.clock += 1;
        let clock = self.clock;
        let mut checkout = self.checkouts.remove(root).unwrap_or_default();
        checkout.used = clock;
        checkout.turn = checkout.turn.wrapping_add(1);
        let buffers = buffers
            .iter()
            .map(|buffer| (buffer.path.as_str(), buffer.text.as_str()))
            .collect::<HashMap<_, _>>();
        let clean = git.filter(|_| hosted.is_none()).map(CleanFiles::new);
        let hosted = hosted.map(|files| {
            files
                .iter()
                .map(|file| (file.path.as_str(), file))
                .collect()
        });
        let next = AtomicUsize::new(0);
        let reader = Reader {
            root: Path::new(root),
            paths,
            known: &checkout.files,
            keys: &self.keys,
            buffers: &buffers,
            clean: clean.as_ref(),
            hosted: hosted.as_ref(),
            next: &next,
            stop,
            until,
            now: SystemTime::now(),
        };
        let batches = match reader.batches() {
            Ok(batches) => batches,
            Err(error) => {
                self.checkouts.insert(root.to_owned(), checkout);
                return Err(error);
            }
        };
        let checked = next.load(Ordering::Relaxed);
        let changed = batches.iter().map(|batch| batch.files.len()).sum::<usize>();
        let from_git = batches.iter().map(|batch| batch.from_git).sum::<usize>();
        for (key, mut row, words) in self.number(batches) {
            row.words = words.and_then(|words| self.share(words));
            checkout.files.insert(key, row);
        }
        let (mut left_out, mut data, mut links) = (Vec::new(), Vec::new(), Vec::new());
        let mut pending = 0;
        let (sizes, files) = paths
            .iter()
            .zip(0_u32..)
            .map(|(path, at)| {
                // The words of a file that was not checked again can be out of date.
                let row = checkout.files.get_mut(&self.keys.hash_one(path));
                let Some(row) = row.filter(|_| (at as usize) < checked) else {
                    pending += 1;
                    return (0, None);
                };
                row.seen = checkout.turn;
                if row.words.is_none() {
                    left_out.push(at);
                }
                match row.kind {
                    Kind::Text => {}
                    Kind::Data => data.push(at),
                    Kind::Link => links.push(at),
                }
                let size = u32::try_from(row.stamp.size).unwrap_or(u32::MAX);
                (size, row.words.clone())
            })
            .unzip();
        // Two questions can list different kinds of files, so keep a row a while.
        let turn = checkout.turn;
        checkout
            .files
            .retain(|_, row| turn.wrapping_sub(row.seen) < 32);
        self.checkouts.insert(root.to_owned(), checkout);
        if self.checkouts.len() > MAX_CHECKOUTS
            && let Some(oldest) = self
                .checkouts
                .iter()
                .min_by_key(|(_, checkout)| checkout.used)
                .map(|(root, _)| root.clone())
        {
            self.checkouts.remove(&oldest);
        }
        Ok(WordView {
            vocabulary: Arc::clone(&self.vocabulary),
            files,
            sizes,
            changed: u32::try_from(changed).unwrap_or(u32::MAX),
            from_git: u32::try_from(from_git).unwrap_or(u32::MAX),
            left_out,
            data,
            links,
            pending,
            bytes: self.bytes() as f64,
        })
    }

    /// Replaces each thread's own word numbers by the shared ones.
    #[allow(clippy::type_complexity)]
    fn number(&self, batches: Vec<Batch>) -> Vec<(u64, FileRow, Option<Vec<u32>>)> {
        let Ok(mut vocabulary) = self.vocabulary.lock() else {
            return Vec::new();
        };
        let numbered = batches
            .into_iter()
            .map(|batch| {
                let numbers = batch
                    .vocabulary
                    .texts()
                    .map(|text| vocabulary.number(text))
                    .collect::<Vec<_>>();
                let files = batch.files;
                (numbers, files)
            })
            .collect::<Vec<_>>();
        drop(vocabulary);
        std::thread::scope(|scope| {
            numbered
                .into_iter()
                .map(|(numbers, mut files)| {
                    scope.spawn(move || {
                        for (_, _, list) in &mut files {
                            let Some(words) = list else { continue };
                            for word in words.iter_mut() {
                                let number = numbers.get((*word >> 3) as usize).copied();
                                *word = number.unwrap_or(NO_ROOM) << 3 | (*word & 7);
                            }
                            words.sort_unstable();
                            // Part of a file's words would hide a name without a trace.
                            if words.last().is_some_and(|word| word >> 3 == NO_ROOM) {
                                *list = None;
                            }
                        }
                        files
                    })
                })
                .collect::<Vec<_>>()
                .into_iter()
                .filter_map(|thread| thread.join().ok())
                .flatten()
                .collect()
        })
    }

    /// The one stored list equal to `words`, or nothing when the index is full.
    fn share(&mut self, words: Vec<u32>) -> Option<FileWords> {
        if let Some(known) = self.contents.get(words.as_slice()) {
            return Some(Arc::clone(known));
        }
        if self.entries + words.len() > MAX_ENTRIES {
            self.contents.retain(|words| Arc::strong_count(words) > 1);
            self.entries = self.contents.iter().map(|words| words.len()).sum();
            if self.entries + words.len() > MAX_ENTRIES {
                return None;
            }
        }
        let words = FileWords::from(words);
        self.entries += words.len();
        self.contents.insert(Arc::clone(&words));
        Some(words)
    }

    /// About how much memory the index holds.
    fn bytes(&self) -> usize {
        let rows = self
            .checkouts
            .values()
            .map(|checkout| table_bytes::<(u64, FileRow)>(checkout.files.capacity()))
            .sum::<usize>();
        // Each list has two counters, and the allocator keeps a word for itself.
        self.entries * size_of::<u32>()
            + self.contents.len() * 24
            + table_bytes::<FileWords>(self.contents.capacity())
            + rows
            + self.vocabulary.lock().map_or(0, |words| words.bytes())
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
    running: Mutex<HashMap<u32, Arc<AtomicBool>>>,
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
    ticket: u32,
    stop: Arc<AtomicBool>,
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
            &self.stop,
            self.budget.map(|budget| Instant::now() + budget),
        );
        self.shared
            .running
            .lock()
            .map_err(native_error)?
            .remove(&self.ticket);
        let view = view?;
        if view.changed > 1000 {
            // The threads that read so much are gone. So is the text they held.
            let _ = release_process_allocator_memory_v1();
        }
        if self.stop.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
        Ok(view)
    }

    fn resolve(&mut self, _: Env, output: WordView) -> Result<WordView> {
        Ok(output)
    }
}

fn held(parts: &[String], word: &str) -> u8 {
    parts
        .iter()
        .take(8)
        .enumerate()
        .fold(0, |bits, (bit, part)| {
            bits | u8::from(word.contains(part.as_str())) << bit
        })
}

/// How well a name fits a search. Keep in step with `nameScorer` in
/// `workerSources.mjs`, which scores the declarations of an answer.
struct Scorer {
    parts: Vec<String>,
    joined: String,
}

/// A title can be the words of a search, which is their best match.
const BEST_TITLE: u8 = 7;
/// What a title with more words than the search is worth.
const TITLE_SCORE: u8 = 3;

impl Scorer {
    /// One bit for each of the first eight parts that a word contains.
    fn held(&self, word: &str) -> u8 {
        held(&self.parts, &word.to_lowercase())
    }

    fn all(&self) -> u8 {
        u8::MAX >> (8 - self.parts.len().clamp(1, 8))
    }

    fn score(&self, word: &str) -> u8 {
        let word = word.to_lowercase();
        if let [text] = self.parts.as_slice() {
            return if word == *text {
                4
            } else if word.starts_with(text) {
                3
            } else {
                u8::from(word.contains(text.as_str())) * 2
            };
        }
        let compact = word.replace(['_', '-'], "");
        let named = self
            .parts
            .iter()
            .filter(|part| word.contains(part.as_str()))
            .count();
        if compact == self.joined {
            7
        } else if named == self.parts.len() && self.parts.contains(&word) {
            6
        } else if compact.starts_with(&self.joined) {
            5
        } else if named == self.parts.len() {
            4
        } else if self.parts.contains(&word) {
            3
        } else {
            u8::from(named > 0) * 2
        }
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
        let stop = Arc::new(AtomicBool::new(false));
        self.shared
            .running
            .lock()
            .map_err(native_error)?
            .insert(ticket, Arc::clone(&stop));
        Ok(AsyncTask::new(RefreshJob {
            shared: Arc::clone(&self.shared),
            root,
            paths,
            buffers: buffers.unwrap_or_default(),
            git,
            hosted,
            ticket,
            stop,
            budget: budget_ms.map(|budget| Duration::from_millis(budget.into())),
        }))
    }

    /// Stops one refresh. The files it has read stay.
    #[napi]
    pub fn cancel(&self, ticket: u32) -> Result<()> {
        let running = self.shared.running.lock().map_err(native_error)?;
        if let Some(stop) = running.get(&ticket) {
            stop.store(true, Ordering::Relaxed);
        }
        Ok(())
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
    fn mark<T>(&self, mark: impl Fn(&str) -> T) -> Result<Vec<T>> {
        let vocabulary = self.vocabulary.lock().map_err(native_error)?;
        Ok(vocabulary.texts().map(mark).collect())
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
        let scorer = Scorer {
            joined: parts.concat(),
            parts,
        };
        let single = scorer.parts.len() == 1;
        let marks = self.mark(|text| (scorer.score(text), scorer.held(text)))?;
        let all = scorer.all();
        let mut ranked = [const { Vec::new() }; 4];
        for (index, words) in self.rows() {
            let (mut any, mut own, mut held, mut titled) = (0, 0, 0, 0);
            for word in words.iter() {
                let (score, parts) = marks[(word >> 3) as usize];
                if score == 0 {
                    continue;
                }
                any = score.max(any);
                held |= parts;
                if word & TITLE != 0 {
                    titled |= parts;
                    // A title of one word is marked as a declaration.
                    own = own.max(if single { score.min(TITLE_SCORE) } else { 0 });
                }
                // Of several words, a name has to hold each one.
                if word & (BINDS | DECLARES) != 0 && (single || parts == all) {
                    own = score.max(own);
                }
            }
            if any == 0 {
                continue;
            }
            // One title may hold all parts, but names come before titles.
            if !single && titled == all {
                own = own.max(TITLE_SCORE);
                any = BEST_TITLE;
            }
            for (list, value) in
                ranked
                    .iter_mut()
                    .zip([index, any.into(), own.into(), u32::from(held == all)])
            {
                list.push(value);
            }
        }
        let [files, scores, declared, every] = ranked;
        let small = |list: Vec<u32>| {
            list.into_iter()
                .map(|value| value as u8)
                .collect::<Vec<_>>()
        };
        Ok(Ranked {
            files: files.into(),
            scores: small(scores).into(),
            declared: small(declared).into(),
            every: small(every).into(),
        })
    }

    /// The files that hold each of the first eight lowercase `parts` in some identifier.
    #[napi]
    pub fn holding_parts(&self, parts: Vec<String>) -> Result<Uint32Array> {
        let parts = &parts[..parts.len().min(8)];
        let marks = self.mark(|text| held(parts, &text.to_lowercase()))?;
        let all = u8::MAX >> (8 - parts.len().max(1));
        Ok(self
            .rows()
            .filter(|(_, words)| {
                let mut held = 0;
                words.iter().any(|word| {
                    held |= marks[(word >> 3) as usize];
                    held == all
                })
            })
            .map(|(index, _)| index)
            .collect::<Vec<_>>()
            .into())
    }

    /// For each of `names`, the files that hold it as a whole identifier.
    #[napi]
    pub fn holders(&self, names: Vec<String>) -> Result<Vec<Holders>> {
        let vocabulary = self.vocabulary.lock().map_err(native_error)?;
        let numbers = names
            .iter()
            .map(|name| vocabulary.find(name))
            .collect::<Vec<_>>();
        drop(vocabulary);
        let mut held = numbers
            .iter()
            .flatten()
            .map(|&number| (number, (Vec::new(), Vec::new())))
            .collect::<HashMap<_, _>>();
        let mut wanted = held.keys().copied().collect::<Vec<_>>();
        wanted.sort_unstable();
        for (index, words) in self.rows() {
            for &number in &wanted {
                let at = words.partition_point(|word| word >> 3 < number);
                if let Some(word) = words.get(at).filter(|word| *word >> 3 == number)
                    && let Some((files, evidence)) = held.get_mut(&number)
                {
                    files.push(index);
                    evidence.push((word & 7) as u8);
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
