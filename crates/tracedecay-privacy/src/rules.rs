//! Credential rules: a vendored community catalogue plus `TraceDecay`'s local
//! supplement.
//!
//! `TraceDecay` used to carry its own short list of provider token shapes. Seven
//! alternations maintained by hand is not a credible answer to "what does a
//! leaked key look like", so the catalogue is now vendored from gitleaks (MIT)
//! and this module compiles it. See
//! `rules/vendor/gitleaks/PROVENANCE.md` for the source commit, the licence,
//! the deviations, and the refresh procedure; `rules/supplement.toml` for the
//! handful of rules upstream has no equivalent for.
//!
//! What is *not* vendored is the engine. The bounded scan, the parse-before-scan
//! structured layer, the entropy kernel, the typed findings and assessments, and
//! the redaction merge all stay `TraceDecay`'s. Vendored rules are data feeding
//! the same [`CredentialPattern`] the detector always consumed.
//!
//! Both documents are bound with [`include_str!`], so the ruleset is fixed at
//! compile time: no filesystem read, no network, no ordering nondeterminism.
//! Compilation failure is a typed [`CredentialRuleSetError`] that names the
//! document and the offending rule id. It is never an empty ruleset, a
//! detector that silently stops detecting is the one failure mode a privacy
//! boundary cannot have.
//!
//! Rule regexes compile on first evaluation. Every vendored rule is gated on
//! its keywords, so a typical input runs a handful of them, and compiling the
//! whole catalogue up front put ~140 ms on the first scan of every process.
//! A regex that fails to compile records its [`CredentialRuleSetError`] in the
//! ruleset, and every scan checks that record before it returns.
//!
//! Search caches (the lazy DFA's transition tables) belong to the ruleset's
//! current holders, not to threads: see [`SearchCachePool`].

use std::borrow::Cow;
use std::collections::BTreeSet;
use std::ops::{Deref, Range};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::thread::ThreadId;

use aho_corasick::{AhoCorasick, AhoCorasickBuilder};
use regex_automata::meta::{Cache, Regex};
use regex_automata::util::captures::Captures;
use regex_automata::util::iter::Searcher;
use regex_automata::{Input, Span};
use serde::Deserialize;
use thiserror::Error;

use super::detector_kernel::{NormalizedSensitiveKey, entropy_bits_per_mille};

/// Community catalogue, byte-for-byte upstream. Do not edit; refresh per
/// `rules/vendor/gitleaks/PROVENANCE.md`.
const VENDORED_RULES_TOML: &str = include_str!("rules/vendor/gitleaks/gitleaks.toml");
const VENDORED_SOURCE: &str = "vendor/gitleaks/gitleaks.toml";

/// TraceDecay-local rules with no community equivalent.
const SUPPLEMENT_RULES_TOML: &str = include_str!("rules/supplement.toml");
const SUPPLEMENT_SOURCE: &str = "supplement.toml";

/// The exact rule-document bytes the detector compiles, in evaluation order.
///
/// Revision-sensitive consumers (the at-rest privacy rescan watermark) bind to
/// this data rather than to the pinned sanitizer contract string, because a
/// vendored-catalogue or supplement refresh changes what the detector finds
/// without changing the receipt contract.
pub(crate) const fn rule_document_bytes() -> [&'static [u8]; 2] {
    [
        VENDORED_RULES_TOML.as_bytes(),
        SUPPLEMENT_RULES_TOML.as_bytes(),
    ]
}

/// Upstream's generated "context" rules all open with this preamble: an
/// unanchored run of identifier bytes ahead of the provider keyword. Its
/// presence is what distinguishes a rule that matches `provider_key = <secret>`
///, an assignment, whose match is mostly context, from one that matches a
/// self-identifying token. The distinction decides which detector a finding is
/// attributed to, and a finding that misnames its detector is worse than no
/// finding.
const VENDORED_ASSIGNMENT_PREAMBLE: &str = r"(?i)[\w.-]{0,50}?";

/// The one vendored rule whose subject is a private key rather than a provider
/// token. Upstream has no field for this; inferring it from the regex would be
/// guesswork, so it is named.
const VENDORED_PRIVATE_KEY_RULE: &str = "private-key";

/// Stands in for a rule id when a document-level allowlist fails to compile.
const DOCUMENT_ALLOWLIST_ID: &str = "<document allowlist>";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CredentialPatternKind {
    PrivateKey,
    BearerToken,
    KnownCredential,
    CredentialAssignment,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CredentialPatternProfile {
    Observation,
    Memory,
}

impl CredentialPatternProfile {
    fn token(self) -> &'static str {
        match self {
            Self::Observation => "observation",
            Self::Memory => "memory",
        }
    }
}

/// Why a credential ruleset could not be built.
///
/// Every variant names the document and, where it exists, the rule id.
/// Deliberately carries no regex source and no scanned text: this error is
/// allowed to reach a log, and the privacy boundary's whole contract is that
/// matched bytes never do.
#[derive(Debug, Error)]
pub enum CredentialRuleSetError {
    #[error("credential rule document `{document}` is not valid TOML: {reason}")]
    Document {
        document: &'static str,
        reason: String,
    },
    #[error("credential rule document `{document}` declares no usable rules")]
    Empty { document: &'static str },
    #[error("credential rule `{rule_id}` in `{document}` has an unsupported regex")]
    Regex {
        document: &'static str,
        rule_id: String,
    },
    #[error("credential rule `{rule_id}` in `{document}` is invalid: {reason}")]
    Rule {
        document: &'static str,
        rule_id: String,
        reason: &'static str,
    },
    #[error("credential keyword matcher could not be compiled")]
    KeywordMatcher,
}

/// The first regex compile failure of one loaded ruleset.
///
/// Shared by every rule and allowlist regex the load produced. A regex that
/// fails to compile evaluates as no match and records the failure here; a
/// scan's result is only returned after this record is checked, so the
/// failure reaches the caller as the typed error rather than as a rule that
/// quietly stopped detecting.
#[derive(Default)]
struct RuleSetCompilation {
    failure: OnceLock<CredentialRuleSetError>,
    /// Regexes this load produced; each owns one slot in [`SearchCaches`].
    regexes: AtomicUsize,
    caches: Mutex<SearchCachePool>,
}

/// Search caches for one ruleset, sized to its holders rather than to the
/// threads that ever scanned.
///
/// A regex with an internal cache pool keeps one cache per thread that ever
/// searched it, for the life of the process. Across a ~200-regex catalogue
/// that is tens of MB per scanning thread, held after the scan that grew it.
/// Here each scan takes an idle set and returns it, so single-scan callers
/// keep one warm set per concurrent scan instead of one per thread; scanning
/// each record from cold caches would rebuild every lazy DFA per record. A
/// [`CredentialScanBatchV1`] marks bulk work, whose sets grow with its whole
/// corpus: once the batch and every scan still running have ended, all idle
/// sets are freed.
#[derive(Default)]
struct SearchCachePool {
    holders: usize,
    /// A batch ended; the next time no one holds the ruleset frees every set.
    drain_when_idle: bool,
    idle: Vec<SearchCaches>,
}

/// One cache per regex slot, created on the slot's first search, and the
/// thread that last scanned with them: a thread that takes back its own set
/// finds its lazy DFA tables still in that core's cache.
#[derive(Default)]
struct SearchCaches {
    slots: Vec<Option<Cache>>,
    last_thread: Option<ThreadId>,
}

impl RuleSetCompilation {
    fn pool(&self) -> std::sync::MutexGuard<'_, SearchCachePool> {
        self.caches.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn hold(&self) -> std::sync::MutexGuard<'_, SearchCachePool> {
        let mut pool = self.pool();
        pool.holders += 1;
        pool
    }

    fn release(&self, caches: Option<SearchCaches>, batch_ended: bool) {
        let freed = {
            let mut pool = self.pool();
            pool.idle.extend(caches);
            pool.holders = pool.holders.saturating_sub(1);
            pool.drain_when_idle |= batch_ended;
            if pool.holders == 0 && std::mem::take(&mut pool.drain_when_idle) {
                std::mem::take(&mut pool.idle)
            } else {
                Vec::new()
            }
        };
        drop(freed);
    }
}

/// One scan's exclusive caches, returned to the ruleset when it ends.
struct CredentialScan<'a> {
    compilation: &'a RuleSetCompilation,
    caches: SearchCaches,
}

impl<'a> CredentialScan<'a> {
    fn new(compilation: &'a RuleSetCompilation) -> Self {
        let thread = std::thread::current().id();
        let mut pool = compilation.hold();
        let own = pool
            .idle
            .iter()
            .rposition(|caches| caches.last_thread == Some(thread));
        let mut caches = match own {
            Some(index) => pool.idle.swap_remove(index),
            None => pool.idle.pop().unwrap_or_default(),
        };
        drop(pool);
        caches.last_thread = Some(thread);
        Self {
            compilation,
            caches,
        }
    }

