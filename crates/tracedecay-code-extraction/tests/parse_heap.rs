//! Blood owns every Tree-sitter parser, tree and cursor of a parse, and
//! releases them on each way out.
//!
//! Tree-sitter allocates through C `malloc`, so this binary routes the
//! library's allocator through a counter before anything parses. The counter
//! also cancels the job at a chosen allocation, which stops the parser at any
//! point of its work. Both are process-wide, so the binary holds a single test.

use std::alloc::Layout;
use std::ffi::c_void;
use std::sync::atomic::{AtomicPtr, AtomicU8, AtomicUsize, Ordering};

use tracedecay_code_extraction::LanguageRegistry;

#[path = "main/support/syntax_read.rs"]
mod syntax_read;
use syntax_read::{SyntaxRead, read_syntax};

const HEADER: usize = 16;
static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);
static ALLOCATIONS: AtomicUsize = AtomicUsize::new(0);
static CANCEL_AT: AtomicUsize = AtomicUsize::new(usize::MAX);

/// The running job's control cell. Its first byte is the state, where 1 is
/// cancelled.
static JOB: AtomicPtr<AtomicU8> = AtomicPtr::new(std::ptr::null_mut());

type Allocate = unsafe extern "C" fn(usize) -> *mut c_void;
type AllocateZeroed = unsafe extern "C" fn(usize, usize) -> *mut c_void;
type Reallocate = unsafe extern "C" fn(*mut c_void, usize) -> *mut c_void;
type Free = unsafe extern "C" fn(*mut c_void);

unsafe extern "C" {
    fn ts_set_allocator(malloc: Allocate, calloc: AllocateZeroed, realloc: Reallocate, free: Free);
    fn td_control_open() -> usize;
    fn td_control_close(job: usize);
}

fn cancel() {
    // SAFETY: allocations are counted only while `cancelled_at` keeps the cell open.
    unsafe { (*JOB.load(Ordering::SeqCst)).store(1, Ordering::SeqCst) };
}

fn grew(size: usize) {
    let live = LIVE.fetch_add(size, Ordering::SeqCst) + size;
    PEAK.fetch_max(live, Ordering::SeqCst);
    if ALLOCATIONS.fetch_add(1, Ordering::SeqCst) + 1 == CANCEL_AT.load(Ordering::SeqCst) {
        cancel();
    }
}

/// Runs `work` under a fresh job that is cancelled at the given allocation, or
/// before the start for zero, and counts the allocations it made.
fn cancelled_at<T>(allocation: usize, work: impl FnOnce(usize) -> T) -> (T, usize) {
    // SAFETY: Blood allocates the cell with the C allocator, which is not counted.
    let job = unsafe { td_control_open() };
    assert_ne!(job, 0, "a job cell");
    JOB.store(job as *mut AtomicU8, Ordering::SeqCst);
    if allocation == 0 {
        cancel();
    }
    ALLOCATIONS.store(0, Ordering::SeqCst);
    CANCEL_AT.store(allocation, Ordering::SeqCst);
    let value = work(job);
    CANCEL_AT.store(usize::MAX, Ordering::SeqCst);
    // SAFETY: the parse has returned, so nothing reads the cell any more.
    unsafe { td_control_close(job) };
    (value, ALLOCATIONS.load(Ordering::SeqCst))
}

fn layout(size: usize) -> Layout {
    Layout::from_size_align(size + HEADER, HEADER).expect("C allocation layout")
}

unsafe extern "C" fn counted_malloc(size: usize) -> *mut c_void {
    // SAFETY: a non-zero layout; the size header is written before use.
    unsafe {
        let base = std::alloc::alloc(layout(size));
        if base.is_null() {
            return base.cast();
        }
        base.cast::<usize>().write(size);
        grew(size);
        base.add(HEADER).cast()
    }
}

unsafe extern "C" fn counted_calloc(count: usize, size: usize) -> *mut c_void {
    let Some(total) = count.checked_mul(size) else {
        return std::ptr::null_mut();
    };
    // SAFETY: `counted_malloc` returns `total` writable bytes or null.
    unsafe {
        let block = counted_malloc(total).cast::<u8>();
        if !block.is_null() {
            block.write_bytes(0, total);
        }
        block.cast()
    }
}

unsafe extern "C" fn counted_realloc(block: *mut c_void, size: usize) -> *mut c_void {
    if block.is_null() {
        // SAFETY: plain allocation.
        return unsafe { counted_malloc(size) };
    }
    // SAFETY: `block` came from `counted_malloc`, so its header precedes it.
    unsafe {
        let base = block.cast::<u8>().sub(HEADER);
        let old = base.cast::<usize>().read();
        let moved = std::alloc::realloc(base, layout(old), size + HEADER);
        if moved.is_null() {
            return moved.cast();
        }
        moved.cast::<usize>().write(size);
        LIVE.fetch_sub(old, Ordering::SeqCst);
        grew(size);
        moved.add(HEADER).cast()
    }
}

unsafe extern "C" fn counted_free(block: *mut c_void) {
    if block.is_null() {
        return;
    }
    // SAFETY: `block` came from `counted_malloc`, so its header precedes it.
    unsafe {
        let base = block.cast::<u8>().sub(HEADER);
        let size = base.cast::<usize>().read();
        LIVE.fetch_sub(size, Ordering::SeqCst);
        std::alloc::dealloc(base, layout(size));
    }
}

