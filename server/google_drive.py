"""Server-only Google Drive integration. Google packages are imported lazily."""
from __future__ import annotations

import io
import json
import os
import re
import threading
import unicodedata
from datetime import datetime
from pathlib import Path

try:
    from .server_config import outside_repo
except ImportError:
    from server_config import outside_repo

SCOPE = 'https://www.googleapis.com/auth/drive.file'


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

    def upload(self, memo_id: str, title: str, data: bytes):
        # Serializes token refresh, folder creation, memo updates, and atomic state writes.
        with self.lock:
            try:
                service, Media = self._service()
                files = service.files()
                path = self.directory / 'drive.json'
                state = json.loads(path.read_text(encoding='utf-8')) if path.exists() else {'files': {}}
                folder = state.get('folderId')
                if folder:
                    try:
                        info = files.get(fileId=folder, fields='id,trashed,mimeType').execute()
                        if info.get('trashed'):
                            folder = None
                        elif info.get('mimeType') != 'application/vnd.google-apps.folder':
                            raise DriveError('INVALID_FOLDER', '保存先folder IDがフォルダではありません')
                    except Exception as exc:
                        if getattr(getattr(exc, 'resp', None), 'status', None) != 404:
                            raise
                        folder = None
                if not folder:
                    folder = files.create(body={'name': 'DQW-Memo', 'mimeType': 'application/vnd.google-apps.folder',
                                                'parents': ['root']}, fields='id').execute()['id']
                    state = {'folderId': folder, 'files': {}}
                    atomic_json(path, state)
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
            except DriveError:
                raise
            except Exception as exc:
                if getattr(getattr(exc, 'resp', None), 'status', None) == 401:
                    self.reauth_required = True
                    raise DriveError('AUTH_REQUIRED', 'Google Driveの再認証が必要です', 401)
                raise DriveError('DRIVE_FAILED', 'Google Driveへの保存に失敗しました。再試行してください', 502)
