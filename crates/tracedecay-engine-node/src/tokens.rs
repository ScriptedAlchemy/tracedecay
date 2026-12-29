//! A quick reading of source text: its identifiers, and where one seems to be
//! declared. It follows brackets, comments and strings but no grammar, so it is
//! wrong now and then. Only the order in which files are parsed depends on it.

use std::panic::{AssertUnwindSafe, catch_unwind};

use napi::Result;

use crate::{blood, native_error};

/// The name is used, or bound inside a function, which no outline lists.
pub(crate) const USES: u32 = 0;
/// A word in the title of a test.
pub(crate) const TITLE: u32 = 1;
/// A member, a field, a variable or a function without a keyword.
pub(crate) const BINDS: u32 = 2;
/// A keyword such as `class` or `fn` introduces the name.
pub(crate) const DECLARES: u32 = 4;

/// Forwards every name of another module without spelling them.
pub(crate) const STAR_EXPORT: &str = "export *";

const LONGEST: usize = 512;
/// A template without an end within this many bytes is no template.
const TEMPLATE: usize = 64 * 1024;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Block {
    /// The body of a type: what stands in it are members.
    Members,
    /// An interface lists its methods only, and an enum the members without a value.
    Interface,
    Enum,
    /// A namespace or the callback of a test: declares like the file itself.
    Module,
    /// The body of a named function.
    Body,
    Other,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Token<'a> {
    Start,
    Word(&'a str),
    Mark(u8),
    /// `=>` or `->`.
    Arrow(u8),
    Text,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Family {
    Script,
    Rust,
    Python,
    Shell,
    /// C, Go, Java, Swift and the others with braces.
    Braces,
}

/// Files that a parser reads. The words of all others are only words.
fn is_code(path: &str) -> bool {
    let extension = path.rsplit('.').next().unwrap_or_default();
    [
        "rs", "ts", "tsx", "js", "jsx", "cjs", "mjs", "cts", "mts", "py", "go", "java", "kt", "c",
        "cc", "cpp", "cxx", "h", "hh", "hpp", "hxx", "rb", "cs", "swift", "scala", "php", "sh",
        "vue", "svelte",
    ]
    .iter()
    .any(|code| code.eq_ignore_ascii_case(extension))
}

fn family(path: &str) -> Family {
    match path.rsplit('.').next().unwrap_or_default() {
        "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "mts" | "cts" | "vue" | "svelte" => {
            Family::Script
        }
        "rs" => Family::Rust,
        "py" | "rb" => Family::Python,
        "sh" => Family::Shell,
        _ => Family::Braces,
    }
}

fn is_word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'$' || byte >= 128
}

/// Keywords that name a type, whose braces hold members.
fn opens_members(word: &str) -> bool {
    matches!(
        word,
        "class"
            | "interface"
            | "enum"
            | "struct"
            | "union"
            | "trait"
            | "impl"
            | "protocol"
            | "extension"
            | "object"
            | "record"
            | "namespace"
            | "actor"
    )
}

fn introduces(word: &str) -> bool {
    matches!(
        word,
        "class"
            | "def"
            | "enum"
            | "fn"
            | "func"
            | "function"
            | "fun"
            | "interface"
            | "mod"
            | "module"
            | "namespace"
            | "object"
            | "protocol"
            | "record"
            | "struct"
            | "trait"
            | "type"
            | "typealias"
            | "union"
            | "define"
            | "extension"
            | "actor"
            | "package"
    )
}

fn binds(word: &str) -> bool {
    matches!(word, "const" | "let" | "static" | "val" | "var" | "mut")
}

/// Words before a name that say nothing about it being declared.
fn is_operator(word: &str) -> bool {
    matches!(
        word,
        "return"
            | "await"
            | "new"
            | "typeof"
            | "in"
            | "of"
            | "if"
            | "else"
            | "case"
            | "throw"
            | "yield"
            | "delete"
            | "void"
            | "instanceof"
            | "extends"
            | "implements"
            | "as"
            | "is"
            | "keyof"
            | "from"
            | "import"
            | "and"
            | "or"
            | "not"
            | "match"
            | "while"
            | "where"
            | "ref"
            | "move"
            | "dyn"
            | "use"
            | "raise"
            | "assert"
            | "del"
            | "lambda"
            | "try"
            | "for"
            | "do"
            | "switch"
            | "when"
            | "guard"
            | "defer"
            | "go"
            | "goto"
            | "satisfies"
            | "infer"
            | "export"
            | "default"
            | "with"
    )
}

