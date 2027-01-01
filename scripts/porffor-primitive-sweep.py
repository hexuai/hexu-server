#!/usr/bin/env python3
"""CPU cost of runtime primitives over 12 powers of ten: one Porffor build against another and Node.

  porffor-primitive-sweep.py --base <old binary> --new <new binary> --load old=a.json new=b.json node=c.json
      --out-json docs/performance/benchmarks/x.json --out-html docs/performance/benchmarks/x.html
  porffor-primitive-sweep.py --from-json docs/performance/benchmarks/x.json --out-html docs/performance/benchmarks/x.html

The binaries are native builds of porffor-primitives.mjs; the loads are outputs of porffor-load.mjs.
M is measured, P a linear fit of the measured sizes checked against the largest one, N/A impossible
in that runtime. Instructions are user-space counts at 1,000 items (needs perf) and hold still on a
busy host, where CPU time does not.
"""
import argparse, html, importlib.util, json, math, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("scale", ROOT / "porffor-scale-report.py")
if spec is None or spec.loader is None:
    raise ImportError("porffor-scale-report.py")
scale = importlib.util.module_from_spec(spec)
sys.modules["scale"] = scale
spec.loader.exec_module(scale)

GIB = 2**30
# name: title, bytes per item in the largest single string or buffer, live heap bytes per item
SWEEPS = {
    "json_parse": ("JSON.parse, records", 80, 400),
    "json_parse_text": ("JSON.parse, long string", 28, 60),
    "array_sort_locale": ("Sort by localeCompare", 0, 60),
    "array_includes": ("Array includes and indexOf", 0, 9),
    "object_keys": ("Object.keys and entries", 0, 200),
    "structured_clone": ("structuredClone, records", 0, 150),
    "class_alloc": ("Class instance and getter", 0, 0),
    "buffer_ascii_decode": ("Buffer to string, ASCII", 12, 24),
    "buffer_base64": ("Base64, both ways", 16, 50),
    "buffer_equals": ("Buffer equals and compare", 12, 24),
    "fs_read_utf8": ("readFileSync, UTF-8, 100 B items", 100, 200),
    "random_uuid": ("crypto.randomUUID", 0, 0),
    "date_iso": ("Date to ISO string", 0, 0),
    "path_join": ("path.join and relative", 0, 0),
    "uint8_index": ("Uint8Array read loop, 12 B items", 12, 12),
}
SERIES = {"base": "Before", "new": "After", "node": "Node"}


def limit(runtime, name, n):
    """Why this runtime cannot do n items, or None."""
    _, single, live = SWEEPS[name]
    if runtime == "node":
        if single * n > 536_870_888:
            return "over V8's 512 MiB string limit" if name not in ("uint8_index", "buffer_equals") else ("over 1 TiB" if single * n > 2**40 else None)
        return "over V8's 4 GiB default heap" if live * n > 4 * GIB else None
    if name == "object_keys" and n > 65_535:
        return "over 65,535 keys per object"
    if single * n > 2 * GIB:
        return "over the 2 GiB string and buffer limit"
    return "over the 4 GiB linear memory" if live * n > 4 * GIB else None


def measure(commands, name, budget_ms):
    out = {}
    for runtime, command in commands.items():
        top = max(n for n in scale.DECADES if limit(runtime, name, n) is None)
        # growing a string or buffer takes several times its size, so stay well under the limits
        live = max(SWEEPS[name][1] * 2, SWEEPS[name][2])
        while live * top > GIB // 4:
            top //= 10
        run = subprocess.run([*command, name, str(top), str(budget_ms)], capture_output=True, text=True, timeout=300)
        rows = [json.loads(line) for line in run.stdout.splitlines() if line.startswith("{")]
        if run.returncode or not rows or any("error" in row for row in rows):
            raise RuntimeError(f"{runtime} {name}: exit {run.returncode} {run.stdout[-200:]} {run.stderr[-200:]}")
        out[runtime] = rows
    sizes = [{row["n"]: row["result"] for row in rows} for rows in out.values()]
    for n in set(sizes[0]).intersection(*sizes[1:]):
        if len({size[n] for size in sizes}) != 1:
            raise RuntimeError(f"{name} at {n}: results differ: {[size[n] for size in sizes]}")
    return name, out


