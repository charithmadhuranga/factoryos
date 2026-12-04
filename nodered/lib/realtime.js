"use strict";

const auth = require("./auth");
const log = require("./log");
const rbac = require("./rbac");

// Permission required to receive each realtime event type.
const EVENT_PERMISSIONS = Object.freeze({
    telemetry: "monitor.read",
    machine: "monitor.read",
    alarm: "monitor.read",
    command: "monitor.read",
    notification: "monitor.read",
    health: "system.read",
    automation_execution: "automation.read",
    automation_rule: "automation.read",
});

const MAX_BUFFERED_BYTES = 1024 * 1024;
const REVALIDATE_MS = 10000;
const KEEPALIVE_MS = 15000;

class RealtimeHub {
    constructor({ idleMinutes, resolveSession = auth.resolveSession }) {
        this.clients = new Set();
        this.sequence = 0;
        this.idleMinutes = idleMinutes;
        this.resolveSession = resolveSession;
        this.timers = [
            setInterval(() => this.revalidate(), REVALIDATE_MS),
            setInterval(() => this.keepalive(), KEEPALIVE_MS),
        ];
        for (const timer of this.timers) timer.unref();
    }

    /** Attaches an authenticated SSE connection. The handshake was authorized by the API. */
    attach(req, res, session) {
        res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
        });
        const client = { res, session, cookie: req.headers.cookie, closed: false };
        this.clients.add(client);
        req.on("close", () => this.detach(client));
        // Clients must resync over HTTP after (re)connecting; missed events are not replayed.
        this.write(client, "hello", {
            server_time: new Date().toISOString(),
            user: auth.publicUser(session.user),
            resync: true,
        });
        log.info("realtime.connected", { user: session.user.username, clients: this.clients.size });
        return client;
    }

    detach(client) {
        if (client.closed) return;
        client.closed = true;
        this.clients.delete(client);
        try {
            client.res.end();
        } catch {
            /* already closed */
        }
    }

    write(client, type, data) {
        if (client.closed) return;
        this.sequence += 1;
        const frame = `id: ${this.sequence}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
        // Slow consumers are disconnected instead of buffering without bound.
        if (client.res.writableLength > MAX_BUFFERED_BYTES) {
            log.warn("realtime.slow_client_dropped", { user: client.session.user.username });
            this.detach(client);
            return;
        }
        client.res.write(frame);
    }

    broadcast(type, data) {
        const permission = EVENT_PERMISSIONS[type];
        if (!permission) throw new Error(`Unknown realtime event ${type}`);
        for (const client of this.clients) {
            if (rbac.has(client.session.user, permission)) this.write(client, type, data);
        }
    }

    keepalive() {
        for (const client of this.clients) {
            if (!client.closed) client.res.write(`: keepalive ${Date.now()}\n\n`);
        }
    }

    /** Re-reads each session so revocation, deactivation, and role changes apply to open streams. */
    async revalidate() {
        for (const client of [...this.clients]) {
            try {
                const session = await this.resolveSession(client.cookie, { idleMinutes: this.idleMinutes });
                if (!session || session.sid !== client.session.sid) {
                    this.write(client, "session_ended", { reason: "Session is no longer valid." });
                    this.detach(client);
                    continue;
                }
                const before = [...client.session.user.permissions].sort().join(",");
                const after = [...session.user.permissions].sort().join(",");
                client.session = session;
                if (before !== after) {
                    this.write(client, "permissions_changed", { user: auth.publicUser(session.user) });
                }
            } catch (error) {
                // If sessions cannot be verified, do not keep streaming protected data.
                log.warn("realtime.revalidate_failed", { error });
                this.write(client, "session_ended", { reason: "Session could not be verified." });
                this.detach(client);
            }
        }
    }

    count() {
        return this.clients.size;
    }

    close() {
        for (const timer of this.timers) clearInterval(timer);
        for (const client of [...this.clients]) this.detach(client);
    }
}

module.exports = { RealtimeHub, EVENT_PERMISSIONS };
