#!/usr/bin/env node
// Streaming order-table preview/import built on parse5's SAX tokenizer.
//
// The whole file is parsed with ONE persistent parse5 Tokenizer. Fixed-size byte
// chunks are only an IO transport: a streaming TextDecoder carries split
// UTF-8 sequences and the tokenizer keeps partial tags/entities across
// writes, so chunk boundaries cannot truncate a note entity or split a row.
// Rows are emitted and sunk immediately; no DOM and no record array is
// retained, which keeps peak RSS flat regardless of file size.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Tokenizer } from 'parse5';

export const DEFAULT_CHUNK_BYTES = 256 * 1024;
export const JSONL_FLUSH_BYTES = 1 << 20;

const ORDER_HEADER_RE =
    /(订单号|订单编号|订单id|订单ID|单号|业务单号|单据号|order[_\s-]?no|order[_\s-]?id|orderid|biz[_\s-]?no|bizno)/i;
const NOTE_HEADER_RE = /(备注信息|订单备注|备注|附注|说明|remark|note|memo|comment)/i;
const ID_LIKE_CELL_RE = /^[A-Za-z0-9][A-Za-z0-9_\-]{5,}$/;
const BROKEN_ENTITY_TAIL_RE = /&(?:#[0-9a-fA-F]{0,8}|[a-zA-Z]{1,8})$/;

export function normalizeHeaderCell(value) {
    return String(value ?? '')
        .replace(/[\s 　]+/g, '')
        .toLowerCase();
}

export function compareOrderNo(previous, current) {
    const a = String(previous ?? '');
    const b = String(current ?? '');
    if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
        if (a.length !== b.length) return a.length < b.length ? -1 : 1;
        return a === b ? 0 : a < b ? -1 : 1;
    }
    if (a === b) return 0;
    return a < b ? -1 : 1;
}

export function countOrderInversions(orderNumbers) {
    let inversions = 0;
    for (let i = 1; i < orderNumbers.length; i += 1) {
        if (compareOrderNo(orderNumbers[i - 1], orderNumbers[i]) > 0) inversions += 1;
    }
    return inversions;
}

// Detects the 单号 / 备注 columns from a header row's decoded cell texts.
// Explicit indexes (0-based) or header names can be supplied via options.
export function detectColumnMapping(headerCells, options = {}) {
    const cells = headerCells.map((cell) => String(cell ?? '').trim());
    const resolveExplicit = (spec, pattern) => {
        if (spec === undefined || spec === null || spec === '') return null;
        if (/^\d+$/.test(String(spec))) {
            const index = Number(spec);
            return index >= 0 && index < cells.length ? index : null;
        }
        const wanted = normalizeHeaderCell(spec);
        const byName = cells.findIndex((cell) => normalizeHeaderCell(cell) === wanted);
        if (byName >= 0) return byName;
        const byPattern = cells.findIndex((cell) => pattern.test(cell));
        return byPattern >= 0 ? byPattern : null;
    };

    let orderIndex = resolveExplicit(options.orderColumn, ORDER_HEADER_RE);
    let noteIndex = resolveExplicit(options.noteColumn, NOTE_HEADER_RE);

    if (orderIndex === null) {
        const index = cells.findIndex((cell) => ORDER_HEADER_RE.test(cell));
        if (index !== -1) orderIndex = index;
    }
    if (noteIndex === null) {
        const index = cells.findIndex((cell) => NOTE_HEADER_RE.test(cell));
        if (index !== -1) noteIndex = index;
    }
    if (orderIndex === null) {
        const index = cells.findIndex((cell) => /\d/.test(cell) && ID_LIKE_CELL_RE.test(cell.replace(/\s+/g, '')));
        if (index !== -1) orderIndex = index;
    }
    if (noteIndex === null || noteIndex < 0) noteIndex = cells.length - 1;
    if (orderIndex === null || orderIndex < 0) orderIndex = 0;

    const source =
        options.orderColumn !== undefined || options.noteColumn !== undefined
            ? 'cli'
            : cells.some((cell) => ORDER_HEADER_RE.test(cell) || NOTE_HEADER_RE.test(cell))
              ? 'header'
              : 'positional';

    return { orderIndex, noteIndex, source, headerCells: cells };
}

