# ch2

Every message in FactoryOS follows a written contract. Let's look at those contracts first, and at the simulator that produces most of the data.

The contracts live in the contracts folder, version one, as JSON schemas. There is one schema each for telemetry, commands, command results, machine state, heartbeats, the simulator profile, alarm transitions and automation rules.

A telemetry event carries a schema version, a unique event ID, the machine ID, its EdgeX device name, a UTC timestamp, the machine's state, and a set of measurements.

Each measurement has a value, a unit and a quality flag. Bad quality is never hidden or replaced with a plausible number. It travels with the reading, all the way to the dashboard.

Every service validates against the same schemas, so a message that one side accepts, the other side accepts too.

The simulator is a small Python service. It reads machines dot yaml, which defines ten machines in four production areas: conveyors, CNC machines, pumps, a compressor, a fan, an environmental unit and a power meter.

Each machine has a state model and simple physics. Temperature follows load with a thermal time constant, and a fault that persists long enough trips the machine.

Six profiles shape the whole factory: normal, heavy load, overheating, vibration fault, sensor disconnection and emergency shutdown.

The simulator only listens on its own command and profile topics. It remembers which command IDs it has already handled, so a repeated delivery is answered, never executed twice.
