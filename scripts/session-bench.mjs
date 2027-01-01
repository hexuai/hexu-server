#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, platform, release, totalmem, tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const completions = 'native/hexu-ui/src/ui/completions.rs';
const protocol = 'native/hexu-ui/src/protocol.rs';
const args = process.argv.slice(2);
const options = {
    baseline: '4d7c17e',
    candidate: 'worktree',
    mode: 'compare',
    samples: '7',
    'max-sessions': '100000',
};
for (let index = 0; index < args.length; index += 2) {
    const option = args[index].replace(/^--/, '');
    if (!Object.hasOwn(options, option) || args[index + 1] === undefined)
        throw new Error(`Unknown or incomplete option: ${args[index]}`);
    options[option] = args[index + 1];
}
if (!['compare', 'baseline', 'candidate', 'verify'].includes(options.mode))
    throw new Error('Mode must be compare, baseline, candidate, or verify');
for (const [name, max] of [['samples', 1000], ['max-sessions', 100000]]) {
    if (!/^\d+$/.test(options[name]) || +options[name] < 1 || +options[name] > max)
        throw new Error(`--${name} must be an integer between 1 and ${max}`);
}
const exec = promisify(execFile);
const run = async (command, args) =>
    (await exec(command, args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })).stdout;
const git = async (...args) => (await run('git', args)).trim();
const scratch = mkdtempSync(join(tmpdir(), 'session-bench-'));
const rustc = process.env.RUSTC ?? 'rustc';
const flags = ['--edition=2024', '-C', 'opt-level=3', '-D', 'warnings'];

function extract(source, declaration) {
    const item = source.match(new RegExp(`^${declaration}\\b[\\s\\S]*?^}\\r?$`, 'm'));
    if (!item) throw new Error(`Missing production Rust item: ${declaration}`);
    return item[0];
}

async function build(label, ref) {
    const revision = await git('rev-parse', ref === 'worktree' ? 'HEAD' : ref);
    const readSource = async path => ref === 'worktree' ? readFileSync(join(root, path), 'utf8')
        : git('show', `${revision}:${path}`);
    const source = await readSource(completions);
    const snapshotImpl = (await readSource(protocol)).split('impl AgentSnapshot {')[1];
    const title = snapshotImpl?.match(/^    pub fn display_title\b[\s\S]*?^    }\r?$/m)?.[0];
    if (!title) throw new Error('Missing AgentSnapshot::display_title');
    const offer = extract(source, 'struct Offer');
    const names = ['rank', 'format_session_reference', 'session_offers'];
    if (/^fn rank_lowered\b/m.test(source)) names.push('rank_lowered');
    const functions = names.map(name => extract(source, `fn ${name}`));
    const limit = source.match(/^const MIXED_SESSION_LIMIT: usize = [0-9]+;/m)?.[0] ?? '';
    const path = join(scratch, `${label}.rs`);
    const bin = join(scratch, label);
    writeFileSync(path, [
        readFileSync(join(root, 'scripts/session-bench.rs'), 'utf8'),
        limit,
        '#[derive(Debug, PartialEq, Eq)]',
        offer, ...functions,
        `impl Snapshot {\n${title}\n}`,
    ].join('\n\n'));
    await run(rustc, [...flags, path, '-o', bin]);
    const dirty = ref === 'worktree' && Boolean(await git('status', '--porcelain', '--', completions, protocol));
    return { bin, revision, dirty };
}

try {
    const labels = ['compare', 'verify'].includes(options.mode) ? ['baseline', 'candidate'] : [options.mode];
    const builds = {};
    for (const label of labels) builds[label] = await build(label, options[label]);
    let verified = null;
    if (labels.length === 2) {
        const baseline = await run(builds.baseline.bin, ['verify']);
        const candidate = await run(builds.candidate.bin, ['verify']);
        if (candidate !== baseline) {
            const baselineLines = baseline.trim().split('\n');
            const candidateLines = candidate.trim().split('\n');
            const mismatch = baselineLines.findIndex((line, index) => line !== candidateLines[index]);
            const index = mismatch === -1 ? baselineLines.length : mismatch;
            throw new Error(`Differential mismatch on line ${index + 1}\nbaseline: ${baselineLines[index]}\ncandidate: ${candidateLines[index]}`);
        }
        verified = baseline.trim().split('\n').length;
    }
    const sweep = Array.from({ length: 12 }, (_, power) => 10 ** power);
    const results = Object.fromEntries(labels.map(label => [label, {
        revision: builds[label].revision, dirty: builds[label].dirty, sizes: [],
    }]));
    if (options.mode !== 'verify') {
        for (const size of sweep) {
            for (const label of labels) {
                results[label].sizes.push(size <= +options['max-sessions']
                    ? { size, status: 'M', workloads: [] }
                    : { size, status: 'N/A', reason: '--max-sessions limit' });
            }
        }
        for (let sample = 0; sample < +options.samples; sample++) {
            const order = sample % 2 === 0 ? labels : [...labels].reverse();
            for (const label of order) {
                const rows = JSON.parse(await run(builds[label].bin, [options['max-sessions']]));
                for (const [index, workloads] of rows.entries()) {
                    const target = results[label].sizes[index].workloads;
                    for (const [workloadIndex, { elapsed_ns, ...workload }] of workloads.entries()) {
                        target[workloadIndex] ??= { ...workload, elapsed_ns: [] };
                        target[workloadIndex].elapsed_ns.push(elapsed_ns);
                    }
                }
            }
        }
    }
    console.log(JSON.stringify({
        schema: 1,
        options,
        host: { platform: platform(), release: release(), cpu: cpus()[0]?.model, logical_cpus: cpus().length, memory_bytes: totalmem() },
        compiler: (await run(rustc, ['-vV'])).trim(),
        flags,
        differential_cases: verified,
        results,
    }, null, 2));
} finally {
    rmSync(scratch, { recursive: true, force: true });
}