    /// `None` once `regex` has failed to compile, or when it belongs to
    /// another ruleset, whose slots these caches do not describe.
    fn search<'r>(&mut self, regex: &'r RuleRegex) -> Option<(&'r Regex, &mut Cache)> {
        if !std::ptr::eq(self.compilation, Arc::as_ptr(&regex.compilation)) {
            return None;
        }
        let compiled = regex.get()?;
        let slots = &mut self.caches.slots;
        if slots.len() <= regex.slot {
            slots.resize_with(regex.slot + 1, || None);
        }
        let cache = slots[regex.slot].get_or_insert_with(|| compiled.create_cache());
        Some((compiled, cache))
    }

    fn is_match(&mut self, regex: &RuleRegex, text: &str) -> bool {
        self.search(regex).is_some_and(|(compiled, cache)| {
            compiled
                .search_half_with(cache, &Input::new(text).earliest(true))
                .is_some()
        })
    }
}

impl Drop for CredentialScan<'_> {
    fn drop(&mut self) {
        self.compilation
            .release(Some(std::mem::take(&mut self.caches)), false);
    }
}

/// Keeps one warm cache set per concurrent scanner of the code-source
/// ruleset for the duration of one batch, such as one snapshot capture, and
/// frees them all when the batch and its scans end. A ruleset that failed to
/// load has no caches to keep, and each scan in the batch reports that
/// failure itself.
pub struct CredentialScanBatchV1 {
    compilation: Option<&'static RuleSetCompilation>,
}

impl CredentialScanBatchV1 {
    pub(crate) fn new(set: Option<&'static CredentialPatternSet>) -> Self {
        let compilation = set.map(|set| &*set.compilation);
        if let Some(compilation) = compilation {
            drop(compilation.hold());
        }
        Self { compilation }
    }
}

impl Drop for CredentialScanBatchV1 {
    fn drop(&mut self) {
        if let Some(compilation) = self.compilation {
            compilation.release(None, true);
        }
    }
}

/// One rule or allowlist regex, compiled on its first evaluation.
struct RuleRegex {
    document: &'static str,
    rule_id: String,
    source: String,
    compiled: OnceLock<Option<Regex>>,
    compilation: Arc<RuleSetCompilation>,
    slot: usize,
}

impl RuleRegex {
    fn new(
        document: &'static str,
        rule_id: &str,
        source_regex: &str,
        compilation: &Arc<RuleSetCompilation>,
    ) -> Self {
        Self {
            document,
            rule_id: rule_id.to_owned(),
            source: re2_compatible_regex(source_regex).into_owned(),
            compiled: OnceLock::new(),
            compilation: Arc::clone(compilation),
            slot: compilation.regexes.fetch_add(1, Ordering::Relaxed),
        }
    }

    /// `None` once compilation has failed; the failure is then recorded in
    /// the ruleset's [`RuleSetCompilation`].
    fn get(&self) -> Option<&Regex> {
        self.compiled
            .get_or_init(|| {
                let compiled = Regex::new(&self.source).ok();
                if compiled.is_none() {
                    self.compilation
                        .failure
                        .get_or_init(|| CredentialRuleSetError::Regex {
                            document: self.document,
                            rule_id: self.rule_id.clone(),
                        });
                }
                compiled
            })
            .as_ref()
    }
}

/// One loaded ruleset and its shared ASCII-case-insensitive keyword gate.
///
/// The catalogue evaluates every rule against the same source value. Compiling
/// all keyword preconditions into one automaton makes that a single source
/// scan, while the ordered pattern slice remains the only authority for rule
/// precedence and redaction decisions.
pub(crate) struct CredentialPatternSet {
    patterns: Vec<CredentialPattern>,
    keyword_matcher: KeywordMatcher,
    compilation: Arc<RuleSetCompilation>,
}

impl CredentialPatternSet {
    fn new(
        patterns: Vec<CredentialPattern>,
        compilation: Arc<RuleSetCompilation>,
    ) -> Result<Self, CredentialRuleSetError> {
        let keyword_matcher = KeywordMatcher::from_patterns(&patterns)?;
        Ok(Self {
            patterns,
            keyword_matcher,
            compilation,
        })
    }

    fn keyword_presence(&self, text: &str) -> Vec<bool> {
        self.keyword_matcher.presence(text, &self.patterns)
    }

    /// Every rule that matched `text`, in rule order, with its admitted
    /// ranges.
    pub(crate) fn matched_ranges(
        &self,
        text: &str,
    ) -> Vec<(&CredentialPattern, Vec<Range<usize>>)> {
        let mut scan = CredentialScan::new(&self.compilation);
        self.patterns
            .iter()
            .zip(self.keyword_presence(text))
            .filter_map(|(pattern, keywords_present)| {
                let ranges =
                    pattern.ranges_when_keywords_present(text, keywords_present, &mut scan);
                (!ranges.is_empty()).then_some((pattern, ranges))
            })
            .collect()
    }

    /// Returns `value`, the result of a scan over this ruleset, unless one of
    /// its regexes has failed to compile.
    pub(crate) fn checked<T>(&self, value: T) -> Result<T, &CredentialRuleSetError> {
        match self.compilation.failure.get() {
            Some(failure) => Err(failure),
            None => Ok(value),
        }
    }

    #[cfg(test)]
    fn unique_keyword_count(&self) -> usize {
        self.keyword_matcher.pattern_count()
    }
}

impl Deref for CredentialPatternSet {
    type Target = [CredentialPattern];

    fn deref(&self) -> &Self::Target {
        &self.patterns
    }
}

/// A single Aho-Corasick scan maps every keyword hit back to the rules whose
/// precondition it satisfies. `None` is the truthful empty-keyword case: those
/// rules all run and no matcher needs to scan the source.
struct KeywordMatcher {
    matcher: Option<AhoCorasick>,
    keyword_rules: Vec<Vec<usize>>,
}

impl KeywordMatcher {
    fn from_patterns(patterns: &[CredentialPattern]) -> Result<Self, CredentialRuleSetError> {
        let mut keyword_rules = BTreeSet::new();
        for pattern in patterns {
            keyword_rules.extend(pattern.keywords.iter().cloned());
        }
        let keywords = keyword_rules.into_iter().collect::<Vec<_>>();
        let mut rules_by_keyword = vec![Vec::new(); keywords.len()];
        for (rule_index, pattern) in patterns.iter().enumerate() {
            for keyword in &pattern.keywords {
                let keyword_index = keywords
                    .binary_search(keyword)
                    .map_err(|_| CredentialRuleSetError::KeywordMatcher)?;
                rules_by_keyword[keyword_index].push(rule_index);
            }
        }

        let matcher = if keywords.is_empty() {
            None
        } else {
            let mut builder = AhoCorasickBuilder::new();
            builder.ascii_case_insensitive(true);
            Some(
                builder
                    .build(&keywords)
                    .map_err(|_| CredentialRuleSetError::KeywordMatcher)?,
            )
        };
        Ok(Self {
            matcher,
            keyword_rules: rules_by_keyword,
        })
    }

    fn presence(&self, text: &str, patterns: &[CredentialPattern]) -> Vec<bool> {
        let mut presence = patterns
            .iter()
            .map(|pattern| pattern.keywords.is_empty())
            .collect::<Vec<_>>();
        let mut remaining = presence.iter().filter(|present| !**present).count();
        let Some(matcher) = &self.matcher else {
            return presence;
        };

        for found in matcher.find_overlapping_iter(text.as_bytes()) {
            for &rule_index in &self.keyword_rules[found.pattern().as_usize()] {
                if !presence[rule_index] {
                    presence[rule_index] = true;
                    remaining -= 1;
                }
            }
            if remaining == 0 {
                break;
            }
        }
        presence
    }

    #[cfg(test)]
    fn pattern_count(&self) -> usize {
        self.keyword_rules.len()
    }
}

/// One compiled credential rule.
///
/// The public methods are unchanged from the hand-written era: [`Self::kind`],
/// [`Self::is_match`], and `Self::ranges`. Every caller kept working. What
/// changed is behind it: matches now pass a rule's entropy floor and its
/// allowlists before they count.
pub struct CredentialPattern {
    id: String,
    kind: CredentialPatternKind,
    regex: RuleRegex,
    /// Upstream `keywords`, lowercased. Empty means the rule always runs.
    ///
    /// These are not an optimisation. Gitleaks only evaluates a rule when one
    /// of its keywords is present, and several rules are written assuming that
    /// gate: `sourcegraph-access-token` accepts a bare 40-character hex string,
    /// which is also every git SHA in existence, and is only safe because it
    /// never runs unless "sourcegraph" or "sgp_" is nearby. Dropping the gate
    /// would not merely cost time, it would redact every commit id we observe.
    keywords: Vec<String>,
    /// Opts into the bounded key=value scan: extend the match past the
    /// delimiter across a quoted or unquoted value, and drop it when the value
    /// is shorter than this. Supplement-only.
    assignment_min_len: Option<usize>,
    secret_group: Option<usize>,
    /// Exclusive lower bound, in Shannon bits per character scaled by 1000, on
    /// the extracted secret. Upstream `entropy`, scored by our kernel.
    min_entropy_per_mille: Option<u32>,
    allowlists: Vec<CompiledAllowlist>,
}

