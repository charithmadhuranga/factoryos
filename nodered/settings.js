const required = [
    "NODERED_ADMIN_USER",
    "NODERED_ADMIN_HASH",
    "NODERED_CREDENTIAL_SECRET",
];

const missing = required.filter((key) => !process.env[key]);
if (missing.length > 0) {
    throw new Error(`Missing required Node-RED settings: ${missing.join(", ")}`);
}

module.exports = {
    credentialSecret: process.env.NODERED_CREDENTIAL_SECRET,
    adminAuth: {
        type: "credentials",
        users: [
            {
                username: process.env.NODERED_ADMIN_USER,
                password: process.env.NODERED_ADMIN_HASH,
                permissions: ["*"],
            },
        ],
    },
    logging: {
        console: {
            level: "info",
            metrics: false,
            audit: false,
        },
    },
};
