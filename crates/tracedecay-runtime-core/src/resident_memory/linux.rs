//! Fresh Linux process samples through a bounded set of retained input files.

use std::collections::BTreeMap;
use std::fs::{File, Metadata};
use std::io::{Read, Seek, SeekFrom};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};

use super::{
    CGROUP_V2_ROOT_V1, PROC_SELF_CGROUP_V1, ProcessResidentSampleV1, cgroup_headroom_bytes_v1,
    process_resident_sample_from_status_v1,
};

const PROC_SELF_STATUS_V1: &str = "/proc/self/status";

/// Retention, not an ancestry or admission limit. This accommodates the two
/// process inputs and four controls for fifteen ancestors without allowing an
/// arbitrarily deep hierarchy to consume the daemon's descriptor table.
/// Every additional input is still read freshly, then closed.
const MAX_PROCESS_SAMPLE_HANDLES_V1: usize = 64;

struct RetainedInputV1 {
    file: File,
    device: u64,
    inode: u64,
}

impl RetainedInputV1 {
    fn names(&self, metadata: &Metadata) -> bool {
        self.device == metadata.dev() && self.inode == metadata.ino()
    }
}

/// Only successfully read inputs from this sample survive into the next one.
/// A cgroup move, an unlimited control, or unavailable membership consequently
/// releases the old inputs without keeping a second hierarchy or a negative cache.
#[derive(Default)]
pub(super) struct KernelInputReadPassV1 {
    previous: BTreeMap<PathBuf, RetainedInputV1>,
    retained: BTreeMap<PathBuf, RetainedInputV1>,
    open_attempts: u64,
}

impl KernelInputReadPassV1 {
    pub(super) fn read<T>(
        &mut self,
        path: &Path,
        parse: impl FnOnce(&str) -> Option<T>,
    ) -> Option<T> {
        let held = self
            .previous
            .remove(path)
            .or_else(|| self.retained.remove(path));
        let named = std::fs::metadata(path).ok()?;
        let mut input = match held.filter(|input| input.names(&named)) {
            Some(input) => input,
            None => {
                self.open_attempts = self.open_attempts.saturating_add(1);
                let file = File::open(path).ok()?;
                let opened = file.metadata().ok()?;
                let input = RetainedInputV1 {
                    file,
                    device: opened.dev(),
                    inode: opened.ino(),
                };
                if !input.names(&named) {
                    return None;
                }
                input
            }
        };
        // procfs seq_file readers must rewind even when a previous read reached
        // EOF: retaining the descriptor must never retain a kernel sample.
        input.file.seek(SeekFrom::Start(0)).ok()?;
        let mut text = String::new();
        input.file.read_to_string(&mut text).ok()?;
        let value = parse(&text)?;
        if self.retained.len() < MAX_PROCESS_SAMPLE_HANDLES_V1 {
            self.retained.insert(path.to_path_buf(), input);
        }
        Some(value)
    }
}

#[derive(Default)]
struct LinuxResidentMemoryInputsV1 {
    retained: BTreeMap<PathBuf, RetainedInputV1>,
    process_id: u32,
    open_attempts: u64,
}

impl LinuxResidentMemoryInputsV1 {
    fn sample(
        &mut self,
        status: &Path,
        membership: &Path,
        cgroup_root: &Path,
    ) -> Option<ProcessResidentSampleV1> {
        let process_id = std::process::id();
        if self.process_id != process_id {
            self.retained.clear();
            self.process_id = process_id;
        }
        let mut pass = KernelInputReadPassV1 {
            previous: std::mem::take(&mut self.retained),
            ..KernelInputReadPassV1::default()
        };
        let sample = (|| {
            let mut sample = pass.read(status, process_resident_sample_from_status_v1)?;
            sample.cgroup_headroom_bytes =
                cgroup_headroom_bytes_v1(membership, cgroup_root, &mut pass);
            Some(sample)
        })();
        let open_attempts = pass.open_attempts;
        self.retained = std::mem::take(&mut pass.retained);
        // Close all obsolete inputs before returning. During a pass, the old
        // and new sets each have at most the retention bound, plus one input.
        drop(pass);
        self.open_attempts = self.open_attempts.saturating_add(open_attempts);
        tracing::trace!(
            file_open_attempts = open_attempts,
            retained_input_files = self.retained.len(),
            "read fresh process resident-memory inputs"
        );
        sample
    }
}

