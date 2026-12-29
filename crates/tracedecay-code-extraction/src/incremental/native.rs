//! Synchronous Tree-sitter input and clock callbacks. Blood owns each parser,
//! including suspension, resumption and disposal of rejected trees.
use std::cell::Cell;
use std::ffi::{c_char, c_void};
use std::time::Instant;

use tree_sitter::ffi::{TSParseState, TSPoint, TSRange, TSTree};
use tree_sitter::{LANGUAGE_VERSION, LanguageError, MIN_COMPATIBLE_LANGUAGE_VERSION, Tree};
use tree_sitter_language::LanguageFn;

use super::{ParseError, ParseLimits};

unsafe extern "C" {
    fn td_parse(
        entry: u64,
        minimum: u32,
        maximum: u32,
        old: *const TSTree,
        ranges: *const TSRange,
        count: u32,
        context: *mut c_void,
        read: unsafe extern "C" fn(*mut c_void, u32, TSPoint, *mut u32) -> *const c_char,
        progress: unsafe extern "C" fn(*mut TSParseState) -> bool,
        begin: unsafe extern "C" fn(*mut c_void, bool) -> bool,
        observe: unsafe extern "C" fn(*mut c_void) -> u32,
        controlled: bool,
        result: *mut u64,
        len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

#[derive(Clone, Copy)]
pub(crate) struct Grammar<'a> {
    label: &'a str,
    language: LanguageFn,
    pub(super) range: Option<TSRange>,
}

impl<'a> Grammar<'a> {
    pub(crate) fn new(label: &'a str, language: LanguageFn) -> Self {
        Self {
            label,
            language,
            range: None,
        }
    }
}

struct Input<'a> {
    bytes: &'a [u8],
    fuel: &'a Cell<usize>,
    control: Option<&'a dyn Fn() -> bool>,
    started: Instant,
    limits: ParseLimits,
    interrupted: bool,
    expired: bool,
}

impl Input<'_> {
    fn exhausted(&self) -> bool {
        self.fuel.set(self.fuel.get().saturating_sub(1));
        self.fuel.get() == 0
    }
}