impl CredentialPattern {
    pub fn kind(&self) -> CredentialPatternKind {
        self.kind
    }

    #[cfg(test)]
    pub(crate) fn id(&self) -> &str {
        &self.id
    }

    /// Fails when a regex this rule, or any rule loaded with it, needed has
    /// failed to compile.
    pub fn is_match(&self, text: &str) -> Result<bool, &CredentialRuleSetError> {
        // Keyword gate first, exactly as upstream orders it: it is both the
        // rule's precondition and the cheapest possible reject, which is what
        // keeps a 200-rule catalogue affordable inline at ingest.
        let keywords_present = self.keywords_present(text);
        let mut scan = CredentialScan::new(&self.regex.compilation);
        let matched = keywords_present
            && scan.is_match(&self.regex, text)
            && !self
                .ranges_when_keywords_present(text, keywords_present, &mut scan)
                .is_empty();
        match self.regex.compilation.failure.get() {
            Some(failure) => Err(failure),
            None => Ok(matched),
        }
    }

    fn keywords_present(&self, text: &str) -> bool {
        self.keywords.is_empty()
            || self
                .keywords
                .iter()
                .any(|keyword| contains_ignore_ascii_case(text, keyword))
    }

    /// Test-only direct access to the matched ranges. The whole match, not just the secret
    /// group: a sanitizer must not leave secret bytes behind, and the context
    /// a rule matched on is itself worth removing.
    #[cfg(test)]
    pub fn ranges(&self, text: &str) -> Vec<Range<usize>> {
        // Some rules (`sourcegraph-access-token`) accept a bare match that is
        // safe only when their keyword precondition holds.
        let mut scan = CredentialScan::new(&self.regex.compilation);
        self.ranges_when_keywords_present(text, self.keywords_present(text), &mut scan)
    }

    fn ranges_when_keywords_present(
        &self,
        text: &str,
        keywords_present: bool,
        scan: &mut CredentialScan<'_>,
    ) -> Vec<Range<usize>> {
        if !keywords_present {
            return Vec::new();
        }
        let Some((regex, cache)) = scan.search(&self.regex) else {
            return Vec::new();
        };
        if let Some(min_len) = self.assignment_min_len {
            return credential_assignment_ranges(
                text,
                regex,
                cache,
                min_len,
                self.id == SOURCE_ASSIGNMENT_RULE_ID,
            );
        }
        // Collected before admission: allowlist regexes search through the
        // same scan, whose caches this iteration borrows.
        let mut captures = regex.create_captures();
        let mut searcher = Searcher::new(Input::new(text));
        let mut found = Vec::new();
        while let Some(whole) = searcher.advance(|input| {
            regex.search_captures_with(cache, input, &mut captures);
            Ok(captures.get_match())
        }) {
            let whole = whole.span();
            found.push((whole, self.secret(&captures).unwrap_or(whole)));
        }
        found
            .into_iter()
            .filter(|&(whole, secret)| self.admits(text, whole, secret, scan))
            .map(|(whole, _)| whole.range())
            .collect()
    }

    /// Upstream's secret extraction: the named group when a rule declares one,
    /// otherwise the first non-empty capture, otherwise the whole match.
    fn secret(&self, captures: &Captures) -> Option<Span> {
        if let Some(group) = self.secret_group {
            return captures.get_group(group);
        }
        (1..captures.group_len())
            .find_map(|index| captures.get_group(index).filter(|found| !found.is_empty()))
    }

    fn admits(&self, text: &str, whole: Span, secret: Span, scan: &mut CredentialScan<'_>) -> bool {
        if self.id == "sentry-access-token" && sentry_json_checksum_field(text, whole, secret) {
            return false;
        }
        // Abstention keeps the finding. A score we cannot represent is not
        // evidence that the token is innocent.
        if let Some(threshold) = self.min_entropy_per_mille
            && let Some(score) = entropy_bits_per_mille(&text[secret.range()])
            && score <= threshold
        {
            return false;
        }
        !self
            .allowlists
            .iter()
            .any(|allowlist| allowlist.excuses(text, whole, secret, scan))
    }
}

