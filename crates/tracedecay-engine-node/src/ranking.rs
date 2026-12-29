//! Bounded, stateless project-memory ranking on the Node worker pool.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};

use crate::blood;
use crate::{Control, invalid_input};
use napi::bindgen_prelude::{AbortSignal, Array, AsyncTask, FromNapiValue, JsObjectValue, Object};
use napi::{Env, Error, JsString, JsValue, Result, Status, Task};
use napi_derive::napi;

#[repr(C)]
#[derive(Clone, Copy)]
struct RankSpan {
    offset: u64,
    length: u64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct RankQuery {
    content: u64,
    entities: u64,
    entity_count: u64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct RankCandidate {
    content: u64,
    entities: u64,
    entity_count: u64,
    count: u64,
    fts: f64,
    jaccard: f64,
    trust: f64,
    updated: f64,
}

unsafe extern "C" {
    fn td_rank_batch(
        text: *const u8,
        text_len: usize,
        spans: *const RankSpan,
        spans_len: usize,
        query: *const RankQuery,
        query_len: usize,
        candidates: *const RankCandidate,
        candidates_len: usize,
        now: f64,
        context: u64,
        check: u64,
        outputs: *mut f64,
        outputs_len: usize,
        millionths: *mut u32,
        millionths_len: usize,
    ) -> u32;
    fn td_rank_open() -> usize;
    fn td_rank_close(address: usize);
    fn td_rank_acquire(address: usize, candidates: u32, load: usize, cas: usize) -> u32;
    fn td_rank_release(address: usize, load: usize, cas: usize) -> u32;
}

const MAX_ENTITIES: u32 = 64;
const MAX_TEXT_BYTES: usize = 16_384;
const MAX_BATCH_BYTES: usize = 131_072;
static ADMISSION: OnceLock<AdmissionCell> = OnceLock::new();

// The process-wide counter lives in a Blood allocation until process exit.
// The cell address is immutable after initialization, so workers share it
// without Rust owning the counter or its acquire/release loops.
struct AdmissionCell(usize);

impl Drop for AdmissionCell {
    fn drop(&mut self) {
        // SAFETY: only unpublished allocations can drop. The winning cell
        // remains in the process-wide OnceLock across Node workers.
        unsafe { td_rank_close(self.0) }
    }
}

fn admission() -> Result<usize> {
    if let Some(cell) = ADMISSION.get() {
        return Ok(cell.0);
    }
    // SAFETY: returns a new zeroed counter, or zero on allocation failure.
    let address = blood::checked(unsafe { td_rank_open() })?;
    if address == 0 {
        return Err(crate::native_error(
            "cannot allocate Blood ranking admission",
        ));
    }
    let candidate = AdmissionCell(address);
    Ok(ADMISSION.get_or_init(move || candidate).0)
}

// Blood lends the initialized counter for exactly one atomic operation. Its
// allocation stays live for the process lifetime, including across workers.
unsafe extern "C" fn load_admission(address: usize) -> u64 {
    // SAFETY: the cell is allocated by td_rank_open and only accessed atomically.
    let cell = unsafe { AtomicU64::from_ptr(address as *mut u64) };
    cell.load(Ordering::Relaxed)
}

unsafe extern "C" fn cas_admission(address: usize, expected: u64, desired: u64) -> u32 {
    // SAFETY: same lifetime and alignment as load_admission.
    let cell = unsafe { AtomicU64::from_ptr(address as *mut u64) };
    u32::from(
        cell.compare_exchange(expected, desired, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok(),
    )
}

struct Admission(usize);

impl Admission {
    fn acquire(candidates: u32) -> Result<Self> {
        let address = admission()?;
        // SAFETY: scalar counts only; Blood owns the retry and capacity decision.
        match blood::checked(unsafe {
            td_rank_acquire(
                address,
                candidates,
                load_admission as *const () as usize,
                cas_admission as *const () as usize,
            )
        })? {
            1 => Ok(Self(address)),
            2 => Err(Error::new(
                Status::QueueFull,
                "memory ranking capacity reached",
            )),
            3 => Err(invalid_input("invalid memory ranking batch")),
            _ => Err(crate::native_error("invalid Blood ranking admission")),
        }
    }
}

impl Drop for Admission {
    fn drop(&mut self) {
        // SAFETY: this permit's release runs once, synchronously, while the
        // process-wide Blood allocation remains live.
        let _ = unsafe {
            td_rank_release(
                self.0,
                load_admission as *const () as usize,
                cas_admission as *const () as usize,
            )
        };
    }
}

fn append_value(
    spans: &mut Vec<RankSpan>,
    blob: &mut Vec<u8>,
    value: JsString<'_>,
    limit: usize,
) -> Result<u64> {
    if value.utf8_len()? > limit {
        return Err(invalid_input("string exceeds its UTF-8 byte limit"));
    }
    let utf8 = value.into_utf8()?;
    let text = utf8.as_str()?;
    let offset = u64::try_from(blob.len())
        .map_err(|_| invalid_input("memory ranking batch is too large"))?;
    let length = u64::try_from(text.len())
        .map_err(|_| invalid_input("memory ranking batch is too large"))?;
    blob.extend_from_slice(text.as_bytes());
    let index = u64::try_from(spans.len())
        .map_err(|_| invalid_input("memory ranking batch is too large"))?;
    spans.push(RankSpan { offset, length });
    Ok(index)
}

// Pack validated strings directly into the blob Blood borrows. The fixed
// per-text allowance is checked before any owned String copy is made.
fn read_text(
    content: JsString<'_>,
    entities: Array<'_>,
    remaining: &mut usize,
    spans: &mut Vec<RankSpan>,
    blob: &mut Vec<u8>,
) -> Result<(u64, u64, u64)> {
    if entities.len() > MAX_ENTITIES {
        return Err(invalid_input("too many memory ranking entities"));
    }
    let limit = MAX_TEXT_BYTES.min(*remaining);
    let start = blob.len();
    let content_index = append_value(spans, blob, content, limit)?;
    let mut bytes = blob.len() - start;
    let entities_index = u64::try_from(spans.len())
        .map_err(|_| invalid_input("memory ranking batch is too large"))?;
    for i in 0..entities.len() {
        let entity: JsString<'_> = entities
            .get(i)?
            .ok_or_else(|| invalid_input("missing memory ranking entity"))?;
        let before = blob.len();
        append_value(spans, blob, entity, limit - bytes)?;
        bytes += blob.len() - before;
    }
    *remaining -= bytes;
    Ok((content_index, entities_index, u64::from(entities.len())))
}

fn read_candidate(
    row: Object<'_>,
    remaining: &mut usize,
    spans: &mut Vec<RankSpan>,
    blob: &mut Vec<u8>,
) -> Result<RankCandidate> {
    let number = |name| -> Result<f64> {
        let value: f64 = row.get_named_property(name)?;
        if !value.is_finite() {
            return Err(invalid_input(format!("{name} must be finite")));
        }
        Ok(value)
    };
    let count = number("retrievalCount")?;
    if !(0.0..=9_007_199_254_740_991.0).contains(&count) || count.fract() != 0.0 {
        return Err(invalid_input(
            "retrievalCount must be a nonnegative safe integer",
        ));
    }
    let content: JsString<'_> = row.get_named_property("content")?;
    let entities: Array<'_> = row.get_named_property("entities")?;
    let (content, entities, entity_count) = read_text(content, entities, remaining, spans, blob)?;
    Ok(RankCandidate {
        content,
        entities,
        entity_count,
        count: count as u64,
        fts: number("fts")?,
        jaccard: number("jaccard")?,
        trust: number("trust")?,
        updated: number("updatedAt")?,
    })
}

#[napi(object, object_from_js = false)]
pub struct Evidence {
    pub raw_cosine: f64,
    pub holographic: f64,
    pub decay: f64,
    pub reinforcement: f64,
    pub score: f64,
    pub score_millionths: u32,
}

pub struct RankJob {
    blob: Vec<u8>,
    spans: Vec<RankSpan>,
    query: RankQuery,
    candidates: Vec<RankCandidate>,
    now: f64,
    control: Arc<Control>,
    _admission: Admission,
}

#[napi(
    ts_args_type = "query: string, tokens: string[], candidates: Array<{ content: string; entities: string[]; trust: number; updatedAt: number; retrievalCount: number; fts: number; jaccard: number }>, now: number, signal?: AbortSignal"
)]
pub fn rank_batch(
    query: JsString<'_>,
    tokens: Array<'_>,
    candidates: Array<'_>,
    now: f64,
    signal: Option<Object<'_>>,
) -> Result<AsyncTask<RankJob>> {
    if !now.is_finite() {
        return Err(invalid_input("invalid memory ranking batch"));
    }
    let admission = Admission::acquire(candidates.len())?;
    let mut remaining = MAX_BATCH_BYTES;
    let mut blob = Vec::new();
    let mut spans = Vec::new();
    let (content, entities, entity_count) =
        read_text(query, tokens, &mut remaining, &mut spans, &mut blob)?;
    let query = RankQuery {
        content,
        entities,
        entity_count,
    };
    let mut rows = Vec::with_capacity(candidates.len() as usize);
    for i in 0..candidates.len() {
        let row = candidates
            .get(i)?
            .ok_or_else(|| invalid_input("missing memory ranking candidate"))?;
        rows.push(read_candidate(row, &mut remaining, &mut spans, &mut blob)?);
    }
    let control = Arc::new(Control::new()?);
    let signal = match signal {
        // Node does not deliver an abort event to listeners attached after cancellation.
        Some(signal) if signal.get_named_property::<bool>("aborted")? => {
            control.cancel()?;
            None
        }
        Some(signal) => {
            let signal = AbortSignal::from_unknown(signal.to_unknown())?;
            let control = Arc::clone(&control);
            signal.on_abort(move || {
                control.request_stop();
            });
            Some(signal)
        }
        None => None,
    };
    Ok(AsyncTask::with_optional_signal(
        RankJob {
            blob,
            spans,
            query,
            candidates: rows,
            now,
            control,
            _admission: admission,
        },
        signal,
    ))
}

impl Task for RankJob {
    type Output = Vec<Evidence>;
    type JsValue = Vec<Evidence>;

