//! The pane pipeline without a PTY: output chunks go straight into a pane's
//! emulator thread (as its PTY reader would send them), a subscriber
//! decodes the frames it gets (as a client would). Measures what the
//! server itself sustains, apart from ConPTY / the kernel's PTY.
//!
//! `cargo test --release --lib bench_pipeline -- --ignored --nocapture`

use super::*;

#[path = "../../benches/common/mod.rs"]
mod common;

fn pipeline(total: usize, chunk: usize, subscribers: usize) -> (f64, usize) {
    let data = common::workload(total, 0xbee);
    let (emu_tx, emu_rx) = channel::<EmuCmd>();
    let input_tx = PaneInput::start(1, Box::new(io::sink()), None).unwrap();
    let emu_thread = thread::spawn(move || pane_emulator(std::sync::Weak::new(), 1, 200, 60, 10_000, emu_rx, input_tx));
    let mut readers = Vec::new();
    for c in 0..subscribers {
        let (tx, rx) = channel::<Frame>();
        emu_tx.send(EmuCmd::Attach { client: c as ClientId, tx: FrameTx::Unbounded(tx) }).unwrap();
        let expect = data.len();
        readers.push(thread::spawn(move || {
            let mut got = 0usize;
            let mut frames = 0usize;
            while got < expect {
                let f = rx.recv().unwrap();
                let msg: ServerMsg = read_frame(&mut &f[..]).unwrap().unwrap();
                if let ServerMsg::Output { data, .. } = msg {
                    got += data.len();
                    frames += 1;
                }
            }
            frames
        }));
    }
    // Let the snapshots go out first.
    thread::sleep(Duration::from_millis(50));
    let t = Instant::now();
    for c in data.chunks(chunk) {
        emu_tx.send(EmuCmd::Output(c.to_vec())).unwrap();
    }
    // Done when every subscriber has every byte and the server has parsed
    // them all.
    drop(emu_tx);
    let frames: usize = readers.into_iter().map(|r| r.join().unwrap()).sum();
    emu_thread.join().unwrap();
    let d = t.elapsed();
    (common::mbps(data.len(), d), frames / subscribers.max(1))
}

#[test]
#[ignore]
fn bench_pipeline() {
    println!("== server pane pipeline (no PTY), 200x60, 10k scrollback ==");
    for &(total, chunk, subs) in &[(50usize << 20, 64 * 1024, 0usize), (50 << 20, 64 * 1024, 1), (50 << 20, 4096, 1), (50 << 20, 64 * 1024, 3)] {
        let mut runs: Vec<(f64, usize)> = (0..5).map(|_| pipeline(total, chunk, subs)).collect();
        runs.sort_by(|a, b| b.0.total_cmp(&a.0));
        println!(
            "{} MB in {} B reads, {subs} subscriber(s): best {:.1} MB/s, median {:.1} MB/s ({} frames)",
            total >> 20,
            chunk,
            runs[0].0,
            runs[2].0,
            runs[0].1
        );
    }
}
