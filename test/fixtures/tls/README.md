# Test-only TLS fixtures

These certificates exist only for `test/tls.test.ts`. They protect nothing, and no real system trusts them.

- `ca.crt`: a test CA. Its key was discarded after signing.
- `server.crt`, `server.key`: a server certificate signed by `ca.crt`, for `localhost` and `127.0.0.1`.
- `other-ca.crt`: an unrelated CA, used for the "wrong CA" test.

All are EC P-256 and valid until 2126. They're named `.crt` and `.key` because `*.pem` is gitignored to keep real Proxmox CA files out of the repo.
