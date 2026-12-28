//! Bounded, stateless project-memory ranking on the Node worker pool.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use crate::blood;
use crate::{Control, invalid_input, owned_string};
use napi::bindgen_prelude::{AbortSignal, Array, AsyncTask, FromNapiValue, JsObjectValue, Object};
use napi::{Env, Error, JsString, JsValue, Result, Status, Task};
use napi_derive::napi;
use tracedecay_memory_ranking::encoding::{HolographicEncoder, HolographicQueryVector};

unsafe extern "C" {
    fn td_rank_batch(
        inputs: *const f64,
        inputs_len: usize,
        counts: *const u64,
        counts_len: usize,
        now: f64,
        context: u64,
        cosine: u64,
        outputs: *mut f64,
        outputs_len: usize,
        millionths: *mut u32,
        millionths_len: usize,
    ) -> u32;
}

const MAX_ENTITIES: u32 = 64;
const MAX_TEXT_BYTES: usize = 16_384;
const MAX_BATCH_BYTES: usize = 131_072;
static IN_FLIGHT: AtomicUsize = AtomicUsize::new(0);

struct Admission;

impl Admission {
    fn acquire(candidates: u32) -> Result<Self> {
        let mut current = IN_FLIGHT.load(Ordering::Relaxed);
        loop {
            // SAFETY: scalar counts only. CAS ties admission to this exact observation.
            match blood::checked(unsafe { blood::td_permit(current as u64, candidates) })? {
                1 => (),
                2 => {
                    return Err(Error::new(
                        Status::QueueFull,
                        "memory ranking capacity reached",
                    ));
                }
                3 => return Err(invalid_input("invalid memory ranking batch")),
                _ => return Err(crate::native_error("invalid Blood ranking admission")),
            }
            match IN_FLIGHT.compare_exchange(
                current,
                current + 1,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => return Ok(Self),
                Err(observed) => current = observed,
            }
        }
    }
}

impl Drop for Admission {
    fn drop(&mut self) {
        IN_FLIGHT.fetch_sub(1, Ordering::Relaxed);
    }
}

struct Text {
    content: String,
    entities: Vec<String>,
}

impl Text {
    // Check the remaining UTF-8 allowance before allocating each owned string.
    fn read(content: JsString<'_>, entities: Array<'_>, remaining: &mut usize) -> Result<Self> {
        if entities.len() > MAX_ENTITIES {
            return Err(invalid_input("too many memory ranking entities"));
        }
        let limit = MAX_TEXT_BYTES.min(*remaining);
        let content = owned_string(content, limit)?;
        let mut bytes = content.len();
        let mut values = Vec::with_capacity(entities.len() as usize);
        for i in 0..entities.len() {
            let entity = entities
                .get(i)?
                .ok_or_else(|| invalid_input("missing memory ranking entity"))?;
            let value = owned_string(entity, limit - bytes)?;
            bytes += value.len();
            values.push(value);
        }
        *remaining -= bytes;
        Ok(Self {
            content,
            entities: values,
        })
    }
}

struct Candidate {
    text: Text,
    fts: f64,
    jaccard: f64,
    trust: f64,
    updated_at: f64,
    retrieval_count: u64,
}

impl Candidate {
    fn read(row: Object<'_>, remaining: &mut usize) -> Result<Self> {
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
        Ok(Self {
            text: Text::read(
                row.get_named_property("content")?,
                row.get_named_property("entities")?,
                remaining,
            )?,
            fts: number("fts")?,
            jaccard: number("jaccard")?,
            trust: number("trust")?,
            updated_at: number("updatedAt")?,
            retrieval_count: count as u64,
        })
    }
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
    query: Text,
    candidates: Vec<Candidate>,
    now: f64,
    control: Arc<Control>,
    _admission: Admission,
}

struct CosineCursor<'a> {
    encoder: HolographicEncoder,
    query: HolographicQueryVector,
    candidates: &'a [Candidate],
    control: &'a Control,
    error: Option<Error>,
}

