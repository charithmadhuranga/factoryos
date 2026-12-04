"use strict";

const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const db = require("./db");
const rbac = require("./rbac");

const COOKIE_NAME = "fos_session";
const BCRYPT_COST = 12;
const MIN_PASSWORD_LENGTH = 12;
const LOCKOUT_THRESHOLD = 5;
const LOCKOUT_MINUTES = 15;
// Compared against when a user does not exist, so timing does not reveal accounts.
const DUMMY_HASH = bcrypt.hashSync("factoryos-timing-equaliser", 10);

function sha256(value) {
    return crypto.createHash("sha256").update(value).digest("hex");
}

function randomToken(bytes = 32) {
    return crypto.randomBytes(bytes).toString("base64url");
}

function validatePassword(password) {
    if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH || password.length > 200) {
        return `Passwords must be ${MIN_PASSWORD_LENGTH}–200 characters.`;
    }
    if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
        return "Passwords must contain letters and numbers.";
    }
    return null;
}

async function hashPassword(password) {
    return bcrypt.hash(password, BCRYPT_COST);
}

function safeEqual(a, b) {
    if (typeof a !== "string" || typeof b !== "string") return false;
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && crypto.timingSafeEqual(left, right);
}

// ---- Cookies ----------------------------------------------------------------

function parseCookies(header) {
    const cookies = {};
    if (typeof header !== "string") return cookies;
    for (const part of header.split(";")) {
        const index = part.indexOf("=");
        if (index < 0) continue;
        const name = part.slice(0, index).trim();
        const value = part.slice(index + 1).trim();
        if (name && !(name in cookies)) cookies[name] = value;
    }
    return cookies;
}

function sessionCookie(token, { secure, maxAgeSec }) {
    const parts = [
        `${COOKIE_NAME}=${token}`,
        "Path=/",
        "HttpOnly",
        "SameSite=Lax",
        `Max-Age=${maxAgeSec}`,
    ];
    if (secure) parts.push("Secure");
    return parts.join("; ");
}

function clearedCookie({ secure }) {
    return sessionCookie("", { secure, maxAgeSec: 0 });
}

// ---- CSRF and origin --------------------------------------------------------

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Mutations need the session's CSRF token in X-CSRF-Token and, when the browser
 * sends Origin, an origin that matches the request host.
 */
function checkCsrf({ method, headers, session }) {
    if (SAFE_METHODS.has(method)) return true;
    if (!originMatchesHost(headers)) return false;
    return Boolean(session) && safeEqual(headers["x-csrf-token"], session.csrfToken);
}

function originMatchesHost(headers) {
    const origin = headers.origin;
    if (!origin) return true;
    const host = headers["x-forwarded-host"] || headers.host;
    try {
        return new URL(origin).host === host;
    } catch {
        return false;
    }
}

// ---- Login throttling -------------------------------------------------------

class SlidingWindowLimiter {
    constructor({ limit, windowMs, now = () => Date.now(), maxKeys = 10000 }) {
        this.limit = limit;
        this.windowMs = windowMs;
        this.now = now;
        this.maxKeys = maxKeys;
        this.hits = new Map();
    }

    prune(key) {
        const cutoff = this.now() - this.windowMs;
        const kept = (this.hits.get(key) || []).filter((time) => time > cutoff);
        if (kept.length) this.hits.set(key, kept);
        else this.hits.delete(key);
        return kept;
    }

    /** Records a hit; returns seconds to wait when over the limit, else 0. */
    hit(key) {
        const kept = this.prune(key);
        if (kept.length >= this.limit) {
            return Math.max(1, Math.ceil((kept[0] + this.windowMs - this.now()) / 1000));
        }
        if (!this.hits.has(key) && this.hits.size >= this.maxKeys) {
            this.hits.delete(this.hits.keys().next().value);
        }
        kept.push(this.now());
        this.hits.set(key, kept);
        return 0;
    }

    reset(key) {
        this.hits.delete(key);
    }
}

const loginIpLimiter = new SlidingWindowLimiter({ limit: 20, windowMs: 15 * 60 * 1000 });

// ---- Users and sessions -----------------------------------------------------

function toUser(row) {
    return {
        id: Number(row.user_id),
        username: row.username,
        displayName: row.display_name || row.username,
        email: row.email,
        role: row.role_name,
        permissions: rbac.permissionsForRole(row.role_name),
    };
}

function publicUser(user) {
    return {
        id: user.id,
        username: user.username,
        display_name: user.displayName,
        role: user.role,
        permissions: [...user.permissions].sort(),
    };
}

