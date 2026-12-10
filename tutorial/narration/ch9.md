# ch9

Next, alarms. Let's make the factory overheat.

<!-- demo: alarms 0.4-5.8 label="Overheating scenario" -->
From the simulator scenario card, I switch the profile to overheating, and confirm.

<!-- demo: alarms 5.8-9.5 label="Alarms open" -->
A minute later, temperatures cross their limits, and the alarm count in the header turns red.

<!-- demo: alarms 9.5-16.1 label="Acknowledge" -->
On the alarms page I acknowledge one. FactoryOS records who acknowledged it and when, and the alarm stays open until the condition clears.

<!-- demo: alarms 16.1-22.4 label="Thresholds" -->
Thresholds are configuration, not code. Warning and critical limits, hysteresis and cooldown can be edited per sensor, and every change is audited.

Alarms tell you something happened. Automation lets the platform respond.

<!-- demo: automation 0.4-4.7 label="Rules" -->
Rules are not scripts. They are versioned definitions, validated on the server, built from an allow list.

<!-- demo: automation 4.7-9.2 label="Simple mode" -->
In simple mode, a rule reads like a sentence: above seventy eight degrees for ten seconds, notify and stop.

<!-- demo: automation 9.2-13.5 label="Flow mode" -->
The same rule opens as a flow, for when you need branches.

<!-- demo: automation 13.5-23.1 label="Dry run" -->
Before publishing, a dry run tests the rule against a sample value. It shows every step and what would execute, without sending anything.

Enabled rules are rate limited, suppress duplicates, and refuse to trigger themselves in a loop.
