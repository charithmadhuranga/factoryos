# intro

Welcome to FactoryOS, an open source industrial edge platform for monitoring and automating a factory floor.

It comes with a built-in factory simulator and an ESP32 device simulator, so in this tutorial we run the whole system on one laptop, with ten simulated machines and one real ESP32 board.

You will see live telemetry, machine commands, alarms, analytics and rule based automation, all working end to end.

And we will look under the hood at the pieces that make it work: MQTT, EdgeX Foundry, Node-RED and TimescaleDB.

One rule runs through everything. FactoryOS is a simulation only platform. It never controls real equipment.
