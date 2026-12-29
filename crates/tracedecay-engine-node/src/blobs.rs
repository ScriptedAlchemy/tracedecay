//! Contents of files that Git's index proves unchanged, read from its object store.
//!
//! Windows scans a file each time a program opens it, so ten thousand small files
//! take many seconds. Git's packs are a few large files. An index entry with the
//! times and size that the file has now names the blob of its contents. Whatever
//! that does not prove is read from disk.

use std::collections::{HashMap, HashSet};
use std::fs::Metadata;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use napi_derive::napi;

use crate::blood;
use crate::words::MAX_FILE_BYTES;

/// What Git knows about a checkout, and how to ask it for contents.
#[napi(object)]
pub struct GitIndex {
    /// `git cat-file --batch`, with nothing in its environment but `env`.
    pub program: String,
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
    /// The output of `git ls-files --stage --debug -z`.
    pub entries: String,
    /// The entries describe files that did not change since this time in
    /// milliseconds. It is before the index was written.
    pub before: f64,
    /// Files that a filter, keyword or encoding can make differ from their blobs.
    pub converted: Vec<String>,
}

/// Unmerged, assumed unchanged, only meant to be added, or outside a sparse checkout.
const UNPROVEN: u32 = 0x3000 | 0x8000 | 1 << 29 | 1 << 30;

type Time = (u32, u32);

struct Entry<'a> {
    blob: &'a str,
    changed: Time,
    modified: Time,
    inode: u32,
    size: u64,
}

pub(crate) struct CleanFiles<'a> {
    git: &'a GitIndex,
    entries: HashMap<&'a str, Entry<'a>>,
}

fn pair<'a>(line: Option<&'a str>, first: &str, second: &str) -> Option<(&'a str, &'a str)> {
    let (left, right) = line?.trim().strip_prefix(first)?.split_once(second)?;
    Some((left.trim(), right.trim()))
}

fn time(line: Option<&str>, name: &str) -> Option<Time> {
    let (seconds, nanos) = pair(line, name, ":")?;
    Some((seconds.parse().ok()?, nanos.parse().ok()?))
}

/// One entry from its first line without the path, and the five lines behind it.
fn entry<'a>(head: &'a str, stat: &'a str) -> Option<Entry<'a>> {
    let mut head = head.split(' ');
    let (mode, blob, stage) = (head.next()?, head.next()?, head.next()?);
    let mut lines = stat.split('\n');
    let changed = time(lines.next(), "ctime:")?;
    let modified = time(lines.next(), "mtime:")?;
    let (_, inode) = pair(lines.next(), "dev:", "ino:")?;
    lines.next()?;
    let (size, flags) = pair(lines.next(), "size:", "flags:")?;
    let proven = matches!(mode, "100644" | "100755")
        && stage == "0"
        && blob.bytes().all(|byte| byte.is_ascii_hexdigit())
        && u32::from_str_radix(flags, 16).ok()? & UNPROVEN == 0;
    proven.then_some(Entry {
        blob,
        changed,
        modified,
        inode: inode.parse().ok()?,
        size: size.parse().ok()?,
    })
}

/// The change time, modification time and inode of a file as Git's index keeps them.
#[cfg(unix)]
fn stat(metadata: &Metadata) -> Option<(Time, Time, u32)> {
    use std::os::unix::fs::MetadataExt;
    let time = |seconds: i64, nanos: i64| Some((seconds as u32, u32::try_from(nanos).ok()?));
    Some((
        time(metadata.ctime(), metadata.ctime_nsec())?,
        time(metadata.mtime(), metadata.mtime_nsec())?,
        metadata.ino() as u32,
    ))
}

/// Git for Windows keeps the creation time as the change time, and no inode.
#[cfg(not(unix))]
fn stat(metadata: &Metadata) -> Option<(Time, Time, u32)> {
    let time = |time: std::io::Result<std::time::SystemTime>| {
        let since = time.ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
        Some((since.as_secs() as u32, since.subsec_nanos()))
    };
    Some((time(metadata.created())?, time(metadata.modified())?, 0))
}

/// A program can set the times above, and Git for Windows cannot see that it did.
/// NTFS also keeps when a file changed last, whatever its times say.
#[cfg(windows)]
fn unchanged_since(file: &Path, before: f64) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;

    #[repr(C)]
    #[derive(Default)]
    struct FileBasicInfo {
        creation: i64,
        access: i64,
        write: i64,
        change: i64,
        attributes: u32,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetFileInformationByHandleEx(
            file: *mut std::ffi::c_void,
            class: i32,
            info: *mut FileBasicInfo,
            size: u32,
        ) -> i32;
    }
    const FILE_BASIC_INFO: i32 = 0;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    // Milliseconds from 1601, where Windows starts to count, to 1970.
    const EPOCH: f64 = 11_644_473_600_000.0;

    // Without access to the data, nothing scans the file.
    let Ok(file) = std::fs::File::options()
        .access_mode(0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(file)
    else {
        return false;
    };
    let mut info = FileBasicInfo::default();
    // SAFETY: the handle is open, and `info` is a FILE_BASIC_INFO of the size given.
    let known = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FILE_BASIC_INFO,
            &raw mut info,
            size_of::<FileBasicInfo>() as u32,
        )
    };
    // Other file systems leave it at 0.
    known != 0 && info.change > 0 && (info.change as f64) / 10_000.0 - EPOCH < before
}

/// The change time that Git compares cannot be set.
#[cfg(not(windows))]
fn unchanged_since(_: &Path, _: f64) -> bool {
    true
}