// Consumes SAX events for one order table and hands completed rows to
// `onRecord`. Only the current row's cells are retained.
export class OrderRowExtractor {
    constructor(source, { onRecord, orderColumn, noteColumn, includeCells = false } = {}) {
        this.onRecord = onRecord;
        this.includeCells = includeCells;
        this.options = { orderColumn, noteColumn };
        this.rowStack = [];
        this.recordCount = 0;
        this.mapping = null;
        this.headerRowCount = 0;
        this.inversions = 0;
        this.brokenEntityTails = 0;
        this.previousOrderNo = null;

        // A SAXParser is also accepted so the extractor can be reused with
        // parse5-sax-parser, but the CLI feeds a Tokenizer directly.
        if (source && typeof source.on === 'function') {
            source.on('startTag', (tag) => this.onStartTag(tag.tagName));
            source.on('text', (token) => this.onText(token.text));
            source.on('endTag', (tag) => this.onEndTag(tag.tagName));
        }
    }

    onStartTag(tagOrName) {
        const tagName = typeof tagOrName === 'string' ? tagOrName : tagOrName.tagName;
        if (tagName === 'tr') {
            this.rowStack.push({ cells: [], cell: null, hasHeaderCell: false });
            return;
        }
        const row = this.rowStack[this.rowStack.length - 1];
        if (row && tagName === 'th') row.hasHeaderCell = true;
        if (row && (tagName === 'td' || tagName === 'th') && row.cell === null) {
            row.cell = '';
        }
    }

    onText(text) {
        const row = this.rowStack[this.rowStack.length - 1];
        if (row && row.cell !== null) row.cell += text;
    }

    onCharacter(token) {
        this.onText(token.chars);
    }

    onWhitespaceCharacter(token) {
        this.onText(token.chars);
    }

    onNullCharacter(token) {
        this.onText(token.chars);
    }

    onComment() {
        // Comments do not contribute table cell text.
    }

    onDoctype() {
        // Doctypes do not contribute table cell text.
    }

    onEof() {
        // Pending rows are flushed after the final write.
    }

    onEndTag(tagOrName) {
        const tagName = typeof tagOrName === 'string' ? tagOrName : tagOrName.tagName;
        if (tagName === 'td' || tagName === 'th') {
            const row = this.rowStack[this.rowStack.length - 1];
            if (row && row.cell !== null) {
                row.cells.push(row.cell);
                row.cell = null;
            }
            return;
        }
        if (tagName === 'tr') {
            const row = this.rowStack.pop();
            if (row) this.finishRow(row);
        }
    }

    finishRow(row) {
        if (row.cell !== null) {
            row.cells.push(row.cell);
            row.cell = null;
        }
        const cells = row.cells;
        if (cells.length === 0) return;

        if (this.mapping === null) {
            const candidate = detectColumnMapping(cells, this.options);
            const looksLikeHeader =
                row.hasHeaderCell ||
                cells.some((cell) => ORDER_HEADER_RE.test(String(cell))) ||
                cells.some((cell) =>
                    ['备注', '备注信息', '订单备注', '附注', '说明', 'remark', 'note', 'memo', 'comment'].includes(
                        normalizeHeaderCell(cell),
                    ),
                );
            this.mapping = candidate;
            if (looksLikeHeader) {
                this.headerRowCount += 1;
                return;
            }
        }

        const { orderIndex, noteIndex } = this.mapping;
        this.recordCount += 1;
        const orderNo = cells[orderIndex] ?? '';
        const note = noteIndex >= 0 ? (cells[noteIndex] ?? '') : '';
        if (this.previousOrderNo !== null && compareOrderNo(this.previousOrderNo, orderNo) > 0) {
            this.inversions += 1;
        }
        if (BROKEN_ENTITY_TAIL_RE.test(note)) this.brokenEntityTails += 1;
        this.previousOrderNo = orderNo;

        const record = { i: this.recordCount, orderNo, note };
        if (this.includeCells) record.cells = cells;
        this.onRecord(record);
    }

