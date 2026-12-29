//! Typed boundary to Blood's batch symbol-lineage resolver.

use std::collections::HashMap;
use std::hash::Hash;

use super::{
    GenerationSymbolIndexV1, LineageResolutionErrorV1, LineageSymbolRecordV1,
    SymbolLineageCandidateV1,
};

mod decode;
use decode::{Sink, receive};

#[repr(C)]
struct Key {
    identity: u64,
    content: u64,
    group: u64,
    name: u64,
    kind: u64,
    file: u64,
}

unsafe extern "C" {
    fn td_resolve_lineage(
        prior_keys: *const Key,
        prior_len: usize,
        current_keys: *const Key,
        current_len: usize,
        shared: *const u8,
        shared_len: usize,
        context: usize,
        emit: unsafe extern "C" fn(usize, u64, u64, u64, u64, *const u64, usize) -> u32,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

fn contract(message: impl Into<String>) -> LineageResolutionErrorV1 {
    LineageResolutionErrorV1::Contract(message.into())
}

// Each column shares one rank space across both generations. First occurrence
// assigns the rank, so map iteration order and hash collisions cannot affect it.
#[derive(Default)]
struct Ranks<'a> {
    identity: HashMap<&'a str, u64>,
    content: HashMap<&'a str, u64>,
    group: HashMap<(&'a str, &'a str, &'a str), u64>,
    name: HashMap<&'a str, u64>,
    kind: HashMap<&'a str, u64>,
    file: HashMap<&'a str, u64>,
}

fn intern<K: Eq + Hash>(ranks: &mut HashMap<K, u64>, key: K) -> u64 {
    let next = ranks.len() as u64;
    *ranks.entry(key).or_insert(next)
}

impl<'a> Ranks<'a> {
    fn key(&mut self, symbol: &'a LineageSymbolRecordV1) -> Key {
        let group @ (file, name, kind) = symbol.group_key();
        Key {
            identity: intern(&mut self.identity, symbol.identity.as_str()),
            content: intern(&mut self.content, symbol.content_digest.as_str()),
            group: intern(&mut self.group, group),
            name: intern(&mut self.name, name),
            kind: intern(&mut self.kind, kind),
            file: intern(&mut self.file, file),
        }
    }
}

pub(super) fn resolve(
    prior: &GenerationSymbolIndexV1,
    current: &GenerationSymbolIndexV1,
    shared: &[u8],
) -> Result<Vec<SymbolLineageCandidateV1>, LineageResolutionErrorV1> {
    let (prior_keys, current_keys) = {
        let mut ranks = Ranks::default();
        let before = prior
            .symbols
            .iter()
            .map(|row| ranks.key(row))
            .collect::<Vec<_>>();
        let after = current
            .symbols
            .iter()
            .map(|row| ranks.key(row))
            .collect::<Vec<_>>();
        (before, after)
    };
    let mut sink = Sink::new(prior, current, shared);
    // SAFETY: Blood borrows both key arrays and the shared mask synchronously.
    // Each callback has exclusive access to the sink until it returns.
    let (status, trap) = unsafe {
        let status = td_resolve_lineage(
            prior_keys.as_ptr(),
            prior_keys.len(),
            current_keys.as_ptr(),
            current_keys.len(),
            shared.as_ptr(),
            shared.len(),
            std::ptr::from_mut(&mut sink) as usize,
            receive,
        );
        (status, blood_last_trap_code())
    };
    sink.finish(status, trap)
}
