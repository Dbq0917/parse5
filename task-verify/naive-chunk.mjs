#!/usr/bin/env node
// Reproduces the buggy "split into fixed byte chunks, parse each chunk with a
// fresh parser, concatenate" approach from the brief. It is a negative control:
// every chunk gets its own SAXParser, UTF-8 is decoded per slice (so split
// multibyte sequences break too), and a row still open at the chunk edge is
// flushed as a partial record (the "拼" artifact). In --mode strict only rows
// whose closing </tr> is inside the same chunk survive, reproducing row loss.

import fs from 'node:fs';
import { SAXParser } from 'parse5-sax-parser';
import { detectColumnMapping, countOrderInversions } from '../scripts/order-preview.mjs';

export const BROKEN_ENTITY_TAIL_RE = /&(?:#[0-9a-fA-F]{0,8}|[a-zA-Z]{1,8})$/;
export const BARE_AMP_TAIL_RE = /&$/;

export function peakRssMb(maxRssRaw) {
    // ru_maxrss is KiB on Linux and bytes on macOS.
    return maxRssRaw > 10_000_000 ? maxRssRaw / 1024 / 1024 : maxRssRaw / 1024;
}

export function countBrokenEntityTails(notes) {
    let broken = 0;
    let bareAmp = 0;
    const samples = [];
    for (const note of notes) {
        const text = String(note ?? '');
        if (BROKEN_ENTITY_TAIL_RE.test(text)) {
            broken += 1;
            if (samples.length < 8) samples.push(text.slice(-24));
        } else if (BARE_AMP_TAIL_RE.test(text)) {
            bareAmp += 1;
        }
    }
    return { broken, bareAmp, samples };
}

function parseArgs(argv) {
    const options = { chunkBytes: 4096, mode: 'flush' };
    const positional = [];
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--chunk-bytes') options.chunkBytes = Number(argv[++i]);
        else if (arg === '--mode') options.mode = argv[++i];
        else if (arg === '--out') options.out = argv[++i];
        else if (arg === '--metrics-out') options.metricsOut = argv[++i];
        else positional.push(arg);
    }
    options.input = positional[0];
    return options;
}

// Minimal per-chunk row collector mirroring the naive extraction logic.
function createChunkCollector() {
    const rawRows = [];
    const stack = [];
    const parser = new SAXParser();

    parser.on('startTag', (tag) => {
        if (tag.tagName === 'tr') stack.push({ cells: [], cell: null });
        const row = stack[stack.length - 1];
        if (row && (tag.tagName === 'td' || tag.tagName === 'th') && row.cell === null) row.cell = '';
    });
    parser.on('text', (token) => {
        const row = stack[stack.length - 1];
        if (row && row.cell !== null) row.cell += token.text;
    });
    parser.on('endTag', (tag) => {
        if (tag.tagName === 'td' || tag.tagName === 'th') {
            const row = stack[stack.length - 1];
            if (row && row.cell !== null) {
                row.cells.push(row.cell);
                row.cell = null;
            }
        } else if (tag.tagName === 'tr') {
            const row = stack.pop();
            if (row) {
                if (row.cell !== null) row.cells.push(row.cell);
                rawRows.push(row.cells);
            }
        }
    });

    return {
        parser,
        rawRows,
        flushOpenRow() {
            while (stack.length > 0) {
                const row = stack.pop();
                if (row.cell !== null) row.cells.push(row.cell);
                rawRows.push(row.cells);
            }
        },
    };
}

async function processChunk(chunkBuffer, mode) {
    const collector = createChunkCollector();
    // Naive per-slice decoding: no streaming TextDecoder.
    collector.parser.write(chunkBuffer.toString('utf8'));
    collector.parser.end();
    await new Promise((resolve) => collector.parser.on('end', resolve));
    if (mode === 'flush') collector.flushOpenRow();
    return collector.rawRows;
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    if (!options.input) {
        process.stderr.write('usage: naive-chunk.mjs <input.html> [--chunk-bytes N] [--mode flush|strict] [--out f]\n');
        process.exit(2);
    }

    const startedAt = performance.now();
    const fileBuffer = fs.readFileSync(options.input);
    const allRawRows = [];
    for (let offset = 0; offset < fileBuffer.length; offset += options.chunkBytes) {
        const chunk = fileBuffer.subarray(offset, Math.min(offset + options.chunkBytes, fileBuffer.length));
        const rows = await processChunk(chunk, options.mode);
        allRawRows.push(...rows);
    }

    let mapping = null;
    let dataStart = 0;
    for (const cells of allRawRows) {
        if (cells.length === 0) continue;
        mapping = detectColumnMapping(cells);
        const headerLike =
            mapping.source === 'header' ||
            cells.some((cell) => /订单号|订单编号|单号|备注|note|remark/i.test(String(cell)));
        if (headerLike) dataStart = 1;
        break;
    }
    if (!mapping) mapping = { orderIndex: 0, noteIndex: 1, source: 'positional' };

    const records = [];
    for (let r = dataStart; r < allRawRows.length; r += 1) {
        const cells = allRawRows[r];
        records.push({
            i: records.length + 1,
            orderNo: cells[mapping.orderIndex] ?? '',
            note: mapping.noteIndex >= 0 ? (cells[mapping.noteIndex] ?? '') : '',
        });
    }

    const orderNumbers = records.map((record) => record.orderNo);
    const noteScan = countBrokenEntityTails(records.map((record) => record.note));
    const metrics = {
        event: 'naive-result',
        input: options.input,
        chunkBytes: options.chunkBytes,
        mode: options.mode,
        rawRows: allRawRows.length,
        rows: records.length,
        columnMapping: { source: mapping.source, orderIndex: mapping.orderIndex, noteIndex: mapping.noteIndex },
        inversions: countOrderInversions(orderNumbers),
        brokenEntityTails: noteScan.broken,
        bareAmpersandTails: noteScan.bareAmp,
        brokenSamples: noteScan.samples,
        elapsedMs: Number((performance.now() - startedAt).toFixed(2)),
        peakRssMb: Number(peakRssMb(process.resourceUsage().maxRSS).toFixed(2)),
    };

    if (options.out) {
        const stream = fs.createWriteStream(options.out, { encoding: 'utf8' });
        for (const record of records) stream.write(`${JSON.stringify(record)}\n`);
        stream.end();
        await new Promise((resolve) => stream.on('finish', resolve));
    }
    if (options.metricsOut) fs.writeFileSync(options.metricsOut, `${JSON.stringify(metrics, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify(metrics)}\n`);
}

main().catch((error) => {
    process.stderr.write(`naive-chunk failed: ${error?.stack || error}\n`);
    process.exit(1);
});
