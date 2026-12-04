# Admin Bootstrap and Password Reset

These scripts are privileged operator tools. They read passwords from environment variables only; never pass a password as a command-line argument, put it in shell history, or commit it to `.env`.

Both commands must run against the same persistent `DATABASE_URL` used by the server. Build the project first so the `dist/scripts` files are current.

## First admin bootstrap

The bootstrap command creates an admin account and refuses passwords shorter than 10 or longer than 1024 characters. The username is normalized and bounded by the auth store.

For a local shell (Bash/Zsh):

```sh
printf "Admin password: "
read -r -s BOOTSTRAP_ADMIN_PASSWORD
printf "\n"
export BOOTSTRAP_ADMIN_PASSWORD
node --env-file=.env dist/scripts/bootstrapAdmin.js admin
unset BOOTSTRAP_ADMIN_PASSWORD
```

The script rejects a third command-line argument so an accidentally supplied password is not silently accepted.

## Reset an existing admin password

The reset command only targets an account whose role is `admin`. It preserves the user's ID, tenant and connected LinkedIn credential. In the same database transaction it:

- Updates the password hash.
- Revokes active sessions and API tokens.
- Revokes MCP OAuth access/refresh grants.
- Deletes pending MCP OAuth authorization codes.
- Clears pending LinkedIn OAuth state for that owner.
- Writes an audit record.

Use a hidden prompt:

```sh
printf "New admin password: "
read -r -s RESET_ADMIN_PASSWORD
printf "\n"
export RESET_ADMIN_PASSWORD
node --env-file=.env dist/scripts/resetAdminPassword.js admin
unset RESET_ADMIN_PASSWORD
```

The reset command prints revocation counts, never the password or token values. After reset, connected Claude/ChatGPT clients must complete authorization again and any revoked API tokens must be reissued.

## Docker

Run the prompt inside the application container so the secret is not part of the Docker command arguments:

```sh
docker compose exec app sh -lc 'printf "Admin password: "; read -r -s BOOTSTRAP_ADMIN_PASSWORD; printf "\n"; export BOOTSTRAP_ADMIN_PASSWORD; node dist/scripts/bootstrapAdmin.js admin; unset BOOTSTRAP_ADMIN_PASSWORD'
```

For reset, replace `BOOTSTRAP_ADMIN_PASSWORD` with `RESET_ADMIN_PASSWORD` and the script path with `dist/scripts/resetAdminPassword.js`.

## Operational safeguards

- Use a password manager-generated unique password.
- Keep `.env` out of Git; protect database and vault-key backups.
- Run the command from a trusted operator shell with access to the intended database.
- Do not paste passwords, session cookies, OAuth tokens or database URLs into GitHub issues or logs.
- A password reset does not rotate `TOKEN_VAULT_KEY` and does not disconnect LinkedIn; those are separate key-management and connection-lifecycle operations.