    flush() {
        while (this.rowStack.length > 0) {
            this.finishRow(this.rowStack.pop());
        }
    }
}

function parseCliArgs(argv) {
    const args = { chunkBytes: DEFAULT_CHUNK_BYTES, includeCells: false, quiet: false };
    const positional = [];
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        const next = () => argv[++i];
        switch (arg) {
            case '--out':
                args.out = next();
                break;
            case '--db':
                args.db = next();
                break;
            case '--metrics-out':
                args.metricsOut = next();
                break;
            case '--chunk-bytes':
                args.chunkBytes = Number(next());
                break;
            case '--order-col':
                args.orderColumn = next();
                break;
            case '--note-col':
                args.noteColumn = next();
                break;
            case '--include-cells':
                args.includeCells = true;
                break;
            case '--quiet':
                args.quiet = true;
                break;
            case '-h':
            case '--help':
                args.help = true;
                break;
            default:
                if (arg.startsWith('--chunk-bytes=')) args.chunkBytes = Number(arg.slice('--chunk-bytes='.length));
                else if (arg.startsWith('--out=')) args.out = arg.slice(6);
                else if (arg.startsWith('--db=')) args.db = arg.slice(5);
                else if (arg.startsWith('--metrics-out=')) args.metricsOut = arg.slice('--metrics-out='.length);
                else if (arg.startsWith('--order-col=')) args.orderColumn = arg.slice('--order-col='.length);
                else if (arg.startsWith('--note-col=')) args.noteColumn = arg.slice('--note-col='.length);
                else positional.push(arg);
        }
    }
    args.input = positional[0];
    return args;
}

const HELP_TEXT = `Usage: node scripts/order-preview.mjs <order-file.html> [options]

Streams an HTML order table through one persistent parse5 tokenizer and emits
one JSONL record per order row: {"i":1,"orderNo":"...","note":"..."}.

Options:
  --out <path>            Write JSONL records here (default: stdout only metrics)
  --db <path>             Also load rows into a node:sqlite database (table orders)
  --metrics-out <path>    Write the run metrics JSON here
  --chunk-bytes <n>       IO chunk size (default 262144); correctness is independent of it
  --order-col <name|idx>  Force the order-number column (header name or 0-based index)
  --note-col <name|idx>   Force the note column (header name or 0-based index)
  --include-cells         Include the full decoded cell array in each record
  --quiet                 Suppress stderr progress warnings
`;

