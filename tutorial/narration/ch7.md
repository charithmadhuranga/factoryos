# ch7

Now let's control a machine, safely.

<!-- demo: commands 0.4-3.6 label="Machine detail" -->
This is Conveyor Motor zero two, with live sensor cards and a fifteen minute trend.

<!-- demo: commands 3.6-8.6 label="Sending Stop" -->
I press Stop. FactoryOS asks for confirmation, and reminds me this only affects the simulation.

<!-- demo: commands 8.6-17.4 label="Command tracker" -->
The tracker shows each step: recorded, published, acknowledged, and finally completed with the machine's real resulting state. Then I start it again.

Machine M001 is different. It is not the simulator, it is a real ESP32 board on my desk, running PlatformIO firmware written with the Arduino framework.

The firmware simulates the conveyor's speed, temperature and vibration, and publishes them over MQTT with exactly the same contract as the simulator.

<!-- demo: esp32 0.4-8.2 label="Local E-stop on the ESP32" -->
Now I trigger the board's local emergency stop. Within a second, the dashboard shows M001 in E-stop, reported by the device itself.

<!-- demo: esp32 8.2-18.0 label="Remote recovery" -->
I recover it remotely. Reset fault, then Start. Each command is confirmed by the board, not assumed by the server.

<!-- demo: esp32 18.0-23.0 label="Machine timeline" -->
Every transition lands in the machine timeline, with its reason and its source.
