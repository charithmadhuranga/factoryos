"use strict";

// Server-side permission matrix. Handlers check permissions, never role names.
// The roles table mirrors this matrix at startup for visibility in the database.
const PERMISSIONS = Object.freeze({
    "monitor.read": "View live machine status, telemetry, energy, and production",
    "analytics.read": "Query historical analytics and export bounded data",
    "alarms.acknowledge": "Acknowledge alarms and notifications",
    "alarms.resolve": "Manually resolve alarms where the alarm type permits it",
    "alarms.configure": "Change alarm thresholds, hysteresis, and cooldown",
    "simulator.control": "Start, stop, and reset simulated machines",
    "simulator.profile": "Switch the factory-wide simulator profile",
    "automation.read": "View automation rules and execution history",
    "automation.manage": "Create, edit, test, enable, and pause automation rules",
    "devices.read": "View EdgeX device mapping and service health",
    "devices.manage": "Lock or unlock EdgeX device ingestion",
    "maintenance.read": "View maintenance records and machine timelines",
    "maintenance.manage": "Create and update maintenance records",
    "system.read": "View system and service health",
    "users.manage": "Manage users, roles, and sessions",
    "audit.read": "Read the audit log",
});

const ROLE_PERMISSIONS = Object.freeze({
    Administrator: Object.keys(PERMISSIONS),
    Engineer: [
        "monitor.read",
        "analytics.read",
        "alarms.acknowledge",
        "alarms.resolve",
        "alarms.configure",
        "automation.read",
        "automation.manage",
        "devices.read",
        "devices.manage",
        "maintenance.read",
        "maintenance.manage",
        "system.read",
    ],
    Operator: [
        "monitor.read",
        "alarms.acknowledge",
        "simulator.control",
        "automation.read",
        "maintenance.read",
    ],
});

function permissionsForRole(roleName) {
    return new Set(ROLE_PERMISSIONS[roleName] || []);
}

function has(user, permission) {
    if (!(permission in PERMISSIONS)) throw new Error(`Unknown permission ${permission}`);
    return Boolean(user && user.permissions && user.permissions.has(permission));
}

// Actions an automation rule may perform, and the permission its publisher needs.
const ACTION_PERMISSIONS = Object.freeze({
    create_notification: "automation.manage",
    write_event: "automation.manage",
    acknowledge_alarm: "alarms.acknowledge",
    machine_command: "simulator.control",
    set_profile: "simulator.profile",
});

const COMMAND_PERMISSIONS = Object.freeze({
    START: "simulator.control",
    STOP: "simulator.control",
    RESET_FAULT: "simulator.control",
    SET_PROFILE: "simulator.profile",
});

module.exports = {
    PERMISSIONS,
    ROLE_PERMISSIONS,
    ACTION_PERMISSIONS,
    COMMAND_PERMISSIONS,
    permissionsForRole,
    has,
};
