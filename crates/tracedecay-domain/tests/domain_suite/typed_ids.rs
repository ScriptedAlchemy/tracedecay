//! The typed IDs refuse what Blood refuses, in the words of their families.

use tracedecay_domain::{CodeGenerationId, DomainError, ProjectId, RepositoryId};

/// The rejection boundary is unchanged: empty, untrimmed, control-bearing, and
/// over-long values stay rejected, and a 512-byte value stays accepted.
#[test]
fn identity_families_reject_the_same_values() {
    for bad in ["", " lead", "trail ", "in\tner", "\u{7f}"] {
        let empty = bad.is_empty();
        let domain = |field: &'static str| {
            if empty {
                DomainError::Empty { field }
            } else {
                DomainError::NonCanonical { field }
            }
        };
        assert_eq!(
            ProjectId::new(bad).unwrap_err(),
            domain("ProjectId"),
            "{bad:?}"
        );
        assert_eq!(
            CodeGenerationId::new(bad).unwrap_err(),
            DomainError::NonCanonical {
                field: "CodeGenerationId"
            },
            "{bad:?}"
        );
        assert_eq!(
            RepositoryId::new(bad).unwrap_err(),
            domain("RepositoryId"),
            "{bad:?}"
        );
    }
    let accepted = "x".repeat(512);
    assert_eq!(
        ProjectId::new(accepted.clone())
            .expect("512-byte identity")
            .as_str(),
        accepted
    );
    assert_eq!(
        ProjectId::new("x".repeat(513)).unwrap_err(),
        DomainError::NonCanonical { field: "ProjectId" }
    );
    assert_eq!(
        RepositoryId::new(accepted.clone())
            .expect("512-byte repository id")
            .as_str(),
        accepted
    );
    assert_eq!(
        RepositoryId::new("x".repeat(513)).unwrap_err(),
        DomainError::NonCanonical {
            field: "RepositoryId"
        }
    );
}
