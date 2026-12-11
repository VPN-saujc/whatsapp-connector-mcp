"""Create NEW private OAuth configuration; never copies another installation."""
import getpass
import json
import os
from pathlib import Path
import secrets
from cryptography.fernet import Fernet


def main():
    os.umask(0o077)
    target = Path(os.environ.get('WA_MCP_CONFIG', Path.home() / '.config/whatsapp-connector-mcp/config.json')).expanduser()
    state = Path(os.environ.get('WA_MCP_AUTH_DIR', Path.home() / '.local/state/whatsapp-connector-mcp')).expanduser()
    secret_file = target.parent / 'secrets.json'
    if target.exists() or secret_file.exists():
        raise SystemExit('Configuration already exists; refusing to overwrite keys or OAuth state')
    client_id = input('Your Google OAuth client ID: ').strip()
    client_secret = getpass.getpass('Your Google OAuth client secret (hidden): ').strip()
    if not client_id or not client_secret:
        raise SystemExit('Both OAuth values are required')
    for directory in (target.parent, state):
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        if directory.stat().st_mode & 0o077:
            raise SystemExit('Configuration and auth directories must have mode 0700')
    values = dict(client_id=client_id, client_secret=client_secret,
                  jwt_signing_key=secrets.token_urlsafe(64),
                  storage_encryption_key=Fernet.generate_key().decode())
    with secret_file.open('x') as handle:
        json.dump(values, handle)
    with target.open('x') as handle:
        json.dump(dict(host='127.0.0.1', port=4052, secrets_file=str(secret_file),
                       auth_storage=str(state / 'oauth')), handle)
    print('Private configuration created outside the source tree. No service started.')


if __name__ == '__main__':
    main()