async function authenticate(username, password, ip) {
    const wait = loginIpLimiter.hit(ip || "unknown");
    if (wait) return { ok: false, reason: "RATE_LIMITED", retryAfterSec: wait };
    if (typeof username !== "string" || typeof password !== "string" || username.length > 100 || password.length > 200) {
        return { ok: false, reason: "INVALID_CREDENTIALS" };
    }
    const result = await db.query(
        `SELECT u.id AS user_id, u.username, u.display_name, u.email, u.password_hash, u.is_active,
                u.locked_until, u.failed_login_count, r.name AS role_name
           FROM users u JOIN roles r ON r.id = u.role_id
          WHERE lower(u.username) = lower($1)`,
        [username.trim()],
    );
    const row = result.rows[0];
    const passwordOk = await bcrypt.compare(password, row ? row.password_hash : DUMMY_HASH);
    if (!row || !row.is_active) return { ok: false, reason: "INVALID_CREDENTIALS", userId: row ? Number(row.user_id) : null };
    if (row.locked_until && new Date(row.locked_until) > new Date()) {
        return { ok: false, reason: "LOCKED", userId: Number(row.user_id) };
    }
    if (!passwordOk) {
        const failures = row.failed_login_count + 1;
        const locked = failures >= LOCKOUT_THRESHOLD;
        await db.query(
            `UPDATE users SET failed_login_count = $2,
                    locked_until = CASE WHEN $3 THEN now() + make_interval(mins => $4) ELSE locked_until END
              WHERE id = $1`,
            [row.user_id, locked ? 0 : failures, locked, LOCKOUT_MINUTES],
        );
        return { ok: false, reason: locked ? "LOCKED" : "INVALID_CREDENTIALS", userId: Number(row.user_id) };
    }
    await db.query(
        "UPDATE users SET failed_login_count = 0, locked_until = NULL, last_login_at = now() WHERE id = $1",
        [row.user_id],
    );
    loginIpLimiter.reset(ip || "unknown");
    return { ok: true, user: toUser(row) };
}

async function createSession(user, { ttlHours, userAgent, ip }) {
    const token = randomToken(32);
    const csrfToken = randomToken(24);
    await db.query(
        `INSERT INTO user_sessions (sid, user_id, sess, expire, authz_version, user_agent, ip_address)
         SELECT $1, u.id, $3::jsonb, now() + make_interval(hours => $4), u.authz_version, $5, $6::inet
           FROM users u WHERE u.id = $2`,
        [sha256(token), user.id, JSON.stringify({ csrfToken }), ttlHours, String(userAgent || "").slice(0, 300), ip || null],
    );
    return { token, csrfToken };
}

/** Resolves the session from the request cookie, re-reading the user's current role. */
async function resolveSession(cookieHeader, { idleMinutes }) {
    const token = parseCookies(cookieHeader)[COOKIE_NAME];
    if (!token || token.length > 100) return null;
    const sid = sha256(token);
    const result = await db.query(
        `SELECT s.sid, s.sess, s.expire, s.last_seen_at, u.id AS user_id, u.username, u.display_name,
                u.email, u.is_active, r.name AS role_name
           FROM user_sessions s
           JOIN users u ON u.id = s.user_id
           JOIN roles r ON r.id = u.role_id
          WHERE s.sid = $1
            AND s.revoked_at IS NULL
            AND s.expire > now()
            AND s.last_seen_at > now() - make_interval(mins => $2)`,
        [sid, idleMinutes],
    );
    const row = result.rows[0];
    if (!row || !row.is_active) return null;
    if (Date.now() - new Date(row.last_seen_at).getTime() > 60000) {
        await db.query("UPDATE user_sessions SET last_seen_at = now() WHERE sid = $1", [sid]);
    }
    return { sid, csrfToken: row.sess.csrfToken, user: toUser(row) };
}

async function revokeSession(sid) {
    await db.query("UPDATE user_sessions SET revoked_at = now() WHERE sid = $1 AND revoked_at IS NULL", [sid]);
}

async function revokeUserSessions(userId) {
    const result = await db.query(
        "UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
        [userId],
    );
    return result.rowCount;
}

async function isSessionActive(sid) {
    const result = await db.query(
        `SELECT 1 FROM user_sessions s JOIN users u ON u.id = s.user_id
          WHERE s.sid = $1 AND s.revoked_at IS NULL AND s.expire > now() AND u.is_active`,
        [sid],
    );
    return result.rowCount === 1;
}

module.exports = {
    COOKIE_NAME,
    MIN_PASSWORD_LENGTH,
    SlidingWindowLimiter,
    authenticate,
    checkCsrf,
    clearedCookie,
    createSession,
    hashPassword,
    isSessionActive,
    originMatchesHost,
    parseCookies,
    publicUser,
    randomToken,
    resolveSession,
    revokeSession,
    revokeUserSessions,
    safeEqual,
    sessionCookie,
    sha256,
    validatePassword,
};
