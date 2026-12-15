//! Install the unpacked workspace dashboard into an isolated test profile.

use std::fs;
use std::path::{Path, PathBuf};

fn copy_directory(source: &Path, target: &Path) {
    fs::create_dir_all(target).unwrap();
    for entry in fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        let path = entry.path();
        let destination = target.join(entry.file_name());
        if path.is_dir() {
            copy_directory(&path, &destination);
        } else {
            fs::copy(path, destination).unwrap();
        }
    }
}

pub fn install_dashboard_package(profile_data_dir: &Path) -> PathBuf {
    let package_dir = profile_data_dir.join("dashboard/node_modules/@tracedecay/dashboard");
    if !package_dir.is_dir() {
        let source = std::env::var_os("TRACEDECAY_DASHBOARD_PACKAGE_DIR")
            .expect("Bazel must supply the workspace dashboard package as a runfile");
        copy_directory(Path::new(&source), &package_dir);
    }
    package_dir
}
