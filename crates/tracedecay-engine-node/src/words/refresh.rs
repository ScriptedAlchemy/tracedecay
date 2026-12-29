//! The host side of a refresh. Blood decides which files are read, what is
//! kept and in which order it is published. This lends it the file reader, the
//! vocabulary, the word pool, the checkout and the view.
use std::collections::{HashMap, VecDeque};
use std::hash::BuildHasher;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Instant, SystemTime};

use napi::Result;

use super::checkouts::Checkouts;
use super::rows::{FileWords, Pool};
use super::vocabulary::{Translation, Vocabulary};
use super::{Buffer, CheckoutSource, FileRow, Reader, WordView, Words};
use crate::blobs::{Blobs, CleanFiles, GitIndex};
use crate::{blood, native_error};

#[repr(C)]
struct RefreshHost {
    context: u64,
    cancelled: u64,
    expired: u64,
    read: u64,
    merge: u64,
    translate: u64,
    publish: u64,
    view: u64,
    list: u64,
}

unsafe extern "C" {
    fn td_word_refresh(files: u64, available: u64, host: *const RefreshHost) -> u32;
    fn td_word_remap(buffers: u64, numbers: *const u32, len: usize) -> u32;
}

/// What one reader holds outside Blood: its spellings and a row per file.
#[derive(Default)]
struct Lane<'a> {
    vocabulary: Vocabulary,
    translation: Option<Translation>,
    rows: VecDeque<(u64, FileRow)>,
    blobs: Option<Blobs<'a>>,
    from_git: usize,
}

struct Host<'a> {
    reader: Reader<'a>,
    until: Option<Instant>,
    lanes: [Mutex<Lane<'a>>; 8],
    /// Readers share it. Publication and the view are exclusive.
    checkouts: RwLock<&'a mut Checkouts>,
    contents: Mutex<&'a mut Pool>,
    vocabulary: &'a Arc<Mutex<Vocabulary>>,
    /// The viewed rows, and about how much memory the index holds with them.
    viewed: Mutex<(Vec<Option<FileWords>>, usize)>,
    view: OnceLock<WordView>,
    error: OnceLock<napi::Error>,
}

// Blood's reader tasks share the context, which a raw address hides from rustc.
const _: fn() = || {
    fn require_sync<T: Sync>() {}
    require_sync::<Host<'static>>();
};

