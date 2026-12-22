use std::sync::{Mutex as Lock, mpsc};

pub struct Queue {
    items: Lock<Vec<u32>>,
}

const LIMIT: usize = capacity(4);

const fn capacity(factor: usize) -> usize {
    factor * 2
}

impl Queue {
    pub fn new() -> Self {
        Self {
            items: Lock::new(Vec::new()),
        }
    }

    pub async fn drain(&self, source: Source) -> Result<u32, Error> {
        let first = open(&source)?;
        let mut total = 0;
        while let Some(next) = source.next().await {
            if next == 0 {
                continue;
            }
            total += scale(next);
        }
        match total {
            0 => Err(Error::Empty),
            n if n > 100 => Ok(100),
            n => Ok(n + first),
        }
    }
}

fn open(source: &Source) -> Result<u32, Error> {
    let Some(value) = source.peek() else {
        return Err(Error::Closed);
    };
    trace!("opened");
    println!("{}", scale(value));
    Ok(value)
}

fn scale(value: u32) -> u32 {
    let double = |n: u32| n * 2;
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || sender.send(double(value)));
    receiver.recv().unwrap_or_else(|_| panic!("closed"))
}

thread_local! {
    static SEEN: Cell<u32> = const { Cell::new(0) };
}

crate::ids::declare!(First, Second);

fn idle() {}