/// Sentry's old token format is indistinguishable from a SHA-256 digest by
/// bytes alone. Its context rule also accepts any identifier containing
/// "sentry", including JSON fields that explicitly name a checksum.
fn sentry_json_checksum_field(text: &str, whole: Span, secret: Span) -> bool {
    if !text[..whole.start].ends_with('"') || !text[secret.end..].starts_with('"') {
        return false;
    }
    let Some((key, delimiter)) = text[whole.start..secret.start].split_once('"') else {
        return false;
    };
    if delimiter.trim_start().strip_prefix(':').map(str::trim) != Some("\"") {
        return false;
    }
    let normalized = NormalizedSensitiveKey::new(key);
    let credential_words = [
        "auth",
        "credential",
        "key",
        "pass",
        "passphrase",
        "passwd",
        "password",
        "secret",
        "token",
    ];
    normalized.separated().ends_with("_sha256")
        && !normalized
            .separated()
            .split('_')
            .any(|word| credential_words.contains(&word))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AllowlistTarget {
    Secret,
    Match,
    Line,
}

#[derive(Clone)]
struct CompiledAllowlist {
    /// `condition = "AND"`: every criterion the allowlist declares must hit.
    all_of: bool,
    target: AllowlistTarget,
    /// Shared, so a document allowlist attached to every rule compiles once.
    regexes: Vec<Arc<RuleRegex>>,
    /// Lowercased at load; compared as substrings, as upstream does.
    stopwords: Vec<String>,
}

impl CompiledAllowlist {
    fn excuses(
        &self,
        text: &str,
        whole: Span,
        secret: Span,
        scan: &mut CredentialScan<'_>,
    ) -> bool {
        // `regexTarget` selects what the *regexes* read. Stopwords always read
        // the secret, upstream included, pointing them at the match would let
        // the keyword that triggered the rule excuse it, so `auth = <secret>`
        // would be waved through by the stopword "auth".
        let secret = &text[secret.range()];
        let regex_target = match self.target {
            AllowlistTarget::Secret => secret,
            AllowlistTarget::Match => &text[whole.range()],
            AllowlistTarget::Line => line_containing(text, whole.start),
        };
        let regex_hit = self
            .regexes
            .iter()
            .any(|regex| scan.is_match(regex, regex_target));
        let stopword_hit = self
            .stopwords
            .iter()
            .any(|stopword| contains_ignore_ascii_case(secret, stopword));
        if self.all_of {
            (self.regexes.is_empty() || regex_hit) && (self.stopwords.is_empty() || stopword_hit)
        } else {
            regex_hit || stopword_hit
        }
    }
}

/// ASCII-case-insensitive substring test, allocation-free.
///
/// Keywords and stopwords are lowercased at load, and both are matched against
/// text we must not copy on every rule for every value we scan.
fn contains_ignore_ascii_case(haystack: &str, needle: &str) -> bool {
    let (haystack, needle) = (haystack.as_bytes(), needle.as_bytes());
    if needle.is_empty() {
        return true;
    }
    if haystack.len() < needle.len() {
        return false;
    }
    haystack
        .windows(needle.len())
        .any(|window| window.eq_ignore_ascii_case(needle))
}

/// `regexTarget = "line"` resolved against the scanned text rather than a file:
/// the line the match starts on.
fn line_containing(text: &str, offset: usize) -> &str {
    let start = text[..offset].rfind('\n').map_or(0, |index| index + 1);
    let end = text[offset..]
        .find('\n')
        .map_or(text.len(), |index| offset + index);
    &text[start..end]
}

/// Compiles the rules a profile runs: the local supplement first, then the
/// vendored catalogue.
///
/// Supplement-first is load-bearing for the merge in `detect::redact_text`,
/// which resolves overlapping candidates by kind priority and, at equal
/// priority, by the order it saw them.
#[tracing::instrument(name = "runtime_core.privacy.rules_compile", level = "trace", skip_all)]
pub fn compile_credential_patterns(
    profile: CredentialPatternProfile,
) -> Result<Vec<CredentialPattern>, CredentialRuleSetError> {
    load_credential_patterns(profile, &Arc::default())
}

fn load_credential_patterns(
    profile: CredentialPatternProfile,
    compilation: &Arc<RuleSetCompilation>,
) -> Result<Vec<CredentialPattern>, CredentialRuleSetError> {
    let mut patterns = compile_document(
        SUPPLEMENT_SOURCE,
        SUPPLEMENT_RULES_TOML,
        RuleOrigin::Supplement,
        profile,
        compilation,
    )?;
    patterns.extend(compile_document(
        VENDORED_SOURCE,
        VENDORED_RULES_TOML,
        RuleOrigin::Vendored,
        profile,
        compilation,
    )?);

    let mut seen = BTreeSet::new();
    for pattern in &patterns {
        if !seen.insert(pattern.id.as_str()) {
            return Err(CredentialRuleSetError::Rule {
                document: VENDORED_SOURCE,
                rule_id: pattern.id.clone(),
                reason: "rule id collides with another loaded rule",
            });
        }
    }
    Ok(patterns)
}

pub(crate) fn compile_credential_pattern_set(
    profile: CredentialPatternProfile,
) -> Result<CredentialPatternSet, CredentialRuleSetError> {
    let compilation = Arc::default();
    CredentialPatternSet::new(
        load_credential_patterns(profile, &compilation)?,
        compilation,
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RuleOrigin {
    /// Upstream schema: kind is inferred, every rule runs in every profile.
    Vendored,
    /// `TraceDecay` schema: kind and profiles are mandatory, because they are the
    /// part upstream has no way to express.
    Supplement,
}

fn compile_document(
    document: &'static str,
    text: &str,
    origin: RuleOrigin,
    profile: CredentialPatternProfile,
    compilation: &Arc<RuleSetCompilation>,
) -> Result<Vec<CredentialPattern>, CredentialRuleSetError> {
    let parsed: RuleDocumentToml =
        toml::from_str(text).map_err(|error| CredentialRuleSetError::Document {
            document,
            reason: error.to_string(),
        })?;

    // Document-level allowlists apply to every rule, so they are compiled once
    // and attributed to the document rather than to whichever rule happened to
    // be first. An error naming `1password-secret-key` for a global regex would
    // send the next reader to the wrong line.
    let mut shared_allowlists = Vec::new();
    for allowlist in parsed.allowlist.iter().chain(parsed.allowlists.iter()) {
        if let Some(compiled) =
            compile_allowlist(document, DOCUMENT_ALLOWLIST_ID, allowlist, compilation)
        {
            shared_allowlists.push(compiled);
        }
    }

    let mut patterns = Vec::new();
    for rule in parsed.rules {
        // Upstream carries a few rules selected purely by file path. TraceDecay
        // scans records in memory, so there is no path to select on and the
        // rule has nothing to match; it is skipped rather than mis-applied.
        let Some(source_regex) = rule.regex.as_deref() else {
            continue;
        };

        let kind = match origin {
            RuleOrigin::Vendored => vendored_kind(&rule.id, source_regex),
            RuleOrigin::Supplement => {
                let Some(kind) = rule.kind.as_deref().and_then(parse_kind) else {
                    return Err(CredentialRuleSetError::Rule {
                        document,
                        rule_id: rule.id,
                        reason: "supplement rule needs a known `kind`",
                    });
                };
                kind
            }
        };

        let profiles = match origin {
            RuleOrigin::Vendored => None,
            RuleOrigin::Supplement => {
                let Some(profiles) = rule.profiles.as_ref() else {
                    return Err(CredentialRuleSetError::Rule {
                        document,
                        rule_id: rule.id,
                        reason: "supplement rule needs a `profiles` list",
                    });
                };
                if profiles.is_empty() {
                    return Err(CredentialRuleSetError::Rule {
                        document,
                        rule_id: rule.id,
                        reason: "supplement rule needs a `profiles` list",
                    });
                }
                Some(profiles)
            }
        };
        if profiles.is_some_and(|profiles| {
            !profiles
                .iter()
                .any(|entry| entry.as_str() == profile.token())
        }) {
            continue;
        }

        let regex = RuleRegex::new(document, &rule.id, source_regex, compilation);

        let mut allowlists = Vec::new();
        for allowlist in rule.allowlist.iter().chain(rule.allowlists.iter()) {
            if let Some(compiled) = compile_allowlist(document, &rule.id, allowlist, compilation) {
                allowlists.push(compiled);
            }
        }
        allowlists.extend(shared_allowlists.iter().cloned());

        patterns.push(CredentialPattern {
            kind,
            regex,
            assignment_min_len: rule.assignment_min_len,
            secret_group: rule.secret_group,
            min_entropy_per_mille: rule.entropy.map(entropy_threshold_per_mille),
            allowlists,
            keywords: rule
                .keywords
                .iter()
                .map(|keyword| keyword.to_ascii_lowercase())
                .collect(),
            id: rule.id,
        });
    }

    if patterns.is_empty() {
        return Err(CredentialRuleSetError::Empty { document });
    }
    Ok(patterns)
}

fn compile_allowlist(
    document: &'static str,
    rule_id: &str,
    allowlist: &AllowlistToml,
    compilation: &Arc<RuleSetCompilation>,
) -> Option<CompiledAllowlist> {
    // Nothing evaluable: a path-only allowlist cannot excuse an in-memory
    // record, so it is dropped rather than treated as vacuously satisfied.
    if allowlist.regexes.is_empty() && allowlist.stopwords.is_empty() {
        return None;
    }
    let all_of = allowlist
        .condition
        .as_deref()
        .is_some_and(|condition| condition.eq_ignore_ascii_case("AND"));
    // An AND allowlist over a path criterion can never be satisfied here. Left
    // in, it would excuse nothing and cost a scan; dropped, TraceDecay
    // redacts where upstream would have excused. That is the safe direction.
    if all_of && (!allowlist.paths.is_empty() || allowlist.path.is_some()) {
        return None;
    }

    let regexes = allowlist
        .regexes
        .iter()
        .map(|source_regex| Arc::new(RuleRegex::new(document, rule_id, source_regex, compilation)))
        .collect();

    Some(CompiledAllowlist {
        all_of,
        target: match allowlist.regex_target.as_deref() {
            Some("match") => AllowlistTarget::Match,
            Some("line") => AllowlistTarget::Line,
            _ => AllowlistTarget::Secret,
        },
        regexes,
        stopwords: allowlist
            .stopwords
            .iter()
            .map(|stopword| stopword.to_ascii_lowercase())
            .collect(),
    })
}

/// Rewrites an upstream regex into the Rust `regex` crate's dialect without
/// changing what it means.
///
/// Gitleaks rules are authored for Go's RE2. RE2 and Rust's `regex` share the
/// important restrictions, no backreferences, no lookaround, which is why the
/// catalogue transfers at all. They disagree in exactly two places, and both
/// are mechanical:
///
/// * **A literal `{`.** RE2 reads a brace that opens no valid repetition as a
///   literal; Rust refuses it. Upstream depends on the RE2 reading, the global
///   allowlist matches shell placeholders with `^\$(?:\d+|{\d+})$`. Those braces
///   are escaped; real quantifiers (`{16}`, `{0,50}`, `{20,}`) are untouched.
/// * **`\w`.** In RE2 it is exactly `[0-9A-Za-z_]`. In Rust it is Unicode-aware,
///   so it is *both* a different match and vastly larger to compile: three
///   upstream rules that repeat `\w` over a wide bound
///   (`pypi-...[\w-]{50,1000}`) blow past the compiler's 10 MB program limit.
///   Expanding `\w` to its RE2 meaning fixes the semantics and the size at
///   once: every rule in the catalogue then compiles under the default limit,
///   with no memory headroom bought and no rule dropped.
/// * **`\b` / `\B`.** RE2's word boundary is ASCII. Rust's is Unicode-aware,
///   and a Unicode boundary is the one construct the lazy DFA gives up on the
///   moment the haystack holds a non-ASCII byte: every file with an em-dash or
///   an emoji in a comment was then scanned by the PikeVM, the slowest engine,
///   once per rule. `(?-u:\b)` is both the upstream meaning and a DFA-eligible
///   pattern.
///
/// `\W`, `\D` and `\S` would need the same treatment but appear nowhere in the
/// catalogue; a refresh that introduces one is caught by the compile test,
/// which names the rule.
///
/// Character classes are tracked because `\w` expands differently inside one:
/// `[\w-]` has to become `[0-9A-Za-z_-]`, never a nested class.
fn re2_compatible_regex(pattern: &str) -> Cow<'_, str> {
    if !pattern.contains('{')
        && !pattern.contains(r"\w")
        && !pattern.contains(r"\b")
        && !pattern.contains(r"\B")
    {
        return Cow::Borrowed(pattern);
    }
    let bytes = pattern.as_bytes();
    let mut rewritten = String::with_capacity(pattern.len() + 16);
    let mut index = 0;
    let mut in_class = false;
    while index < bytes.len() {
        if bytes[index] == b'\\' && index + 1 < bytes.len() {
            if bytes[index + 1] == b'w' {
                rewritten.push_str(if in_class {
                    "0-9A-Za-z_"
                } else {
                    "[0-9A-Za-z_]"
                });
                index += 2;
                continue;
            }
            if !in_class && matches!(bytes[index + 1], b'b' | b'B') {
                rewritten.push_str(if bytes[index + 1] == b'b' {
                    "(?-u:\\b)"
                } else {
                    "(?-u:\\B)"
                });
                index += 2;
                continue;
            }
            // Any other escape pair is copied whole: its second byte is never
            // structural, so it must not be re-examined.
            let end = next_boundary(pattern, index + 1);
            rewritten.push_str(&pattern[index..end]);
            index = end;
            continue;
        }
        match bytes[index] {
            b'[' if !in_class => {
                in_class = true;
                rewritten.push('[');
                index += 1;
                if bytes.get(index) == Some(&b'^') {
                    rewritten.push('^');
                    index += 1;
                }
                // A `]` in first position is a literal member, not the closer.
                if bytes.get(index) == Some(&b']') {
                    rewritten.push_str("\\]");
                    index += 1;
                }
            }
            b']' if in_class => {
                in_class = false;
                rewritten.push(']');
                index += 1;
            }
            b'{' if !in_class && repetition_len(&bytes[index..]).is_none() => {
                rewritten.push_str("\\{");
                index += 1;
            }
            _ => {
                let end = next_boundary(pattern, index);
                rewritten.push_str(&pattern[index..end]);
                index = end;
            }
        }
    }
    Cow::Owned(rewritten)
}

fn next_boundary(text: &str, index: usize) -> usize {
    let mut end = index + 1;
    while end < text.len() && !text.is_char_boundary(end) {
        end += 1;
    }
    end.min(text.len())
}

/// Length of a valid `{n}`, `{n,}` or `{n,m}` at the head of `rest`, which
/// begins with `{`. `None` means the brace is a literal.
fn repetition_len(rest: &[u8]) -> Option<usize> {
    let mut index = 1;
    let digits = rest[index..]
        .iter()
        .take_while(|byte| byte.is_ascii_digit())
        .count();
    if digits == 0 {
        return None;
    }
    index += digits;
    if rest.get(index) == Some(&b',') {
        index += 1;
        index += rest[index..]
            .iter()
            .take_while(|byte| byte.is_ascii_digit())
            .count();
    }
    (rest.get(index) == Some(&b'}')).then_some(index + 1)
}

fn vendored_kind(rule_id: &str, source_regex: &str) -> CredentialPatternKind {
    if rule_id == VENDORED_PRIVATE_KEY_RULE {
        return CredentialPatternKind::PrivateKey;
    }
    if source_regex.starts_with(VENDORED_ASSIGNMENT_PREAMBLE) {
        CredentialPatternKind::CredentialAssignment
    } else {
        CredentialPatternKind::KnownCredential
    }
}

fn parse_kind(token: &str) -> Option<CredentialPatternKind> {
    match token {
        "private_key" => Some(CredentialPatternKind::PrivateKey),
        "bearer_token" => Some(CredentialPatternKind::BearerToken),
        "known_credential" => Some(CredentialPatternKind::KnownCredential),
        "credential_assignment" => Some(CredentialPatternKind::CredentialAssignment),
        _ => None,
    }
}

/// Upstream states thresholds in Shannon bits per character; our kernel reports
/// per mille. A threshold beyond the representable range saturates rather than
/// wrapping to a low bound that would silently admit everything.
fn entropy_threshold_per_mille(bits_per_character: f64) -> u32 {
    let scaled = (bits_per_character * 1_000.0).round();
    if scaled.is_nan() || scaled <= 0.0 {
        0
    } else if scaled >= f64::from(u32::MAX) {
        u32::MAX
    } else {
        scaled as u32
    }
}

#[derive(Deserialize)]
struct RuleDocumentToml {
    #[serde(default)]
    allowlist: Option<AllowlistToml>,
    #[serde(default)]
    allowlists: Vec<AllowlistToml>,
    #[serde(default)]
    rules: Vec<RuleToml>,
}

#[derive(Deserialize)]
struct RuleToml {
    id: String,
    #[serde(default)]
    regex: Option<String>,
    #[serde(default)]
    entropy: Option<f64>,
    #[serde(rename = "secretGroup", default)]
    secret_group: Option<usize>,
    #[serde(default)]
    keywords: Vec<String>,
    #[serde(default)]
    allowlist: Option<AllowlistToml>,
    #[serde(default)]
    allowlists: Vec<AllowlistToml>,
    // TraceDecay supplement extensions; absent from the vendored schema.
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    profiles: Option<Vec<String>>,
    #[serde(default)]
    assignment_min_len: Option<usize>,
}

#[derive(Deserialize)]
struct AllowlistToml {
    #[serde(default)]
    condition: Option<String>,
    #[serde(rename = "regexTarget", default)]
    regex_target: Option<String>,
    #[serde(default)]
    regexes: Vec<String>,
    #[serde(default)]
    stopwords: Vec<String>,
    #[serde(default)]
    paths: Vec<String>,
    #[serde(default)]
    path: Option<String>,
}

const MAX_ASSIGNMENT_SCAN_BYTES: usize = 1_048_576;
const MAX_SOURCE_ASSIGNMENT_INDENT_BYTES: usize = 1_024;
const SOURCE_ASSIGNMENT_RULE_ID: &str = "tracedecay-sensitive-source-assignment-observation";

/// Extends a credential-assignment prefix match across the value that follows
/// it, honouring quoting and stopping at the first real terminator.
///
/// This is the structural half of assignment detection and the reason the local
/// supplement still carries assignment rules: it walks to the value's actual
/// end rather than accepting whatever a character class happens to cover, so a
/// value containing punctuation is still redacted whole, and a value whose
/// closing quote the record truncated is still redacted to the line end.
fn credential_assignment_ranges(
    text: &str,
    prefix: &Regex,
    cache: &mut Cache,
    min_len: usize,
    allows_wrapped_source_value: bool,
) -> Vec<Range<usize>> {
    let mut searcher = Searcher::new(Input::new(text));
    let bytes = text.as_bytes();
    let matches =
        std::iter::from_fn(|| searcher.advance(|input| Ok(prefix.search_with(cache, input))));
    let ranges = matches.filter_map(|found| {
        let matched = found.span();
        let prefix_end = matched.end;
        let limit = text.ceil_char_boundary(prefix_end.saturating_add(MAX_ASSIGNMENT_SCAN_BYTES));
        let value_start = if allows_wrapped_source_value {
            match source_assignment_value_start(bytes, prefix_end, limit) {
                Some(value_start) => value_start,
                None => return Some(matched.start..limit),
            }
        } else {
            prefix_end
        };
        if bytes
            .get(value_start)
            .is_some_and(|byte| matches!(*byte, b'=' | b'>'))
        {
            return None;
        }
        let line_end = bytes[value_start..limit]
            .iter()
            .position(|byte| matches!(*byte, b'\r' | b'\n'))
            .map_or(limit, |offset| value_start + offset);

        if assignment_uses_colon(&text[matched.range()])
            && is_obvious_rust_non_secret_value(text, matched.start, value_start, line_end)
        {
            return None;
        }

        if let Some(raw) = rust_raw_string(bytes, value_start, limit) {
            let mut cursor = raw.content_start;
            while cursor < limit {
                if bytes[cursor] == b'"'
                    && bytes
                        .get(cursor + 1..cursor + 1 + raw.hash_count)
                        .is_some_and(|suffix| suffix.iter().all(|byte| *byte == b'#'))
                {
                    if cursor.saturating_sub(raw.content_start) < min_len {
                        return None;
                    }
                    return Some(matched.start..cursor + 1 + raw.hash_count);
                }
                cursor += 1;
            }

            // A malformed raw string can continue over line breaks. Do not let
            // an unproved terminator expose its eventual value.
            return Some(matched.start..limit);
        }

        let quote = bytes
            .get(value_start)
            .copied()
            .filter(|byte| matches!(byte, b'"' | b'\''));
        let content_start = value_start + usize::from(quote.is_some());
        let mut cursor = content_start;
        let mut closed = false;
        let mut unsupported_value_syntax = false;

        while cursor < line_end {
            let byte = bytes[cursor];
            let escaped = quote.is_some_and(|quote| {
                byte == quote
                    && bytes[content_start..cursor]
                        .iter()
                        .rev()
                        .take_while(|&&previous| previous == b'\\')
                        .count()
                        % 2
                        == 1
            });
            if quote.is_some_and(|quote| byte == quote) && !escaped {
                closed = true;
                break;
            }
            if quote.is_none()
                && matches!(
                    byte,
                    b' ' | b'\t' | b',' | b';' | b'}' | b']' | b'"' | b'\'' | b'(' | b'{' | b'['
                )
            {
                unsupported_value_syntax = matches!(byte, b'"' | b'\'' | b'(' | b'{' | b'[')
                    || matches!(byte, b' ' | b'\t')
                        && bytes[cursor..line_end]
                            .iter()
                            .find(|next| !matches!(**next, b' ' | b'\t'))
                            == Some(&b'(');
                break;
            }
            cursor += 1;
        }

        if unsupported_value_syntax {
            // Wrapper and constructor forms (for example `Some("secret")`)
            // are not plain values. Redact the rest of the record line rather
            // than stopping just before the wrapped secret.
            return Some(matched.start..line_end);
        }

        if cursor.saturating_sub(content_start) < min_len {
            return None;
        }
        let end = cursor + usize::from(closed);
        Some(matched.start..end)
    });
    ranges.collect()
}

/// A bare `key: value` prefix also appears in Rust field and parameter syntax.
/// Only reject a value when it is plainly a type or a call expression without a
/// literal: neither form carries credential bytes in the indexed source.
fn assignment_uses_colon(matched: &str) -> bool {
    matched.trim_end().ends_with(':')
}

fn is_obvious_rust_non_secret_value(
    text: &str,
    assignment_start: usize,
    value_start: usize,
    line_end: usize,
) -> bool {
    let value = &text[value_start..line_end];
    (has_rust_declaration_context(text, assignment_start) && looks_like_rust_type_annotation(value))
        || looks_like_non_literal_call_expression(value)
}

fn has_rust_declaration_context(text: &str, assignment_start: usize) -> bool {
    let line_start = text[..assignment_start]
        .rfind(['\r', '\n'])
        .map_or(0, |newline| newline + 1);
    let prefix = text[line_start..assignment_start].trim_end();
    prefix.ends_with("pub")
        || prefix.starts_with("pub(")
        || prefix.ends_with(['(', '{', ','])
        || prefix.ends_with("let")
        || prefix.ends_with("let mut")
}

fn looks_like_rust_type_annotation(value: &str) -> bool {
    let Some((candidate, terminator)) = value
        .char_indices()
        .find(|(_, character)| matches!(character, ',' | ')' | '=' | ';'))
        .map(|(index, terminator)| (&value[..index], terminator))
    else {
        return false;
    };
    if !matches!(terminator, ',' | ')' | '=') {
        return false;
    }

    let candidate = candidate.trim();
    if candidate.is_empty()
        || !candidate.chars().all(|character| {
            character.is_ascii_alphanumeric()
                || matches!(
                    character,
                    '_' | '&' | '*' | ':' | '<' | '>' | '[' | ']' | '\'' | ' ' | '\t'
                )
        })
    {
        return false;
    }

    let type_name = candidate
        .trim_start_matches(['&', '*', '\'', ' ', '\t'])
        .split(|character: char| !character.is_ascii_alphanumeric() && character != '_')
        .find(|name| !name.is_empty());
    type_name.is_some_and(|name| {
        matches!(
            name,
            "String"
                | "str"
                | "bool"
                | "char"
                | "usize"
                | "isize"
                | "u8"
                | "u16"
                | "u32"
                | "u64"
                | "u128"
                | "i8"
                | "i16"
                | "i32"
                | "i64"
                | "i128"
                | "f32"
                | "f64"
                | "Vec"
                | "Option"
                | "Result"
        ) || name.chars().next().is_some_and(char::is_uppercase)
    })
}

fn looks_like_non_literal_call_expression(value: &str) -> bool {
    let value = value.trim().trim_end_matches([';', ',', '}']).trim_end();
    if !value.contains('(')
        || !value.ends_with(')')
        || !value.chars().all(|character| {
            character.is_ascii_alphanumeric()
                || matches!(
                    character,
                    '_' | ':' | '.' | '(' | ')' | '&' | '*' | '<' | '>' | ' ' | '\t'
                )
        })
    {
        return false;
    }

    let mut depth = 0usize;
    for character in value.chars() {
        match character {
            '(' => depth += 1,
            ')' => {
                let Some(next_depth) = depth.checked_sub(1) else {
                    return false;
                };
                depth = next_depth;
            }
            _ => {}
        }
    }
    depth == 0
}

/// Source formatters may put an assigned value on the next indented line. This
/// is deliberately unavailable to generic dotenv/memory assignments, whose
/// values are line-delimited by contract.
fn source_assignment_value_start(bytes: &[u8], start: usize, limit: usize) -> Option<usize> {
    if !bytes
        .get(start)
        .is_some_and(|byte| matches!(*byte, b'\r' | b'\n'))
    {
        return Some(start);
    }

    let max = start
        .saturating_add(MAX_SOURCE_ASSIGNMENT_INDENT_BYTES)
        .min(limit);
    let mut cursor = start;
    while cursor < max && matches!(bytes[cursor], b' ' | b'\t' | b'\r' | b'\n') {
        cursor += 1;
    }
    if cursor == max && cursor < limit && matches!(bytes[cursor], b' ' | b'\t' | b'\r' | b'\n') {
        return None;
    }
    (cursor < limit).then_some(cursor)
}

struct RustRawString {
    content_start: usize,
    hash_count: usize,
}

/// Recognizes Rust `r"…"`, `r#"…"#`, and byte-raw `br#"…"#` prefixes at an
/// assignment value boundary. The caller owns terminator validation.
fn rust_raw_string(bytes: &[u8], start: usize, limit: usize) -> Option<RustRawString> {
    let mut cursor = start;
    if bytes.get(cursor) == Some(&b'b') {
        cursor += 1;
    }
    if bytes.get(cursor) != Some(&b'r') {
        return None;
    }
    cursor += 1;

    let hash_start = cursor;
    while cursor < limit && bytes[cursor] == b'#' {
        cursor += 1;
    }
    (cursor < limit && bytes[cursor] == b'"').then_some(RustRawString {
        content_start: cursor + 1,
        hash_count: cursor - hash_start,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn patterns(profile: CredentialPatternProfile) -> Vec<CredentialPattern> {
        compile_credential_patterns(profile).expect("credential ruleset compiles")
    }

    fn pattern_set(profile: CredentialPatternProfile) -> CredentialPatternSet {
        compile_credential_pattern_set(profile).expect("credential ruleset compiles")
    }

    fn rule<'a>(patterns: &'a [CredentialPattern], id: &str) -> &'a CredentialPattern {
        patterns
            .iter()
            .find(|pattern| pattern.id() == id)
            .unwrap_or_else(|| panic!("rule `{id}` is loaded"))
    }

    fn matches(pattern: &CredentialPattern, text: &str) -> bool {
        pattern.is_match(text).expect("rule regexes compile")
    }

    /// Every rule and allowlist regex `pattern` would ever evaluate.
    fn regexes(pattern: &CredentialPattern) -> impl Iterator<Item = &RuleRegex> {
        std::iter::once(&pattern.regex).chain(
            pattern
                .allowlists
                .iter()
                .flat_map(|allowlist| allowlist.regexes.iter().map(Arc::as_ref)),
        )
    }

    /// The whole catalogue compiles under Rust's regex engine. Upstream targets
    /// Go's RE2, which shares the no-backreference/no-lookaround restriction,
    /// and this test is what would tell us if that ever stopped being true.
    /// Scans compile only the rules they reach, so every regex is forced here.
    #[test]
    fn both_documents_compile_for_every_profile() {
        for profile in [
            CredentialPatternProfile::Observation,
            CredentialPatternProfile::Memory,
        ] {
            let compiled = patterns(profile);
            for pattern in &compiled {
                for regex in regexes(pattern) {
                    assert!(
                        regex.get().is_some(),
                        "rule `{}` regex does not compile",
                        regex.rule_id
                    );
                }
            }
            assert!(
                compiled.len() > 200,
                "expected the vendored catalogue, got {} rules",
                compiled.len()
            );
            assert!(
                compiled
                    .iter()
                    .any(|pattern| pattern.id().starts_with("tracedecay-")),
                "the local supplement must load alongside the vendored rules"
            );
        }
    }

    #[test]
    fn vendored_rules_fire_for_representative_providers() {
        let compiled = patterns(CredentialPatternProfile::Observation);

        let aws = rule(&compiled, "aws-access-token");
        assert!(matches(aws, "aws_key = AKIA4S27TQXBVCZ5MJ6L"));
        // Upstream deliberately excuses AWS's own documented example key, and
        // that allowlist has to keep working or the catalogue is not loaded.
        assert!(!matches(aws, "aws_key = AKIAIOSFODNN7EXAMPLE"));
        assert_eq!(aws.kind(), CredentialPatternKind::KnownCredential);

        let github = rule(&compiled, "github-pat");
        assert!(matches(github, "ghp_KsY7QwT2mZ4bV9nR6cX1jH8pL3dG5fA0eUwQ"));
        assert_eq!(github.kind(), CredentialPatternKind::KnownCredential);

        let private_key = rule(&compiled, "private-key");
        assert_eq!(private_key.kind(), CredentialPatternKind::PrivateKey);
    }

    /// Upstream's context rules match `keyword = <secret>`, so they are
    /// assignments, and a finding must say so rather than claim an exact
    /// credential it never identified.
    #[test]
    fn vendored_context_rules_are_attributed_as_assignments() {
        let compiled = patterns(CredentialPatternProfile::Observation);
        let generic = rule(&compiled, "generic-api-key");
        assert_eq!(generic.kind(), CredentialPatternKind::CredentialAssignment);
        assert!(matches(
            generic,
            r#"let auth = "Zx9Kq2Lm7Pv4Ns8Rt3Wy6Bd1";"#
        ));
    }

    /// The rule's own entropy floor, scored by our kernel.
    #[test]
    fn vendored_entropy_floor_rejects_structureless_values() {
        let compiled = patterns(CredentialPatternProfile::Observation);
        let generic = rule(&compiled, "generic-api-key");
        assert!(!matches(generic, r#"let auth = "aaaaaaaaaaaaaaaa";"#));
    }

    /// Upstream stopwords are what keep the generic rule from redacting prose.
    #[test]
    fn vendored_allowlists_excuse_upstream_false_positives() {
        let compiled = patterns(CredentialPatternProfile::Observation);
        let generic = rule(&compiled, "generic-api-key");
        assert!(!matches(
            generic,
            r#"let auth = "Zx9Kq2Lm7swagger4Ns8Rt3Wy6";"#
        ));
    }

    #[test]
    fn sentry_checksum_metadata_does_not_exempt_token_fields() {
        let compiled = patterns(CredentialPatternProfile::Observation);
        let sentry = rule(&compiled, "sentry-access-token");
        let value = "0123456789abcdef".repeat(4);
        for key in ["sentryAssetSha256", "SENTRY_ASSET_SHA256"] {
            assert!(!matches(sentry, &format!(r#"{{"{key}":"{value}"}}"#)));
        }
        for key in [
            "sentryAuthToken",
            "sentryAuthTokenSha256",
            "sentryAssetSha256Prefix",
        ] {
            assert!(matches(sentry, &format!(r#"{{"{key}":"{value}"}}"#)));
        }
    }

    #[test]
    fn supplement_rules_still_fire() {
        let compiled = patterns(CredentialPatternProfile::Observation);

        let openai = rule(&compiled, "tracedecay-openai-family-key");
        assert!(matches(
            openai,
            "api_key=sk-lcm-canonical-detector-1234567890abcdef"
        ));
        assert!(matches(openai, "use sk-test-742913 for dry runs"));
        assert_eq!(openai.kind(), CredentialPatternKind::KnownCredential);

        let bearer = rule(&compiled, "tracedecay-bearer-token-observation");
        assert!(matches(bearer, "Authorization: Bearer abcdef123456"));

        // Truncated PEM: upstream `private-key` needs the closing armour.
        let truncated = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA";
        let block = rule(&compiled, "tracedecay-private-key-block");
        assert_eq!(block.ranges(truncated), vec![0..truncated.len()]);
        assert!(!matches(rule(&compiled, "private-key"), truncated));
    }

    #[test]
    fn supplement_rules_are_profile_scoped() {
        let observation = patterns(CredentialPatternProfile::Observation);
        let memory = patterns(CredentialPatternProfile::Memory);

        assert!(
            observation
                .iter()
                .any(|pattern| pattern.id() == "tracedecay-credential-assignment-observation")
        );
        assert!(
            !observation
                .iter()
                .any(|pattern| pattern.id() == "tracedecay-credential-assignment-memory")
        );
        assert!(
            memory
                .iter()
                .any(|pattern| pattern.id() == "tracedecay-credential-assignment-memory")
        );
        assert!(
            !memory
                .iter()
                .any(|pattern| pattern.id() == "tracedecay-private-key-block")
        );
    }

    #[test]
    fn assignment_scan_never_splits_a_unicode_value_at_the_byte_limit() {
        let compiled = patterns(CredentialPatternProfile::Observation);
        let assignment = rule(&compiled, "tracedecay-credential-assignment-observation");
        for lead in ["", "\"", "r#\"", "Some("] {
            let padding = "x".repeat(MAX_ASSIGNMENT_SCAN_BYTES - lead.len() - 1);
            let input = format!("token: {lead}{padding}䄐");
            assert_eq!(assignment.ranges(&input), vec![0..input.len()]);
        }
    }

    #[test]
    fn assignment_scan_redacts_a_straddling_scalar_whole_and_keeps_its_neighbours() {
        let compiled = patterns(CredentialPatternProfile::Observation);
        let assignment = rule(&compiled, "tracedecay-credential-assignment-observation");
        let before = "note: kept\n";
        let after = "tail";
        // `split` is how many bytes of the scalar lie inside the scan limit.
        for lead in ["", "\"", "r#\"", "Some("] {
            for (scalar, split) in [("é", 1), ("䄐", 2), ("😀", 3), ("😀", 0)] {
                let padding = "x".repeat(MAX_ASSIGNMENT_SCAN_BYTES - lead.len() - split);
                let input = format!("{before}token: {lead}{padding}{scalar}{after}");
                let kept = if split == 0 {
                    format!("{scalar}{after}")
                } else {
                    after.to_owned()
                };
                let end = input.len() - kept.len();

                assert_eq!(
                    assignment.ranges(&input),
                    vec![before.len()..end],
                    "{lead:?} then {scalar:?} split {split} bytes in"
                );
                let mut sanitized = input.clone();
                sanitized.replace_range(before.len()..end, "[REDACTED]");
                assert_eq!(sanitized, format!("{before}[REDACTED]{kept}"));
            }
        }
    }

    #[test]
    fn assignment_patterns_include_bounded_quoted_punctuation() {
        let compiled = patterns(CredentialPatternProfile::Observation);
        let assignment = rule(&compiled, "tracedecay-credential-assignment-observation");

        assert!(matches(assignment, r#"password = "p@ssw0rd!""#));
        assert!(matches(assignment, "password = p@ssw0rd!"));
        assert!(matches(assignment, r#"passphrase = "p@ssw0rd!""#));
        assert!(matches(assignment, "password = \"truncated!"));

        let escaped_quote = r#"password = "abcdef\"tailsecret""#;
        assert_eq!(
            assignment.ranges(escaped_quote),
            vec![0..escaped_quote.len()]
        );
        let truncated = "password = \"truncated!";
        assert_eq!(assignment.ranges(truncated), vec![0..truncated.len()]);
    }

    /// A ruleset that fails to load must say so. The one outcome a privacy
    /// boundary cannot have is a detector that quietly holds no rules.
    #[test]
    fn rule_document_failures_are_typed_and_never_empty() {
        let fixture = |text: &str, origin| {
            compile_document(
                "fixture",
                text,
                origin,
                CredentialPatternProfile::Observation,
                &Arc::default(),
            )
        };
        let malformed = fixture("[[rules]\nid = 'x'", RuleOrigin::Vendored);
        assert!(matches!(
            malformed,
            Err(CredentialRuleSetError::Document {
                document: "fixture",
                ..
            })
        ));

        let empty = fixture("title = 'no rules here'\n", RuleOrigin::Vendored);
        assert!(matches!(
            empty,
            Err(CredentialRuleSetError::Empty {
                document: "fixture"
            })
        ));

        // A document of nothing but path-selected rules yields no usable rule,
        // and that is reported as empty rather than accepted as a ruleset.
        let path_only = fixture(
            "[[rules]]\nid = 'path-only'\npath = '''\\.php$'''\n",
            RuleOrigin::Vendored,
        );
        assert!(matches!(
            path_only,
            Err(CredentialRuleSetError::Empty {
                document: "fixture"
            })
        ));

        let unlabelled_supplement = fixture(
            "[[rules]]\nid = 'local'\nregex = '''abc'''\n",
            RuleOrigin::Supplement,
        );
        assert!(matches!(
            unlabelled_supplement,
            Err(CredentialRuleSetError::Rule { rule_id, .. }) if rule_id == "local"
        ));
    }

    /// Loading a ruleset compiles none of its regexes, so a first scan pays
    /// only for the rules its text reaches. Observed through each regex's
    /// compile cell, which reading does not initialize.
    #[test]
    fn a_first_scan_compiles_only_the_rules_its_text_reaches() {
        let scan = |set: &CredentialPatternSet, text: &str| {
            set.matched_ranges(text)
                .into_iter()
                .map(|(pattern, ranges)| (pattern.id().to_owned(), ranges))
                .collect::<Vec<_>>()
        };
        let compiled = |set: &CredentialPatternSet| {
            set.iter()
                .flat_map(regexes)
                .filter(|regex| regex.compiled.get().is_some())
                .count()
        };
        let set = pattern_set(CredentialPatternProfile::Observation);
        let catalogue = set.iter().flat_map(regexes).count();
        assert_eq!(compiled(&set), 0, "loading compiles no regex");

        let clean = scan(&set, "pub fn alpha() -> u32 { 1 }\n");
        assert_eq!(clean, Vec::new());
        let first_scan = compiled(&set);
        assert!(
            first_scan * 4 < catalogue,
            "the first scan compiled {first_scan} of {catalogue} regexes"
        );
        assert!(
            rule(&set, "github-pat").regex.compiled.get().is_none(),
            "a rule the text does not reach stays uncompiled"
        );

        let token = "ghp_KsY7QwT2mZ4bV9nR6cX1jH8pL3dG5fA0eUwQ";
        let leaked = format!("let token = \"{token}\";\n");
        let start = leaked.find(token).expect("token offset");
        assert!(
            scan(&set, &leaked)
                .iter()
                .any(|(id, ranges)| id == "github-pat"
                    && ranges.len() == 1
                    && ranges[0] == (start..start + token.len())),
            "a lazily compiled rule still detects its credential"
        );
        assert!(set.checked(()).is_ok());
        assert!(
            rule(&set, "github-pat").regex.compiled.get().is_some(),
            "the scan that reaches a rule compiles it"
        );
    }

    /// A regex that does not compile fails the first scan that reaches it, and
    /// every scan of that ruleset after it, with the typed error naming the
    /// rule. A scan that never needed the rule is unaffected.
    #[test]
    fn a_broken_rule_regex_fails_the_scan_that_reaches_it() {
        let compilation = Arc::default();
        let loaded = compile_document(
            "fixture",
            "[[rules]]\nid = 'working'\nregex = '''tok_[a-z]{4}'''\n\
             [[rules]]\nid = 'broken'\nregex = '''('''\nkeywords = ['gated']\n",
            RuleOrigin::Vendored,
            CredentialPatternProfile::Observation,
            &compilation,
        )
        .expect("a broken regex does not fail the load");
        let set =
            CredentialPatternSet::new(loaded, Arc::clone(&compilation)).expect("fixture ruleset");

        let ungated = "tok_abcd";
        assert_eq!(set[0].is_match(ungated).map_err(|_| ()), Ok(true));
        assert_eq!(set[1].is_match(ungated).map_err(|_| ()), Ok(false));
        assert!(set.checked(()).is_ok());

        let gated = "gated tok_abcd";
        let failure = set[1].is_match(gated).expect_err("the broken rule ran");
        assert!(matches!(
            failure,
            CredentialRuleSetError::Regex { document: "fixture", rule_id } if rule_id == "broken"
        ));
        assert!(matches!(
            set.checked(()),
            Err(CredentialRuleSetError::Regex { rule_id, .. }) if rule_id == "broken"
        ));
        assert!(
            set[0].is_match(ungated).is_err(),
            "a ruleset with a failed regex fails every later scan"
        );
    }

    #[test]
    fn entropy_thresholds_saturate_rather_than_wrap() {
        assert_eq!(entropy_threshold_per_mille(3.5), 3_500);
        assert_eq!(entropy_threshold_per_mille(-1.0), 0);
        assert_eq!(entropy_threshold_per_mille(f64::NAN), 0);
        assert_eq!(entropy_threshold_per_mille(f64::MAX), u32::MAX);
    }

    /// The RE2 translation must preserve real quantifiers, rescue the literal
    /// braces upstream's placeholders are written with, and give `\w` its RE2
    /// meaning both inside and outside a character class.
    #[test]
    fn re2_translation_preserves_meaning() {
        for untouched in [r"[A-Z]{16}", r"sk-[A-Za-z0-9_-]{20,}", r"plain"] {
            assert_eq!(re2_compatible_regex(untouched), untouched);
        }

        // Word boundaries take RE2's ASCII meaning: a non-ASCII letter is not a
        // word character, so `key` sits on a boundary after `é`. Rust's own
        // Unicode `\b` disagrees, and is also what forces the PikeVM on any
        // non-ASCII haystack. Inside a class `\b` is a backspace and is left alone.
        let ascii_boundary = Regex::new(&re2_compatible_regex(r"\bkey\b")).unwrap();
        assert!(ascii_boundary.is_match("ékey="));
        assert!(!Regex::new(r"\bkey\b").unwrap().is_match("ékey="));
        assert!(!ascii_boundary.is_match("mykey="));
        assert_eq!(re2_compatible_regex(r"[\b]"), r"[\b]");

        assert_eq!(
            re2_compatible_regex(r"^\$(?:\d+|{\d+})$"),
            r"^\$(?:\d+|\{\d+})$"
        );
        // An already-escaped brace must not be escaped twice.
        assert_eq!(re2_compatible_regex(r"\{literal}"), r"\{literal}");

        // `\w` expands to a class outside one, and to bare members inside one.
        assert_eq!(re2_compatible_regex(r"\w+"), "[0-9A-Za-z_]+");
        assert_eq!(
            re2_compatible_regex(r"[\w.-]{0,50}?"),
            "[0-9A-Za-z_.-]{0,50}?"
        );
        assert_eq!(re2_compatible_regex(r"[^\w]"), "[^0-9A-Za-z_]");

        assert!(Regex::new(&re2_compatible_regex(r"^\$(?:\d+|{\d+})$")).is_ok());
    }

    /// The size limit this avoids is not hypothetical: Rust's Unicode-aware
    /// `\w` repeated over a wide bound is what pushed three upstream rules past
    /// the 10 MB program limit before the translation gave `\w` its RE2 meaning.
    #[test]
    fn wide_word_repetitions_compile_within_the_default_program_limit() {
        let upstream = r"pypi-AgEIcHlwaS5vcmc[\w-]{50,1000}";
        assert!(Regex::new(upstream).is_err_and(|error| error.size_limit().is_some()));
        let translated = Regex::new(&re2_compatible_regex(upstream)).unwrap();
        let token = format!("pypi-AgEIcHlwaS5vcmc{}", "aZ_9-".repeat(12));
        assert_eq!(
            translated.find(&token).map(|found| &token[found.range()]),
            Some(token.as_str())
        );
        assert_eq!(translated.find("pypi-AgEIcHlwaS5vcmcshort"), None);
    }

    /// Upstream keywords are a precondition, not a hint. `sourcegraph-access-token`
    /// accepts a bare 40-character hex string, which is every git SHA, and is
    /// only safe because it never runs without its keyword nearby.
    #[test]
    fn keywords_gate_rules_that_would_otherwise_match_digests() {
        let compiled = patterns(CredentialPatternProfile::Observation);
        let sourcegraph = rule(&compiled, "sourcegraph-access-token");

        assert!(!matches(
            sourcegraph,
            "commit 3bc562b8a1f0d9e7c6b5a4d3e2f1a0b9c8d7e6f5"
        ));
        assert!(matches(
            sourcegraph,
            "sourcegraph token 3bc562b8a1f0d9e7c6b5a4d3e2f1a0b9c8d7e6f5"
        ));
    }

    /// `redact_text` calls `ranges` directly, never `is_match`, so the
    /// keyword gate has to be enforced inside `ranges` itself, not just in
    /// `is_match`, or a bare git SHA gets redacted (and, via
    /// `redact_sensitive_values`, can quarantine whole records keyed by
    /// commit ids) without its keyword precondition ever holding.
    #[test]
    fn keywords_gate_ranges_directly_not_only_is_match() {
        let compiled = patterns(CredentialPatternProfile::Observation);
        let sourcegraph = rule(&compiled, "sourcegraph-access-token");

        assert_eq!(
            sourcegraph.ranges("commit 3bc562b8a1f0d9e7c6b5a4d3e2f1a0b9c8d7e6f5"),
            Vec::<Range<usize>>::new()
        );
        assert_eq!(
            sourcegraph.ranges("sourcegraph token 3bc562b8a1f0d9e7c6b5a4d3e2f1a0b9c8d7e6f5"),
            vec![18..58]
        );
    }

    #[test]
    fn combined_keyword_matcher_preserves_ascii_gate_parity_on_overlap() {
        let compiled = pattern_set(CredentialPatternProfile::Observation);
        let source = "sourcegraph sourceGRAPH sgP_\u{212A}ey";

        let expected = compiled
            .iter()
            .map(|pattern| pattern.keywords_present(source))
            .collect::<Vec<_>>();

        assert_eq!(compiled.keyword_presence(source), expected);
    }

    #[test]
    fn combined_keyword_matcher_uses_one_authority_for_a_large_no_match_source() {
        let compiled = pattern_set(CredentialPatternProfile::Observation);
        let source = "\0".repeat(8 * 1024 * 1024);

        let expected = compiled
            .iter()
            .map(|pattern| pattern.keywords.is_empty())
            .collect::<Vec<_>>();

        assert_eq!(compiled.keyword_presence(&source), expected);
        assert_eq!(
            compiled.keyword_matcher.pattern_count(),
            compiled.unique_keyword_count(),
            "one combined matcher must own every distinct keyword"
        );
    }

    /// `regexTarget` steers the allowlist regexes only. A stopword read from the
    /// match instead of the secret lets the very keyword that triggered a rule
    /// excuse it. "auth" is both this rule's trigger and one of its stopwords.
    #[test]
    fn allowlist_stopwords_read_the_secret_not_the_match() {
        let compiled = patterns(CredentialPatternProfile::Observation);
        let generic = rule(&compiled, "generic-api-key");

        assert!(matches(
            generic,
            r#"let auth = "Zx9Kq2Lm7Pv4Ns8Rt3Wy6Bd1";"#
        ));
        // A stopword inside the secret still excuses it.
        assert!(!matches(
            generic,
            r#"let auth = "Zx9Kq2Lm7swagger4Ns8Rt3Wy6";"#
        ));
    }

    #[test]
    fn allowlist_line_target_reads_the_matching_line() {
        assert_eq!(line_containing("alpha\nbeta\ngamma", 6), "beta");
        assert_eq!(line_containing("alpha", 0), "alpha");
        assert_eq!(line_containing("alpha\nbeta", 9), "beta");
    }

    #[test]
    fn credential_assignments_do_not_claim_rust_type_annotations_or_expressions() {
        let compiled = patterns(CredentialPatternProfile::Observation);
        let assignment = rule(&compiled, "tracedecay-credential-assignment-observation");

        for ordinary_source in [
            "pub token: String,",
            "fn authenticate(token: String) {}",
            "Config { token: String::new() }",
        ] {
            assert!(
                assignment.ranges(ordinary_source).is_empty(),
                "ordinary Rust source must not be redacted: {ordinary_source}"
            );
        }

        assert!(matches(assignment, r#"token: "actual-secret""#));
        assert!(matches(assignment, "token: actual-secret"));
        assert!(matches(assignment, r#"token: Some("actual-secret")"#));
        assert!(matches(assignment, "token: ActualSecret,"));
    }
}