fn locked_inputs_v1(
    owner: &Mutex<LinuxResidentMemoryInputsV1>,
) -> MutexGuard<'_, LinuxResidentMemoryInputsV1> {
    match owner.lock() {
        Ok(inputs) => inputs,
        Err(poisoned) => {
            let mut inputs = poisoned.into_inner();
            *inputs = LinuxResidentMemoryInputsV1::default();
            owner.clear_poison();
            inputs
        }
    }
}

pub(super) fn sampled_process_resident_v1() -> Option<ProcessResidentSampleV1> {
    static INPUTS: OnceLock<Mutex<LinuxResidentMemoryInputsV1>> = OnceLock::new();
    let owner = INPUTS.get_or_init(|| Mutex::new(LinuxResidentMemoryInputsV1::default()));
    let mut inputs = locked_inputs_v1(owner);
    inputs.sample(
        Path::new(PROC_SELF_STATUS_V1),
        Path::new(PROC_SELF_CGROUP_V1),
        Path::new(CGROUP_V2_ROOT_V1),
    )
    // The guard ends here, before the caller publishes pressure or invokes a
    // reclaimer that may take another sample.
}

#[cfg(test)]
mod tests {
    use std::fmt::Write;
    use std::fs;
    use std::num::NonZeroU64;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    use tempfile::TempDir;

    use super::super::{
        ProcessResidentMemoryV1, ProcessResidentSampleV1, ResidentMemoryAdmissionFailureV1,
        ResidentMemoryComponentIdV1, ResidentMemoryPressureV1,
    };
    use super::{
        CGROUP_V2_ROOT_V1, LinuxResidentMemoryInputsV1, MAX_PROCESS_SAMPLE_HANDLES_V1,
        PROC_SELF_STATUS_V1, locked_inputs_v1,
    };

    const MIB: u64 = 1024 * 1024;
    const STATUS: &str = "VmRSS: 5120 kB\nRssAnon: 2048 kB\nRssShmem: 1024 kB\nVmSwap: 512 kB\n";

    struct Fixture {
        _directory: TempDir,
        status: PathBuf,
        membership: PathBuf,
        root: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let directory = TempDir::new().unwrap();
            let status = directory.path().join("status");
            let membership = directory.path().join("cgroup");
            let root = directory.path().join("hierarchy");
            fs::create_dir_all(&root).unwrap();
            fs::write(&status, STATUS).unwrap();
            fs::write(&membership, "0::/first\n").unwrap();
            fs::write(root.join("memory.max"), "max\n").unwrap();
            let fixture = Self {
                _directory: directory,
                status,
                membership,
                root,
            };
            fixture.group("first", 128 * MIB, 16 * MIB, 4 * MIB, 2 * MIB);
            fixture
        }

        fn group(&self, relative: &str, limit: u64, current: u64, inactive: u64, swap: u64) {
            let directory = self.root.join(relative);
            fs::create_dir_all(&directory).unwrap();
            for (name, content) in [
                ("memory.max", limit.to_string()),
                ("memory.current", current.to_string()),
                ("memory.stat", format!("inactive_file {inactive}\n")),
                ("memory.swap.current", swap.to_string()),
            ] {
                fs::write(directory.join(name), content).unwrap();
            }
        }

