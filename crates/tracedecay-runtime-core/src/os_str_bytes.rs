use std::ffi::{OsStr, OsString};

/// A platform-native byte blob could not be restored as an OS string.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NativeOsStrDecodeError {
    /// The durable platform label did not match this runtime's encoding.
    UnsupportedPlatform { platform: String },
    /// Windows UTF-16LE bytes did not contain complete code units.
    OddByteLength,
    /// This platform has no supported native byte representation.
    UnsupportedPlatformRuntime,
}

impl std::fmt::Display for NativeOsStrDecodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnsupportedPlatform { platform } => {
                write!(f, "native OS string belongs to platform '{platform}'")
            }
            Self::OddByteLength => f.write_str("native Windows OS string has an odd byte length"),
            Self::UnsupportedPlatformRuntime => {
                f.write_str("native OS strings are unsupported on this platform")
            }
        }
    }
}

impl std::error::Error for NativeOsStrDecodeError {}

/// Stable label for the byte encoding produced by [`native_os_str_bytes`].
#[must_use]
pub fn native_os_str_platform() -> &'static str {
    #[cfg(unix)]
    {
        "unix-bytes"
    }
    #[cfg(windows)]
    {
        "windows-utf16le"
    }
    #[cfg(not(any(unix, windows)))]
    {
        "rust-os-str"
    }
}

#[cfg(unix)]
pub fn native_os_str_bytes(value: &OsStr) -> Vec<u8> {
    use std::os::unix::ffi::OsStrExt as _;
    value.as_bytes().to_vec()
}

#[cfg(windows)]
pub fn native_os_str_bytes(value: &OsStr) -> Vec<u8> {
    use std::os::windows::ffi::OsStrExt as _;
    value.encode_wide().flat_map(u16::to_le_bytes).collect()
}

#[cfg(not(any(unix, windows)))]
pub fn native_os_str_bytes(value: &OsStr) -> Vec<u8> {
    value.as_encoded_bytes().to_vec()
}

/// Decodes the platform-native byte representation produced by
/// [`native_os_str_bytes`].
///
/// The platform label is part of the durable encoding. A blob written by a
/// different OS must be refused rather than reinterpreted, and Windows byte
/// pairs must be complete UTF-16 code units.
#[cfg_attr(
    windows,
    allow(
        clippy::needless_pass_by_value,
        reason = "Windows borrows the owned BLOB while widening it; the signature still mirrors the database value contract"
    )
)]
pub fn native_os_str_from_bytes(
    platform: &str,
    bytes: Vec<u8>,
) -> Result<OsString, NativeOsStrDecodeError> {
    if platform != native_os_str_platform() {
        return Err(NativeOsStrDecodeError::UnsupportedPlatform {
            platform: platform.to_owned(),
        });
    }

    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStringExt as _;
        Ok(OsString::from_vec(bytes))
    }

    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStringExt as _;
        if !bytes.len().is_multiple_of(2) {
            return Err(NativeOsStrDecodeError::OddByteLength);
        }
        let wide = bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
            .collect::<Vec<_>>();
        Ok(OsString::from_wide(&wide))
    }

    #[cfg(not(any(unix, windows)))]
    {
        let _ = bytes;
        Err(NativeOsStrDecodeError::UnsupportedPlatformRuntime)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn unix_bytes_preserve_non_unicode_values() {
        let original = OsString::from_vec(b"native-\xff-path".to_vec());
        let bytes = native_os_str_bytes(&original);
        let decoded = native_os_str_from_bytes(native_os_str_platform(), bytes).unwrap();
        assert_eq!(decoded, original);
    }

    #[cfg(windows)]
    #[test]
    fn windows_utf16le_preserves_unpaired_surrogates() {
        use std::os::windows::ffi::OsStringExt as _;

        let original = OsString::from_wide(&[u16::from(b'n'), 0xd800, u16::from(b'p')]);
        let bytes = native_os_str_bytes(&original);
        let decoded = native_os_str_from_bytes(native_os_str_platform(), bytes).unwrap();
        assert_eq!(decoded, original);
    }

    #[test]
    fn foreign_platform_labels_are_refused() {
        let error =
            native_os_str_from_bytes("not-a-platform", vec![b'/', b't', b'm', b'p']).unwrap_err();
        assert!(matches!(
            error,
            NativeOsStrDecodeError::UnsupportedPlatform { .. }
        ));
    }

    #[cfg(windows)]
    #[test]
    fn odd_windows_bytes_are_refused() {
        let error =
            native_os_str_from_bytes(native_os_str_platform(), vec![b'a', 0, b'b']).unwrap_err();
        assert_eq!(error, NativeOsStrDecodeError::OddByteLength);
    }
}
