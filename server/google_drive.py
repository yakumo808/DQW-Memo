"""Server-only Google Drive integration. Google packages are imported lazily."""
from __future__ import annotations

import io
import json
import os
import re
import threading
import unicodedata
from datetime import datetime, timedelta, timezone
from pathlib import Path

try:
    from .server_config import outside_repo
except ImportError:
    from server_config import outside_repo

SCOPE = 'https://www.googleapis.com/auth/drive.file'
MEMOS_NAME = 'memos.json'
MEMOS_PROPERTIES = {'dqwmemo': 'memos'}
MEMOS_VERSION = 1
TOMBSTONE_RETENTION = timedelta(days=90)
# Above any browser's localStorage quota; also bounds one malformed request.
MAX_MEMOS_BYTES = 16 * 1024 * 1024
MAX_MEMOS = 10_000
MAX_TOMBSTONES = 50_000
MAX_MEMO_ID = 200
MAX_MEMO_TITLE = 10_000
MAX_MEMO_CONTENT = 1_000_000


class DriveError(Exception):
    def __init__(self, code: str, message: str, status: int = 400):
        super().__init__(message)
        self.code, self.status = code, status


def atomic_json(path: Path, value: dict) -> None:
    outside_repo(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix('.tmp')
    try:
        with temp.open('w', encoding='utf-8') as stream:
            os.chmod(temp, 0o600)
            json.dump(value, stream, ensure_ascii=False, indent=2)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


def filename(title: str) -> str:
    clean = unicodedata.normalize('NFC', title)
    clean = ''.join('_' if unicodedata.category(c).startswith('C') or c in '<>:"/\\|?*#%' else c for c in clean)
    clean = clean.strip().rstrip('. ')
    # Keep the total filename comfortably inside Windows' UTF-16 component limit.
    while len(clean.encode('utf-16-le')) > 360:
        clean = clean[:-1]
    clean = clean.rstrip('. ')
    if not clean:
        clean = 'DQW-Memo_' + datetime.now().strftime('%Y%m%d_%H%M%S')
    if re.fullmatch(r'(?i:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?', clean):
        clean = '_' + clean
    return clean + '.mp4'


def http_status(exc: Exception):
    return getattr(getattr(exc, 'resp', None), 'status', None)


def parse_time(value) -> datetime:
    if not isinstance(value, str) or len(value) > 40:
        raise ValueError('timestamp must be an ISO 8601 string')
    parsed = datetime.fromisoformat(value)
    if parsed.tzinfo is None:
        raise ValueError('timestamp needs a timezone')
    return parsed


def validate_memos(payload) -> dict:
    """Return only the known fields of a version 1 document, or raise ValueError."""
    if not isinstance(payload, dict):
        raise ValueError('JSON object required')
    if type(payload.get('version')) is not int or payload['version'] != MEMOS_VERSION:
        raise ValueError('unsupported version')
    memos, deleted = payload.get('memos'), payload.get('deleted')
    if not isinstance(memos, list) or len(memos) > MAX_MEMOS:
        raise ValueError('invalid memos')
    if not isinstance(deleted, list) or len(deleted) > MAX_TOMBSTONES:
        raise ValueError('invalid deleted')

    def check_ids(items):
        seen = set()
        for item in items:
            memo_id = item.get('id') if isinstance(item, dict) else None
            if not isinstance(memo_id, str) or not 0 < len(memo_id) <= MAX_MEMO_ID or memo_id in seen:
                raise ValueError('invalid or duplicate id')
            seen.add(memo_id)

    check_ids(memos)
    check_ids(deleted)
    for memo in memos:
        for key, limit in (('title', MAX_MEMO_TITLE), ('content', MAX_MEMO_CONTENT)):
            if not isinstance(memo.get(key), str) or len(memo[key]) > limit:
                raise ValueError('invalid ' + key)
        if type(memo.get('pageSeconds')) is not int or memo['pageSeconds'] not in (2, 3, 4, 5):
            raise ValueError('invalid pageSeconds')
        parse_time(memo.get('updated'))
    for item in deleted:
        parse_time(item.get('deletedAt'))
    return {'version': MEMOS_VERSION,
            'memos': [{key: memo[key] for key in ('id', 'title', 'content', 'pageSeconds', 'updated')} for memo in memos],
            'deleted': [{key: item[key] for key in ('id', 'deletedAt')} for item in deleted]}


def prune_tombstones(deleted: list, now: datetime) -> list:
    return [item for item in deleted if parse_time(item['deletedAt']) >= now - TOMBSTONE_RETENTION]


class GoogleDrive:
    def __init__(self, directory: Path):
        self.directory = outside_repo(directory)
        self.lock = threading.RLock()
        self.auth_running = False
        self.auth_error = ''
        self.reauth_required = False
        self._creds = None

    def _libraries(self):
        try:
            from google.oauth2.credentials import Credentials
            from google.auth.transport.requests import Request
            from google_auth_oauthlib.flow import InstalledAppFlow
            from googleapiclient.discovery import build
            from googleapiclient.http import MediaIoBaseUpload
            from google_auth_httplib2 import AuthorizedHttp
            import httplib2
        except ImportError:
            raise DriveError('SETUP_REQUIRED', 'Google用ライブラリが未導入です。READMEの準備手順を確認してください', 503)
        return Credentials, Request, InstalledAppFlow, build, MediaIoBaseUpload, AuthorizedHttp, httplib2

    def status(self):
        with self.lock:
            return {'connected': not self.reauth_required and (self.directory / 'token.json').is_file(),
                    'authRunning': self.auth_running, 'authError': self.auth_error,
                    'configured': (self.directory / 'client_secret.json').is_file()}

    def start_auth(self):
        with self.lock:
            if self.auth_running:
                return
            if not (self.directory / 'client_secret.json').is_file():
                raise DriveError('SETUP_REQUIRED', 'Desktop appのclient_secret.jsonをrepo外のgoogleフォルダへ配置してください', 503)
            self._libraries()
            client = json.loads((self.directory / 'client_secret.json').read_text(encoding='utf-8'))
            if 'installed' not in client:
                raise DriveError('SETUP_REQUIRED', 'Desktop appのOAuthクライアントが必要です', 503)
            self.auth_running, self.auth_error = True, ''
            threading.Thread(target=self._authorize, daemon=True).start()

    def _authorize(self):
        try:
            _, _, Flow, *_ = self._libraries()
            flow = Flow.from_client_secrets_file(str(self.directory / 'client_secret.json'),
                                                 scopes=[SCOPE], autogenerate_code_verifier=True)
            # Library validates state and exchanges with the PKCE verifier.
            creds = flow.run_local_server(host='127.0.0.1', port=0, open_browser=True,
                timeout_seconds=180, authorization_prompt_message='',
                success_message='Google Drive connected. You can close this window.',
                access_type='offline', prompt='consent')
            if not creds.refresh_token:
                raise DriveError('AUTH_REQUIRED', 'refresh tokenを取得できませんでした')
            with self.lock:
                atomic_json(self.directory / 'token.json', json.loads(creds.to_json()))
                self._creds = creds
                self.reauth_required = False
        except Exception:
            with self.lock:
                self.auth_error = 'Google Driveの認証が完了しませんでした。再認証してください'
        finally:
            with self.lock:
                self.auth_running = False

    def _credentials(self):
        Credentials, Request, *_ = self._libraries()
        path = self.directory / 'token.json'
        if self.reauth_required or not path.is_file():
            raise DriveError('AUTH_REQUIRED', 'Google Driveの再認証が必要です', 401)
        try:
            creds = self._creds or Credentials.from_authorized_user_file(str(path), [SCOPE])
            if not creds.valid:
                if not creds.refresh_token:
                    raise ValueError('missing refresh token')
                creds.refresh(Request())
                atomic_json(path, json.loads(creds.to_json()))
            self._creds = creds
            return creds
        except Exception as exc:
            # Transport failures are retryable; do not discard a refresh token.
            from google.auth.exceptions import TransportError
            if isinstance(exc, (TransportError, OSError)) or getattr(exc, 'retryable', False):
                raise DriveError('DRIVE_UNAVAILABLE', 'Google接続またはtoken保存に失敗しました。再試行してください', 503)
            self.reauth_required = True
            raise DriveError('AUTH_REQUIRED', 'Google Driveの再認証が必要です', 401)

    def _service(self):
        creds = self._credentials()
        *_, build, Media, AuthorizedHttp, httplib2 = self._libraries()
        return build('drive', 'v3', http=AuthorizedHttp(creds, http=httplib2.Http(timeout=60)),
                     cache_discovery=False), Media

    def _state(self):
        path = self.directory / 'drive.json'
        return json.loads(path.read_text(encoding='utf-8')) if path.exists() else {'files': {}}

    def _folder(self, files, state: dict) -> str:
        """Return the app folder ID, recreating the folder (and state) when it is gone."""
        folder = state.get('folderId')
        if folder:
            try:
                info = files.get(fileId=folder, fields='id,trashed,mimeType').execute()
                if info.get('trashed'):
                    folder = None
                elif info.get('mimeType') != 'application/vnd.google-apps.folder':
                    raise DriveError('INVALID_FOLDER', '保存先folder IDがフォルダではありません')
            except Exception as exc:
                if http_status(exc) != 404:
                    raise
                folder = None
        if not folder:
            folder = files.create(body={'name': 'DQW-Memo', 'mimeType': 'application/vnd.google-apps.folder',
                                        'parents': ['root']}, fields='id').execute()['id']
            state.update(folderId=folder, files={})
            atomic_json(self.directory / 'drive.json', state)
        return folder

    def _failure(self, exc: Exception, message: str) -> DriveError:
        if isinstance(exc, DriveError):
            return exc
        if http_status(exc) == 401:
            self.reauth_required = True
            return DriveError('AUTH_REQUIRED', 'Google Driveの再認証が必要です', 401)
        return DriveError('DRIVE_FAILED', message, 502)

    def _find_memos(self, files, state: dict):
        """Return the live memos.json ID or None. Never creates anything on Drive."""
        file_id = state.get('memosFileId')
        if file_id:
            try:
                if not files.get(fileId=file_id, fields='id,trashed').execute().get('trashed'):
                    return file_id
            except Exception as exc:
                if http_status(exc) != 404:
                    raise
        # Not limited to the known folder: a new server has no folder ID, and missing an
        # existing file would start a second memos.json. The app property marks our own file.
        properties = ' and '.join(f"appProperties has {{ key='{k}' and value='{v}' }}" for k, v in MEMOS_PROPERTIES.items())
        found = files.list(q=f"name = '{MEMOS_NAME}' and {properties} and trashed = false",
                           orderBy='modifiedTime desc', fields='files(id,parents)').execute().get('files', [])
        if not found:
            return None
        folder = state.get('folderId')
        # Stable sort: the known folder first, then the most recently modified.
        found.sort(key=lambda item: folder not in item.get('parents', []))
        state['memosFileId'] = found[0]['id']
        atomic_json(self.directory / 'drive.json', state)
        return state['memosFileId']

    def _read_memos(self, files, file_id: str) -> dict:
        raw = files.get_media(fileId=file_id).execute()
        try:
            stored = json.loads(raw.decode('utf-8'))
            document = validate_memos(stored)
            parse_time(stored.get('updatedAt'))
        except ValueError:
            raise DriveError('INVALID_MEMOS_FILE', 'Drive上のmemos.jsonを読み取れません。上書きせず中止しました', 502)
        return {**document, 'updatedAt': stored['updatedAt']}

    def load_memos(self) -> dict:
        with self.lock:
            try:
                files = self._service()[0].files()
                file_id = self._find_memos(files, self._state())
                if not file_id:
                    return {'ok': True, 'exists': False}
                return {'ok': True, 'exists': True, **self._read_memos(files, file_id)}
            except Exception as exc:
                raise self._failure(exc, 'Google Driveからのメモ読み込みに失敗しました。再試行してください')

    def save_memos(self, payload) -> dict:
        try:
            document = validate_memos(payload)
            base = payload.get('baseUpdatedAt')
            if base is not None:
                parse_time(base)
        except ValueError:
            raise DriveError('INVALID_MEMOS', '同期するメモの形式が不正です')
        with self.lock:
            try:
                service, Media = self._service()
                files, state = service.files(), self._state()
                file_id = self._find_memos(files, state)
                current = self._read_memos(files, file_id)['updatedAt'] if file_id else None
                if current != base:
                    raise DriveError('MEMOS_CONFLICT', 'Drive上のメモが更新されています。再読み込みしてください', 409)
                now = datetime.now(timezone.utc)
                updated_at = now.isoformat(timespec='microseconds').replace('+00:00', 'Z')
                document = {'version': MEMOS_VERSION, 'updatedAt': updated_at, 'memos': document['memos'],
                            'deleted': prune_tombstones(document['deleted'], now)}
                # 'replace': a lone surrogate (half an emoji) must not block every other memo.
                data = json.dumps(document, ensure_ascii=False, indent=2).encode('utf-8', 'replace')
                media = Media(io.BytesIO(data), mimetype='application/json', resumable=True)
                if file_id:
                    files.update(fileId=file_id, media_body=media, fields='id').execute()
                else:
                    folder = self._folder(files, state)
                    state['memosFileId'] = files.create(
                        body={'name': MEMOS_NAME, 'parents': [folder], 'appProperties': MEMOS_PROPERTIES},
                        media_body=media, fields='id').execute()['id']
                    atomic_json(self.directory / 'drive.json', state)
                return {'ok': True, 'updatedAt': updated_at}
            except Exception as exc:
                raise self._failure(exc, 'Google Driveへのメモ保存に失敗しました。再試行してください')

    def upload(self, memo_id: str, title: str, data: bytes):
        # Serializes token refresh, folder creation, memo updates, and atomic state writes.
        with self.lock:
            try:
                service, Media = self._service()
                files = service.files()
                path = self.directory / 'drive.json'
                state = self._state()
                folder = self._folder(files, state)
                name = filename(title)
                file_id = state.setdefault('files', {}).get(memo_id)
                if file_id:
                    try:
                        info = files.get(fileId=file_id, fields='id,trashed').execute()
                        if info.get('trashed'):
                            file_id = None
                    except Exception as exc:
                        if getattr(getattr(exc, 'resp', None), 'status', None) != 404:
                            raise
                        file_id = None
                media = Media(io.BytesIO(data), mimetype='video/mp4', resumable=True)
                fields = 'id,name,webViewLink'
                if file_id:
                    try:
                        result = files.update(fileId=file_id, body={'name': name}, media_body=media, fields=fields).execute()
                    except Exception as exc:
                        if getattr(getattr(exc, 'resp', None), 'status', None) != 404:
                            raise
                        file_id = None
                if not file_id:
                    result = files.create(body={'name': name, 'parents': [folder]}, media_body=media, fields=fields).execute()
                state['files'][memo_id] = result['id']
                atomic_json(path, state)
                return {'ok': True, **result}
            except Exception as exc:
                raise self._failure(exc, 'Google Driveへの保存に失敗しました。再試行してください')