    fn compute(&mut self) -> Result<Self::Output> {
        self.control.checkpoint()?;
        let count = self.candidates.len();
        let mut outputs = vec![0.0; count * 5];
        let mut millionths = vec![0; count];
        let query = [self.query];
        // SAFETY: every slice is live for the synchronous call, the control
        // reference is borrowed until Blood returns, and Blood writes only
        // its disjoint output buffers.
        let state = blood::checked(unsafe {
            td_rank_batch(
                self.blob.as_ptr(),
                self.blob.len(),
                self.spans.as_ptr(),
                self.spans.len(),
                query.as_ptr(),
                query.len(),
                self.candidates.as_ptr(),
                self.candidates.len(),
                self.now,
                Arc::as_ptr(&self.control) as u64,
                blood::check_control as *const () as u64,
                outputs.as_mut_ptr(),
                outputs.len(),
                millionths.as_mut_ptr(),
                millionths.len(),
            )
        })?;
        match state {
            1 => (),
            2 => {
                self.control.checkpoint()?;
                return Err(crate::native_error("Blood ranking batch was interrupted"));
            }
            3 => return Err(invalid_input("invalid memory ranking batch")),
            _ => return Err(crate::native_error("Blood ranking batch failed")),
        }
        let mut output = Vec::with_capacity(count);
        for (index, values) in outputs.as_chunks::<5>().0.iter().enumerate() {
            output.push(Evidence {
                raw_cosine: values[0],
                holographic: values[1],
                decay: values[2],
                reinforcement: values[3],
                score: values[4],
                score_millionths: millionths[index],
            });
        }
        Ok(output)
    }

    fn resolve(&mut self, _: Env, output: Self::Output) -> Result<Self::JsValue> {
        self.control.finish_ranking()?;
        Ok(output)
    }
}
