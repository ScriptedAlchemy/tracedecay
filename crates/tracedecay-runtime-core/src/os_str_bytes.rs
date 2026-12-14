use std::ffi::{OsStr, OsString};

#[cfg(unix)]
use std::os::unix::ffi::{OsStrExt as _, OsStringExt as _};
#[cfg(windows)]
use std::os::windows::ffi::{OsStrExt as _, OsStringExt as _};

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum NativeOsStrDecodeError {
    #[error("native OS string belongs to platform '{platform}'")]
    UnsupportedPlatform { platform: String },
    #[error("native Windows OS string has an odd byte length")]
    OddByteLength,
    #[error("native OS strings are unsupported on this platform")]
    UnsupportedPlatformRuntime,
}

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
    value.as_bytes().to_vec()
}

#[cfg(windows)]
pub fn native_os_str_bytes(value: &OsStr) -> Vec<u8> {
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
        Ok(OsString::from_vec(bytes))
    }

    #[cfg(windows)]
    {
        if !bytes.len().is_multiple_of(2) {
            return Err(NativeOsStrDecodeError::OddByteLength);
        }
        let wide = bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|chunk| u16::from_le_bytes(*chunk))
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
    use std::ffi::OsString;
    #[cfg(unix)]
    use std::os::unix::ffi::OsStringExt as _;
    #[cfg(windows)]
    use std::os::windows::ffi::OsStringExt as _;

    use super::{
        NativeOsStrDecodeError, native_os_str_bytes, native_os_str_from_bytes,
        native_os_str_platform,
    };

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