export async function processOrderFile(inputPath, options = {}) {
    const chunkBytes = Math.max(1, Number(options.chunkBytes) || DEFAULT_CHUNK_BYTES);
    const input = path.resolve(inputPath);
    const fileStat = await fsp.stat(input);

    let jsonlStream = null;
    let sqliteDb = null;
    let insertRow = null;
    if (options.out) {
        await fsp.mkdir(path.dirname(path.resolve(options.out)), { recursive: true });
        jsonlStream = fs.createWriteStream(options.out, { encoding: 'utf8' });
    }
    if (options.db) {
        const { DatabaseSync } = await import('node:sqlite');
        await fsp.mkdir(path.dirname(path.resolve(options.db)), { recursive: true });
        sqliteDb = new DatabaseSync(options.db);
        sqliteDb.exec('CREATE TABLE IF NOT EXISTS orders (pos INTEGER PRIMARY KEY, biz_no TEXT NOT NULL, note TEXT)');
        insertRow = sqliteDb.prepare('INSERT INTO orders (pos, biz_no, note) VALUES (?, ?, ?)');
        sqliteDb.exec('BEGIN');
    }

    let outputBuffer = '';
    const writeBuffered = async () => {
        if (!jsonlStream || outputBuffer.length === 0) return;
        const chunk = outputBuffer;
        outputBuffer = '';
        await new Promise((resolve, reject) => {
            jsonlStream.write(chunk, (error) => (error ? reject(error) : resolve()));
        });
    };

    const extractor = new OrderRowExtractor(null, {
        orderColumn: options.orderColumn,
        noteColumn: options.noteColumn,
        includeCells: options.includeCells,
        onRecord: (record) => {
            if (jsonlStream) outputBuffer += `${JSON.stringify(record)}\n`;
            if (insertRow) insertRow.run(record.i, record.orderNo, record.note);
        },
    });
    const tokenizer = new Tokenizer({ sourceCodeLocationInfo: false }, extractor);

    const handle = await fsp.open(input, 'r');
    const buffer = Buffer.allocUnsafe(chunkBytes);
    const decoder = new TextDecoder('utf-8');
    const startedAt = performance.now();
    let bytesReadTotal = 0;

    try {
        for (;;) {
            const { bytesRead } = await handle.read(buffer, 0, chunkBytes, null);
            if (bytesRead === 0) break;
            bytesReadTotal += bytesRead;
            // stream:true carries a UTF-8 sequence split across IO chunks.
            tokenizer.write(decoder.decode(buffer.subarray(0, bytesRead), { stream: true }), false);
            if (outputBuffer.length >= JSONL_FLUSH_BYTES) await writeBuffered();
        }
        tokenizer.write(decoder.decode(), true);
        extractor.flush();
    } finally {
        await handle.close();
    }

    if (sqliteDb) {
        sqliteDb.exec('COMMIT');
        sqliteDb.close();
        sqliteDb = null;
    }
    await writeBuffered();
    if (jsonlStream) {
        await new Promise((resolve, reject) => {
            jsonlStream.end((error) => (error ? reject(error) : resolve()));
        });
        jsonlStream = null;
    }

    const elapsedMs = performance.now() - startedAt;
    // process.resourceUsage().maxRSS is KiB on Linux and bytes on macOS.
    const maxRssRaw = process.resourceUsage().maxRSS;
    const peakRssMb = maxRssRaw > 10_000_000 ? maxRssRaw / 1024 / 1024 : maxRssRaw / 1024;
    const metrics = {
        event: 'order-preview-result',
        input,
        fileBytes: fileStat.size,
        bytesReadTotal,
        chunkBytes,
        rows: extractor.recordCount,
        headerRowsSkipped: extractor.headerRowCount,
        inversions: extractor.inversions,
        brokenEntityTails: extractor.brokenEntityTails,
        columnMapping: extractor.mapping
            ? {
                  source: extractor.mapping.source,
                  orderIndex: extractor.mapping.orderIndex,
                  noteIndex: extractor.mapping.noteIndex,
                  headerCells: extractor.mapping.headerCells,
              }
            : null,
        elapsedMs: Number(elapsedMs.toFixed(2)),
        peakRssMb: Number(peakRssMb.toFixed(2)),
        heapUsedMb: Number((process.memoryUsage().heapUsed / 1024 / 1024).toFixed(2)),
        out: options.out ?? null,
        db: options.db ?? null,
    };

    if (options.metricsOut) {
        await fsp.writeFile(options.metricsOut, `${JSON.stringify(metrics, null, 2)}\n`);
    }
    return metrics;
}

async function main() {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.help || !args.input) {
        process.stdout.write(HELP_TEXT);
        if (!args.help) process.exitCode = 2;
        return;
    }
    const metrics = await processOrderFile(args.input, args);
    process.stdout.write(`${JSON.stringify(metrics)}\n`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
    main().catch((error) => {
        process.stderr.write(`order-preview failed: ${error?.stack || error}\n`);
        process.exit(1);
    });
}
