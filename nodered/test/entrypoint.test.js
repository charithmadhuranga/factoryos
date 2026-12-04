"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const ENTRYPOINT = path.join(__dirname, "..", "docker-entrypoint.js");

// Mirrors @node-red/runtime localfilesystem credential decryption.
function decrypt(file, secret) {
    const { $: blob } = JSON.parse(fs.readFileSync(file, "utf8"));
    const key = crypto.createHash("sha256").update(secret).digest();
    const decipher = crypto.createDecipheriv("aes-256-ctr", key, Buffer.from(blob.slice(0, 32), "hex"));
    return JSON.parse(decipher.update(blob.slice(32), "base64", "utf8") + decipher.final("utf8"));
}

test("entrypoint writes broker credentials where Node-RED reads them (userDir)", () => {
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "fos-userdir-"));
    const flowDir = fs.mkdtempSync(path.join(os.tmpdir(), "fos-flows-"));
    try {
        execFileSync(process.execPath, [ENTRYPOINT], {
            env: {
                PATH: process.env.PATH,
                NODERED_USER_DIR: userDir,
                FACTORYOS_FLOW_FILE: path.join(flowDir, "flows.json"),
                NODERED_CREDENTIAL_SECRET: "test-secret",
                MQTT_APP_PASSWORD: "test-password",
            },
        });
        const file = path.join(userDir, "flows_cred.json");
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        assert.deepEqual(decrypt(file, "test-secret"), {
            fos_broker: { user: "factoryos_app", password: "test-password" },
        });
        assert.equal(fs.existsSync(path.join(flowDir, "flows_cred.json")), false);
    } finally {
        fs.rmSync(userDir, { recursive: true, force: true });
        fs.rmSync(flowDir, { recursive: true, force: true });
    }
});

test("entrypoint refuses to start without the credential secret", () => {
    assert.throws(() =>
        execFileSync(process.execPath, [ENTRYPOINT], {
            env: { PATH: process.env.PATH, MQTT_APP_PASSWORD: "x" },
            stdio: "pipe",
        }),
    );
});
