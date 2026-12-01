# Exclude deviceId from Trip dataset exports

Trips keep the persistent local `deviceId` in browser storage, but Trip dataset exports omit it entirely, including from any nested copy, with no per-export replacement ID. Exports already contain precise location (ADR 0001), and a stable ID would link every separately shared export back to one phone; it is not needed for tuning the Comfort Index or Comfort Event detection. We accept that exports from the same phone cannot be grouped automatically.
