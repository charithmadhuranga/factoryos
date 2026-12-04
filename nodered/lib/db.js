"use strict";

const { Pool } = require("pg");
const log = require("./log");

let pool = null;
let lastError = null;
let lastOkAt = null;

function init(dbConfig) {
    if (pool) return pool;
    pool = new Pool({
        host: dbConfig.host,
        port: dbConfig.port,
        database: dbConfig.database,
        user: dbConfig.user,
        password: dbConfig.password,
        max: dbConfig.max,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 5000,
        statement_timeout: 15000,
        query_timeout: 20000,
        application_name: "factoryos-nodered",
    });
    // A failed idle client must not crash Node-RED; the pool replaces it.
    pool.on("error", (error) => {
        lastError = error;
        log.error("db.pool_error", { error });
    });
    return pool;
}

function requirePool() {
    if (!pool) throw Object.assign(new Error("Database pool is not initialised."), { code: "DB_NOT_READY" });
    return pool;
}

async function query(text, params = []) {
    try {
        const result = await requirePool().query(text, params);
        lastOkAt = new Date();
        return result;
    } catch (error) {
        if (isConnectionError(error)) lastError = error;
        throw error;
    }
}

async function tx(work) {
    const client = await requirePool().connect();
    try {
        await client.query("BEGIN");
        const result = await work(client);
        await client.query("COMMIT");
        lastOkAt = new Date();
        return result;
    } catch (error) {
        try {
            await client.query("ROLLBACK");
        } catch (rollbackError) {
            log.warn("db.rollback_failed", { error: rollbackError });
        }
        if (isConnectionError(error)) lastError = error;
        throw error;
    } finally {
        client.release();
    }
}

function isConnectionError(error) {
    if (!error) return false;
    const code = String(error.code || "");
    return (
        ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "DB_NOT_READY", "57P01", "57P03", "53300"].includes(code)
        || code.startsWith("08")
        || /terminat|timeout|connect/i.test(error.message || "")
    );
}

async function ping() {
    const started = Date.now();
    await query("SELECT 1");
    return Date.now() - started;
}

function status() {
    return {
        lastOkAt,
        lastError: lastError ? lastError.message : null,
        total: pool ? pool.totalCount : 0,
        idle: pool ? pool.idleCount : 0,
        waiting: pool ? pool.waitingCount : 0,
    };
}

async function close() {
    if (pool) {
        const current = pool;
        pool = null;
        await current.end();
    }
}

/**
 * Runs `work` and retries it only for connection-class failures (pool timeout,
 * restart, network), with bounded exponential backoff. Other errors (constraint,
 * validation, SQL) are thrown immediately. `work` must be idempotent.
 */
async function withRetry(work, { attempts = 6, baseMs = 500, maxMs = 8000, onRetry, sleep } = {}) {
    const wait = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    for (let attempt = 1; ; attempt += 1) {
        try {
            return await work();
        } catch (error) {
            if (attempt >= attempts || !isConnectionError(error)) throw error;
            const delay = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
            if (onRetry) onRetry(error, attempt, delay);
            await wait(delay);
        }
    }
}

module.exports = { init, query, tx, ping, status, close, isConnectionError, withRetry };
