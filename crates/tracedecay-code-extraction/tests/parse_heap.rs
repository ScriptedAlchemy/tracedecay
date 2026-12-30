//! Blood owns every Tree-sitter parser, tree and cursor of a parse, and
//! releases them on each way out.
//!
//! Tree-sitter allocates through C `malloc`, so this binary routes the
//! library's allocator through a counter before anything parses. The counter
//! is process-wide, so the binary holds a single test.

use std::alloc::Layout;
use std::cell::Cell;
use std::ffi::c_void;
use std::sync::atomic::{AtomicUsize, Ordering};

use tracedecay_code_extraction::LanguageRegistry;
use tracedecay_code_extraction::incremental::{ParseError, parse_and_extract};
use tracedecay_code_extraction::syntax::{SyntaxFailure, read_syntax};

const HEADER: usize = 16;
static LIVE: AtomicUsize = AtomicUsize::new(0);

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
        LIVE.fetch_add(size, Ordering::SeqCst);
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
        LIVE.fetch_add(size, Ordering::SeqCst);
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

#[test]
fn every_way_out_of_a_parse_releases_what_it_allocated() {
    // SAFETY: installed before this binary's first tree-sitter allocation;
    // every call pairs with the counted functions above.
    unsafe {
        tree_sitter::set_allocator(Some(tree_sitter::Allocator {
            malloc: counted_malloc,
            calloc: counted_calloc,
            realloc: counted_realloc,
            free: counted_free,
        }));
    }
    let live = || LIVE.load(Ordering::SeqCst);
    let registry = LanguageRegistry::new();
    let deep = format!(
        "fn deep() {{ let a = {}1{}; }}\nfn after() {{}}\n",
        "(".repeat(1_500),
        ")".repeat(1_500)
    );
    let cases = [
        ("rust", "plain.rs", "fn a() { b(); }\n"),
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
        let polls = Cell::new(0usize);
        let peak = Cell::new(0usize);
        let parse = |last: usize| {
            polls.set(0);
            let admitted = || {
                polls.set(polls.get() + 1);
                peak.set(peak.get().max(live()));
                polls.get() < last
            };
            parse_and_extract(extractor, language, path, source, &admitted).err()
        };
        assert_eq!(parse(usize::MAX), None, "{path}");
        assert_eq!(live(), base, "{path}");
        let total = polls.get();
        for last in 1..=total {
            assert_eq!(parse(last), Some(ParseError::TimedOut), "{path} at {last}");
            assert_eq!(live(), base, "{path} at {last}");
        }

        let read = |last: usize| {
            polls.set(0);
            let admitted = || {
                polls.set(polls.get() + 1);
                polls.get() < last
            };
            read_syntax(Some((language, source)), &admitted).err()
        };
        assert_eq!(read(usize::MAX), None, "{path}");
        assert_eq!(live(), base, "{path} syntax");
        for last in 1..=polls.get() {
            assert_eq!(read(last), Some(SyntaxFailure::Interrupted), "{path}");
            assert_eq!(live(), base, "{path} syntax at {last}");
        }
        if path == "cut.rs" {
            assert!(peak.get() > base, "the counter must see the parser's heap");
        }
    }
}
