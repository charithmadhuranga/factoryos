"use strict";

// Structured JSON logs. Values under secret-looking keys are always redacted.
const SECRET_KEY = /pass(word)?|token|secret|cookie|session|authorization|csrf|hash/i;
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[(process.env.FACTORYOS_LOG_LEVEL || "info").toLowerCase()] || LEVELS.info;

function redact(value, depth = 0) {
    if (value === null || typeof value !== "object") return value;
    if (depth > 4) return "[truncated]";
    if (value instanceof Error) return { name: value.name, message: value.message, code: value.code };
    if (Array.isArray(value)) return value.slice(0, 20).map((item) => redact(item, depth + 1));
    const output = {};
    for (const [key, item] of Object.entries(value)) {
        output[key] = SECRET_KEY.test(key) ? "[redacted]" : redact(item, depth + 1);
    }
    return output;
}

function write(level, event, fields = {}) {
    if (LEVELS[level] < threshold) return;
    const line = JSON.stringify({
        ts: new Date().toISOString(),
        level,
        service: "factoryos-app",
        event,
        ...redact(fields),
    });
    if (level === "error" || level === "warn") process.stderr.write(line + "\n");
    else process.stdout.write(line + "\n");
}

module.exports = {
    debug: (event, fields) => write("debug", event, fields),
    info: (event, fields) => write("info", event, fields),
    warn: (event, fields) => write("warn", event, fields),
    error: (event, fields) => write("error", event, fields),
    redact,
};