/// `name(...)` with one of these is a statement, not a function.
fn is_control(word: &str) -> bool {
    matches!(
        word,
        "if" | "for" | "while" | "switch" | "catch" | "with" | "return" | "match" | "elif"
    )
}

fn is_modifier(word: &str) -> bool {
    matches!(
        word,
        "public"
            | "private"
            | "protected"
            | "internal"
            | "static"
            | "readonly"
            | "async"
            | "get"
            | "set"
            | "override"
            | "abstract"
            | "declare"
            | "pub"
            | "final"
            | "open"
            | "lazy"
            | "weak"
            | "accessor"
            | "case"
    )
}

/// The calls whose callbacks the TypeScript extractor reads like modules.
fn is_test_call(word: &str) -> bool {
    matches!(
        word,
        "describe"
            | "it"
            | "test"
            | "suite"
            | "bench"
            | "context"
            | "specify"
            | "beforeEach"
            | "afterEach"
            | "beforeAll"
            | "afterAll"
    )
}

/// A script line that starts with one of these stands outside every block.
fn begins_statement(word: &str) -> bool {
    introduces(word)
        || binds(word)
        || is_test_call(word)
        || matches!(word, "export" | "import" | "declare" | "abstract" | "async")
}

struct Reader<'a> {
    bytes: &'a [u8],
    source: &'a str,
    at: usize,
    family: Family,
    /// Backticks hold text over several lines.
    templates: bool,
    /// `$name` is the variable `name`.
    sigils: bool,
    blocks: Vec<(Block, usize)>,
    bodies: usize,
    /// Open round and square brackets within the innermost block.
    depth: usize,
    /// What the current statement began with.
    members: bool,
    named: bool,
    /// What stands before a dot, as in `def self.name` and `fun View.name`.
    receiver: u32,
    /// The word before the last bracket that closed.
    called: Option<&'a str>,
    openers: Vec<Option<&'a str>>,
    /// The first word of a chain of members and calls, as in `it.each(rows)(`.
    chain: Option<&'a str>,
    /// The block that the next brace of a script opens.
    opening: Option<Block>,
    /// The bracket depth at which this statement assigns or labels a value.
    assigned: Option<usize>,
    last: Token<'a>,
    line_start: bool,
    /// Only blanks stand before this line's first token when this is zero.
    indent: usize,
    /// Where the last line that was asked for starts and ends.
    line: (usize, usize),
}

/// Calls `found` with every identifier in `source` and how it stands there.
pub(crate) fn identifiers<'a>(
    path: &str,
    source: &'a str,
    mut found: impl FnMut(&'a str, u32),
) -> Result<()> {
    if !is_code(path) {
        return text_words(source, true, USES, &mut found);
    }
    let mut reader = Reader {
        bytes: source.as_bytes(),
        source,
        at: 0,
        family: family(path),
        sigils: family(path) == Family::Shell || path.ends_with(".php"),
        templates: family(path) == Family::Script || path.ends_with(".go"),
        blocks: Vec::new(),
        bodies: 0,
        depth: 0,
        members: false,
        named: false,
        receiver: USES,
        called: None,
        openers: Vec::new(),
        chain: None,
        opening: None,
        assigned: None,
        last: Token::Start,
        line_start: true,
        indent: 0,
        line: (1, 0),
    };
    reader.run(&mut found)
}

unsafe extern "C" {
    fn td_text_words(
        text: *const u8,
        length: usize,
        code: bool,
        callback: usize,
        context: usize,
    ) -> bool;
}

struct WordSink<'a, 'b> {
    text: &'a str,
    evidence: u32,
    found: &'b mut dyn FnMut(&'a str, u32),
}