def instructions(binary, name):
    """User instructions per item at 1,000 items, without start and setup."""
    def count(reps):
        run = subprocess.run(["perf", "stat", "-x,", "-e", "instructions:u", binary, name, "1000", "1", str(reps)],
                             capture_output=True, text=True, timeout=120)
        line = next((l for l in run.stderr.splitlines() if "instructions" in l), "")
        value = line.split(",")[0]
        return int(value) if value.isdigit() else None
    few, many = count(2), count(12)
    return None if few is None or many is None else (many - few) / 10_000


def series(name, runtime, rows):
    measured = {int(round(math.log10(row["n"]))): {**scale.summarize_samples(row["ms"]), "batch": row["reps"], "peak_rss_mb": row["rssMb"]} for row in rows}
    for row in measured.values():
        row["wall_ms"] = max(row["p50_ms"], 1e-9)
    models = ["nlogn", "linear"] if name == "array_sort_locale" else ["linear"]
    built = scale.build_12_decade_series(measured, "items", models, 1000, lambda e, n: limit(runtime, name, n),
                                         lambda e, n, fit: f"past the time or memory budget; fit R² {fit['r2_log']:.3f}, {fit['holdout_rel_err_pct']:.0f}% off at the largest measured size")
    for row in built["rows"]:
        row.pop("throughput", None)
    return built


def panel(name, sweep):
    W, H, L, R, T, B = 380, 220, 46, 12, 12, 34
    points = [row["per_op_us"] * 1000 for s in sweep.values() for row in s["rows"] if row["per_op_us"]]
    lo, hi = math.floor(math.log10(min(points))), math.ceil(math.log10(max(points)))
    x = lambda e: L + e / 11 * (W - L - R)
    y = lambda ns: T + (hi - math.log10(ns)) / max(hi - lo, 1) * (H - T - B)
    out = [f'<svg viewBox="0 0 {W} {H}" role="img" aria-label="{html.escape(SWEEPS[name][0])}: CPU time per item by number of items">']
    for e in range(lo, hi + 1):
        text = {0: "1 ns", 3: "1 µs", 6: "1 ms", 9: "1 s"}.get(e) or (f"{10**(e % 3)} {['ns', 'µs', 'ms', 's'][e // 3]}" if e >= 0 else f"{10.0**e:g} ns")
        out.append(f'<line class="grid" x1="{L}" x2="{W-R}" y1="{y(10**e):.1f}" y2="{y(10**e):.1f}"/><text x="{L-6}" y="{y(10**e)+4:.1f}" text-anchor="end">{text}</text>')
    for e in range(0, 12, 2):
        out.append(f'<text x="{x(e):.1f}" y="{H-B+16}" text-anchor="middle">{scale.DECADE_LABELS[e]}</text>')
    out.append(f'<text x="{(L+W-R)/2}" y="{H-3}" text-anchor="middle">items</text>')
    for runtime, s in sweep.items():
        done = [(x(r["exponent"]), y(r["per_op_us"] * 1000), r) for r in s["rows"] if r["per_op_us"]]
        for status, cls in (("M", "line"), ("P", "line dash")):
            part = [p for i, p in enumerate(done) if p[2]["status"] == status or status == "P" and i + 1 < len(done) and done[i + 1][2]["status"] == "P"]
            if len(part) > 1:
                out.append(f'<polyline class="{cls} {runtime}" points="{" ".join(f"{px:.1f},{py:.1f}" for px, py, _ in part)}"/>')
        for px, py, r in done:
            tip = f"{SERIES[runtime]}, {r['label']} items: {scale.fmt_duration_ms(r['per_op_us'] / 1000)} per item ({'measured' if r['status'] == 'M' else 'projected'})"
            out.append(f'<circle class="{"dot" if r["status"] == "M" else "ring"} {runtime}" cx="{px:.1f}" cy="{py:.1f}" r="3"/><circle class="hit" cx="{px:.1f}" cy="{py:.1f}" r="9"><title>{html.escape(tip)}</title></circle>')
    return "".join(out) + "</svg>"


