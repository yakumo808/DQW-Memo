"""Read-only startup configuration; runtime secrets must stay outside the repo."""
from __future__ import annotations

import ipaddress
import json
import os
import socket
from pathlib import Path
from urllib.parse import urlsplit

REPO_ROOT = Path(__file__).resolve().parents[1]


def outside_repo(path: Path) -> Path:
    path = path.expanduser().resolve()
    if path == REPO_ROOT or REPO_ROOT in path.parents:
        raise ValueError('DQW-Memo settings and credentials must be outside the repository')
    return path


def app_directory() -> Path:
    return outside_repo(Path(os.environ.get('LOCALAPPDATA', str(Path.home() / 'AppData' / 'Local'))) / 'DQW-Memo')


def load_config() -> dict:
    path = outside_repo(Path(os.environ.get('DQW_MEMO_CONFIG', str(app_directory() / 'server.json'))))
    config = json.loads(path.read_text(encoding='utf-8')) if path.exists() else {}
    if not isinstance(config, dict):
        raise ValueError('server.json must be an object')
    origins = config.get('allowed_origins', [])
    if not isinstance(origins, list):
        raise ValueError('allowed_origins must be a list')
    for origin in origins:
        parsed = urlsplit(origin)
        if (parsed.scheme not in ('http', 'https') or not parsed.hostname or
                parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment or '*' in origin):
            raise ValueError('allowed_origins must contain exact HTTP(S) origins without trailing slash')
        parsed.port  # Validate the port as well.
    expected = config.get('expected_ipv4')
    if expected:
        ipaddress.IPv4Address(expected)
    limit = config.get('max_upload_bytes', 64 * 1024 * 1024)
    if type(limit) is not int or not 1024 <= limit <= 512 * 1024 * 1024:
        raise ValueError('max_upload_bytes must be between 1 KiB and 512 MiB')
    google_dir = outside_repo(Path(config.get('google_dir', str(app_directory() / 'google'))))
    return {**config, 'allowed_origins': frozenset(origins), 'google_dir': google_dir,
            'max_upload_bytes': limit}


def lan_ipv4s() -> list[str]:
    """Prefer the outbound route, then include other non-loopback IPv4s."""
    addresses = []
    try:
        # UDP connect selects a route; no packet is sent.
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(('192.0.2.1', 9))
            addresses.append(probe.getsockname()[0])
    except OSError:
        pass
    try:
        addresses.extend(socket.gethostbyname_ex(socket.gethostname())[2])
    except OSError:
        pass
    return list(dict.fromkeys(a for a in addresses if not ipaddress.ip_address(a).is_loopback
                              and not ipaddress.ip_address(a).is_unspecified))


def startup_urls(port: int, expected: str | None = None) -> list[str]:
    addresses = lan_ipv4s()
    lines = ['DQW-Memo server started', f'Local: http://localhost:{port}/']
    lines.extend(f'LAN: http://{a}:{port}/' for a in addresses)
    if not addresses:
        lines.append('WARNING: LAN IPv4 could not be detected; server continues')
    if expected and (not addresses or addresses[0] != expected):
        lines.append(f'WARNING: Expected LAN IPv4: {expected}; Current LAN IPv4: {addresses[0] if addresses else "unknown"}')
    return lines
