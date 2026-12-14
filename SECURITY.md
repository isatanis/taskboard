# Security

Report vulnerabilities privately through GitHub's security advisories on this repository: [isatanis/taskboard](https://github.com/isatanis/taskboard/security/advisories/new).

Do not open a public GitHub issue for a vulnerability.

There is no separate security email. The supported line is the latest `main` branch.

Passwords are stored as argon2id hashes. Session tokens and API tokens are stored as SHA-256 hashes; an API token's plaintext is returned only when the token is created. The GitHub webhook checks an HMAC over the raw request body and rejects a missing or invalid signature with `401` before parsing JSON. An unset webhook secret fails closed the same way.