/// Recovering from errors is most of the work in a malformed file, and what is
/// left after the cut must not repeat it.
fn cutting_a_deep_part_costs_little_beside_the_first_parse() {
    let registry = LanguageRegistry::new();
    let extractor = registry.extractor_for_file("deep.rs").expect("Rust");
    let shapes = [("{-", " x ", "-}", 1_000), ("(", "1", " + 1)", 3_000)];
    for (open, inner, close, levels) in shapes {
        let source = format!(
            "fn deep() {{ let a = {}{inner}{}; }}\nfn after() {{ b(); }}\n",
            open.repeat(levels),
            close.repeat(levels)
        );
        // A syntax read makes the same first parse and never cuts it.
        let (_, first) = cancelled_at(usize::MAX, |job| read_syntax(Some(("rust", &source)), job));
        let (parsed, whole) =
            cancelled_at(usize::MAX, |job| extractor.read("deep.rs", &source, job));
        let reason = parsed.expect("parse").1.expect("a cut parse is partial");
        assert!(reason.contains("NestedTooDeeply"), "{reason}");
        assert!(
            whole * 2 <= first * 3,
            "{open}: {first} allocations, then {whole}"
        );
    }
}

#[test]
fn every_way_out_of_a_parse_releases_what_it_allocated() {
    // SAFETY: installed before this binary's first tree-sitter allocation;
    // every call pairs with the counted functions above.
    unsafe {
        ts_set_allocator(
            counted_malloc,
            counted_calloc,
            counted_realloc,
            counted_free,
        )
    };
    let live = || LIVE.load(Ordering::SeqCst);
    let registry = LanguageRegistry::new();
    let deep = format!(
        "fn deep() {{ let a = {}1{}; }}\nfn after() {{}}\n",
        "(".repeat(1_500),
        ")".repeat(1_500)
    );
    let items = "fn item() { call(); }\n".repeat(512);
    let cases = [
        ("rust", "plain.rs", "fn a() { b(); }\n"),
        ("rust", "items.rs", items.as_str()),
        ("rust", "cut.rs", deep.as_str()),
        (
            "rust",
            "macro.rs",
            "m! { fn inner() -> i32 { 1 } }\nfn after() {}\n",
        ),
        (
            "typescript",
            "repaired.ts",
            "interface P {\n  <A>(r: R): Promise<A>\n  <B>(r: R): Promise<B>\n}\n",
        ),
        (
            "cpp",
            "damaged.cpp",
            "int broken(int a, {\n}\nint after() { return 1; }\n",
        ),
        ("markdown", "inline.md", "# Title\n\n[ref](a.rs) text\n"),
    ];
    let base = live();
    for (language, path, source) in cases {
        let extractor = registry.extractor_for_file(path).expect(path);
        let parse = |last: usize| {
            cancelled_at(last, |job| {
                extractor
                    .read(path, source, job)
                    .map(|(artifact, _)| artifact.result.nodes)
            })
        };
        let (whole, total) = parse(usize::MAX);
        assert!(whole.is_ok(), "{path}: {whole:?}");
        assert_eq!(live(), base, "{path}");
        // Points from before the parse to the end of the extraction. A
        // cancellation after the last check changes nothing, so the refused
        // points are a prefix. A small file is checked only at its start.
        let (mut refused, mut finished) = (0, false);
        for last in (0..=total).step_by(total / 100 + 1) {
            match parse(last).0 {
                Err(reason) => {
                    assert_eq!(
                        reason, "Tree-sitter parsing was stopped",
                        "{path} at {last}"
                    );
                    assert!(!finished, "{path} at {last}");
                    refused += 1;
                }
                Ok(nodes) => {
                    assert_eq!(Ok(&nodes), whole.as_ref(), "{path} at {last}");
                    finished = true;
                }
            }
            assert_eq!(live(), base, "{path} at {last}");
        }
        let long = matches!(path, "items.rs" | "cut.rs");
        assert!(refused > usize::from(long), "{path}: {refused} of {total}");
        assert_eq!(parse(usize::MAX).0, whole, "{path} again");

        // A read checks its job again in the walk and when that is done. Only
        // the release of the tree allocates after it.
        let read = |last| cancelled_at(last, |job| read_syntax(Some((language, source)), job));
        let (rows, total) = read(usize::MAX);
        assert!(matches!(rows, SyntaxRead::Answered { .. }), "{path}");
        assert_eq!(live(), base, "{path} syntax");
        let (mut refused, mut finished) = (0, false);
        for last in (0..=total).step_by(total / 100 + 1) {
            let answer = read(last).0;
            if answer == SyntaxRead::Stopped {
                assert!(!finished, "{path} syntax at {last}");
                refused += 1;
            } else {
                assert_eq!(answer, rows, "{path} syntax at {last}");
                finished = true;
            }
            assert_eq!(live(), base, "{path} syntax at {last}");
        }
        assert!(refused > 1, "{path} syntax: {refused} of {total}");
        assert_eq!(read(usize::MAX).0, rows, "{path} again");
    }
    assert!(
        PEAK.load(Ordering::SeqCst) > base,
        "the counter must see the parser's heap"
    );
    cutting_a_deep_part_costs_little_beside_the_first_parse();
    assert_eq!(live(), base);
}
