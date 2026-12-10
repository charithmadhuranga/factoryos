# ch8

Let's go under the hood of that command we just sent.

When you press Stop, the API checks your permission, then writes a command row with a unique command ID, the number of results it expects, and an expiry time, ten seconds by default.

Only then is the command published, on factory, machines, machine ID, command. If the broker is down, the command is marked as not sent, instead of pretending it left.

The machine answers on its state topic, first with an acknowledgement, then with completed or failed, and the state it ended up in.

If no result arrives before the expiry, the command is marked timed out. That means unknown, not failed. If a result does arrive later, it is kept and flagged as a late result.

Results are at least once, and they can arrive out of order. While recording this tutorial, the ESP32 sent its acknowledgement and its completion in the same millisecond, and the completion was processed first.

The late acknowledgement then overwrote the final machine state. We fixed it so a late acknowledgement can only record when it arrived. It can never undo a final result. And a unit test now covers that ordering.

On the device side, the ESP32 firmware applies the same rules. It keeps a ledger of the last thirty two command IDs, with a fingerprint of each payload.

A repeated command is answered from the ledger, not executed again. The same ID with a different payload is rejected as command ID reuse, and an expired command is rejected as expired.

The firmware waits for network time before it publishes anything, so every timestamp is real UTC. It uses MQTT quality of service one, and stores the machine state in flash, so a reboot resumes where it left off.

The board connects to its own device listener on port eighteen eighty four, with its own account and access list. The simulator is told to skip machine M001, so exactly one source owns it.
