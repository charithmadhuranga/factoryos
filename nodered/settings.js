const required = [
    "NODERED_ADMIN_USER",
    "NODERED_ADMIN_HASH",
    "NODERED_CREDENTIAL_SECRET",
];

const missing = required.filter((key) => !process.env[key]);
if (missing.length > 0) {
    throw new Error(`Missing required Node-RED settings: ${missing.join(", ")}`);
}

const appRoot = process.env.FACTORYOS_APP_ROOT || "/opt/factoryos";

module.exports = {
    // Flows are built into the image from nodered/flows.json (generated and versioned).
    flowFile: process.env.FACTORYOS_FLOW_FILE || `${appRoot}/flows/flows.json`,
    flowFilePretty: true,
    credentialSecret: process.env.NODERED_CREDENTIAL_SECRET,
    // FactoryOS nodes (thin wrappers over the tested application library).
    nodesDir: [`${appRoot}/nodes`],

    uiHost: "0.0.0.0",
    uiPort: 1880,
    // The editor is separate from application identity and is never proxied by Nginx.
    httpAdminRoot: "/",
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
    disableEditor: process.env.NODERED_DISABLE_EDITOR === "true",
    // Application API and realtime stream; Nginx proxies only this prefix.
    httpNodeRoot: "/api",

    editorTheme: {
        page: { title: "FactoryOS · Node-RED" },
        header: { title: "FactoryOS application flows — simulation only" },
        projects: { enabled: false },
        tours: false,
        palette: { editable: false },
    },
    externalModules: {
        autoInstall: false,
        palette: { allowInstall: false, allowUpload: false },
        modules: { allowInstall: false },
    },
    functionExternalModules: false,
    exportGlobalContextKeys: false,
    diagnostics: { enabled: false, ui: false },
    runtimeState: { enabled: false, ui: false },
    apiMaxLength: "5mb",
    logging: {
        console: {
            level: process.env.NODERED_LOG_LEVEL || "info",
            metrics: false,
            audit: false,
        },
    },
};
