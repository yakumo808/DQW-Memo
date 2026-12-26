"""No Google network traffic or browser launch. Temporary credentials only."""
import io
import json
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'server'))
from google_drive import (GoogleDrive, DriveError, SCOPE, MAX_MEMO_CONTENT, atomic_json, filename,
                          prune_tombstones, validate_memos)
from server_config import outside_repo, load_config, startup_urls, REPO_ROOT


def http_error(status):
    error = Exception('mock HTTP error; no network')
    error.resp = Mock(status=status)
    return error


class DriveTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='dqw-google-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.drive = GoogleDrive(self.root / 'google')
        self.service = Mock()
        self.files = self.service.files.return_value
        self.media = Mock(side_effect=lambda stream, **kw: stream.read())
        self.patch = patch.object(self.drive, '_service', return_value=(self.service, self.media))
        self.patch.start()
        self.addCleanup(self.patch.stop)
        self.video = b'\x00\x00\x00\x18ftypisom' + b'example'
        self.files.create.return_value.execute.side_effect = [
            {'id': 'folder'}, {'id': 'video', 'name': '攻略.mp4', 'webViewLink': 'https://drive.google.com/file/d/video/view'}]

    def state(self):
        return json.loads((self.drive.directory / 'drive.json').read_text(encoding='utf-8'))

    def existing(self):
        atomic_json(self.drive.directory / 'drive.json', {'folderId': 'folder', 'files': {'memo': 'video'}})
        self.files.get.return_value.execute.return_value = {'id': 'folder', 'mimeType': 'application/vnd.google-apps.folder', 'trashed': False}

    def test_create_folder_video_and_reuse_after_restart(self):
        self.drive.upload('memo', '攻略', self.video)
        self.assertEqual(self.state(), {'folderId': 'folder', 'files': {'memo': 'video'}})
        self.assertEqual(self.media.call_args.args[0].getvalue(), self.video)
        self.assertEqual(self.files.create.call_args_list[0].kwargs['body']['parents'], ['root'])
        self.assertEqual(self.files.create.call_args_list[1].kwargs['body']['parents'], ['folder'])
        restarted = GoogleDrive(self.drive.directory)
        self.files.get.return_value.execute.return_value = {'trashed': False, 'mimeType': 'application/vnd.google-apps.folder'}
        self.files.update.return_value.execute.return_value = {'id': 'video', 'name': '改名.mp4'}
        with patch.object(restarted, '_service', return_value=(self.service, self.media)):
            restarted.upload('memo', '改名', self.video)
        self.assertEqual(self.files.create.call_count, 2)
        self.assertEqual(self.files.update.call_args.kwargs['body'], {'name': '改名.mp4'})
        self.assertEqual(self.files.update.call_args.kwargs['fileId'], 'video')

    def test_missing_video_recreated(self):
        self.existing()
        self.files.get.return_value.execute.side_effect = [
            {'mimeType': 'application/vnd.google-apps.folder'}, http_error(404)]
        self.files.create.return_value.execute.side_effect = None
        self.files.create.return_value.execute.return_value = {'id': 'replacement'}
        self.drive.upload('memo', '復元', self.video)
        self.assertEqual(self.state()['files']['memo'], 'replacement')
        self.files.update.assert_not_called()

    def test_trashed_video_recreated(self):
        self.existing()
        self.files.get.return_value.execute.side_effect = [
            {'mimeType': 'application/vnd.google-apps.folder'}, {'trashed': True}]
        self.files.create.return_value.execute.side_effect = None
        self.files.create.return_value.execute.return_value = {'id': 'replacement'}
        self.drive.upload('memo', '', self.video)
        self.assertEqual(self.state()['files']['memo'], 'replacement')

    def test_update_race_404_recreates(self):
        self.existing()
        self.files.update.return_value.execute.side_effect = http_error(404)
        self.files.create.return_value.execute.side_effect = None
        self.files.create.return_value.execute.return_value = {'id': 'new'}
        self.drive.upload('memo', '攻略', self.video)
        self.assertEqual(self.state()['files']['memo'], 'new')

    def test_forbidden_and_server_error_never_duplicate(self):
        for code in (403, 500):
            with self.subTest(code=code):
                self.existing()
                self.files.update.return_value.execute.side_effect = http_error(code)
                with self.assertRaises(DriveError):
                    self.drive.upload('memo', '攻略', self.video)
                self.files.create.assert_not_called()
                self.assertEqual(self.state()['files']['memo'], 'video')

    def test_invalid_folder_recreates(self):
        self.existing()
        self.files.get.return_value.execute.side_effect = http_error(404)
        self.drive.upload('memo', '攻略', self.video)
        self.assertEqual(self.state()['folderId'], 'folder')
        self.assertEqual(self.files.create.call_count, 2)

    def test_serialized_saves_do_not_create_duplicate(self):
        self.files.get.return_value.execute.return_value = {'mimeType': 'application/vnd.google-apps.folder'}
        self.files.update.return_value.execute.return_value = {'id': 'video'}
        errors = []
        def save():
            try:
                self.drive.upload('memo', '攻略', self.video)
            except Exception as exc:
                errors.append(exc)
        threads = [threading.Thread(target=save) for _ in range(4)]
        for t in threads: t.start()
        for t in threads: t.join()
        self.assertFalse(errors)
        self.assertEqual(self.files.create.call_count, 2)
        self.assertEqual(self.files.update.call_count, 3)

    def test_names(self):
        self.assertEqual(filename('日本語の攻略'), '日本語の攻略.mp4')
        self.assertEqual(filename('A/B:C?*<>|"\\#%\n'), 'A_B_C__________.mp4')
        self.assertEqual(filename('CON'), '_CON.mp4')
        self.assertRegex(filename(' . '), r'^DQW-Memo_\d{8}_\d{6}\.mp4$')
        self.assertLess(len(filename('😀' * 1000).encode('utf-16-le')) // 2, 255)

    def test_repository_storage_rejected(self):
        with self.assertRaises(ValueError): GoogleDrive(REPO_ROOT / 'token-folder')
        with self.assertRaises(ValueError): atomic_json(REPO_ROOT / 'token.json', {})


class FakeFiles:
    """In-memory Drive files resource; records nothing outside this process."""
    def __init__(self):
        self.items, self.queries, self.fail = {}, [], {}

    def call(self, name, action):
        def execute():
            if name in self.fail: raise http_error(self.fail[name])
            return action()
        return Mock(execute=execute)

    def item(self, file_id):
        if file_id not in self.items: raise http_error(404)
        return self.items[file_id]

    def get(self, fileId, fields):
        return self.call('get', lambda: {'id': fileId, **{k: v for k, v in self.item(fileId).items() if k != 'data'}})

    def get_media(self, fileId):
        return self.call('get_media', lambda: self.item(fileId)['data'])

    def list(self, q, orderBy, fields):
        self.queries.append(q)
        return self.call('list', lambda: {'files': [{'id': i, 'parents': v['parents']} for i, v in self.items.items()
            if v.get('appProperties') == {'dqwmemo': 'memos'} and v['name'] == 'memos.json' and not v['trashed']]})

    def create(self, body, fields, media_body=None):
        def action():
            file_id = f'file{len(self.items)}'
            self.items[file_id] = {**body, 'trashed': False, 'data': media_body}
            return {'id': file_id}
        return self.call('create', action)

    def update(self, fileId, media_body, fields):
        def action():
            self.item(fileId)['data'] = media_body
            return {'id': fileId}
        return self.call('update', action)


class MemosTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='dqw-memos-')
        self.addCleanup(self.temp.cleanup)
        self.files = FakeFiles()
        self.drive = self.server('one')

    def server(self, name):
        drive = GoogleDrive(Path(self.temp.name) / name)
        drive._service = lambda: (Mock(files=lambda: self.files), lambda stream, **kw: stream.read())
        return drive

    def payload(self, base=None, content='本文', deleted=()):
        return {'version': 1, 'baseUpdatedAt': base, 'deleted': list(deleted), 'memos': [
            {'id': '1', 'title': '攻略', 'content': content, 'pageSeconds': 3, 'updated': '2026-12-27T00:00:00.000Z'}]}

    def memos(self):
        return [i for i, v in self.files.items.items() if v['name'] == 'memos.json']

    def assertCode(self, code, status, action, *args):
        with self.assertRaises(DriveError) as error: action(*args)
        self.assertEqual((error.exception.code, error.exception.status), (code, status))

    def test_load_missing_creates_nothing(self):
        self.assertEqual(self.drive.load_memos(), {'ok': True, 'exists': False})
        self.assertEqual(self.files.items, {})

    def test_create_load_update_same_file(self):
        first = self.drive.save_memos(self.payload())['updatedAt']
        file_id, = self.memos()
        item = self.files.items[file_id]
        self.assertEqual(item['appProperties'], {'dqwmemo': 'memos'})
        self.assertEqual(self.files.items[item['parents'][0]]['name'], 'DQW-Memo')
        self.assertEqual(json.loads((self.drive.directory / 'drive.json').read_text())['memosFileId'], file_id)
        loaded = self.drive.load_memos()
        self.assertEqual((loaded['exists'], loaded['updatedAt'], loaded['memos'][0]['content']), (True, first, '本文'))
        second = self.drive.save_memos(self.payload(first, '更新'))['updatedAt']
        self.assertNotEqual(first, second)
        self.assertEqual(self.memos(), [file_id])
        self.assertEqual(self.drive.load_memos()['memos'][0]['content'], '更新')

    def test_conflict_never_writes(self):
        first = self.drive.save_memos(self.payload())['updatedAt']
        self.drive.save_memos(self.payload(first, '他端末'))
        for base in (first, None):
            self.assertCode('MEMOS_CONFLICT', 409, self.drive.save_memos, self.payload(base, '古い端末'))
        self.assertEqual(self.drive.load_memos()['memos'][0]['content'], '他端末')
        self.files.items[self.memos()[0]]['trashed'] = True
        self.assertCode('MEMOS_CONFLICT', 409, self.drive.save_memos, self.payload(first))

    def test_new_server_finds_existing_file(self):
        base = self.drive.save_memos(self.payload())['updatedAt']
        other = self.server('two')
        self.assertEqual(other.load_memos()['updatedAt'], base)
        self.assertIn("appProperties has { key='dqwmemo' and value='memos' }", self.files.queries[-1])
        other.save_memos(self.payload(base, '別サーバー'))
        self.assertEqual(len(self.memos()), 1)

    def test_video_upload_and_memos_share_folder_state(self):
        self.drive.save_memos(self.payload())
        self.files.update = Mock(side_effect=AssertionError('no video exists yet'))
        self.drive.upload('1', '攻略', b'video')
        state = json.loads((self.drive.directory / 'drive.json').read_text())
        self.assertEqual(state['memosFileId'], self.memos()[0])
        self.assertEqual(self.files.items[state['files']['1']]['parents'], [state['folderId']])
        self.assertEqual(len(self.files.items), 3)

    def test_unreadable_drive_file_is_not_overwritten(self):
        self.drive.save_memos(self.payload())
        item = self.files.items[self.memos()[0]]
        for data in (b'broken', b'{"version": 2}', b'\xff'):
            item['data'] = data
            self.assertCode('INVALID_MEMOS_FILE', 502, self.drive.load_memos)
            self.assertCode('INVALID_MEMOS_FILE', 502, self.drive.save_memos, self.payload())
            self.assertEqual(item['data'], data)

    def test_drive_errors_do_not_create_second_file(self):
        base = self.drive.save_memos(self.payload())['updatedAt']
        for name in ('get', 'get_media', 'update'):
            self.files.fail = {name: 500}
            self.assertCode('DRIVE_FAILED', 502, self.drive.save_memos, self.payload(base))
        self.assertEqual(len(self.memos()), 1)
        self.files.fail = {'get': 401}
        self.assertCode('AUTH_REQUIRED', 401, self.drive.load_memos)

    def test_tombstones_pruned_on_save(self):
        now = datetime.now(timezone.utc)
        recent, old = [{'id': name, 'deletedAt': (now - timedelta(days=days)).isoformat()} for name, days in (('a', 89), ('b', 91))]
        self.drive.save_memos(self.payload(deleted=[recent, old]))
        self.assertEqual(self.drive.load_memos()['deleted'], [recent])
        exact = {'id': 'c', 'deletedAt': (now - timedelta(days=90)).isoformat()}
        self.assertEqual(prune_tombstones([exact, old], now), [exact])

    def test_half_emoji_does_not_block_sync(self):
        self.drive.save_memos(self.payload(content='a\ud83d'))
        self.assertEqual(self.drive.load_memos()['memos'][0]['content'], 'a?')

    def test_validation(self):
        document = self.payload()
        document['extra'] = document['memos'][0]['extra'] = 'dropped'
        clean = validate_memos(document)
        self.assertEqual(set(clean), {'version', 'memos', 'deleted'})
        self.assertNotIn('extra', clean['memos'][0])
        bad = [[], None, {**self.payload(), 'version': 2}, {**self.payload(), 'version': True},
               {**self.payload(), 'memos': {}}, {**self.payload(), 'deleted': None},
               {**self.payload(), 'memos': self.payload()['memos'] * 2},
               {**self.payload(), 'deleted': [{'id': 'x', 'deletedAt': 'yesterday'}]},
               {**self.payload(), 'baseUpdatedAt': 5}]
        for key, value in [('id', 1), ('id', ''), ('title', None), ('content', 'x' * (MAX_MEMO_CONTENT + 1)),
                           ('pageSeconds', 6), ('pageSeconds', '3'), ('updated', '2026-12-27T00:00:00'), ('updated', None)]:
            item = self.payload()
            item['memos'][0][key] = value
            bad.append(item)
        for item in bad:
            with self.subTest(item=str(item)[:80]): self.assertCode('INVALID_MEMOS', 400, self.drive.save_memos, item)
        self.assertEqual(self.files.items, {})


class OAuthTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='dqw-oauth-')
        self.addCleanup(self.temp.cleanup)
        self.drive = GoogleDrive(Path(self.temp.name))

    def libraries(self, creds=None):
        Credentials, Request, Flow = Mock(), Mock(), Mock()
        if creds is not None:
            Credentials.from_authorized_user_file.return_value = creds
        return Credentials, Request, Flow, Mock(), Mock(), Mock(), Mock()

    def test_offline_missing_config_does_not_launch(self):
        self.assertFalse(self.drive.status()['connected'])
        with patch.object(self.drive, '_libraries') as libs:
            with self.assertRaises(DriveError) as error: self.drive.start_auth()
            self.assertEqual(error.exception.code, 'SETUP_REQUIRED')
            libs.assert_not_called()

    def test_callback_options_and_token_persistence(self):
        libs = self.libraries()
        creds = Mock(refresh_token='mock-refresh')
        creds.to_json.return_value = json.dumps({'refresh_token': 'mock-refresh'})
        libs[2].from_client_secrets_file.return_value.run_local_server.return_value = creds
        with patch.object(self.drive, '_libraries', return_value=libs): self.drive._authorize()
        options = libs[2].from_client_secrets_file.call_args.kwargs
        self.assertEqual(options, {'scopes': [SCOPE], 'autogenerate_code_verifier': True})
        call = libs[2].from_client_secrets_file.return_value.run_local_server.call_args.kwargs
        self.assertEqual((call['host'], call['port'], call['access_type'], call['prompt']), ('127.0.0.1', 0, 'offline', 'consent'))
        self.assertEqual(json.loads((self.drive.directory / 'token.json').read_text())['refresh_token'], 'mock-refresh')
        self.assertTrue(GoogleDrive(self.drive.directory).status()['connected'])

    def test_restart_and_access_token_refresh(self):
        atomic_json(self.drive.directory / 'token.json', {'refresh_token': 'mock-refresh'})
        creds = Mock(valid=False, refresh_token='mock-refresh')
        creds.to_json.return_value = json.dumps({'refresh_token': 'mock-refresh', 'token': 'renewed'})
        libs = self.libraries(creds)
        with patch.object(self.drive, '_libraries', return_value=libs):
            self.assertIs(self.drive._credentials(), creds)
        creds.refresh.assert_called_once_with(libs[1].return_value)
        self.assertEqual(json.loads((self.drive.directory / 'token.json').read_text())['token'], 'renewed')

    def test_invalid_refresh_requests_reauthentication(self):
        atomic_json(self.drive.directory / 'token.json', {})
        creds = Mock(valid=False, refresh_token='mock-refresh')
        creds.refresh.side_effect = ValueError('invalid_grant')
        with patch.object(self.drive, '_libraries', return_value=self.libraries(creds)):
            with self.assertRaises(DriveError) as error: self.drive._credentials()
        self.assertEqual(error.exception.code, 'AUTH_REQUIRED')
        self.assertFalse(self.drive.status()['connected'])

    def test_transport_failure_keeps_refresh_token(self):
        from google.auth.exceptions import TransportError
        atomic_json(self.drive.directory / 'token.json', {'refresh_token': 'mock-refresh'})
        creds = Mock(valid=False, refresh_token='mock-refresh')
        creds.refresh.side_effect = TransportError('offline')
        with patch.object(self.drive, '_libraries', return_value=self.libraries(creds)):
            with self.assertRaises(DriveError) as error: self.drive._credentials()
        self.assertEqual(error.exception.code, 'DRIVE_UNAVAILABLE')
        self.assertTrue(self.drive.status()['connected'])

    def test_auth_failure_never_writes_token(self):
        libs = self.libraries()
        libs[2].from_client_secrets_file.return_value.run_local_server.side_effect = TimeoutError()
        with patch.object(self.drive, '_libraries', return_value=libs): self.drive._authorize()
        self.assertFalse((self.drive.directory / 'token.json').exists())
        self.assertFalse(self.drive.status()['authRunning'])
        self.assertTrue(self.drive.status()['authError'])

    def test_real_library_generates_pkce_and_state_without_network(self):
        from google_auth_oauthlib.flow import InstalledAppFlow
        config = {'installed': {'client_id': 'test.apps.googleusercontent.com', 'client_secret': 'test',
            'auth_uri': 'https://accounts.google.com/o/oauth2/auth', 'token_uri': 'https://oauth2.googleapis.com/token',
            'redirect_uris': ['http://localhost']}}
        flow = InstalledAppFlow.from_client_config(config, scopes=[SCOPE], autogenerate_code_verifier=True)
        flow.redirect_uri = 'http://127.0.0.1:12345/'
        url, state = flow.authorization_url(access_type='offline', prompt='consent')
        params = parse_qs(urlsplit(url).query)
        self.assertTrue(state)
        self.assertEqual(params['state'], [state])
        self.assertEqual(params['code_challenge_method'], ['S256'])
        self.assertTrue(flow.code_verifier)
        from oauthlib.oauth2 import MismatchingStateError
        with patch('requests.sessions.Session.request') as network:
            with self.assertRaises(MismatchingStateError):
                flow.fetch_token(authorization_response='https://127.0.0.1:12345/?state=wrong&code=test')
            network.assert_not_called()

    def test_real_drive_service_builds_without_network(self):
        from google.oauth2.credentials import Credentials
        creds = Credentials(token='test', refresh_token='test', client_id='test', client_secret='test',
                            token_uri='https://oauth2.googleapis.com/token', scopes=[SCOPE])
        with patch.object(self.drive, '_credentials', return_value=creds), patch('httplib2.Http.request') as network:
            service, Media = self.drive._service()
            upload = Media(io.BytesIO(b'video'), mimetype='video/mp4', resumable=True)
            operation = service.files().create(body={'name':'test.mp4'}, media_body=upload, fields='id')
            self.assertIn('upload/drive/v3/files', operation.uri)
            self.assertEqual(upload.size(), 5)
            network.assert_not_called()