unsafe extern "C" fn accept_words(context: usize, spans: *const usize, count: usize) -> u32 {
    if spans.is_null()
        || count > isize::MAX as usize / size_of::<usize>()
        || !count.is_multiple_of(2)
    {
        return 0;
    }
    // SAFETY: the export owns this initialized span batch for the duration
    // of the callback. Every emitted string borrows the original source.
    let sink = unsafe { &mut *(context as *mut WordSink<'_, '_>) };
    let spans = unsafe { std::slice::from_raw_parts(spans, count) };
    match catch_unwind(AssertUnwindSafe(|| {
        for pair in spans.as_chunks::<2>().0 {
            let Some(word) = sink.text.get(pair[0]..pair[1]) else {
                return false;
            };
            (sink.found)(word, sink.evidence);
        }
        true
    })) {
        Ok(true) => 1,
        _ => 0,
    }
}

pub(crate) fn text_words<'a>(
    text: &'a str,
    code: bool,
    evidence: u32,
    found: &mut impl FnMut(&'a str, u32),
) -> Result<()> {
    let mut sink = WordSink {
        text,
        evidence,
        found,
    };
    // SAFETY: the callback is serial and never retained.
    if !blood::checked(unsafe {
        td_text_words(
            text.as_ptr(),
            text.len(),
            code,
            accept_words as *const () as usize,
            std::ptr::from_mut(&mut sink) as usize,
        )
    })? {
        return Err(native_error("invalid word spans"));
    }
    Ok(())
}

