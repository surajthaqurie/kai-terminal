Test fixtures for `scripts/verify-node-signature.mjs` (`src/__tests__/nodeSignature.test.ts`).

Every key here is a THROWAWAY key generated for these tests (`... (TEST ONLY) <...@example.invalid>`);
the private keys were discarded. Nothing here is trusted by the real check, which reads
`scripts/node-release-keys/` only.

- `SHASUMS256.txt`: a stand-in checksum list.
- `SHASUMS256.txt.sig`: signed by the test key in `trusted/`.
- `SHASUMS256.txt.untrusted.sig`: signed by another key that no list trusts.
- `SHASUMS256.txt.expired.sig`: signed by the key in `expired/`, which expired one second after it was made.
- `trusted/`: the test key and a fingerprint list naming it.
- `swapped/`: a fingerprint list naming the test key, with the OTHER key's file under its name.
