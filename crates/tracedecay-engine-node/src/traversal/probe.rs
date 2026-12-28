//! Opt-in differential experiment. See experiments/blood.
use std::time::Instant;

use napi::Result;

use super::{Direction, Edge, Evidence, Follow, Graph, Node, Walk};
use crate::{Control, native_error};

unsafe extern "C" {
    fn td_walk(
        offsets: *const u32,
        n_offsets: usize,
        rows: *const u32,
        n_rows: usize,
        seeds: *const u32,
        n_seeds: usize,
        via: *mut u32,
        n_via: usize,
        queue: *mut u32,
        n_queue: usize,
        edges: *mut u32,
        n_edges: usize,
        counts: *mut u64,
        n_counts: usize,
        depth: u64,
        budget: u64,
        stop: u32,
        callback: u64,
        context: u64,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

pub(super) struct Layout {
    offsets: Vec<u32>,
    rows: Vec<u32>,
}

struct Input {
    symbols: usize,
    offsets: Vec<u32>,
    rows: Vec<u32>,
    seeds: Vec<u32>,
    depth: u32,
    budget: usize,
    stop: u32,
}

struct Output {
    via: Vec<u32>,
    queue: Vec<u32>,
    edges: Vec<u32>,
    counts: [u64; 2],
}

impl Input {
    fn prepare(
        graph: &mut Graph<'_>,
        seeds: &[Node],
        follow: Follow,
        depth: u32,
        budget: usize,
        stop: Option<Node>,
        control: &Control,
    ) -> Result<Self> {
        let symbols = graph.index.sealed.symbols().symbols.len();
        let size = symbols + graph.index.sealed.snapshot().files.len();
        if size >= u32::MAX as usize || graph.edges.len() >= u32::MAX as usize - 1 {
            return Err(native_error("graph exceeds compact ordinal range"));
        }
        let ordinal = |node| match node {
            Node::Symbol(i) => i as u32,
            Node::File(i) => (symbols + i) as u32,
        };
        // Direction and generation belong to the Graph. Insertion invalidates
        // its cached layout, and a policy change invalidates admission bits.
        let cached = graph.compact.take().filter(|(policy, _)| *policy == follow);
        let reused = cached.is_some();
        let Layout { offsets, rows } = cached.map(|(_, layout)| layout).unwrap_or_else(|| Layout {
            offsets: Vec::with_capacity(size + 1),
            rows: Vec::with_capacity(graph.edges.len() * 3),
        });
        let mut input = Self {
            symbols,
            offsets,
            rows,
            seeds: seeds.iter().copied().map(ordinal).collect(),
            depth,
            budget,
            stop: stop.map_or(u32::MAX, ordinal),
        };
        if reused {
            return Ok(input);
        }
        input.offsets.push(0);
        for i in 0..size {
            control.checkpoint()?;
            let mut ids = graph.at(input.node(i)).to_vec();
            ids.sort_by_key(|&id| graph.order(id));
            for id in ids {
                control.checkpoint()?;
                let edge = graph.edge(id);
                let far = match graph.direction {
                    Direction::Incoming => edge.source,
                    Direction::Outgoing => edge.target,
                };
                input
                    .rows
                    .extend([ordinal(far), id as u32 + 2, u32::from(follow.admits(&edge))]);
            }
            input.offsets.push((input.rows.len() / 3) as u32);
        }
        Ok(input)
    }

    fn node(&self, i: usize) -> Node {
        if i < self.symbols {
            Node::Symbol(i)
        } else {
            Node::File(i - self.symbols)
        }
    }

    fn rust(&self, out: &mut Output, control: Option<&Control>) -> Result<bool> {
        let [visited, followed] = &mut out.counts;
        for &seed in &self.seeds {
            if out.via[seed as usize] == 0 {
                out.via[seed as usize] = 1;
                out.queue[*visited as usize] = seed;
                *visited += 1;
            }
        }
        if self.seeds.contains(&self.stop) {
            return Ok(false);
        }
        let mut start = 0;
        for _ in 0..self.depth {
            let end = *visited as usize;
            if start == end {
                break;
            }
            for i in start..end {
                if let Some(control) = control {
                    control.checkpoint()?;
                }
                let node = out.queue[i] as usize;
                for j in self.offsets[node]..self.offsets[node + 1] {
                    if let Some(control) = control {
                        control.checkpoint()?;
                    }
                    let p = 3 * j as usize;
                    if self.rows[p + 2] == 0 {
                        continue;
                    }
                    let far = self.rows[p];
                    let id = self.rows[p + 1];
                    out.edges[*followed as usize] = id - 2;
                    *followed += 1;
                    if out.via[far as usize] != 0 {
                        continue;
                    }
                    if *visited as usize >= self.budget {
                        return Ok(true);
                    }
                    out.via[far as usize] = id;
                    out.queue[*visited as usize] = far;
                    *visited += 1;
                    if far == self.stop {
                        return Ok(false);
                    }
                }
            }
            start = end;
        }
        Ok(false)
    }

    fn blood(&self, out: &mut Output, control: Option<&Control>) -> Result<bool> {
        extern "C" fn poll(context: u64) -> u32 {
            // SAFETY: td_walk calls synchronously with the borrowed Control.
            let control = unsafe { &*(context as *const Control) };
            u32::from(control.checkpoint().is_err())
        }
        // SAFETY: generated walk.h uses ptr/size_t pairs. All buffers live
        // through this call and writable buffers have disjoint allocations.
        let status = unsafe {
            td_walk(
                self.offsets.as_ptr(),
                self.offsets.len(),
                self.rows.as_ptr(),
                self.rows.len(),
                self.seeds.as_ptr(),
                self.seeds.len(),
                out.via.as_mut_ptr(),
                out.via.len(),
                out.queue.as_mut_ptr(),
                out.queue.len(),
                out.edges.as_mut_ptr(),
                out.edges.len(),
                out.counts.as_mut_ptr(),
                2,
                self.depth.into(),
                self.budget as u64,
                self.stop,
                control.map_or(0, |_| poll as *const () as u64),
                control.map_or(0, |c| std::ptr::from_ref(c) as u64),
            )
        };
        match status {
            1 => Ok(false),
            2 => Ok(true),
            3 => {
                if let Some(c) = control {
                    c.checkpoint()?;
                }
                Err(native_error("unexpected Blood interruption"))
            }
            // SAFETY: read thread-local trap state on the calling thread.
            _ => Err(native_error(format!(
                "Blood status {status}, trap {}",
                unsafe { blood_last_trap_code() }
            ))),
        }
    }

    fn run(&self, blood: bool, control: Option<&Control>, report: Option<Instant>) -> Result<Walk> {
        let n = self.offsets.len() - 1;
        let mut out = Output {
            via: vec![0; n],
            queue: vec![0; n],
            edges: vec![0; self.rows.len() / 3],
            counts: [0; 2],
        };
        let start = Instant::now();
        let truncated = if blood {
            self.blood(&mut out, control)?
        } else {
            self.rust(&mut out, control)?
        };
        let elapsed = start.elapsed();
        let visited: Vec<_> = out.queue[..out.counts[0] as usize]
            .iter()
            .map(|&i| self.node(i as usize))
            .collect();
        let edges = out.edges[..out.counts[1] as usize]
            .iter()
            .map(|&i| i as usize)
            .collect();
        let via = out.queue[..out.counts[0] as usize]
            .iter()
            .map(|&i| {
                let id = out.via[i as usize];
                (self.node(i as usize), id.checked_sub(2).map(|v| v as usize))
            })
            .collect();
        if let Some(origin) = report {
            let bytes = 4
                * (self.offsets.len()
                    + self.rows.len()
                    + self.seeds.len()
                    + 2 * n
                    + out.edges.len())
                + 16;
            println!(
                "kernel blood={blood} ns={} buffer_bytes={bytes} total_ns={}",
                elapsed.as_nanos(),
                origin.elapsed().as_nanos()
            );
        }
        Ok(Walk {
            visited,
            edges,
            via,
            truncated,
        })
    }
}

fn verify(expected: &Walk, actual: &Walk) -> Result<()> {
    if expected.visited != actual.visited
        || expected.edges != actual.edges
        || expected.via != actual.via
        || expected.truncated != actual.truncated
    {
        return Err(native_error("compact walk differs from native traversal"));
    }
    Ok(())
}

fn cases(graph: &Graph<'_>) -> Result<()> {
    let [a, b, c, d] = [0, 1, 2, 3].map(Node::File);
    let control = Control::new();
    for direction in [Direction::Incoming, Direction::Outgoing] {
        let mut g = Graph {
            index: graph.index,
            direction,
            edges: Vec::new(),
            adjacent: Default::default(),
            compact: None,
        };
        for (source, target) in [(a, d), (a, c), (b, c), (c, d), (d, a), (c, c)] {
            g.insert(Edge {
                source,
                target,
                evidence: Evidence::Membership,
            });
        }
        for (seeds, follow, depth, budget, stop) in [
            (vec![a, b, a], Follow::Everything, 4, 4, None),
            (vec![a], Follow::Calls, 4, 4, None),
            (vec![a], Follow::Dependencies, 1, 4, None),
            (vec![a], Follow::Everything, 4, 1, None),
            (vec![a], Follow::Everything, 4, 4, Some(d)),
            (vec![a, b], Follow::Everything, 4, 1, Some(b)),
            (vec![a], Follow::Everything, 0, 0, None),
            (vec![], Follow::Everything, 4, 4, None),
        ] {
            let input = Input::prepare(&mut g, &seeds, follow, depth, budget, stop, &control)?;
            let expected = g.native(seeds, follow, depth, budget, stop, &control)?;
            for blood in [false, true] {
                verify(&expected, &input.run(blood, Some(&control), None)?)?;
            }
        }
        let input = Input::prepare(&mut g, &[a], Follow::Everything, 4, 4, None, &control)?;
        let cancelled = Control::new();
        cancelled.cancel();
        for result in [
            g.native([a], Follow::Everything, 4, 4, None, &cancelled),
            input.run(false, Some(&cancelled), None),
            input.run(true, Some(&cancelled), None),
        ] {
            if !matches!(result, Err(e) if e.status == napi::Status::Cancelled) {
                return Err(native_error("expected cancellation"));
            }
        }
    }
    Ok(())
}

pub(super) fn compare(
    graph: &mut Graph<'_>,
    seeds: Vec<Node>,
    follow: Follow,
    depth: u32,
    budget: usize,
    stop: Option<Node>,
    control: &Control,
) -> Result<Walk> {
    let mode = std::env::var("TD_WALK").map_err(native_error)?;
    let start = Instant::now();
    if mode == "native" {
        let walk = graph.native(seeds, follow, depth, budget, stop, control)?;
        println!(
            "native ns={} nodes={} edges={}",
            start.elapsed().as_nanos(),
            walk.visited.len(),
            walk.edges.len()
        );
        return Ok(walk);
    }
    let reused = graph
        .compact
        .as_ref()
        .is_some_and(|(policy, _)| *policy == follow);
    let mut input = Input::prepare(graph, &seeds, follow, depth, budget, stop, control)?;
    let prep = start.elapsed();
    let walk = if mode == "verify" || mode == "cases" {
        let expected = graph.native(seeds, follow, depth, budget, stop, control)?;
        for checks in [Some(control), None] {
            for blood in [false, true] {
                verify(&expected, &input.run(blood, checks, None)?)?;
            }
        }
        if mode == "cases" {
            if graph.index.sealed.snapshot().files.len() < 4 {
                return Err(native_error("need four indexed files"));
            }
            cases(graph)?;
        }
        input.seeds.clear();
        input.depth = 0;
        input.stop = u32::MAX;
        let mut empty = Output {
            via: vec![0; input.offsets.len() - 1],
            queue: vec![0; input.offsets.len() - 1],
            edges: vec![0; input.rows.len() / 3],
            counts: [0; 2],
        };
        let before = Instant::now();
        input.blood(&mut empty, None)?;
        println!(
            "verified empty_ns={} nodes={} edges={}",
            before.elapsed().as_nanos(),
            expected.visited.len(),
            expected.edges.len()
        );
        expected
    } else {
        let checks = match mode.as_str() {
            "rust" | "blood" => Some(control),
            "rust-only" | "blood-only" => None,
            _ => return Err(native_error("unknown probe mode")),
        };
        let walk = input.run(mode.starts_with("blood"), checks, Some(start))?;
        println!("prepared ns={} reused={reused}", prep.as_nanos());
        walk
    };
    graph.compact = Some((
        follow,
        Layout {
            offsets: input.offsets,
            rows: input.rows,
        },
    ));
    Ok(walk)
}