impl<'a> Reader<'a> {
    fn run(&mut self, found: &mut impl FnMut(&'a str, u32)) -> Result<()> {
        while let Some(&byte) = self.bytes.get(self.at) {
            match byte {
                b'\n' => {
                    self.at += 1;
                    self.line_start = true;
                    self.indent = 0;
                }
                b' ' | b'\t' | b'\r' => {
                    self.at += 1;
                    self.indent += usize::from(self.line_start);
                }
                b'/' if matches!(self.bytes.get(self.at + 1), Some(b'/' | b'*'))
                    && !matches!(self.family, Family::Python | Family::Shell) =>
                {
                    self.comment(found)?;
                }
                b'#' if self.family == Family::Shell
                    || self.family == Family::Python
                        && self.bytes.get(self.at + 1) != Some(&b'{') =>
                {
                    let end = self.line_end(self.at);
                    text_words(&self.source[self.at..end], true, USES, found)?;
                    self.at = end;
                }
                b'"' | b'\'' | b'`' => self.string(byte, found)?,
                b'$' if self.sigils => self.at += 1,
                b'/' if self.family == Family::Script && self.pattern(found)? => {}
                _ if is_word(byte) => self.word(found),
                _ => self.mark(byte, found),
            }
        }
        Ok(())
    }

    /// Bundled code is one long line, so look for its end only once.
    fn line_end(&mut self, from: usize) -> usize {
        if !(self.line.0..=self.line.1).contains(&from) {
            let length = self.bytes[from..].iter().position(|byte| *byte == b'\n');
            self.line = (
                from,
                length.map_or(self.bytes.len(), |length| from + length),
            );
        }
        self.line.1
    }

    fn comment(&mut self, found: &mut impl FnMut(&'a str, u32)) -> Result<()> {
        let end = if self.bytes[self.at + 1] == b'/' {
            self.line_end(self.at)
        } else {
            self.source[self.at + 2..]
                .find("*/")
                .map_or(self.bytes.len(), |length| self.at + length + 4)
        };
        text_words(&self.source[self.at..end], true, USES, found)?;
        self.at = end;
        Ok(())
    }

    /// Skips a regular expression, whose brackets need no partner.
    fn pattern(&mut self, found: &mut impl FnMut(&'a str, u32)) -> Result<bool> {
        let begins = match self.last {
            Token::Mark(byte) => !matches!(byte, b')' | b']' | b'}' | b'<'),
            Token::Word(word) => is_operator(word),
            Token::Start | Token::Arrow(_) => true,
            Token::Text => false,
        };
        let (mut end, mut class) = (self.at + 1, false);
        let limit = self.bytes.len().min(end + TEMPLATE);
        while begins && end < limit && self.bytes[end] != b'\n' {
            match self.bytes[end] {
                b'\\' => end += 1,
                b'[' => class = true,
                b']' => class = false,
                b'/' if !class => {
                    text_words(&self.source[self.at..end], true, USES, found)?;
                    self.at = end + 1;
                    self.last = Token::Text;
                    self.line_start = false;
                    return Ok(true);
                }
                _ => {}
            }
            end += 1;
        }
        Ok(false)
    }

    /// Where a template ends, past the templates in its substitutions.
    fn template_end(&self, start: usize) -> Option<usize> {
        // For each open substitution, its open braces.
        let (mut braces, mut text) = (Vec::new(), true);
        let mut at = start;
        while at < self.bytes.len().min(start + TEMPLATE) {
            match self.bytes[at] {
                b'\\' => at += 1,
                b'`' if text && braces.is_empty() => return Some(at),
                b'`' => text = !text,
                b'$' if text && self.bytes.get(at + 1) == Some(&b'{') => {
                    at += 1;
                    braces.push(0_usize);
                    text = false;
                }
                b'{' if !text => *braces.last_mut()? += 1,
                b'}' if !text => match braces.last_mut()? {
                    0 => {
                        braces.pop();
                        text = true;
                    }
                    open => *open -= 1,
                },
                _ => {}
            }
            at += 1;
        }
        None
    }

    fn string(&mut self, quote: u8, found: &mut impl FnMut(&'a str, u32)) -> Result<()> {
        let start = self.at + 1;
        // A lifetime or a character, and an apostrophe in text.
        if quote == b'\'' && self.family == Family::Rust {
            self.at = start;
            if self.bytes.get(start + 1) == Some(&b'\'') {
                self.at = start + 2;
            }
            self.last = Token::Text;
            return Ok(());
        }
        let mut limit = self.line_end(start);
        let mut end = start;
        if quote == b'`' && self.templates {
            limit = self.bytes.len();
            end = self.template_end(start).unwrap_or(limit);
        }
        while end < limit && self.bytes[end] != quote {
            end += 1 + usize::from(self.bytes[end] == b'\\');
        }
        self.line_start = false;
        if end >= limit || self.bytes[end] != quote {
            // No string after all, or one over several lines.
            self.at = start;
            self.last = Token::Text;
            return Ok(());
        }
        let text = &self.source[start..end];
        let title = self.last == Token::Mark(b'(') && self.in_test_call();
        if title && !text.is_empty() && text.bytes().all(is_word) {
            found(text, DECLARES);
        } else {
            text_words(text, true, if title { TITLE } else { USES }, found)?;
        }
        self.at = end + 1;
        self.last = Token::Text;
        Ok(())
    }

    fn mark(&mut self, byte: u8, found: &mut impl FnMut(&'a str, u32)) {
        let next = self.bytes.get(self.at + 1).copied();
        self.at += 1;
        self.line_start = false;
        let mut token = Token::Mark(byte);
        match byte {
            b'(' | b'[' => {
                self.depth += 1;
                self.openers.push(match self.last {
                    _ if byte == b'[' => None,
                    Token::Word(word) if self.family != Family::Script => Some(word),
                    Token::Word(_) | Token::Text | Token::Mark(b')' | b'>') => self.chain,
                    // Go's `func (receiver) name(`.
                    _ => None,
                });
            }
            b')' | b']' => {
                self.depth = self.depth.saturating_sub(1);
                let opener = self.openers.pop().flatten();
                if byte == b')' {
                    self.called = opener;
                    self.chain = opener;
                }
            }
            b'{' => self.open(),
            b'}' => {
                if let Some((block, depth)) = self.blocks.pop() {
                    self.bodies -= usize::from(block == Block::Body);
                    self.openers
                        .truncate(self.openers.len().saturating_sub(self.depth));
                    self.depth = depth;
                }
                self.statement();
            }
            b';' => self.statement(),
            b',' if self.depth == 0 && self.family != Family::Script => {
                self.called = None;
                self.assigned = None;
            }
            b'=' if next == Some(b'>') => {
                self.at += 1;
                token = Token::Arrow(b'=');
            }
            b'-' if next == Some(b'>') => {
                self.at += 1;
                token = Token::Arrow(b'-');
            }
            b'=' if next != Some(b'=')
                && !matches!(self.last, Token::Mark(b'=' | b'!' | b'<' | b'>')) =>
            {
                self.assigned = Some(self.depth);
            }
            b':' if self.assigned.is_none() => self.assigned = Some(self.depth),
            b'*' if self.last == Token::Word("export") => found(STAR_EXPORT, USES),
            _ => {}
        }
        self.last = token;
    }

    fn statement(&mut self) {
        self.members = false;
        self.named = false;
        self.called = None;
        self.assigned = None;
    }

    /// Whether declarations here are declarations of the file.
    fn at_module(&self) -> bool {
        self.depth == 0
            && self
                .blocks
                .last()
                .is_none_or(|(block, _)| *block == Block::Module)
    }

    /// Whether the innermost bracket holds the arguments of a listed test call.
    fn in_test_call(&self) -> bool {
        self.depth == 1
            && self
                .blocks
                .last()
                .is_none_or(|(block, _)| *block == Block::Module)
            && self
                .openers
                .last()
                .copied()
                .flatten()
                .is_some_and(is_test_call)
    }

    fn open_script(&mut self) -> Block {
        let value = matches!(
            self.last,
            Token::Mark(b'=' | b':' | b',' | b'(' | b'[' | b'<' | b'|' | b'&')
        );
        if self.depth == 0
            && !value
            && let Some(block) = self.opening.take()
        {
            return block;
        }
        if matches!(self.last, Token::Arrow(_) | Token::Mark(b')')) && self.in_test_call() {
            return Block::Module;
        }
        Block::Other
    }

    fn open(&mut self) {
        let block = if self.family == Family::Script {
            self.open_script()
        } else if self.members {
            Block::Members
        } else if self.named {
            Block::Body
        } else {
            match self.last {
                // A function given to a call is part of that call.
                Token::Arrow(b'=') => {
                    if self.assigned == Some(self.depth) {
                        Block::Body
                    } else {
                        Block::Other
                    }
                }
                Token::Mark(b'=' | b'(' | b'[' | b',' | b':') => Block::Other,
                // `name(...) {` and `name(...): Type {`.
                _ if self
                    .called
                    .is_some_and(|word| !is_control(word) && word != "function") =>
                {
                    Block::Body
                }
                _ if self.called == Some("function") && self.assigned == Some(self.depth) => {
                    Block::Body
                }
                _ => Block::Other,
            }
        };
        self.bodies += usize::from(block == Block::Body);
        self.blocks.push((block, self.depth));
        self.depth = 0;
        self.statement();
    }

    fn word(&mut self, found: &mut impl FnMut(&'a str, u32)) {
        let start = self.at;
        while self.at < self.bytes.len() && is_word(self.bytes[self.at]) {
            self.at += 1;
        }
        let first = std::mem::replace(&mut self.line_start, false);
        let word = &self.source[start..self.at];
        if self.bytes[start].is_ascii_digit() || word.len() > LONGEST {
            self.last = Token::Text;
            return;
        }
        if self.family == Family::Script {
            // A bracket in markup or text can lack its partner. Start over here.
            if first && self.indent == 0 && begins_statement(word) {
                self.blocks.clear();
                self.openers.clear();
                self.depth = 0;
                self.opening = None;
                self.statement();
            }
            found(word, self.script_evidence(first));
            self.script_word(word);
            self.last = Token::Word(word);
            return;
        }
        // Code in the first column stands outside every block.
        if first && self.indent == 0 {
            self.blocks.clear();
            self.openers.clear();
            self.bodies = 0;
            self.depth = 0;
            self.statement();
        }
        let evidence = if self.last == Token::Mark(b'.') {
            self.receiver
        } else {
            self.evidence(word, first)
        };
        self.receiver = if self.following(self.at) == Some(b'.') {
            evidence
        } else {
            USES
        };
        found(word, evidence);
        if self.last != Token::Mark(b'.') {
            if opens_members(word) && !matches!(self.last, Token::Mark(b':' | b'<')) {
                self.members = true;
            } else if matches!(word, "function" | "fn" | "func" | "fun" | "def") {
                // A name follows. Without one this is a function given to a call.
                self.named = self.following(self.at).is_some_and(|byte| {
                    is_word(byte) || self.family == Family::Braces && byte == b'('
                }) || word == "function"
                    && self.following(self.at) == Some(b'*')
                    && self.assigned.is_none()
                    && self.depth == 0;
            }
        }
        self.last = Token::Word(word);
    }

    fn script_word(&mut self, word: &'a str) {
        if self.last == Token::Mark(b'.') {
            return;
        }
        self.chain = Some(word);
        if !self.at_module() || matches!(self.last, Token::Mark(b'=' | b':')) {
            return;
        }
        match word {
            "class" => self.opening = Some(Block::Members),
            "interface" => self.opening = Some(Block::Interface),
            "enum" => self.opening = Some(Block::Enum),
            "namespace" | "module" => self.opening = Some(Block::Module),
            "function" => self.named = true,
            "const" | "let" | "var" => self.members = true,
            _ => {}
        }
    }

    /// The TypeScript extractor lists what stands in the file itself, in a
    /// namespace, in a class and in the callback of a test. Nothing in a
    /// function or an object.
    fn script_evidence(&self, first: bool) -> u32 {
        if self.depth > 0 {
            return USES;
        }
        let next = self.following(self.at);
        let place = self
            .blocks
            .last()
            .map_or(Block::Module, |(block, _)| *block);
        let begins = match self.last {
            Token::Start => true,
            Token::Mark(b'{' | b'}' | b';' | b'#' | b'*') => true,
            Token::Mark(b')' | b']' | b'>') | Token::Text => first,
            Token::Word(before) => first || is_modifier(before),
            _ => false,
        };
        let listed = match place {
            Block::Module => match self.last {
                Token::Word(before) if introduces(before) || before == "function" => {
                    return DECLARES;
                }
                Token::Mark(b'*') if self.named => return DECLARES,
                Token::Word(before) => binds(before),
                // The second name of `let a, b;`.
                Token::Mark(b',') => {
                    self.members && matches!(next, Some(b'=' | b',' | b';' | b':'))
                }
                _ => false,
            },
            Block::Members => {
                begins
                    && (matches!(
                        next,
                        None | Some(b'(' | b':' | b'=' | b';' | b'?' | b'!' | b'<' | b'}')
                    ) || self.ends_line())
            }
            Block::Interface => {
                let rest = self.source[self.at..].trim_start();
                begins && rest.trim_start_matches('?').starts_with(['(', '<'])
            }
            Block::Enum => {
                (begins || self.last == Token::Mark(b',')) && matches!(next, Some(b',' | b'}'))
            }
            Block::Body | Block::Other => false,
        };
        if listed { BINDS } else { USES }
    }

    fn following(&self, from: usize) -> Option<u8> {
        self.bytes[from..]
            .iter()
            .copied()
            .find(|byte| !byte.is_ascii_whitespace())
    }

    fn evidence(&self, word: &str, first: bool) -> u32 {
        let next = self.following(self.at);
        let after = self.bytes[self.at..]
            .iter()
            .position(|byte| !byte.is_ascii_whitespace())
            .and_then(|length| self.bytes.get(self.at + length + 1))
            .copied();
        let assigns = next == Some(b'=') && !matches!(after, Some(b'=' | b'>'));
        let place = self.blocks.last().map_or(Block::Other, |(block, _)| *block);
        match self.last {
            // `typedef void (*name)(`.
            Token::Mark(b'*') if self.family == Family::Braces && next == Some(b')') => {
                return BINDS;
            }
            Token::Word(before) if introduces(before) => return DECLARES,
            Token::Mark(b'*') if self.named => return DECLARES,
            Token::Mark(b'!') if self.family == Family::Rust && !assigns => return DECLARES,
            Token::Word(before) if binds(before) => {
                return if self.bodies == 0 || assigns && self.function_follows() {
                    BINDS
                } else {
                    USES
                };
            }
            _ => {}
        }
        // Go puts the receiver before the name.
        if self.named && self.last == Token::Mark(b')') {
            return DECLARES;
        }
        if self.depth > 0 || is_control(word) {
            return USES;
        }
        let begins = first
            || match self.last {
                Token::Start => true,
                Token::Mark(byte) => matches!(byte, b'{' | b'}' | b';' | b',' | b'#' | b'*' | b')'),
                Token::Word(before) => is_modifier(before),
                _ => false,
            };
        if place == Block::Members && self.bodies == 0 {
            let typed = matches!(self.last, Token::Word(before) if before == "void" || !is_operator(before))
                || matches!(self.last, Token::Mark(b'*' | b'&' | b'>' | b']' | b'?'));
            let ends = matches!(
                next,
                None | Some(
                    b'(' | b':' | b'?' | b'!' | b'=' | b';' | b'<' | b',' | b'}' | b'{' | b'['
                )
            ) || self.ends_line()
                // Go puts the type after the name.
                || first && next.is_some_and(is_word);
            return if (begins || typed) && ends {
                BINDS
            } else {
                USES
            };
        }
        match self.family {
            Family::Python => {
                if first && self.indent <= 4 && (assigns || next == Some(b':')) {
                    return BINDS;
                }
            }
            Family::Shell => {
                let exported = matches!(self.last, Token::Word("readonly" | "export" | "declare"));
                if (first || exported) && (next == Some(b'(') && after == Some(b')') || assigns) {
                    return BINDS;
                }
            }
            Family::Braces | Family::Rust => {
                let typed = matches!(self.last, Token::Word(before) if before == "void" || !is_operator(before))
                    || matches!(self.last, Token::Mark(b'*' | b'&' | b'>' | b']' | b':'));
                if self.bodies == 0
                    && (typed && matches!(next, Some(b'(' | b'=' | b';' | b'[' | b',' | b':'))
                        || first && next == Some(b'(')
                        || self.last == Token::Mark(b'}') && next == Some(b';'))
                {
                    return BINDS;
                }
            }
            Family::Script => {}
        }
        // `name(...) {` and `name: (...) =>` in an object.
        if begins
            && (next == Some(b'(') && self.body_follows()
                || next == Some(b':') && self.function_follows())
        {
            return BINDS;
        }
        USES
    }

    fn ends_line(&self) -> bool {
        self.bytes[self.at..]
            .iter()
            .find(|byte| !matches!(byte, b' ' | b'\t' | b'\r'))
            .is_none_or(|byte| *byte == b'\n')
    }

    /// Whether `= ...` or `: ...` after this name begins a function.
    fn function_follows(&self) -> bool {
        let rest = &self.source[self.at..];
        let mut end = rest.len().min(400);
        while !rest.is_char_boundary(end) {
            end -= 1;
        }
        let rest = rest[..end].trim_start();
        let rest = rest[usize::from(!rest.is_empty())..].trim_start();
        let rest = rest.strip_prefix("async").map_or(rest, str::trim_start);
        if rest.starts_with("function") {
            return true;
        }
        let line = rest.split('\n').next().unwrap_or_default();
        rest.starts_with('(') && (line.contains("=>") || !line.contains(')'))
            || rest.starts_with('<')
            || line
                .split_once("=>")
                .is_some_and(|(name, _)| name.trim().bytes().all(is_word))
    }

    /// Whether the brackets after this name close before a body or a type.
    fn body_follows(&self) -> bool {
        let mut depth = 0_usize;
        for (offset, byte) in self.bytes[self.at..].iter().enumerate().take(4000) {
            match byte {
                b'(' => depth += 1,
                b')' => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        return matches!(self.following(self.at + offset + 1), Some(b'{' | b':'));
                    }
                }
                _ => {}
            }
        }
        false
    }
}