        fn sample(&self, inputs: &mut LinuxResidentMemoryInputsV1) -> ProcessResidentSampleV1 {
            inputs
                .sample(&self.status, &self.membership, &self.root)
                .expect("process inputs")
        }
    }

    fn admission(
        fixture: Arc<Fixture>,
    ) -> (
        Arc<Mutex<LinuxResidentMemoryInputsV1>>,
        Arc<ProcessResidentMemoryV1>,
    ) {
        let inputs = Arc::new(Mutex::new(LinuxResidentMemoryInputsV1::default()));
        let sampled_inputs = Arc::clone(&inputs);
        let limit = NonZeroU64::new(128 * MIB).unwrap();
        let pressure = Arc::new(ResidentMemoryPressureV1::with_sampler(
            limit,
            Arc::new(move || {
                locked_inputs_v1(&sampled_inputs).sample(
                    &fixture.status,
                    &fixture.membership,
                    &fixture.root,
                )
            }),
        ));
        (
            inputs,
            Arc::new(ProcessResidentMemoryV1::with_pressure(limit, pressure)),
        )
    }

    #[test]
    fn repeated_fresh_samples_keep_the_input_open_count_bounded() {
        let fixture = Fixture::new();
        let mut retained = LinuxResidentMemoryInputsV1::default();
        let mut reopened_attempts = 0;
        for index in 0..32 {
            fs::write(
                &fixture.status,
                format!(
                    "VmRSS: 5120 kB\nRssAnon: {} kB\nRssShmem: 1024 kB\nVmSwap: 512 kB\n",
                    2048 + index,
                ),
            )
            .unwrap();
            fs::write(
                fixture.root.join("first/memory.current"),
                ((16 + index) * MIB).to_string(),
            )
            .unwrap();
            let sample = fixture.sample(&mut retained);
            let mut reopened = LinuxResidentMemoryInputsV1::default();
            assert_eq!(sample, fixture.sample(&mut reopened));
            reopened_attempts += reopened.open_attempts;
            assert_eq!(sample.unreclaimable_bytes, (3072 + index) * 1024);
        }
        // One finite cgroup, its unlimited root, and the two process inputs.
        // The counter advances at File::open itself, including failed attempts.
        assert_eq!(reopened_attempts, 224);
        assert_eq!(retained.open_attempts, 7);
        assert_eq!(retained.retained.len(), 7);
    }

    #[test]
    fn same_size_and_timestamp_replacement_rebinds_the_input() {
        let fixture = Fixture::new();
        let mut inputs = LinuxResidentMemoryInputsV1::default();
        assert_eq!(
            fixture.sample(&mut inputs).cgroup_headroom_bytes,
            Some(114 * MIB)
        );
        let opened = inputs.open_attempts;
        let current = fixture.root.join("first/memory.current");
        let previous = fs::metadata(&current).unwrap();
        let replacement = fixture.root.join("first/replacement-current");
        fs::write(&replacement, (14 * MIB).to_string()).unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&replacement)
            .unwrap()
            .set_modified(previous.modified().unwrap())
            .unwrap();
        fs::rename(&replacement, &current).unwrap();
        let replaced = fs::metadata(&current).unwrap();
        assert_eq!(replaced.len(), previous.len());
        assert_eq!(replaced.modified().unwrap(), previous.modified().unwrap());
        assert_eq!(
            fixture.sample(&mut inputs).cgroup_headroom_bytes,
            Some(116 * MIB)
        );
        assert_eq!(inputs.open_attempts, opened + 1);
    }

    #[test]
    fn unavailable_or_malformed_inputs_are_retried_without_stale_values() {
        let fixture = Fixture::new();
        let mut inputs = LinuxResidentMemoryInputsV1::default();
        fixture.sample(&mut inputs);
        let current = fixture.root.join("first/memory.current");
        fs::write(&current, "invalid\n").unwrap();
        assert_eq!(fixture.sample(&mut inputs).cgroup_headroom_bytes, None);
        assert!(!inputs.retained.contains_key(&current));
        fs::remove_file(&current).unwrap();
        assert_eq!(fixture.sample(&mut inputs).cgroup_headroom_bytes, None);
        fs::write(&current, "0\n").unwrap();
        fs::write(fixture.root.join("first/memory.stat"), "invalid\n").unwrap();
        fs::write(fixture.root.join("first/memory.swap.current"), "invalid\n").unwrap();
        assert_eq!(
            fixture.sample(&mut inputs).cgroup_headroom_bytes,
            Some(128 * MIB)
        );
        assert!(
            !inputs
                .retained
                .contains_key(&fixture.root.join("first/memory.stat"))
        );
        assert!(
            !inputs
                .retained
                .contains_key(&fixture.root.join("first/memory.swap.current"))
        );

        fs::remove_file(&fixture.membership).unwrap();
        assert_eq!(fixture.sample(&mut inputs).cgroup_headroom_bytes, None);
        assert_eq!(inputs.retained.len(), 1);
        fs::write(&fixture.membership, "0::/../foreign\n").unwrap();
        assert_eq!(fixture.sample(&mut inputs).cgroup_headroom_bytes, None);
        assert_eq!(inputs.retained.len(), 1);
        fs::write(&fixture.membership, "0::/first\n").unwrap();
        assert_eq!(
            fixture.sample(&mut inputs).cgroup_headroom_bytes,
            Some(128 * MIB)
        );

        fs::write(&fixture.status, "invalid\n").unwrap();
        assert!(
            inputs
                .sample(&fixture.status, &fixture.membership, &fixture.root)
                .is_none()
        );
        assert!(inputs.retained.is_empty());
        fs::write(&fixture.status, STATUS).unwrap();
        assert_eq!(fixture.sample(&mut inputs).unreclaimable_bytes, 3 * MIB);
    }

    #[test]
    fn growth_admission_reads_changed_peer_usage_and_membership_immediately() {
        let fixture = Arc::new(Fixture::new());
        let (inputs, memory) = admission(Arc::clone(&fixture));
        let operation = memory.begin_operation();
        let mut charge = operation
            .reserve_process_shared(
                ResidentMemoryComponentIdV1::new("kernel_input_growth").unwrap(),
                NonZeroU64::new(16 * MIB).unwrap(),
            )
            .unwrap();
        let opened = locked_inputs_v1(&inputs).open_attempts;
        let reclaimed = Arc::new(AtomicBool::new(false));
        let reclaimed_in_callback = Arc::clone(&reclaimed);
        let reclaimer_inputs = Arc::clone(&inputs);
        let reclaimer_fixture = Arc::clone(&fixture);
        let _reclaimer = memory
            .pressure()
            .register_pressure_reclaimer(
                0,
                Arc::new(move |_| {
                    let mut inputs = reclaimer_inputs
                        .try_lock()
                        .expect("sampling releases its inputs before pressure reclaim");
                    reclaimer_fixture.sample(&mut inputs);
                    reclaimed_in_callback.store(true, Ordering::SeqCst);
                    0
                }),
            )
            .unwrap();
        fixture.group("first", 128 * MIB, 127 * MIB, 0, 0);
        assert!(matches!(
            charge.try_grow(NonZeroU64::new(MIB).unwrap()),
            Err(ResidentMemoryAdmissionFailureV1::ObservedOverBudget { .. })
        ));
        assert_eq!(charge.reserved_bytes(), 16 * MIB);
        assert!(reclaimed.load(Ordering::SeqCst));
        assert_eq!(locked_inputs_v1(&inputs).open_attempts, opened);
        fixture.group("first", 128 * MIB, 0, 0, 0);
        charge.try_grow(NonZeroU64::new(MIB).unwrap()).unwrap();

        fixture.group("second", 128 * MIB, 127 * MIB, 0, 0);
        fs::write(&fixture.membership, "0::/second\n").unwrap();
        assert!(matches!(
            charge.try_grow(NonZeroU64::new(MIB).unwrap()),
            Err(ResidentMemoryAdmissionFailureV1::ObservedOverBudget { .. })
        ));
        assert_eq!(charge.reserved_bytes(), 17 * MIB);
        let inputs = locked_inputs_v1(&inputs);
        assert_eq!(inputs.open_attempts, opened + 4);
        assert!(
            !inputs
                .retained
                .keys()
                .any(|path| path.starts_with(fixture.root.join("first")))
        );
        assert!(
            inputs
                .retained
                .contains_key(&fixture.root.join("second/memory.current"))
        );
        assert_eq!(
            memory
                .pressure()
                .last_sample()
                .unwrap()
                .cgroup_headroom_bytes,
            Some(MIB)
        );
    }

    #[test]
    fn an_uncached_deep_ancestor_still_refuses_growth() {
        let fixture = Arc::new(Fixture::new());
        fixture.group("", 128 * MIB, 0, 0, 0);
        let mut relative = String::new();
        for index in 0..(MAX_PROCESS_SAMPLE_HANDLES_V1 / 4 + 2) {
            if !relative.is_empty() {
                relative.push('/');
            }
            write!(relative, "level-{index}").unwrap();
            fixture.group(&relative, 128 * MIB, 0, 0, 0);
        }
        fs::write(&fixture.membership, format!("0::/{relative}\n")).unwrap();
        let (inputs, memory) = admission(Arc::clone(&fixture));
        let operation = memory.begin_operation();
        let mut charge = operation
            .reserve_process_shared(
                ResidentMemoryComponentIdV1::new("deep_cgroup_growth").unwrap(),
                NonZeroU64::new(16 * MIB).unwrap(),
            )
            .unwrap();
        let opened = {
            let inputs = locked_inputs_v1(&inputs);
            assert_eq!(inputs.retained.len(), MAX_PROCESS_SAMPLE_HANDLES_V1);
            assert!(
                !inputs
                    .retained
                    .contains_key(&fixture.root.join("memory.max"))
            );
            inputs.open_attempts
        };
        fs::write(fixture.root.join("memory.current"), (127 * MIB).to_string()).unwrap();
        assert!(matches!(
            charge.try_grow(NonZeroU64::new(MIB).unwrap()),
            Err(ResidentMemoryAdmissionFailureV1::ObservedOverBudget { .. })
        ));
        assert_eq!(
            memory
                .pressure()
                .last_sample()
                .unwrap()
                .cgroup_headroom_bytes,
            Some(MIB)
        );
        let inputs = locked_inputs_v1(&inputs);
        assert_eq!(inputs.retained.len(), MAX_PROCESS_SAMPLE_HANDLES_V1);
        assert!(inputs.open_attempts > opened);
    }

    #[test]
    fn real_procfs_status_is_rewound_for_each_sample() {
        let mut inputs = LinuxResidentMemoryInputsV1::default();
        for _ in 0..32 {
            let sample = inputs
                .sample(
                    Path::new(PROC_SELF_STATUS_V1),
                    Path::new("/proc/self/tracedecay-missing-membership"),
                    Path::new(CGROUP_V2_ROOT_V1),
                )
                .expect("read current Linux process status");
            assert!(sample.resident_bytes > 0);
        }
        assert_eq!(inputs.open_attempts, 1);
        assert_eq!(inputs.retained.len(), 1);
    }

    #[test]
    fn an_interrupted_sample_does_not_disable_future_measurement() {
        let fixture = Fixture::new();
        let owner = Mutex::new(LinuxResidentMemoryInputsV1::default());
        let interrupted = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let mut inputs = locked_inputs_v1(&owner);
            fixture.sample(&mut inputs);
            panic!("interrupted sample");
        }));
        assert!(interrupted.is_err());
        assert!(owner.is_poisoned());
        let sample = fixture.sample(&mut locked_inputs_v1(&owner));
        assert_eq!(sample.cgroup_headroom_bytes, Some(114 * MIB));
        assert!(!owner.is_poisoned());
        assert_eq!(locked_inputs_v1(&owner).open_attempts, 7);
    }
}