/// Answers Blood with the status of `work`, or zero once anything has failed.
///
/// # Safety
/// `context` must be the `Host` of the running refresh, which Blood borrows
/// only until `td_word_refresh` returns and all its tasks have joined.
unsafe fn answer(context: u64, work: impl FnOnce(&Host<'_>) -> Result<u32>) -> u32 {
    // SAFETY: guaranteed by the caller. Every mutable part is behind a lock.
    let host = unsafe { &*(context as *const Host<'_>) };
    if host.error.get().is_some() {
        return 0;
    }
    match catch_unwind(AssertUnwindSafe(|| work(host)))
        .unwrap_or_else(|_| Err(native_error("checkout provider panicked")))
    {
        Ok(status) => status,
        Err(error) => {
            host.error.get_or_init(|| error);
            0
        }
    }
}

/// # Safety
/// `data` must point to `len` initialized values unless `len` is zero.
unsafe fn lent<'a, T>(data: *const T, len: usize) -> &'a [T] {
    if len == 0 {
        return &[];
    }
    // SAFETY: guaranteed by the caller.
    unsafe { std::slice::from_raw_parts(data, len) }
}

unsafe extern "C" fn cancelled(context: u64) -> u32 {
    // SAFETY: Blood passes back the context of this refresh.
    unsafe {
        answer(context, |host| {
            Ok(1 + u32::from(host.reader.stop.is_cancelled()?))
        })
    }
}

unsafe extern "C" fn expired(context: u64) -> u32 {
    // SAFETY: Blood passes back the context of this refresh.
    unsafe {
        answer(context, |host| {
            Ok(1 + u32::from(host.until.is_some_and(|until| Instant::now() >= until)))
        })
    }
}

unsafe extern "C" fn read(context: u64, lane: u64, index: u64, buffers: u64) -> u32 {
    // SAFETY: Blood passes back the context of this refresh. Each lane reads
    // one file at a time.
    unsafe {
        answer(context, |host| {
            let mut lane = host.lanes[lane as usize].lock().map_err(native_error)?;
            let Lane {
                vocabulary,
                rows,
                blobs,
                from_git,
                ..
            } = &mut *lane;
            let reader = &host.reader;
            let path = &reader.paths[index as usize];
            let key = reader.keys.hash_one(path);
            if blobs.is_none() {
                *blobs = reader.clean.map(|files| Blobs::new(files, reader.root));
            }
            let checkouts = host.checkouts.read().map_err(native_error)?;
            let source = reader.source(path, key, &checkouts, blobs)?;
            drop(checkouts);
            *from_git = blobs.as_ref().map_or(0, |blobs| blobs.taken);
            let Some((row, source)) = source else {
                return Ok(1);
            };
            let Some(source) = source else {
                rows.push_back((key, row));
                return Ok(2);
            };
            vocabulary.scan(buffers, path, &source)?;
            rows.push_back((key, row));
            Ok(3)
        })
    }
}

unsafe extern "C" fn merge(context: u64, lane: u64) -> u32 {
    // SAFETY: Blood merges after every reader has joined.
    unsafe {
        answer(context, |host| {
            let mut lane = host.lanes[lane as usize].lock().map_err(native_error)?;
            // Source buffers and Git processes are done once reading is.
            lane.blobs = None;
            let own = std::mem::take(&mut lane.vocabulary);
            let mut shared = host.vocabulary.lock().map_err(native_error)?;
            lane.translation = Some(shared.merge(own)?);
            Ok(1)
        })
    }
}

unsafe extern "C" fn translate(context: u64, lane: u64, buffers: u64) -> u32 {
    // SAFETY: Blood lends this lane exclusively after every merge.
    unsafe {
        answer(context, |host| {
            let lane = host.lanes[lane as usize].lock().map_err(native_error)?;
            let numbers = lane
                .translation
                .as_ref()
                .ok_or_else(|| native_error("words were not merged"))?
                .numbers();
            if blood::checked(td_word_remap(buffers, numbers.as_ptr(), numbers.len()))? != 1 {
                return Err(native_error("invalid word translation"));
            }
            Ok(1)
        })
    }
}

unsafe extern "C" fn publish(
    context: u64,
    lane: u64,
    words: *const u32,
    len: usize,
    kept: u32,
) -> u32 {
    // SAFETY: Blood publishes sequentially and lends the words for this call.
    unsafe {
        answer(context, |host| {
            let (key, row) = host.lanes[lane as usize]
                .lock()
                .map_err(native_error)?
                .rows
                .pop_front()
                .ok_or_else(|| native_error("published a file that was not read"))?;
            // SAFETY: Blood lends the row it is publishing.
            let words = lent(words, len);
            let shared = if kept == 0 {
                None
            } else {
                let hash = host.reader.keys.hash_one(words);
                host.contents
                    .lock()
                    .map_err(native_error)?
                    .share(hash, words)?
            };
            host.checkouts
                .write()
                .map_err(native_error)?
                .put(key, row, shared)?;
            Ok(1)
        })
    }
}

unsafe extern "C" fn view(context: u64, checked: u64, rows: *mut u64, len: usize) -> u32 {
    // SAFETY: Blood asks once, after publication, and lends the whole output.
    unsafe {
        answer(context, |host| {
            let reader = &host.reader;
            let keys = reader
                .paths
                .iter()
                .map(|path| reader.keys.hash_one(path))
                .collect::<Vec<_>>();
            let (listed, bytes) = host
                .checkouts
                .write()
                .map_err(native_error)?
                .view(&keys, checked as usize)?;
            let flat = listed.as_flattened();
            if flat.len() != len {
                return Err(native_error("invalid checkout view"));
            }
            if len != 0 {
                // SAFETY: Blood lends `len` initialized slots.
                std::slice::from_raw_parts_mut(rows, len).copy_from_slice(flat);
            }
            // SAFETY: no checkout can be replaced while this refresh holds
            // the index mutex. Each nonzero pin belongs to a retained row.
            let files = listed
                .iter()
                .map(|&[_, _, pin]| (pin != 0).then(|| FileWords::from_pin(pin as usize)))
                .collect();
            let contents = host.contents.lock().map_err(native_error)?.bytes();
            let vocabulary = host.vocabulary.lock().map_err(native_error)?.bytes();
            *host.viewed.lock().map_err(native_error)? = (files, contents + bytes + vocabulary);
            Ok(1)
        })
    }
}

#[allow(clippy::too_many_arguments)]
unsafe extern "C" fn list(
    context: u64,
    sizes: *const u32,
    size_len: usize,
    left_out: *const u32,
    left_out_len: usize,
    data: *const u32,
    data_len: usize,
    links: *const u32,
    link_len: usize,
    pending: u64,
    changed: u64,
) -> u32 {
    // SAFETY: Blood lends each listing slice for this one call.
    unsafe {
        answer(context, |host| {
            let (files, bytes) = std::mem::take(&mut *host.viewed.lock().map_err(native_error)?);
            let mut from_git = 0;
            for lane in &host.lanes {
                from_git += lane.lock().map_err(native_error)?.from_git;
            }
            host.view.get_or_init(|| WordView {
                vocabulary: Arc::clone(host.vocabulary),
                files,
                sizes: lent(sizes, size_len).to_vec(),
                changed: u32::try_from(changed).unwrap_or(u32::MAX),
                from_git: u32::try_from(from_git).unwrap_or(u32::MAX),
                left_out: lent(left_out, left_out_len).to_vec(),
                data: lent(data, data_len).to_vec(),
                links: lent(links, link_len).to_vec(),
                pending: u32::try_from(pending).unwrap_or(u32::MAX),
                bytes: bytes as f64,
            });
            Ok(1)
        })
    }
}

impl Words {
    /// Reads the listed files that changed. An interruption keeps what was read.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn refresh(
        &mut self,
        root: &str,
        paths: &[String],
        buffers: &[Buffer],
        git: Option<&GitIndex>,
        hosted: Option<&[CheckoutSource]>,
        stop: &blood::JobCell,
        until: Option<Instant>,
    ) -> Result<WordView> {
        self.checkouts.select(root)?;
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
        let host = Host {
            reader: Reader {
                root: Path::new(root),
                paths,
                keys: &self.keys,
                buffers: &buffers,
                clean: clean.as_ref(),
                hosted: hosted.as_ref(),
                stop,
                now: SystemTime::now(),
            },
            until,
            lanes: Default::default(),
            checkouts: RwLock::new(&mut self.checkouts),
            contents: Mutex::new(&mut self.contents),
            vocabulary: &self.vocabulary,
            viewed: Mutex::default(),
            view: OnceLock::new(),
            error: OnceLock::new(),
        };
        let calls = RefreshHost {
            context: std::ptr::from_ref(&host) as u64,
            cancelled: cancelled as *const () as u64,
            expired: expired as *const () as u64,
            read: read as *const () as u64,
            merge: merge as *const () as u64,
            translate: translate as *const () as u64,
            publish: publish as *const () as u64,
            view: view as *const () as u64,
            list: list as *const () as u64,
        };
        let available = std::thread::available_parallelism().map_err(native_error)?;
        // SAFETY: the callbacks borrow `host` only until Blood has joined its
        // tasks and returned.
        let status = blood::checked(unsafe {
            td_word_refresh(paths.len() as u64, available.get() as u64, &calls)
        })?;
        if let Some(error) = host.error.into_inner() {
            return Err(error);
        }
        host.view
            .into_inner()
            .filter(|_| status == 1)
            .ok_or_else(|| native_error("incomplete Blood checkout read"))
    }
}