def bars(rows):
    """Instructions after as a share of before; rows are (label, before, after)."""
    rows = sorted(rows, key=lambda r: r[2] / r[1])
    W, L, R, row = 760, 170, 170, 18
    top = max(1.2, max(r[2] / r[1] for r in rows))
    x = lambda v: L + v / top * (W - L - R)
    H = len(rows) * row + 24
    out = [f'<svg viewBox="0 0 {W} {H}" role="img" aria-label="Instructions after, relative to before">']
    for v in (0, 0.25, 0.5, 0.75, 1):
        out.append(f'<line class="{"axis" if v == 1 else "grid"}" x1="{x(v):.1f}" x2="{x(v):.1f}" y1="0" y2="{H-20}"/><text x="{x(v):.1f}" y="{H-5}" text-anchor="middle">{v:.0%}</text>')
    for i, (label, before, after) in enumerate(rows):
        at = i * row
        out.append(f'<text x="{L-8}" y="{at+13}" text-anchor="end">{html.escape(label)}</text><rect class="bar" x="{L}" y="{at+3}" width="{max(x(after/before)-L, 1):.1f}" height="{row-6}" rx="2"/>'
                   f'<text x="{W-R+8}" y="{at+13}">{scale.fmt_num(float(before), 1)} → {scale.fmt_num(float(after), 1)}</text>')
    return "".join(out) + "</svg>"


STYLE = """:root{--surface:#fff;--plane:#f9f9f9;--ink:#191919;--ink2:#666;--grid:#e7e7e7;--axis:#c2c2c2;--base:#f47230;--new:#257de0;--node:#00b894}
@media (prefers-color-scheme:dark){:root{--surface:#191919;--plane:#0b0b0b;--ink:#efefef;--ink2:#9c9c9c;--grid:#303030;--axis:#474747;--base:#e76624;--new:#338ced;--node:#00a888}}
body{margin:0 auto;max-width:1240px;padding:24px;background:var(--plane);color:var(--ink);font:15px/1.5 system-ui,sans-serif}
h1{font-size:24px}h2{font-size:19px;margin-top:36px}h3{font-size:15px;margin:0 0 6px}p{max-width:75ch}
.panels{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:16px}.card{background:var(--surface);border:1px solid var(--grid);border-radius:8px;padding:14px}
svg{display:block;width:100%;height:auto}svg text{font-size:11px;fill:var(--ink2)}.grid{stroke:var(--grid)}.axis{stroke:var(--axis)}
.line{fill:none;stroke-width:2}.dash{stroke-dasharray:4 4}.dot{stroke:var(--surface)}.ring{fill:var(--surface);stroke-width:1.5}.hit{fill:transparent}.bar{fill:var(--new)}
.line.base,.ring.base{stroke:var(--base)}.line.new,.ring.new{stroke:var(--new)}.line.node,.ring.node{stroke:var(--node)}.dot.base{fill:var(--base)}.dot.new{fill:var(--new)}.dot.node{fill:var(--node)}
.key span{margin-right:18px}.key i{display:inline-block;width:14px;height:3px;margin-right:6px;vertical-align:middle}
.wide{overflow-x:auto}table{border-collapse:collapse;font-size:13px;font-variant-numeric:tabular-nums}th,td{padding:4px 10px;text-align:right;border-bottom:1px solid var(--grid)}th:first-child,td:first-child{text-align:left}summary{cursor:pointer;margin-top:8px}"""


def table(head, rows):
    cells = lambda tag, row: "<tr>" + "".join(f"<{tag}>{html.escape(str(c))}</{tag}>" for c in row) + "</tr>"
    return f'<div class="wide"><table><thead>{cells("th", head)}</thead><tbody>{"".join(cells("td", r) for r in rows)}</tbody></table></div>'


