# ch3

Now let's follow one reading through EdgeX Foundry, step by step.

The simulator publishes its raw event on factory, simulator, machine, then the machine ID, telemetry.

The first stop is the ingress bridge. It validates the raw event, maps the machine ID to its provisioned EdgeX device name, and wraps the event for the device service.

The wrapped event lands on factory, edgex, incoming, the device name, telemetry. The EdgeX MQTT device service subscribes there.

Each machine is provisioned in EdgeX core metadata, with a device profile that declares the telemetry as one read only JSON object resource.

The device service turns the message into an EdgeX event, and core data stores it. EdgeX runs on its own message bus broker and its own database, completely separate from the application's.

An EdgeX application service then exports every event to factory, edgex, export.

The last stop is the normalizer. It checks that the EdgeX event and its device mapping are consistent, unwraps the original event, and republishes it unchanged on factory, telemetry, machine ID.

That final topic is the only telemetry the application ever reads. If EdgeX needs a different shape, the adapter changes, never the public contract.

The broker enforces this layout. Every service has its own MQTT identity and an access list that names exactly the topics it may read and write. The browser has no broker credentials at all.
