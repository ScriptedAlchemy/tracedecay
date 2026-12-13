//! Strict `Content-Length` framing as the stdio bridge and the analyzer
//! client use it: one blocking reader over a dedicated thread's source.

use std::io::{self, Cursor, Read};

use tracedecay_daemon_protocol::MAX_LSP_FRAME_BYTES;
use tracedecay_lsp::{
    AsyncContentLengthError, ContentLengthCodec, ContentLengthCodecError, ContentLengthFrameReader,
    MAX_LSP_HEADER_BYTES,
};

fn read_all(
    steps: impl IntoIterator<Item = io::Result<Vec<u8>>>,
    observed: &mut Vec<bool>,
) -> Vec<Result<Vec<u8>, AsyncContentLengthError>> {
    let mut steps = steps.into_iter();
    let mut current = Cursor::new(Vec::new());
    let mut reader = ContentLengthFrameReader::new(
        |chunk| {
            if current.position() == current.get_ref().len() as u64 {
                let Some(step) = steps.next() else {
                    return Ok(0);
                };
                current = Cursor::new(step?);
            }
            current.read(chunk)
        },
        |partial| observed.push(partial),
    );
    std::iter::from_fn(|| reader.next_frame()).collect()
}

/// The frames, when every outcome is a frame.
fn frames(outcomes: Vec<Result<Vec<u8>, AsyncContentLengthError>>) -> Vec<Vec<u8>> {
    outcomes
        .into_iter()
        .map(|outcome| outcome.expect("frame"))
        .collect()
}

#[test]
fn reader_preserves_opaque_bytes_split_across_reads_and_separates_back_to_back_frames() {
    let payload = b"\0not-json\r\n\xff";
    let mut wire = ContentLengthCodec::encode(payload).expect("encode opaque payload");
    wire.extend(ContentLengthCodec::encode(b"{}").expect("encode second frame"));
    let split = wire.chunks(3).map(|chunk| Ok(chunk.to_vec()));

    assert_eq!(
        frames(read_all(split, &mut Vec::new())),
        vec![payload.to_vec(), b"{}".to_vec()]
    );
}

#[test]
fn reader_accepts_a_frame_of_exactly_the_frame_cap() {
    let payload = vec![b'x'; MAX_LSP_FRAME_BYTES];
    let wire = ContentLengthCodec::encode(&payload).expect("encode exact cap");

    assert_eq!(frames(read_all([Ok(wire)], &mut Vec::new())), vec![payload]);
}

#[test]
fn reader_retries_a_read_interrupted_by_a_signal() {
    let wire = ContentLengthCodec::encode(b"{\"id\":1}").expect("encode");
    let steps = [
        Err(io::Error::new(io::ErrorKind::Interrupted, "signal")),
        Ok(wire),
    ];

    assert_eq!(
        frames(read_all(steps, &mut Vec::new())),
        vec![b"{\"id\":1}".to_vec()]
    );
}

#[test]
fn reader_rejects_an_oversized_header_then_ends() {
    let mut oversized_header = b"Content-Length: 2\r\n".to_vec();
    oversized_header.extend(std::iter::repeat_n(b'a', MAX_LSP_HEADER_BYTES));
    let outcomes = read_all([Ok(oversized_header)], &mut Vec::new());
    assert!(
        matches!(
            outcomes.as_slice(),
            [Err(AsyncContentLengthError::Codec(
                ContentLengthCodecError::HeaderTooLarge {
                    limit: MAX_LSP_HEADER_BYTES,
                }
            ))]
        ),
        "{outcomes:?}"
    );
}

#[test]
fn reader_reports_a_frame_truncated_by_eof() {
    let outcomes = read_all(
        [Ok(b"Content-Length: 9\r\n\r\n{\"id\"".to_vec())],
        &mut Vec::new(),
    );

    assert!(matches!(
        outcomes.as_slice(),
        [Err(AsyncContentLengthError::Codec(
            ContentLengthCodecError::UnexpectedEof
        ))]
    ));
}

#[test]
fn reader_surfaces_a_source_error_once_then_ends() {
    let outcomes = read_all(
        [Err(io::Error::new(io::ErrorKind::BrokenPipe, "closed"))],
        &mut Vec::new(),
    );

    assert!(matches!(
        outcomes.as_slice(),
        [Err(AsyncContentLengthError::Io(error))] if error.kind() == io::ErrorKind::BrokenPipe
    ));
}

#[test]
fn reader_reports_an_idle_source_then_a_held_partial_frame() {
    let mut idle = Vec::new();
    assert!(read_all([], &mut idle).is_empty());
    assert_eq!(idle.as_slice(), [false]);

    let mut partial = Vec::new();
    let outcomes = read_all([Ok(b"Content-Length: 2\r\n\r\n{".to_vec())], &mut partial);
    assert!(matches!(
        outcomes.as_slice(),
        [Err(AsyncContentLengthError::Codec(
            ContentLengthCodecError::UnexpectedEof
        ))]
    ));
    // Reported idle before the first read, then holding a frame before the
    // read that met EOF.
    assert_eq!(partial.as_slice(), [false, true, true]);
}

/// A finished envelope must not look held: the analyzer's deadline poll reads
/// this flag to tell an idle pipe from a partial frame, so a stale `true`
/// would report a timeout for a source that is merely quiet.
#[test]
fn reader_clears_the_held_frame_flag_once_a_frame_completes() {
    let wire = ContentLengthCodec::encode(b"{}").expect("encode");
    let mut seen = Vec::new();
    assert_eq!(
        frames(read_all([Ok(wire)], &mut seen)),
        vec![b"{}".to_vec()]
    );

    assert_eq!(seen.last(), Some(&false), "{seen:?}");
}

#[test]
fn encoder_emits_the_strict_envelope_and_refuses_an_oversized_frame() {
    let encoded = ContentLengthCodec::encode(b"{}").expect("encode");
    assert_eq!(encoded.as_slice(), b"Content-Length: 2\r\n\r\n{}");

    assert_eq!(
        ContentLengthCodec::encode(&vec![b'x'; MAX_LSP_FRAME_BYTES + 1]),
        Err(ContentLengthCodecError::FrameTooLarge {
            size: MAX_LSP_FRAME_BYTES + 1,
            limit: MAX_LSP_FRAME_BYTES,
        })
    );
}
