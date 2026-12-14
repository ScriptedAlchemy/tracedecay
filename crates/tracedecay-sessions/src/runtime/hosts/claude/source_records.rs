use std::path::{Path, PathBuf};

use crate::runtime::source::{RawJsonlFrame, RawJsonlFrameReader};
use serde_json::Value;
use tracedecay_domain::ObservationOrderingDomainV1;
use tracedecay_privacy::{MAX_OBSERVATION_RECORD_BYTES, parse_observation_record_v1};

use super::CWD_PROBE_LINES;

pub(super) fn native_cwd(record: &Value) -> Option<PathBuf> {
    record
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
}

pub fn transcript_cwd(path: &Path) -> Option<PathBuf> {
    let file = std::fs::File::open(path).ok()?;
    let reader = std::io::BufReader::new(file);
    let mut frames = RawJsonlFrameReader::new(reader, MAX_OBSERVATION_RECORD_BYTES);
    let mut offset = 0_u64;
    for _ in 0..CWD_PROBE_LINES {
        let byte_len = match frames.next_frame().ok()? {
            RawJsonlFrame::Eof
            | RawJsonlFrame::Partial { .. }
            | RawJsonlFrame::Oversized { .. }
            | RawJsonlFrame::BudgetExhausted { .. } => return None,
            RawJsonlFrame::Complete { byte_len } => byte_len,
        };
        let end_offset = offset.checked_add(byte_len)?;
        let record = frames.record();
        if record.iter().all(u8::is_ascii_whitespace) {
            offset = end_offset;
            continue;
        }
        let range = tracedecay_domain::ObservationSourceRangeV1::new(offset, end_offset).ok()?;
        if let Ok(parsed) =
            parse_observation_record_v1(record, range, ObservationOrderingDomainV1::FileBytes)
            && let Some(cwd) = native_cwd(parsed.value())
        {
            return Some(cwd);
        }
        offset = end_offset;
    }
    None
}
