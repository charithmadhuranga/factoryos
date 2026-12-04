#!/usr/bin/env node
"use strict";

// Writes the encrypted Node-RED credentials file for the MQTT broker config
// node from the environment, so broker passwords never live in source control.
// Format matches Node-RED's credential encryption (aes-256-ctr, sha256 key).
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const flowFile = process.env.FACTORYOS_FLOW_FILE || "/opt/factoryos/flows/flows.json";
const secret = process.env.NODERED_CREDENTIAL_SECRET;
const password = process.env.MQTT_APP_PASSWORD;
if (!secret || !password) {
    console.error("NODERED_CREDENTIAL_SECRET and MQTT_APP_PASSWORD are required.");
    process.exit(1);
}

const credentials = { fos_broker: { user: process.env.MQTT_APP_USERNAME || "factoryos_app", password } };
const key = crypto.createHash("sha256").update(secret).digest();
const iv = crypto.randomBytes(16);
const cipher = crypto.createCipheriv("aes-256-ctr", key, iv);
const encrypted = cipher.update(JSON.stringify(credentials), "utf8", "base64") + cipher.final("base64");
// Node-RED reads <flow name>_cred.json from userDir (--userDir /data), not from the flow file's directory.
const userDir = process.env.NODERED_USER_DIR || "/data";
const target = path.join(userDir, `${path.basename(flowFile, ".json")}_cred.json`);
fs.writeFileSync(target, JSON.stringify({ $: iv.toString("hex") + encrypted }), { mode: 0o600 });
