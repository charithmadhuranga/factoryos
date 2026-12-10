# ch6

The overview is the home screen of the factory.

<!-- demo: overview 0.4-6.7 label="Overview KPIs" -->
Across the top, four live indicators: machines online, open alarms, parts produced today, and energy used today.

<!-- demo: overview 6.7-12.1 label="Machines by area" -->
Below, every machine is grouped by production area. Each card shows its state and how fresh its data is, in words as well as colour.

<!-- demo: overview 12.1-19.1 label="Activity feed" -->
On the right, the activity feed collects every state change, alarm and command as it happens.

<!-- demo: live 0.4-4.6 label="Live telemetry" -->
The live telemetry page shows each reading as it arrives, already normalized, with its quality flag and source identity.

<!-- demo: live 4.6-10.1 label="Filtering" -->
I filter it down to one machine, Industrial Pump zero one, to follow just its flow, pressure and temperature.

<!-- demo: live 10.1-15.3 label="Pause" -->
And I can pause the stream to read a row, then resume without losing anything.

<!-- demo: analytics 0.4-6.1 label="Historical trends" -->
For history, the analytics page queries TimescaleDB. I pick a machine and a sensor, and apply.

<!-- demo: analytics 6.1-14.4 label="Trend and export" -->
The trend is aggregated per interval. Hovering shows exact values, and the raw data exports as CSV.
