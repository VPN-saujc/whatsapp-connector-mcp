"""Operator settings only. No account or server is selected by model input."""
import os
from pathlib import Path
from urllib.parse import urlsplit

ORIGIN = os.environ.get('WA_MCP_ORIGIN', 'https://mcp.example.invalid').rstrip('/')
OWNER = os.environ.get('WA_OWNER_EMAIL', 'owner@example.invalid').strip().casefold()
ROOT = Path(os.environ.get('WA_STATE_DIR', Path.home() / '.local/share/whatsapp-connector')).expanduser()
BASE = os.environ.get('WA_PANEL_URL', 'http://127.0.0.1:5056').rstrip('/')
CLI = str(Path(__file__).resolve().parents[1] / 'connector/media-tool.py')
WORK_ROOT = Path(os.environ.get('WA_WORK_STATE_DIR', Path.home() / '.local/share/whatsapp-connector-work')).expanduser()
WORK_BASE = os.environ.get('WA_WORK_PANEL_URL', 'http://127.0.0.1:5057').rstrip('/')

# Exact callbacks only. Enabling a client does not authorize any WhatsApp action.
CLIENT_REDIRECTS = {
    'chatgpt': 'https://chatgpt.com/connector_platform_oauth_redirect',
    'claude': 'https://claude.ai/api/mcp/auth_callback',
}


def oauth_redirect_uris():
    clients = [name.strip() for name in os.environ.get('WA_MCP_CLIENTS', 'chatgpt').split(',')]
    if not clients or any(name not in CLIENT_REDIRECTS for name in clients):
        raise ValueError('WA_MCP_CLIENTS must contain chatgpt, claude, or chatgpt,claude')
    return [CLIENT_REDIRECTS[name] for name in dict.fromkeys(clients)]


def validate_settings():
    oauth_redirect_uris()
    origin = urlsplit(ORIGIN)
    if (origin.scheme != 'https' or not origin.hostname or origin.hostname.endswith('.invalid')
            or origin.username or origin.password or origin.path or origin.query or origin.fragment):
        raise ValueError('Set WA_MCP_ORIGIN to your HTTPS origin, without a path')
    if '@' not in OWNER or OWNER.endswith('.invalid'):
        raise ValueError('Set WA_OWNER_EMAIL to your verified Google account')
    for base in (BASE, WORK_BASE):
        parsed = urlsplit(base)
        if (parsed.scheme != 'http' or parsed.hostname not in ('127.0.0.1', 'localhost')
                or parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment):
            raise ValueError('Connector URLs must be loopback HTTP origins')
    if os.environ.get('WA_WORK_ENABLED') == '1':
        if ROOT.resolve() == WORK_ROOT.resolve() or urlsplit(BASE).port == urlsplit(WORK_BASE).port:
            raise ValueError('Accounts require distinct state directories and ports')
