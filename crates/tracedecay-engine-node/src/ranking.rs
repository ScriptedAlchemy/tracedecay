//! Bounded, stateless project-memory ranking on the Node worker pool.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};

use crate::blood;
use crate::{Control, invalid_input};
use napi::bindgen_prelude::{AbortSignal, Array, AsyncTask, FromNapiValue, JsObjectValue, Object};
use napi::{Env, Error, JsString, JsValue, Result, Status, Task};
use napi_derive::napi;

mod inputs;

use inputs::Inputs;

unsafe extern "C" {
    fn td_rank_open() -> usize;
    fn td_rank_close(address: usize);
    fn td_rank_acquire(address: usize, candidates: u32, load: usize, cas: usize) -> u32;
    fn td_rank_release(address: usize, load: usize, cas: usize) -> u32;
}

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
    inputs: Option<Inputs>,
    candidates: usize,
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
    let mut inputs = Inputs::open(candidates.len(), now)?;
    let admission = Admission::acquire(candidates.len())?;
    inputs.query(query, tokens)?;
    for i in 0..candidates.len() {
        let row = candidates
            .get(i)?
            .ok_or_else(|| invalid_input("missing memory ranking candidate"))?;
        inputs.candidate(row)?;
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
            inputs: Some(inputs),
            candidates: candidates.len() as usize,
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
        let count = self.candidates;
        let mut outputs = vec![0.0; count * 5];
        let mut millionths = vec![0; count];
        let state = self
            .inputs
            .take()
            .ok_or_else(|| crate::native_error("ranking inputs already consumed"))?
            .rank(&self.control, &mut outputs, &mut millionths)?;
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
