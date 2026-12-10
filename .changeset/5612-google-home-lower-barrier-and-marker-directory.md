---
"@schlessera/brain-ui-server": patch
"@schlessera/brain-host-runtime": patch
"@schlessera/brain": patch
---

**The Google home's check judges a home's path as the launcher does, and connect says why a directory at the connection marker's path stops it (#5612).**

- The Google home's check now finds the directory that keeps the separate worker identity out with the launcher's own search for a bind of `/`, so a directory on a credited filesystem anywhere on the home's path counts, one below a directory the launcher does not credit included. A home under such a directory, with the brain under an uncredited directory above it, no longer reports `home_unverified_barrier` while the launches that hold it start.
- `brain google connect` over a directory where the connection marker goes refuses `connect_failed` with a message saying a directory occupies the marker's path and whether the new token was stored, instead of the generic "could not finish". It leaves the directory, even an empty one, so Google stays closed until the owner removes it; removing it would leave the marker's place empty for a moment, which reads as a home connected before markers existed.
