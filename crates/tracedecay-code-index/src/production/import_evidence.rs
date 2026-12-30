use crate::chunks::CodeIndexImportEvidenceV1;

use super::{CodeIndexProductionErrorV1, FileGenerationArtifactsV1, Records};
use std::sync::Arc;

pub(super) fn derive_import_evidence<T>(
    files: &[T],
) -> Result<Arc<Records<CodeIndexImportEvidenceV1>>, CodeIndexProductionErrorV1>
where
    T: AsRef<FileGenerationArtifactsV1>,
{
    let count = files.iter().fold(0usize, |n, file| {
        n.saturating_add(file.as_ref().artifacts.imports.len())
    });
    Records::seal(
        count,
        ordered_imports(files.iter().map(AsRef::as_ref)).map(|(_, _, row)| row.clone()),
        |_| {},
    )
}

pub(super) fn ordered_imports<'a>(
    files: impl Iterator<Item = &'a FileGenerationArtifactsV1>,
) -> impl Iterator<Item = (usize, usize, &'a CodeIndexImportEvidenceV1)> {
    let mut files = files.enumerate().collect::<Vec<_>>();
    files.sort_by(|(_, left), (_, right)| {
        (
            &left.authority.logical_path,
            &left.artifacts.chunks.document.file_occurrence_id,
        )
            .cmp(&(
                &right.authority.logical_path,
                &right.artifacts.chunks.document.file_occurrence_id,
            ))
    });
    files.into_iter().flat_map(|(file_index, file)| {
        file.artifacts
            .imports
            .iter()
            .enumerate()
            .map(move |(ordinal, row)| (file_index, ordinal, row))
    })
}

pub(super) fn validate_import_evidence(
    files: &[&FileGenerationArtifactsV1],
    imports: &[CodeIndexImportEvidenceV1],
) -> Result<(), CodeIndexProductionErrorV1> {
    for file in files {
        file.artifacts
            .validate_generation_import_authority(&file.extraction)
            .map_err(CodeIndexProductionErrorV1::Chunk)?;
        if file
            .artifacts
            .imports
            .iter()
            .any(|row| row.logical_path != file.authority.logical_path)
        {
            return Err(CodeIndexProductionErrorV1::Contract(
                "published import evidence does not match its file authority".to_owned(),
            ));
        }
    }
    if !ordered_imports(files.iter().copied())
        .map(|(_, _, row)| row)
        .eq(imports)
    {
        return Err(CodeIndexProductionErrorV1::Contract(
            "published import aggregate does not match file artifacts".to_owned(),
        ));
    }
    Ok(())
}