unsafe extern "C" fn cosine(context: u64, candidate: u32, output: *mut f64, len: usize) -> u32 {
    // SAFETY: td_rank_batch invokes this callback synchronously with the
    // cursor supplied by compute, and Blood provides one disjoint f64 slot.
    let cursor = unsafe { &mut *(context as *mut CosineCursor<'_>) };
    if len != 1 || output.is_null() {
        cursor.error = Some(crate::native_error(
            "invalid MAP-C similarity callback buffer",
        ));
        return 0;
    }
    if let Err(error) = cursor.control.checkpoint() {
        cursor.error = Some(error);
        return 0;
    }
    let Some(candidate) = cursor.candidates.get(candidate as usize) else {
        cursor.error = Some(invalid_input("invalid memory ranking candidate"));
        return 0;
    };
    let encoded = match cursor
        .encoder
        .encode_fact(&candidate.text.content, &candidate.text.entities)
    {
        Ok(encoded) => encoded,
        Err(error) => {
            cursor.error = Some(invalid_input(error));
            return 0;
        }
    };
    let similarity = match cursor.encoder.query_similarity(&cursor.query, &encoded) {
        Ok(similarity) => similarity,
        Err(error) => {
            cursor.error = Some(invalid_input(error));
            return 0;
        }
    };
    // SAFETY: len is checked above and the pointer is a callback-local slot.
    unsafe { output.write(similarity) };
    1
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
    let query = Text::read(query, tokens, &mut remaining)?;
    let mut rows = Vec::with_capacity(candidates.len() as usize);
    for i in 0..candidates.len() {
        let row = candidates
            .get(i)?
            .ok_or_else(|| invalid_input("missing memory ranking candidate"))?;
        rows.push(Candidate::read(row, &mut remaining)?);
    }
    let control = Arc::new(Control::new());
    let signal = match signal {
        // Node does not deliver an abort event to listeners attached after cancellation.
        Some(signal) if signal.get_named_property::<bool>("aborted")? => {
            control.cancel();
            None
        }
        Some(signal) => {
            let signal = AbortSignal::from_unknown(signal.to_unknown())?;
            let control = Arc::clone(&control);
            signal.on_abort(move || {
                control.cancel();
            });
            Some(signal)
        }
        None => None,
    };
    Ok(AsyncTask::with_optional_signal(
        RankJob {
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
        let encoder = HolographicEncoder::new();
        self.control.checkpoint()?;
        let query = encoder
            .encode_fact(&self.query.content, &self.query.entities)
            .map_err(invalid_input)?;
        let query = encoder.prepare_query(&query).map_err(invalid_input)?;
        let count = self.candidates.len();
        let mut inputs = Vec::with_capacity(count * 4);
        let mut counts = Vec::with_capacity(count);
        for candidate in &self.candidates {
            inputs.extend_from_slice(&[
                candidate.fts,
                candidate.jaccard,
                candidate.trust,
                candidate.updated_at,
            ]);
            counts.push(candidate.retrieval_count);
        }
        let mut outputs = vec![0.0; count * 5];
        let mut millionths = vec![0; count];
        let mut cursor = CosineCursor {
            encoder,
            query,
            candidates: &self.candidates,
            control: &self.control,
            error: None,
        };
        // SAFETY: every slice is live for the synchronous call, the callback
        // context is stack-local, and Blood writes only its disjoint outputs.
        let state = blood::checked(unsafe {
            td_rank_batch(
                inputs.as_ptr(),
                inputs.len(),
                counts.as_ptr(),
                counts.len(),
                self.now,
                std::ptr::from_mut(&mut cursor) as u64,
                cosine as *const () as u64,
                outputs.as_mut_ptr(),
                outputs.len(),
                millionths.as_mut_ptr(),
                millionths.len(),
            )
        })?;
        if let Some(error) = cursor.error {
            return Err(error);
        }
        if state != 1 {
            return Err(crate::native_error("Blood ranking batch failed"));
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
        self.control.finish(Ok(output))
    }
}
