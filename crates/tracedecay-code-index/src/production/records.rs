//! Borrow immutable Blood tables as typed provider records. The generation's
//! clones share the same table and only its last handle may retire it.
use super::CodeIndexProductionErrorV1 as Error;
use std::marker::PhantomData;
use std::ops::Deref;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::{ptr, slice, sync::Arc};

unsafe extern "C" {
    fn td_seal_records(
        count: usize,
        stride: usize,
        output: *mut usize,
        output_len: usize,
        context: usize,
        fill: usize,
        destroy: usize,
    ) -> u32;
    fn td_release_records(address: usize, count: usize, destroy: usize);
    fn blood_last_trap_code() -> i32;
}

pub(crate) struct Records<T> {
    address: usize,
    count: usize,
    rows: PhantomData<T>,
}

unsafe extern "C" fn destroy<T>(address: usize, count: usize) {
    // SAFETY: Blood passes only the initialized prefix, once, before free.
    unsafe { ptr::drop_in_place(ptr::slice_from_raw_parts_mut(address as *mut T, count)) }
}

unsafe extern "C" fn fill<I: Iterator>(context: usize, address: usize, count: usize) -> usize {
    // SAFETY: the iterator is borrowed only during this synchronous call.
    let rows = unsafe { &mut *(context as *mut I) };
    let mut written = 0;
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        for row in rows.take(count) {
            // SAFETY: Blood checked count * stride before allocating this table.
            unsafe { (address as *mut I::Item).add(written).write(row) };
            written += 1;
        }
    }));
    // On unwind Blood rolls back exactly the prefix already initialized.
    drop(outcome);
    written
}

impl<T> Records<T> {
    /// A failed producer stops the fill. Blood destroys the initialized prefix
    /// before we return the original cancellation or extraction error.
    pub(super) fn try_seal(
        count: usize,
        mut produce: impl FnMut(usize) -> Result<T, Error>,
        order: impl FnOnce(&mut [T]),
    ) -> Result<Arc<Self>, Error> {
        let mut failure = None;
        let rows = (0..count).map_while(|index| match produce(index) {
            Ok(row) => Some(row),
            Err(error) => {
                failure = Some(error);
                None
            }
        });
        let result = Self::seal(count, rows, order);
        match failure {
            Some(error) => Err(error),
            None => result,
        }
    }

    pub(crate) fn seal<I: Iterator<Item = T>>(
        count: usize,
        mut rows: I,
        order: impl FnOnce(&mut [T]),
    ) -> Result<Arc<Self>, Error> {
        const { assert!(align_of::<T>() <= 16 && size_of::<T>() > 0) };
        let mut address = 0;
        // SAFETY: the allocation, writer and destructor all use the same T.
        let (status, trap) = unsafe {
            let status = td_seal_records(
                count,
                size_of::<T>(),
                &mut address,
                1,
                &mut rows as *mut I as usize,
                fill::<I> as *const () as usize,
                destroy::<T> as *const () as usize,
            );
            (status, blood_last_trap_code())
        };
        if trap != 0 {
            return Err(Error::Contract(format!(
                "Blood record sealing trapped ({trap})"
            )));
        }
        match status {
            1 => (),
            2 => {
                return Err(Error::ResidentMemoryRefused(
                    "cannot allocate sealed records".into(),
                ));
            }
            3 => return Err(Error::Contract("incomplete sealed records".into())),
            _ => return Err(Error::Contract("invalid sealed record layout".into())),
        }
        let table = Self {
            address,
            count,
            rows: PhantomData,
        };
        if rows.next().is_some() {
            return Err(Error::Contract("excess sealed records".into()));
        }
        if count != 0 {
            // SAFETY: successful sealing initialized every row. No shared handle exists yet.
            order(unsafe { slice::from_raw_parts_mut(address as *mut T, count) });
        }
        Ok(Arc::new(table))
    }
}

impl<T: PartialEq> PartialEq for Records<T> {
    fn eq(&self, other: &Self) -> bool {
        self.deref() == other.deref()
    }
}

impl<T: Eq> Eq for Records<T> {}

impl<T: std::fmt::Debug> std::fmt::Debug for Records<T> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.deref().fmt(f)
    }
}

impl<T> Deref for Records<T> {
    type Target = [T];
    fn deref(&self) -> &[T] {
        if self.count == 0 {
            return &[];
        }
        // SAFETY: the table is immutable until the final handle is released.
        unsafe { slice::from_raw_parts(self.address as *const T, self.count) }
    }
}

impl<T> Drop for Records<T> {
    fn drop(&mut self) {
        // SAFETY: exclusive ownership of the complete table has returned.
        unsafe { td_release_records(self.address, self.count, destroy::<T> as *const () as usize) }
    }
}

#[cfg(test)]
mod tests {
    use super::{Arc, Error, Records};

    #[test]
    fn failed_producer_releases_prefix_and_preserves_cause() {
        let row = Arc::new(1);
        let result = Records::try_seal(
            4,
            |index| {
                if index == 2 {
                    return Err(Error::Contract("producer stopped".into()));
                }
                assert!(index < 2);
                Ok(row.clone())
            },
            |_| panic!("partial table was published"),
        );
        assert!(matches!(result, Err(Error::Contract(message)) if message == "producer stopped"));
        assert_eq!(Arc::strong_count(&row), 1);
    }

    #[test]
    fn incomplete_and_excess_records_release_every_initialized_value() {
        let row = Arc::new(1);
        for count in [0, 1, 3] {
            let rows = [row.clone(), row.clone()].into_iter();
            assert!(Records::seal(count, rows, |_| {}).is_err());
            assert_eq!(Arc::strong_count(&row), 1);
        }
    }

    #[test]
    fn shared_table_only_retires_after_last_reader() {
        let row = Arc::new(42);
        let table = Records::seal(1, std::iter::once(row.clone()), |_| {}).unwrap();
        let reader = table.clone();
        drop(table);
        assert!(Arc::ptr_eq(&reader[0], &row));
        drop(reader);
        assert_eq!(Arc::strong_count(&row), 1);
    }
}
