"use strict";

// In-process event bus connecting the FactoryOS Node-RED nodes, the API, and
// the realtime stream. Cross-node data flow still travels over flow wires; the
// bus carries API-originated requests and fan-out notifications.
const { EventEmitter } = require("events");

const bus = new EventEmitter();
bus.setMaxListeners(100);

module.exports = bus;
