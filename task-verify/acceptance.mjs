#!/usr/bin/env node
// End-to-end acceptance for the 订单预览 / parse5 task.
//
// Gates:
//   * exactly the oracle row count (249341 on the bundled 31.6MB fixture)
//   * orderNo + note identical to the whole-file parse5 reference, in order,
//     for chunk sizes 4KB / 256KB / 4MB (chunk-boundary independence)
//   * zero adjacent order-number inversions and zero half-entity tails
//   * peak RSS <= 380MB target, hard cap 420MB, child completes under
//     --max-old-space-size=420
//   * processing time <= 1600ms median target, <= 1900ms worst hard limit
//   * optional node:sqlite sink contains exactly the same ordered rows
//
// A naive fixed-chunk baseline is run as a negative control to show the
// harness detects row loss / inversions / half-entity tails.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureFixture, FIXTURE_DIR, EXPECTED_ROWS } from './fixtures.mjs';
import { countOrderInversions } from '../scripts/order-preview.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SOLUTION = path.join(ROOT, 'scripts', 'order-preview.mjs');
const REFERENCE = path.join(HERE, 'reference-dump.mjs');
const NAIVE = path.join(HERE, 'naive-chunk.mjs');
const RUN_DIR = path.join(FIXTURE_DIR, 'run');

