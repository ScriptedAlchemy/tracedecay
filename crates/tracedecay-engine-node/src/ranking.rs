//! Bounded, stateless project-memory ranking on the Node worker pool.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use napi::bindgen_prelude::{AbortSignal, Array, AsyncTask, FromNapiValue, JsObjectValue, Object};
use napi::{Env, Error, JsString, JsValue, Result, Status, Task};
use napi_derive::napi;
use tracedecay_memory_ranking::encoding::HolographicEncoder;
use tracedecay_memory_ranking::scoring::{
    project_memory_combined_score, project_memory_holographic_midpoint,
    project_memory_reinforcement, project_memory_score_millionths,
    project_memory_temporal_decay_ms,
};

use crate::{Control, invalid_input, owned_string};

const MAX_CANDIDATES: u32 = 32;
const MAX_ENTITIES: u32 = 64;
const MAX_TEXT_BYTES: usize = 16_384;
const MAX_BATCH_BYTES: usize = 131_072;
const MAX_IN_FLIGHT: usize = 2;
static IN_FLIGHT: AtomicUsize = AtomicUsize::new(0);

struct Admission;

impl Admission {
    fn acquire() -> Result<Self> {
        IN_FLIGHT
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |n| {
                (n < MAX_IN_FLIGHT).then_some(n + 1)
            })
            .map(|_| Self)
            .map_err(|_| Error::new(Status::QueueFull, "memory ranking capacity reached"))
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
    if !now.is_finite() || candidates.len() > MAX_CANDIDATES {
        return Err(invalid_input("invalid memory ranking batch"));
    }
    let admission = Admission::acquire()?;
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
        let encode = |text: &Text| {
            self.control.checkpoint()?;
            encoder
                .encode_fact(&text.content, &text.entities)
                .map_err(invalid_input)
        };
        let query = encoder
            .prepare_query(&encode(&self.query)?)
            .map_err(invalid_input)?;
        let mut output = Vec::with_capacity(self.candidates.len());
        for candidate in &self.candidates {
            let raw_cosine = encoder
                .query_similarity(&query, &encode(&candidate.text)?)
                .map_err(invalid_input)?;
            let holographic = project_memory_holographic_midpoint(raw_cosine);
            let decay = project_memory_temporal_decay_ms(candidate.updated_at, self.now);
            let score = project_memory_combined_score(
                candidate.fts,
                candidate.jaccard,
                holographic,
                candidate.trust,
                decay,
                candidate.retrieval_count,
            );
            output.push(Evidence {
                raw_cosine,
                holographic,
                decay,
                reinforcement: project_memory_reinforcement(candidate.retrieval_count),
                score,
                score_millionths: project_memory_score_millionths(score),
            });
        }
        Ok(output)
    }

    fn resolve(&mut self, _: Env, output: Self::Output) -> Result<Self::JsValue> {
        self.control.finish()?;
        Ok(output)
    }
}
