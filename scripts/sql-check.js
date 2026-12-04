#!/usr/bin/env node
"use strict";

// Emits a psql script that PREPAREs every literal SQL statement passed to
// `.query(...)` in the Node-RED runtime. PREPARE type-checks a statement
// against the real schema without executing it, catching errors such as
// "inconsistent types deduced for parameter" that mocked unit tests miss.
//
// Usage: node scripts/sql-check.js | docker compose exec -T timescaledb \
//          sh -c 'psql -q -v ON_ERROR_STOP=0 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
// (or simply: make sql-check)
// Statements built with ${...} interpolation are skipped and listed on stderr;
// they are covered by the end-to-end API tests.

const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..", "nodered");
const files = [];
(function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (!["node_modules", "test"].includes(entry.name)) walk(full);
        } else if (full.endsWith(".js")) {
            files.push(full);
        }
    }
})(root);

const literal = /\.query\(\s*(`(?:[^`\\]|\\.)*`|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g;
// PREPARE only affects this session and never executes, so no transaction is needed.
let script = "\\set ON_ERROR_STOP 0\n\\set VERBOSITY terse\n";
let count = 0;
for (const file of files.sort()) {
    const source = fs.readFileSync(file, "utf8");
    for (const match of source.matchAll(literal)) {
        const where = `nodered/${path.relative(root, file)}:${source.slice(0, match.index).split("\n").length}`;
        const sql = match[1].slice(1, -1).replace(/\\`/g, "`").trim().replace(/;\s*$/, "");
        if (!/^(SELECT|INSERT|UPDATE|DELETE|WITH)\b/i.test(sql)) continue;
        if (sql.includes("${")) {
            process.stderr.write(`skipped (interpolated): ${where}\n`);
            continue;
        }
        count += 1;
        // \warn goes to stderr like errors do, so each label precedes its error.
        script += `\\warn 'checking ${where}'\nPREPARE fos_check_${count} AS ${sql};\n`;
    }
}
process.stderr.write(`${count} statements to check\n`);
process.stdout.write(script);