def render(report):
    key = "".join(f'<span><i style="background:var(--{k})"></i>{html.escape(report["labels"][k])}</span>' for k in SERIES)
    cards = []
    for name, sweep in report["sweeps"].items():
        rows = []
        for e, label in enumerate(scale.DECADE_LABELS):
            row = [label]
            for runtime in SERIES:
                r = sweep[runtime]["rows"][e]
                row.append(f"{scale.fmt_duration_ms(r['per_op_us'] / 1000)} {r['status']}" if r["per_op_us"] is not None else f"N/A, {r['reason']}")
            rows.append(row)
        cards.append(f'<section class="card"><h3>{html.escape(SWEEPS[name][0])}</h3>{panel(name, sweep)}<details><summary>Values per item</summary>{table(["items", *SERIES.values()], rows)}</details></section>')
    parts = [f'<h1>Porffor primitives and daemon load</h1><p>{html.escape(report["note"])}</p>']
    loads = report.get("loads")
    if loads:
        ops = [k for k, v in loads["base"].items() if isinstance(v, dict) and v.get("kiloInstructionsPerOp")]
        million = lambda run, op: loads[run][op]["kiloInstructionsPerOp"] / 1000
        parts.append('<h2>Daemon load, million instructions per request</h2><section class="card">' + bars([(op, million("base", op), million("new", op)) for op in ops])
                     + table(["workload", *SERIES.values(), "after / before"], [[op, *(f"{million(k, op):,.1f}" for k in SERIES), f"{million('new', op) / million('base', op):.2f}"] for op in ops]) + "</section>")
    counted = [(k, v["base"], v["new"]) for k, v in report["instructions"].items() if v["base"] and v["new"]]
    if counted:
        parts.append('<h2>Primitives, instructions per item at 1,000 items</h2><section class="card">' + bars(counted) + "</section>")
    parts.append(f'<h2>CPU time per item over 12 powers of ten</h2><p class="key">{key}</p><p>Solid lines and filled dots are measured (median of five samples), dashed lines and rings projected. A line ends where the runtime cannot hold more or too few sizes were measured to project from; the tables say which.</p><div class="panels">{"".join(cards)}</div>')
    return f'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Porffor primitives and daemon load</title><style>{STYLE}</style></head><body>{"".join(parts)}</body></html>\n'


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--base"); ap.add_argument("--new"); ap.add_argument("--node", default="node")
    ap.add_argument("--load", nargs="*", default=[], metavar="NAME=FILE")
    ap.add_argument("--budget-ms", type=int, default=3000)
    ap.add_argument("--jobs", type=int, default=4)
    ap.add_argument("--from-json"); ap.add_argument("--out-json"); ap.add_argument("--out-html", required=True)
    args = ap.parse_args()
    if args.from_json:
        report = json.loads(Path(args.from_json).read_text())
    else:
        if not args.base or not args.new:
            ap.error("--base and --new, or --from-json")
        program = str(ROOT / "porffor-primitives.mjs")
        binaries = {"base": str(Path(args.base).resolve()), "new": str(Path(args.new).resolve())}
        commands = {"base": [binaries["base"]], "new": [binaries["new"]], "node": [args.node, program]}
        names = [line.split(":")[0].strip() for line in Path(program).read_text().splitlines() if line.startswith("  ") and ": (n) =>" in line[:40]]
        with ThreadPoolExecutor(args.jobs) as pool:
            swept = dict(pool.map(lambda name: measure(commands, name, args.budget_ms), SWEEPS))
            counts = list(pool.map(lambda name: {k: instructions(b, name) for k, b in binaries.items()}, names))
        host = scale.collect_host_info(ROOT.parent, args.node)
        report = {
            "note": f"{host['timestamp_utc'][:10]}, {host['cpu_model']}, {host['cpu_cores']} threads, busy host. Before and after are the same program and flags with and without Porffor patches 24 and 25; in the daemon load, after also has the new terminal codec; Node is {host['node_version']}.",
            "labels": {"base": "Before", "new": "After", "node": f"Node {host['node_version']}"},
            "instructions": dict(zip(names, counts)),
            "sweeps": {name: {k: series(name, k, rows) for k, rows in runs.items()} for name, runs in swept.items()},
            "loads": {k: json.loads(Path(f).read_text().strip().splitlines()[-1]) for k, f in (item.split("=", 1) for item in args.load)},
        }
        if args.out_json:
            Path(args.out_json).write_text(json.dumps(report, separators=(",", ":")) + "\n")
    Path(args.out_html).write_text(render(report))


if __name__ == "__main__":
    main()