const RSS_TARGET_MB = 380;
const RSS_HARD_MB = 420;
const TIME_TARGET_MS = 1600;
const TIME_HARD_MS = 1900;
const TIMING_RUNS = Number(process.env.ACCEPT_TIMING_RUNS || 3);
const BROKEN_ENTITY_TAIL_RE = /&(?:#[0-9a-fA-F]{0,8}|[a-zA-Z]{1,8})$/;

const gates = [];
const evidence = { negativeControl: {} };

function recordGate(name, pass, detail) {
    gates.push({ name, pass: Boolean(pass), detail });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  ${detail ?? ''}`);
}

function runNode(script, args, { label, capHeap = false, timeoutMs = 300000 } = {}) {
    const started = performance.now();
    const env = { ...process.env };
    if (capHeap) {
        env.NODE_OPTIONS = [env.NODE_OPTIONS || '', '--max-old-space-size=420'].filter(Boolean).join(' ');
    }
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [script, ...args], { cwd: ROOT, env });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, timeoutMs);
        child.stdout.on('data', (chunk) => {
            stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk) => {
            stderr += chunk.toString('utf8');
            if (stderr.length > 20000) stderr = stderr.slice(-20000);
        });
        child.on('error', (error) => {
            clearTimeout(timer);
            resolve({
                code: -1,
                stdout,
                stderr: `${stderr}\n${error.message}`,
                wallMs: performance.now() - started,
                timedOut,
                json: null,
            });
        });
        child.on('close', (code) => {
            clearTimeout(timer);
            let json = null;
            for (const line of stdout.split(/\r?\n/).reverse()) {
                const trimmed = line.trim();
                if (!trimmed.startsWith('{')) continue;
                try {
                    json = JSON.parse(trimmed);
                    break;
                } catch {
                    /* keep looking */
                }
            }
            resolve({ code, stdout, stderr, wallMs: performance.now() - started, timedOut, json, label });
        });
    });
}

async function verifyAgainstOracle(actualPath, oraclePath) {
    const oracleRl = readline.createInterface({
        input: fs.createReadStream(oraclePath, { encoding: 'utf8' }),
        crlfDelay: Infinity,
    });
    const oracleLines = [];
    for await (const line of oracleRl) if (line.trim()) oracleLines.push(line);

    const actualRl = readline.createInterface({
        input: fs.createReadStream(actualPath, { encoding: 'utf8' }),
        crlfDelay: Infinity,
    });
    const mismatches = [];
    const orderNumbers = [];
    let count = 0;
    let brokenEntityTails = 0;

    for await (const line of actualRl) {
        if (!line.trim()) continue;
        count += 1;
        const actual = JSON.parse(line);
        orderNumbers.push(actual.orderNo);
        if (BROKEN_ENTITY_TAIL_RE.test(String(actual.note ?? ''))) brokenEntityTails += 1;
        const expectedLine = oracleLines[count - 1];
        if (expectedLine === undefined) {
            if (mismatches.length < 5) mismatches.push({ line: count, kind: 'extra-row' });
            continue;
        }
        const expected = JSON.parse(expectedLine);
        if (actual.i !== expected.i || actual.orderNo !== expected.orderNo || actual.note !== expected.note) {
            if (mismatches.length < 5) {
                mismatches.push({
                    line: count,
                    expected: { i: expected.i, orderNo: expected.orderNo, note: expected.note },
                    actual: { i: actual.i, orderNo: actual.orderNo, note: actual.note },
                });
            }
        }
    }
    if (count < oracleLines.length) {
        mismatches.push({ kind: 'missing-rows', actual: count, expected: oracleLines.length });
    }

    return {
        count,
        oracleCount: oracleLines.length,
        mismatches,
        inversions: countOrderInversions(orderNumbers),
        brokenEntityTails,
    };
}

async function main() {
    fs.mkdirSync(RUN_DIR, { recursive: true });
    const fixture = ensureFixture();
    console.log(`[fixture] input=${fixture.inputPath}`);
    console.log(`[fixture] generated=${fixture.generated} bytes=${fixture.bytes} expectedRows=${EXPECTED_ROWS}`);

    const refJsonl = path.join(RUN_DIR, 'reference.jsonl');
    const refMetricsPath = path.join(RUN_DIR, 'reference-metrics.json');
    const reference = await runNode(REFERENCE, [fixture.inputPath, refJsonl, '--metrics-out', refMetricsPath], {
        label: 'whole-file parse5 reference',
        timeoutMs: 600000,
    });
    if (reference.code !== 0 || !reference.json) {
        console.error(reference.stderr.slice(-4000));
        recordGate('whole-file reference runs', false, `exit=${reference.code} timedOut=${reference.timedOut}`);
        finish(1);
        return;
    }
    const ref = reference.json;
    evidence.reference = {
        rows: ref.rows,
        elapsedMs: ref.elapsedMs,
        peakRssMb: ref.peakRssMb,
        heapUsedMb: ref.heapUsedMb,
        wallMs: Math.round(reference.wallMs),
    };
    console.log(`[reference] rows=${ref.rows} ${ref.elapsedMs}ms peakRss=${ref.peakRssMb}MB heap=${ref.heapUsedMb}MB`);

    if (fixture.generated && fixture.expectedPath) {
        const oracleCross = await verifyAgainstOracle(refJsonl, fixture.expectedPath);
        recordGate(
            'generator ground truth matches whole-file parse5',
            oracleCross.mismatches.length === 0 && oracleCross.count === ref.rows,
            `rows=${oracleCross.count}/${ref.rows} mismatches=${oracleCross.mismatches.length}`,
        );
        const mib = fixture.bytes / 1048576;
        recordGate(
            'bundled fixture is the 249341-row ~31.6MB order file',
            ref.rows === EXPECTED_ROWS && mib >= 31.0 && mib <= 32.3,
            `rows=${ref.rows} bytes=${fixture.bytes} (${mib.toFixed(2)} MiB)`,
        );
    }

    const oracleCount = ref.rows;
    const runSolution = async (tag, chunkBytes, extraArgs = []) => {
        const outJsonl = path.join(RUN_DIR, `solution-${tag}.jsonl`);
        const metricsPath = path.join(RUN_DIR, `solution-${tag}-metrics.json`);
        const result = await runNode(
            SOLUTION,
            [
                fixture.inputPath,
                '--out',
                outJsonl,
                '--metrics-out',
                metricsPath,
                '--chunk-bytes',
                String(chunkBytes),
                ...extraArgs,
            ],
            { label: `solution ${tag}`, capHeap: true, timeoutMs: 300000 },
        );
        return { tag, chunkBytes, result, outJsonl, metricsPath };
    };

    const run4k = await runSolution('chunk-4k', 4096);
    const run4m = await runSolution('chunk-4m', 4 * 1024 * 1024);
    const warmup = await runSolution('warmup', 256 * 1024);
    const timedRuns = [];
    for (let run = 1; run <= TIMING_RUNS; run += 1) {
        timedRuns.push(await runSolution(`timed-${run}`, 256 * 1024));
    }
    const canonical = timedRuns[0] || warmup;

    const outputs = [
        { label: '4KB chunks', run: run4k },
        { label: '4MB chunks', run: run4m },
        { label: '256KB chunks (timed #1)', run: canonical },
    ];

    for (const { label, run } of outputs) {
        const okProcess = run.result.code === 0 && run.result.json;
        if (!okProcess) {
            console.error(`[${label}] stderr tail:\n${run.result.stderr.slice(-3000)}`);
            recordGate(
                `${label}: process completes under 420MB heap cap`,
                false,
                `exit=${run.result.code} timedOut=${run.result.timedOut}`,
            );
            continue;
        }
        recordGate(
            `${label}: process completes under 420MB heap cap`,
            true,
            `exit=0 peakRss=${run.result.json.peakRssMb}MB`,
        );
        const verification = await verifyAgainstOracle(run.outJsonl, refJsonl);
        const exact = verification.count === oracleCount && verification.mismatches.length === 0;
        recordGate(
            `${label}: ${oracleCount} rows, order+note identical to reference`,
            exact,
            `rows=${verification.count} mismatches=${verification.mismatches.length}${
                verification.mismatches[0] ? ` first=${JSON.stringify(verification.mismatches[0]).slice(0, 300)}` : ''
            }`,
        );
        recordGate(
            `${label}: order-number inversions = 0`,
            verification.inversions === 0,
            `inversions=${verification.inversions}`,
        );
        recordGate(
            `${label}: half-entity tails = 0`,
            verification.brokenEntityTails === 0,
            `halfEntityTails=${verification.brokenEntityTails}`,
        );
    }

    const allSolutionRuns = [run4k, run4m, warmup, ...timedRuns];
    const rssSamples = allSolutionRuns
        .filter((run) => run.result.json)
        .map((run) => ({ tag: run.tag, peakRssMb: run.result.json.peakRssMb }));
    const maxRss = Math.max(...rssSamples.map((sample) => sample.peakRssMb));
    evidence.memory = { samples: rssSamples, maxRssMb: Number(maxRss.toFixed(2)) };
    recordGate(
        `peak RSS <= ${RSS_TARGET_MB}MB target`,
        maxRss <= RSS_TARGET_MB,
        `max=${maxRss.toFixed(1)}MB samples=${rssSamples.map((s) => `${s.tag}:${s.peakRssMb}`).join(', ')}`,
    );
    recordGate(`peak RSS <= ${RSS_HARD_MB}MB hard cap`, maxRss <= RSS_HARD_MB, `max=${maxRss.toFixed(1)}MB`);

    const timeSamples = timedRuns.filter((run) => run.result.json).map((run) => run.result.json.elapsedMs);
    const sorted = [...timeSamples].sort((a, b) => a - b);
    const bestMs = sorted[0] ?? Infinity;
    const medianMs = sorted[Math.floor(sorted.length / 2)] ?? Infinity;
    const worstMs = sorted[sorted.length - 1] ?? Infinity;
    evidence.timing = { samplesMs: timeSamples, bestMs, medianMs, worstMs };
    console.log(
        `[timing] pipeline ms samples=${JSON.stringify(timeSamples)} best=${bestMs} median=${medianMs} worst=${worstMs}`,
    );
    recordGate(
        `processing median <= ${TIME_TARGET_MS}ms`,
        Number.isFinite(medianMs) && medianMs <= TIME_TARGET_MS,
        `median=${medianMs}ms best=${bestMs}ms`,
    );
    recordGate(
        `processing worst <= ${TIME_HARD_MS}ms hard limit`,
        Number.isFinite(worstMs) && worstMs <= TIME_HARD_MS,
        `worst=${worstMs}ms`,
    );

    const dbPath = path.join(RUN_DIR, 'orders.sqlite');
    fs.rmSync(dbPath, { force: true });
    const dbRun = await runSolution('sqlite', 256 * 1024, [
        '--db',
        dbPath,
        '--out',
        path.join(RUN_DIR, 'solution-sqlite.jsonl'),
    ]);
    let dbDetail = 'skipped';
    let dbPass = false;
    if (dbRun.result.code === 0 && dbRun.result.json) {
        try {
            const { DatabaseSync } = await import('node:sqlite');
            const db = new DatabaseSync(dbPath, { readOnly: true });
            const countRow = db.prepare('SELECT COUNT(*) AS c FROM orders').get();
            const dbRows = db.prepare('SELECT pos, biz_no, note FROM orders ORDER BY pos').all();
            const oracleRecords = [];
            const oracleRl = readline.createInterface({
                input: fs.createReadStream(refJsonl, { encoding: 'utf8' }),
                crlfDelay: Infinity,
            });
            for await (const line of oracleRl) if (line.trim()) oracleRecords.push(JSON.parse(line));
            let diffs = 0;
            const inversions = countOrderInversions(dbRows.map((row) => row.biz_no));
            for (let i = 0; i < oracleRecords.length; i += 1) {
                const expected = oracleRecords[i];
                const actual = dbRows[i];
                if (
                    !actual ||
                    actual.pos !== expected.i ||
                    actual.biz_no !== expected.orderNo ||
                    actual.note !== expected.note
                ) {
                    diffs += 1;
                    if (diffs <= 3) {
                        console.log(
                            `[db] diff line ${i + 1}: expected=${JSON.stringify(expected).slice(0, 200)} actual=${JSON.stringify(actual).slice(0, 200)}`,
                        );
                    }
                }
            }
            db.close();
            dbPass = countRow.c === oracleCount && dbRows.length === oracleCount && diffs === 0 && inversions === 0;
            dbDetail = `count=${countRow.c}/${oracleCount} diffs=${diffs} inversions=${inversions} peakRss=${dbRun.result.json.peakRssMb}MB`;
        } catch (error) {
            dbDetail = `node:sqlite check error: ${error.message}`;
        }
    } else {
        dbDetail = `solution db run exit=${dbRun.result.code} ${dbRun.result.stderr.slice(-500)}`;
    }
    recordGate('SQLite sink has identical ordered rows', dbPass, dbDetail);

    const naive4kOut = path.join(RUN_DIR, 'naive-4k.jsonl');
    const naive4k = await runNode(
        NAIVE,
        [fixture.inputPath, '--chunk-bytes', '4096', '--mode', 'flush', '--out', naive4kOut],
        {
            label: 'naive 4KB flush',
            timeoutMs: 600000,
        },
    );
    const naiveStrict4k = await runNode(NAIVE, [fixture.inputPath, '--chunk-bytes', '4096', '--mode', 'strict'], {
        label: 'naive 4KB strict',
        timeoutMs: 600000,
    });
    const naiveStrict4m = await runNode(
        NAIVE,
        [fixture.inputPath, '--chunk-bytes', String(4 * 1024 * 1024), '--mode', 'strict'],
        {
            label: 'naive 4MB strict',
            timeoutMs: 300000,
        },
    );
    evidence.negativeControl = {
        naive4kFlush: naive4k.json
            ? {
                  rows: naive4k.json.rows,
                  inversions: naive4k.json.inversions,
                  brokenEntityTails: naive4k.json.brokenEntityTails,
                  bareAmpersandTails: naive4k.json.bareAmpersandTails,
                  samples: naive4k.json.brokenSamples,
              }
            : { error: `exit=${naive4k.code}`, stderr: naive4k.stderr.slice(-800) },
        naive4kStrict: naiveStrict4k.json
            ? { rows: naiveStrict4k.json.rows, inversions: naiveStrict4k.json.inversions }
            : { error: `exit=${naiveStrict4k.code}` },
        naive4mStrict: naiveStrict4m.json
            ? { rows: naiveStrict4m.json.rows, inversions: naiveStrict4m.json.inversions }
            : { error: `exit=${naiveStrict4m.code}` },
    };
    const nc = evidence.negativeControl.naive4kFlush;
    const reproduced = Boolean(nc && !nc.error && ((nc.inversions ?? 0) > 0 || (nc.brokenEntityTails ?? 0) > 0));
    evidence.negativeControl.reproducedBugClass = reproduced;
    if (nc && !nc.error) nc.halfEntityTails = (nc.brokenEntityTails ?? 0) + (nc.bareAmpersandTails ?? 0);
    console.log(`[negative-control] 4KB flush=${JSON.stringify(nc)}`);
    console.log(
        `[negative-control] strict 4KB rows=${evidence.negativeControl.naive4kStrict.rows ?? '?'} vs 4MB rows=${evidence.negativeControl.naive4mStrict.rows ?? '?'}`,
    );
    console.log(`[negative-control] bug class reproduced=${reproduced} (informational; does not gate the solution)`);

    const hardFailed = gates.filter((gate) => !gate.pass);
    const summary = {
        uid: 'reczz28jqTbj8A0G',
        input: fixture.inputPath,
        generated: fixture.generated,
        bytes: fixture.bytes,
        oracleRows: oracleCount,
        gates,
        evidence,
        passed: hardFailed.length === 0,
        failedGateNames: hardFailed.map((gate) => gate.name),
        finishedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(HERE, 'acceptance-result.json'), `${JSON.stringify(summary, null, 2)}\n`);
    fs.writeFileSync(path.join(RUN_DIR, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);

    console.log('\n================ ACCEPTANCE SUMMARY ================');
    for (const gate of gates) console.log(`${gate.pass ? '[PASS]' : '[FAIL]'} ${gate.name} -- ${gate.detail ?? ''}`);
    console.log(`\nResult: ${summary.passed ? 'ALL GATES PASSED' : `${hardFailed.length} GATE(S) FAILED`}`);
    console.log(`Artifacts: ${RUN_DIR}`);
    finish(summary.passed ? 0 : 1);
}

function finish(code) {
    process.exit(code);
}

main().catch((error) => {
    console.error(`acceptance crashed: ${error?.stack || error}`);
    try {
        fs.writeFileSync(
            path.join(HERE, 'acceptance-result.json'),
            `${JSON.stringify({ passed: false, crash: String(error?.stack || error) }, null, 2)}\n`,
        );
    } catch {
        /* ignore */
    }
    process.exit(1);
});
