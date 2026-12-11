# Node.js release keys

The release installers bundle a Node.js runtime (`scripts/fetch-node.mjs`). Before it uses a
download, `fetch-node.mjs` checks:

1. `SHASUMS256.txt.sig` is a valid OpenPGP signature over `SHASUMS256.txt`, made by one of the
   keys in this folder whose **primary fingerprint** is in `trusted-fingerprints.txt`
   (`scripts/verify-node-signature.mjs`);
2. the archive's SHA-256 is the one that signed `SHASUMS256.txt` lists.

The keys are committed here on purpose: a key fetched from the same place as the download would
prove nothing. The check fails closed (no gpg, an unsigned or badly signed file, an unknown,
expired or revoked signer, or a key file that is not the key its list entry says) and has no
switch to turn it off.

## Updating the keys

Node's releasers change from time to time. When a release is signed by someone new,
`fetch-node.mjs` (and therefore the release build and the weekly bundled-Node pull request)
fails with `signed by a key that is not trusted here (<KEYID>): NO_PUBKEY`. To add them:

1. Confirm the new releaser and their **primary** fingerprint in the "Release keys" section of
   the Node.js README (<https://github.com/nodejs/node#release-keys>).
2. Confirm the same fingerprint is in <https://github.com/nodejs/release-keys/blob/main/keys.list>.
3. Download `keys/<FINGERPRINT>.asc` from that repository into this folder, and add
   `FINGERPRINT  Name` to `trusted-fingerprints.txt`.
4. Run `npx vitest run src/__tests__/nodeSignature.test.ts` (checks that the files and the list
   agree) and `node scripts/fetch-node.mjs` (checks the real release).
5. Remove a releaser who left the README's current list the same way, unless a release Kai still
   bundles was signed by them.

The change is a pull request like any other: the reviewer checks the fingerprint against both
sources independently.
