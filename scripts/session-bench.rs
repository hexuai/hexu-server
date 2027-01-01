use std::alloc::{GlobalAlloc, Layout, System};
use std::cmp::Reverse;
use std::hint::black_box;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed};
use std::time::Instant;

struct TrackingAllocator;

static TRACKING: AtomicBool = AtomicBool::new(false);
static ALLOCATIONS: AtomicUsize = AtomicUsize::new(0);
static BYTES: AtomicUsize = AtomicUsize::new(0);

fn track(bytes: usize) {
    if TRACKING.load(Relaxed) {
        ALLOCATIONS.fetch_add(1, Relaxed);
        BYTES.fetch_add(bytes, Relaxed);
    }
}

unsafe impl GlobalAlloc for TrackingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        track(layout.size());
        unsafe { System.alloc(layout) }
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        track(layout.size());
        unsafe { System.alloc_zeroed(layout) }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        track(size);
        unsafe { System.realloc(ptr, layout, size) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static ALLOCATOR: TrackingAllocator = TrackingAllocator;

struct Snapshot {
    id: String,
    title: Option<String>,
    cwd: String,
}

struct AgentEntry {
    snapshot: Snapshot,
    project_label: String,
    updated_secs: Option<i64>,
}

#[derive(Debug, PartialEq, Eq)]
enum OfferKind {
    Session,
}

type Agents = Vec<(String, AgentEntry)>;

fn agent(id: String, title: String, updated_secs: Option<i64>) -> (String, AgentEntry) {
    (
        id.clone(),
        AgentEntry {
            snapshot: Snapshot {
                id,
                title: Some(title),
                cwd: "/work/Paseo/".to_owned(),
            },
            project_label: "Paseo".to_owned(),
            updated_secs,
        },
    )
}

fn fixture(size: usize) -> Agents {
    let titles = [
        "Refactor CLI",
        "Fix parser",
        "Update docs",
        "Bench parser",
        "日本語の修正",
        "ÉTUDIER les résultats",
        "Handle ΟΣ",
        "Test issue parser",
    ];
    (0..size)
        .map(|index| {
            let shuffled = index.wrapping_mul(65_537) % size;
            let title = titles[shuffled % titles.len()];
            agent(
                format!("id-{shuffled:08x}"),
                format!("{title} {}", shuffled % 128),
                (shuffled % 5 != 0).then_some((shuffled % 127) as i64),
            )
        })
        .collect()
}

fn offers(query: &str, agents: &Agents, limit: usize, current: Option<&str>) -> Vec<Offer> {
    session_offers(
        black_box(query),
        black_box(current),
        black_box(agents).iter().map(|(id, entry)| (id, entry)),
        black_box(limit),
    )
}

const WORKLOADS: [(&str, &str, usize); 4] = [
    ("empty_at", "", 3),
    ("partial", "par", 3),
    ("no_match", "absent-xyz", 3),
    ("explicit_all", "", usize::MAX),
];

fn measure(size: usize) {
    let agents = fixture(size);
    let current = Some("id-0000000a");
    print!("[");
    for (index, (name, query, limit)) in WORKLOADS.iter().copied().enumerate() {
        ALLOCATIONS.store(0, Relaxed);
        BYTES.store(0, Relaxed);
        TRACKING.store(true, Relaxed);
        let observed = black_box(offers(query, &agents, limit, current));
        TRACKING.store(false, Relaxed);
        let returned = observed.len();
        drop(observed);
        let allocations = ALLOCATIONS.load(Relaxed);
        let allocated_bytes = BYTES.load(Relaxed);

        let iterations = (400_000 / size).clamp(4, 10_000);
        let start = Instant::now();
        for _ in 0..iterations {
            black_box(offers(query, &agents, limit, current));
        }
        let elapsed = start.elapsed().as_nanos();
        if index > 0 {
            print!(",");
        }
        print!(
            "{{\"workload\":\"{name}\",\"operations\":{iterations},\"returned\":{returned},\"allocations_per_op\":{allocations},\"allocated_bytes_per_op\":{allocated_bytes},\"elapsed_ns\":{elapsed}}}"
        );
    }
    print!("]");
}

fn verify() {
    let mut edge: Agents = [
        ("current", "Fix", Some(9)),
        ("id-b", "Fix", Some(8)),
        ("id-a", "Fix", Some(8)),
        ("id-c", "fix", Some(8)),
        ("fix-tail", "Some title", None),
        ("id-ñ", "-Fix", Some(-1)),
        ("inner", "PrefixFix", Some(10)),
        ("empty", "", None),
        ("greek", "ΟΣ", Some(1)),
        ("unicode", "İstanbul", Some(0)),
        ("accent", "ÉTUDIER", Some(0)),
        ("quoted", "\"Fix\" \\ newline\nFix", None),
        ("combining", "i\u{307}", None),
        ("east-asian", "日本語の修正", None),
        ("non-ASCII-id-É", "Unrelated", None),
        ("numeric-boundary", "0fix", None),
        ("non-ASCII-boundary", "字fix", None),
    ]
    .into_iter()
    .map(|(id, title, updated)| agent(id.to_owned(), title.to_owned(), updated))
    .collect();
    let (_, fallback) = &mut edge[7];
    fallback.snapshot.cwd.clear();
    edge.push(agent("fallback-cwd".into(), " ".into(), None));
    edge.push(agent("trimming".into(), "  Fix  ".into(), None));
    let fixtures = [
        Vec::new(),
        fixture(1),
        fixture(10),
        fixture(100),
        fixture(1000),
        edge,
    ];
    let queries = [
        "",
        "fix",
        "FIX",
        "id-b",
        "tail",
        "ός",
        "οσ",
        "σ",
        "i",
        "i\u{307}",
        "ét",
        "non-ascii-id-é",
        "修正",
        "title",
        "0fix",
        "\"fix\"",
        "absent-xyz",
    ];
    for agents in &fixtures {
        for query in queries {
            for (id, entry) in agents {
                println!(
                    "{:?}",
                    (rank(id, query), rank(entry.snapshot.display_title(), query))
                );
            }
            for limit in [0, 1, 3, 4, 17, usize::MAX] {
                for current in [None, Some("current"), Some("id-0000000a")] {
                    println!("{:?}", offers(query, agents, limit, current));
                }
            }
        }
    }
}

fn main() {
    let mode = std::env::args()
        .nth(1)
        .expect("mode or maximum session count");
    if mode == "verify" {
        verify();
        return;
    }
    let max: usize = mode.parse().expect("maximum session count");
    print!("[");
    for size in [1, 10, 100, 1_000, 10_000, 100_000] {
        if size > max {
            break;
        }
        if size > 1 {
            print!(",");
        }
        measure(size);
    }
    println!("]");
}