impl<'a> CleanFiles<'a> {
    pub(crate) fn new(git: &'a GitIndex) -> Self {
        let converted = git
            .converted
            .iter()
            .map(String::as_str)
            .collect::<HashSet<_>>();
        let mut entries = HashMap::new();
        let mut rest = git.entries.as_str();
        while let Some((head, tail)) = rest.split_once('\0') {
            // The path ends the first line. Five lines of numbers follow.
            let end = tail
                .match_indices('\n')
                .nth(4)
                .map_or(tail.len(), |(at, _)| at + 1);
            let (stat, next) = tail.split_at(end);
            rest = next;
            if let Some((head, path)) = head.split_once('\t')
                && !converted.contains(path)
                && let Some(entry) = entry(head, stat)
            {
                entries.insert(path, entry);
            }
        }
        Self { git, entries }
    }

    /// The entry of a file that did not change since Git recorded its contents.
    fn entry(&self, root: &Path, path: &str, metadata: &Metadata) -> Option<&Entry<'a>> {
        let entry = self.entries.get(path)?;
        let (changed, modified, inode) = stat(metadata)?;
        // As in Git, a file written while the index was written proves nothing.
        let settled = |(seconds, nanos): Time| {
            f64::from(seconds) * 1000.0 + f64::from(nanos) / 1_000_000.0 < self.git.before
        };
        (entry.size == metadata.len()
            && entry.changed == changed
            && entry.modified == modified
            && (cfg!(not(unix)) || entry.inode == inode)
            && settled(changed)
            && settled(modified)
            && unchanged_since(&root.join(path), self.git.before))
        .then_some(entry)
    }
}

struct Batch {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

impl Drop for Batch {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Batch {
    fn start(git: &GitIndex, root: &Path) -> Option<Self> {
        let mut command = Command::new(&git.program);
        command
            .args(&git.args)
            .env_clear()
            .envs(&git.env)
            .current_dir(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command.spawn().ok()?;
        let (input, output) = (child.stdin.take()?, child.stdout.take()?);
        Some(Self {
            child,
            input,
            output: BufReader::new(output),
        })
    }

    /// The blob, or nothing when it is not in this repository. After an error the
    /// output is at an unknown place.
    fn read(&mut self, blob: &str) -> std::io::Result<Option<Vec<u8>>> {
        let odd = || std::io::Error::from(std::io::ErrorKind::InvalidData);
        self.input.write_all(format!("{blob}\n").as_bytes())?;
        let mut head = String::new();
        self.output.read_line(&mut head)?;
        let answer = head
            .strip_prefix(blob)
            .and_then(|rest| rest.strip_suffix('\n'))
            .ok_or_else(odd)?;
        if answer == " missing" {
            return Ok(None);
        }
        let size = answer
            .strip_prefix(" blob ")
            .and_then(|size| size.parse::<u64>().ok())
            .filter(|size| *size <= MAX_FILE_BYTES)
            .ok_or_else(odd)?;
        let mut bytes = vec![0; size as usize + 1];
        self.output.read_exact(&mut bytes)?;
        if bytes.pop() != Some(b'\n') {
            return Err(odd());
        }
        Ok(Some(bytes))
    }
}

/// One thread's way to Git. It starts a process for the first clean file.
pub(crate) struct Blobs<'a> {
    files: &'a CleanFiles<'a>,
    root: &'a Path,
    batch: Option<Batch>,
    failed: bool,
    /// How many files were taken from Git.
    pub(crate) taken: usize,
}

impl<'a> Blobs<'a> {
    pub(crate) fn new(files: &'a CleanFiles<'a>, root: &'a Path) -> Self {
        Self {
            files,
            root,
            batch: None,
            failed: false,
            taken: 0,
        }
    }

    /// The bytes that this file has on disk, if Git proves them.
    pub(crate) fn read(
        &mut self,
        path: &str,
        metadata: &Metadata,
    ) -> napi::Result<Option<Vec<u8>>> {
        if self.failed {
            return Ok(None);
        }
        let Some(entry) = self.files.entry(self.root, path, metadata) else {
            return Ok(None);
        };
        if self.batch.is_none() {
            self.batch = Batch::start(self.files.git, self.root);
        }
        let blob = self.batch.as_mut().map(|batch| batch.read(entry.blob));
        let Some(Ok(blob)) = blob else {
            self.failed = true;
            self.batch = None;
            return Ok(None);
        };
        let Some(blob) = blob else { return Ok(None) };
        let Some(bytes) = checked_out(blob, metadata.len())? else {
            return Ok(None);
        };
        self.taken += 1;
        Ok(Some(bytes))
    }
}

unsafe extern "C" {
    fn td_checkout_bytes(
        input: *const u8,
        input_len: usize,
        output: *mut u8,
        output_len: usize,
    ) -> u32;
}

/// The blob as a checkout of `size` bytes has it. Git can only have added carriage
/// returns, so the size tells whether it added none or one to every bare line feed.
fn checked_out(blob: Vec<u8>, size: u64) -> napi::Result<Option<Vec<u8>>> {
    if blob.len() as u64 == size {
        return Ok(Some(blob));
    }
    let input = blob.len() as u64;
    if size < input || size > input.saturating_mul(2) {
        return Ok(None);
    }
    let mut text = vec![0; usize::try_from(size).map_err(crate::native_error)?];
    // SAFETY: both disjoint buffers remain live for the synchronous call.
    let status = blood::checked(unsafe {
        td_checkout_bytes(blob.as_ptr(), blob.len(), text.as_mut_ptr(), text.len())
    })?;
    match status {
        0 => Ok(None),
        1 => Ok(Some(text)),
        _ => Err(crate::native_error("invalid checkout byte conversion")),
    }
}
