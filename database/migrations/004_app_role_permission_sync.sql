-- The Node-RED runtime keeps the stored role permissions in step with the
-- versioned RBAC catalog (nodered/lib/rbac.js) at startup. Allow exactly that
-- column to be updated; roles cannot be created, renamed, or deleted by the app.
GRANT UPDATE (permissions_json) ON roles TO factoryos_app;