unsafe extern "C" fn read(
    ctx: *mut c_void,
    offset: u32,
    _: TSPoint,
    len: *mut u32,
) -> *const c_char {
    // SAFETY: Tree-sitter supplies the live input payload and writable byte count.
    let input = unsafe { &*ctx.cast::<Input<'_>>() };
    let rest = if input.exhausted() {
        &[]
    } else {
        input.bytes.get(offset as usize..).unwrap_or_default()
    };
    unsafe { len.write(rest.len().min(512) as u32) };
    rest.as_ptr().cast()
}

unsafe extern "C" fn progress(state: *mut TSParseState) -> bool {
    // SAFETY: The parser invokes callbacks serially on the calling thread.
    let input = unsafe { &mut *(*state).payload.cast::<Input<'_>>() };
    input.interrupted = input.control.is_some_and(|admit| !admit());
    input.expired = input.started.elapsed() >= input.limits.max_parse_time;
    input.exhausted() || input.interrupted || input.expired
}

unsafe extern "C" fn begin(ctx: *mut c_void, resume: bool) -> bool {
    // SAFETY: This callback runs between parser calls with exclusive access.
    let input = unsafe { &mut *ctx.cast::<Input<'_>>() };
    if let Some(admit) = input.control {
        if resume {
            std::thread::yield_now();
        }
        if !admit() {
            return false;
        }
        input.started = Instant::now();
    }
    input.expired = false;
    input.interrupted = false;
    true
}

unsafe extern "C" fn observe(ctx: *mut c_void) -> u32 {
    // SAFETY: Blood observes the payload only after Tree-sitter returns.
    let input = unsafe { &*ctx.cast::<Input<'_>>() };
    u32::from(input.fuel.get() == 0)
        | (u32::from(input.interrupted) << 1)
        | (u32::from(input.expired) << 2)
}

/// An embedded grammar can produce a deeper tree than its containing file.
/// Only lend recursive extractors fragments within the same nesting limit.
pub(crate) fn parse_embedded(
    grammar: Grammar<'_>,
    source: &[u8],
    range: tree_sitter::Range,
) -> Result<Option<Tree>, ParseError> {
    let tree = parse_fragment(grammar, source, Some(range), None)?;
    Ok((!crate::depth::is_too_deep(&tree)?).then_some(tree))
}

pub(crate) fn parse_fragment(
    mut grammar: Grammar<'_>,
    source: &[u8],
    range: Option<tree_sitter::Range>,
    control: Option<&dyn Fn() -> bool>,
) -> Result<Tree, ParseError> {
    grammar.range = range.map(Into::into);
    parse(
        grammar,
        source,
        None,
        ParseLimits {
            max_parse_time: std::time::Duration::MAX,
            ..ParseLimits::default()
        },
        control,
        Instant::now(),
        &Cell::new(usize::MAX),
    )
}

pub(super) fn parse(
    grammar: Grammar<'_>,
    source: &[u8],
    old_tree: Option<&Tree>,
    limits: ParseLimits,
    control: Option<&dyn Fn() -> bool>,
    started: Instant,
    fuel: &Cell<usize>,
) -> Result<Tree, ParseError> {
    let timeout = ParseError::TimedOut {
        limit: limits.max_parse_time,
    };
    if limits.max_parse_time.is_zero()
        || (control.is_none() && started.elapsed() >= limits.max_parse_time)
    {
        return Err(timeout);
    }
    let mut input = Input {
        bytes: source,
        fuel,
        control,
        started,
        limits,
        interrupted: false,
        expired: false,
    };
    let mut result = 0;
    let ranges = grammar.range.as_slice();
    let old = old_tree.map_or(std::ptr::null(), |tree| tree.root_node().into_raw().tree);
    // SAFETY: All pointers remain live until the synchronous parse returns.
    // The old tree is borrowed. Only a successful result transfers ownership.
    let (status, trap) = unsafe {
        let status = td_parse(
            grammar.language.into_raw() as *const () as u64,
            MIN_COMPATIBLE_LANGUAGE_VERSION as u32,
            LANGUAGE_VERSION as u32,
            old,
            ranges.as_ptr(),
            ranges.len() as u32,
            std::ptr::from_mut(&mut input).cast(),
            read,
            progress,
            begin,
            observe,
            control.is_some(),
            &mut result,
            1,
        );
        (status, blood_last_trap_code())
    };
    let rejected = |detail| ParseError::GrammarRejected {
        language_id: grammar.label.to_owned(),
        detail,
    };
    if trap != 0 {
        return Err(rejected(format!("Blood parser trapped ({trap})")));
    }
    match status {
        // SAFETY: Blood relinquishes exactly one non-null tree on success.
        1 if result != 0 => Ok(unsafe { Tree::from_raw(result as *mut TSTree) }),
        2 => Err(rejected(
            LanguageError::Version(result as usize).to_string(),
        )),
        3 => Err(rejected(LanguageError::NotParseable.to_string())),
        4 => Err(rejected(
            "Tree-sitter refused grammar installation".to_owned(),
        )),
        5 => Err(ParseError::ParseFailed),
        6 => Err(timeout),
        7 => Err(ParseError::WorkLimit),
        _ => Err(rejected(format!("invalid Blood parser status ({status})"))),
    }
}

#[cfg(all(test, any(feature = "medium-grammars", feature = "large-grammars")))]
mod tests {
    use std::cell::Cell;
    use std::time::{Duration, Instant};

    use super::{Grammar, parse};
    use crate::incremental::{ParseError, ParseLimits};
    use crate::ts_provider::rust_grammar;

    #[test]
    fn suspended_parser_requires_readmission_before_resuming() {
        let grammar = Grammar::new("rust", rust_grammar::LANGUAGE);
        let source = "fn item() { call(); }\n".repeat(512);
        let limits = ParseLimits {
            max_parse_time: Duration::from_nanos(1),
            ..ParseLimits::default()
        };
        let run = |control: &dyn Fn() -> bool| {
            parse(
                grammar,
                source.as_bytes(),
                None,
                limits,
                Some(control),
                Instant::now(),
                &Cell::new(4096 + source.len() / 2),
            )
        };
        let polls = Cell::new(0);
        let denied = run(&|| {
            polls.set(polls.get() + 1);
            polls.get() < 3
        });
        assert!(matches!(denied, Err(ParseError::TimedOut { .. })));
        assert_eq!(polls.get(), 3);
        let tree = run(&|| true).unwrap();
        assert!(!tree.root_node().has_error());
        assert_eq!(tree.root_node().named_child_count(), 512);
        assert_eq!(tree.root_node().end_byte(), source.len());
    }
}