class ConfigTests(unittest.TestCase):
    def test_exact_origins_and_repo_rejection(self):
        with tempfile.TemporaryDirectory(prefix='dqw-config-') as tmp:
            path = Path(tmp) / 'server.json'
            with patch.dict('os.environ', {'DQW_MEMO_CONFIG': str(path)}):
                self.assertEqual(load_config()['allowed_origins'], frozenset())
                path.write_text(json.dumps({'allowed_origins': ['https://example.test']}))
                self.assertEqual(load_config()['allowed_origins'], {'https://example.test'})
                for origin in ('*', 'null', 'https://example.test/', 'https://example.test.evil/path'):
                    path.write_text(json.dumps({'allowed_origins': [origin]}))
                    with self.assertRaises(ValueError): load_config()
                path.write_text(json.dumps({'google_dir': str(REPO_ROOT / 'google')}))
                with self.assertRaises(ValueError): load_config()

    def test_expected_match_mismatch_and_no_network(self):
        with patch('server_config.lan_ipv4s', return_value=['192.0.2.10']):
            self.assertFalse(any('WARNING' in line for line in startup_urls(8782, '192.0.2.10')))
            self.assertTrue(any('WARNING' in line for line in startup_urls(8782, '192.0.2.11')))
        with patch('server_config.lan_ipv4s', return_value=[]):
            self.assertTrue(any('WARNING' in line for line in startup_urls(8782, '192.0.2.10')))


if __name__ == '__main__': unittest.main(verbosity=2)
