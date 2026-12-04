"use strict";

const errors = require("../errors");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MACHINE_ID = /^M[0-9]{3}$/;
const SENSOR = /^[a-z][a-z0-9_]{0,99}$/;

// Supported aggregation intervals and the longest range each may cover,
// keeping every response within MAX_POINTS buckets per series.
const INTERVALS = {
    raw: { seconds: 0, maxRangeSec: 6 * 3600 },
    "1m": { seconds: 60, maxRangeSec: 2 * 86400 },
    "5m": { seconds: 300, maxRangeSec: 7 * 86400 },
    "15m": { seconds: 900, maxRangeSec: 21 * 86400 },
    "1h": { seconds: 3600, maxRangeSec: 90 * 86400 },
    "1d": { seconds: 86400, maxRangeSec: 366 * 86400 },
};
const MAX_POINTS = 2000;

function uuid(value, label = "id") {
    if (typeof value !== "string" || !UUID.test(value)) throw errors.validation(`${label} must be a UUID.`);
    return value.toLowerCase();
}

function machineId(value, { optional = false } = {}) {
    if (optional && (value === undefined || value === "")) return null;
    if (typeof value !== "string" || !MACHINE_ID.test(value)) throw errors.validation("machine_id must look like M001.");
    return value;
}

function sensor(value, { optional = false } = {}) {
    if (optional && (value === undefined || value === "")) return null;
    if (typeof value !== "string" || !SENSOR.test(value)) throw errors.validation("sensor must be a lowercase sensor name.");
    return value;
}

function oneOf(value, allowed, label, { optional = false } = {}) {
    if (optional && (value === undefined || value === "")) return null;
    if (!allowed.includes(value)) throw errors.validation(`${label} must be one of: ${allowed.join(", ")}.`);
    return value;
}

function int(value, label, { min = 0, max = 1e9, fallback } = {}) {
    if ((value === undefined || value === "") && fallback !== undefined) return fallback;
    const parsed = typeof value === "number" ? value : Number(value);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
        throw errors.validation(`${label} must be an integer between ${min} and ${max}.`);
    }
    return parsed;
}

function number(value, label, { optional = false, min = -1e12, max = 1e12 } = {}) {
    if (optional && (value === undefined || value === null || value === "")) return null;
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
        throw errors.validation(`${label} must be a finite number between ${min} and ${max}.`);
    }
    return value;
}

function text(value, label, { min = 0, max = 200, optional = false } = {}) {
    if (optional && (value === undefined || value === null)) return null;
    if (typeof value !== "string") throw errors.validation(`${label} must be text.`);
    const trimmed = value.trim();
    if (trimmed.length < min || trimmed.length > max) {
        throw errors.validation(`${label} must be ${min}–${max} characters.`);
    }
    return trimmed;
}

function bool(value, label) {
    if (typeof value !== "boolean") throw errors.validation(`${label} must be true or false.`);
    return value;
}

function timestamp(value, label) {
    const parsed = new Date(value);
    if (typeof value !== "string" || Number.isNaN(parsed.getTime())) throw errors.validation(`${label} must be an ISO 8601 timestamp.`);
    return parsed;
}

/** Parses a bounded [from, to) range; defaults to the last `defaultHours`. */
function range(query, { defaultHours = 1, maxDays = 366 } = {}) {
    const to = query.to ? timestamp(query.to, "to") : new Date();
    const from = query.from ? timestamp(query.from, "from") : new Date(to.getTime() - defaultHours * 3600 * 1000);
    if (from >= to) throw errors.validation("from must be earlier than to.");
    if (to.getTime() - from.getTime() > maxDays * 86400 * 1000) {
        throw errors.validation(`Time range may not exceed ${maxDays} days.`);
    }
    if (to.getTime() > Date.now() + 3600 * 1000) throw errors.validation("to may not be more than an hour in the future.");
    return { from, to };
}

/** Validates an aggregation interval for a range, or picks the finest allowed one. */
function interval(value, { from, to }) {
    const spanSec = (to - from) / 1000;
    if (value === undefined || value === "" || value === "auto") {
        for (const [name, spec] of Object.entries(INTERVALS)) {
            if (name !== "raw" && spanSec <= spec.maxRangeSec && spanSec / spec.seconds <= MAX_POINTS) return name;
        }
        return "1d";
    }
    const spec = INTERVALS[value];
    if (!spec) throw errors.validation(`interval must be one of: auto, ${Object.keys(INTERVALS).join(", ")}.`);
    if (spanSec > spec.maxRangeSec || (spec.seconds && spanSec / spec.seconds > MAX_POINTS)) {
        throw errors.validation(`Interval ${value} supports ranges up to ${Math.round(spec.maxRangeSec / 3600)} hours; choose a coarser interval.`);
    }
    return value;
}

function page(query, { maxSize = 200, defaultSize = 50 } = {}) {
    const pageNumber = int(query.page, "page", { min: 1, max: 100000, fallback: 1 });
    const size = int(query.page_size, "page_size", { min: 1, max: maxSize, fallback: defaultSize });
    return { page: pageNumber, size, offset: (pageNumber - 1) * size };
}

function body(req) {
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
        throw errors.validation("Request body must be a JSON object.");
    }
    return req.body;
}

module.exports = { INTERVALS, MAX_POINTS, body, bool, int, interval, machineId, number, oneOf, page, range, sensor, text, timestamp, uuid };
