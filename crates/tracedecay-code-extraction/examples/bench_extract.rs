//! Times a single-file extraction. Usage: `bazel run //crates/tracedecay-code-extraction:bench_extract -- <file>`.

use std::error::Error;
use std::time::Instant;
use tracedecay_code_extraction::LanguageRegistry;

fn main() -> Result<(), Box<dyn Error>> {
    let path = std::env::args()
        .nth(1)
        .ok_or("usage: bench_extract <file>")?;
    let source = std::fs::read_to_string(&path)?;
    eprintln!(
        "file: {} ({} bytes, {} lines)",
        path,
        source.len(),
        source.lines().count()
    );
    let extractor = LanguageRegistry
        .extractor_for_file(&path)
        .ok_or("no registered extractor for this file type")?;
    let t0 = Instant::now();
    let result = extractor.extract_artifact(&path, &source).result;
    let elapsed = t0.elapsed();
    eprintln!(
        "nodes={} edges={} time={:.3?}",
        result.nodes.len(),
        result.edges.len(),
        elapsed
    );
    Ok(())
}
