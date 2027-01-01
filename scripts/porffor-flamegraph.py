#!/usr/bin/env python3
"""Before, after and differential flamegraphs of two perf recordings, in one self-contained HTML file.

  porffor-flamegraph.py --before old.data --after new.data --out-json trees.json --out-html flame.html
  porffor-flamegraph.py --from-json trees.json --out-html flame.html

Record frame-pointer builds that are not stripped, for example with porffor-load.mjs --perf. The
differential graph has the shape of the recording after, colored by each frame's change in samples:
both recordings must count instructions over the same work, so samples compare directly.
"""
import argparse, collections, html, json, re, subprocess
from pathlib import Path

WIDTH, ROW, LEAST = 1200, 17, 0.0015  # frames under 0.15% of the wider recording are left out


def name(symbol):
    symbol = re.sub(r"\+0x[0-9a-f]+$", "", symbol)
    symbol = re.sub(r"^guard_", "", re.sub(r"\.(constprop|isra|part|cold|llvm)\.?\d*", "", symbol))
    symbol = re.sub(r"^p_(builtins__|[0-9a-z]{6,7}_)", "", symbol)
    # module hashes and closure numbers differ between checkouts
    return re.sub(r"(_anonymous)_\d+$", r"\1", re.sub(r"_m[0-9a-z]{6,7}$", "", symbol))


def stacks(path):
    script = subprocess.run(["perf", "script", "-i", path, "-F", "ip,sym"], capture_output=True, text=True, check=True, timeout=600)
    counts, stack = collections.Counter(), []
    for line in script.stdout.splitlines() + [""]:
        if line.strip():
            stack.append(name(line.split(None, 1)[1] if " " in line.strip() else "?"))
        elif stack:
            # recursion adds depth without telling more
            frames = [f for i, f in enumerate(reversed(stack)) if i == 0 or f != stack[len(stack) - i]]
            counts[";".join(frames[:80])] += 1
            stack = []
    return counts


def tree(counts):
    root: dict = {"n": 0, "kids": {}}
    for stack, n in counts.items():
        node = root
        node["n"] += n
        for frame in stack.split(";"):
            node = node["kids"].setdefault(frame, {"n": 0, "kids": {}})
            node["n"] += n
    return root


def prune(node, least):
    return {"n": node["n"], "kids": {k: prune(v, least) for k, v in node["kids"].items() if v["n"] >= least}}


def depth(node):
    return 1 + max((depth(kid) for kid in node["kids"].values()), default=0)


def draw(root, other, total, title):
    """other: the tree to color against, or None."""
    rows = depth(root)
    out = [f'<svg viewBox="0 0 {WIDTH} {rows * ROW}" role="img" aria-label="{html.escape(title)}">']

    def visit(label, node, twin, x, level):
        w = node["n"] / total * WIDTH
        y = (rows - 1 - level) * ROW
        tip = f"{label}: {node['n']:,} samples, {node['n'] / total:.1%}"
        if other is None:
            color = f"hsl({28 + sum(map(ord, label)) % 24} 85% {62 + sum(map(ord, label)) % 7}%)"
        else:
            was = twin["n"] if twin else 0
            change = (node["n"] - was) / max(node["n"], was, 1)
            tip += f", before {was:,} ({node['n'] - was:+,})"
            color = f"hsl({8 if change > 0 else 212} {80 if abs(change) > 0.03 else 0}% {94 - 34 * min(abs(change), 1):.0f}%)"
        out.append(f'<g><title>{html.escape(tip)}</title><rect x="{x:.1f}" y="{y}" width="{max(w - 0.5, 0.3):.1f}" height="{ROW - 1}" fill="{color}"/>')
        if w > 40:
            out.append(f'<text x="{x + 3:.1f}" y="{y + 12}">{html.escape(label[:int(w / 6.4)])}</text>')
        out.append("</g>")
        for kid, below in sorted(node["kids"].items()):
            visit(kid, below, twin["kids"].get(kid) if twin else None, x, level + 1)
            x += below["n"] / total * WIDTH

    visit("all", root, other, 0, 0)
    return "".join(out) + "</svg>"


def render(data):
    trees = {k: data[k] for k in ("before", "after")}
    total = max(t["n"] for t in trees.values())
    cut = {k: prune(t, total * LEAST) for k, t in trees.items()}
    change = trees["after"]["n"] / trees["before"]["n"] - 1
    parts = [
        ("Difference", f"The recording after, {trees['after']['n']:,} samples against {trees['before']['n']:,} before ({change:+.1%}). Blue frames cost less than before, red more, by the depth of color; gray is within 3%.", draw(cut["after"], trees["before"], total, "Differential flamegraph")),
        ("Before", f"{trees['before']['n']:,} samples.", draw(cut["before"], None, total, "Flamegraph before")),
        ("After", f"{trees['after']['n']:,} samples, on the same scale.", draw(cut["after"], None, total, "Flamegraph after")),
    ]
    style = "body{margin:0 auto;max-width:1240px;padding:20px;background:#fff;color:#191919;font:15px/1.5 system-ui,sans-serif}h1{font-size:22px}h2{font-size:18px;margin-top:32px}svg{display:block;width:100%;height:auto}svg text{font:11px ui-monospace,monospace;fill:#191919;pointer-events:none}g:hover rect{stroke:#191919}"
    body = "".join(f"<h2>{t}</h2><p>{html.escape(p)}</p>{svg}" for t, p, svg in parts)
    title = html.escape(data.get("title", "Porffor daemon flamegraphs"))
    heading = html.escape(data.get("title", "Paseo daemon worker, user instructions"))
    return f'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>{title}</title><style>{style}</style></head><body><h1>{heading}</h1><p>{html.escape(data["note"])}</p>{body}</body></html>\n'


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    for option in ("--before", "--after", "--from-json", "--out-json"):
        ap.add_argument(option)
    ap.add_argument("--note", default="One sample per 1,000,003 user instructions of the daemon worker under scripts/porffor-load.mjs.")
    ap.add_argument("--title")
    ap.add_argument("--out-html", required=True)
    args = ap.parse_args()
    if args.from_json:
        data = json.loads(Path(args.from_json).read_text())
    elif args.before and args.after:
        data = {"note": args.note, "before": tree(stacks(args.before)), "after": tree(stacks(args.after))}
        # finer than what is drawn, so a frame drawn in one graph is found in the other
        least = max(data[k]["n"] for k in ("before", "after")) * LEAST / 6
        for k in ("before", "after"):
            data[k] = prune(data[k], least)
    else:
        ap.error("--before and --after, or --from-json")
    if args.title:
        data["title"] = args.title
    if args.out_json:
        Path(args.out_json).write_text(json.dumps(data, separators=(",", ":")) + "\n")
    Path(args.out_html).write_text(render(data))


if __name__ == "__main__":
    main()
