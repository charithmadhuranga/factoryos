# ch5

Running the stack takes one command. Everything is pinned in Docker Compose.

Run make demo. It generates local secrets, builds and starts every service, waits for the health checks, and prints the dashboard address and the logins.

You can print them again any time with make credentials: an administrator, an engineer and an operator account.

To include the ESP32 board, run make esp32 demo instead. It starts the stack with a separate device listener, flashes the firmware, and moves machine M001 onto the hardware.

When you are done, make down stops everything, and make demo reset puts the simulator back to normal.

Now open the dashboard on port eight thousand eighty and sign in.
