"""Real local HTTP requests, mocked Drive boundary; never calls Google."""
import importlib.util
import json
import io
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from contextlib import redirect_stdout
from urllib.request import Request, urlopen, build_opener, ProxyHandler
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'server'))
import render_server as renderer
import server_config


class DriveAPI(unittest.TestCase):
    def setUp(self):
        self.server = renderer.ThreadingHTTPServer(('127.0.0.1', 0), renderer.RenderHandler)
        self.origin = f'http://127.0.0.1:{self.server.server_port}'
        self.server.app_config = {'allowed_origins': {self.origin, 'https://frontend.example'}, 'max_upload_bytes': 10000}
        self.drive = self.server.google_drive = Mock()
        self.drive.status.return_value = {'connected': False, 'authRunning': False, 'authError': '', 'configured': False}
        self.drive.upload.return_value = {'ok': True, 'id': 'test', 'name': '攻略.mp4'}
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.close)

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()

    def request(self, path, origin='default', body=b'', content_type=None, method='POST'):
        headers = {}
        if origin == 'default': origin = self.origin
        if origin is not None: headers['Origin'] = origin
        if content_type: headers['Content-Type'] = content_type
        req = Request(self.origin + path, data=body if method != 'GET' else None, headers=headers, method=method)
        try:
            response = urlopen(req, timeout=5)
        except HTTPError as exc:
            response = exc
        with response:
            return response.status, response.headers, response.read()

    def multipart(self, video=b'\x00\x00\x00\x18ftypisom' + b'video', duplicate=False):
        body = b''
        fields = [('memoId', 'memo'.encode()), ('title', '日本語の攻略'.encode())]
        if duplicate: fields.append(('memoId', b'duplicate'))
        for key, value in fields:
            body += f'--boundary\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n'.encode() + value + b'\r\n'
        body += b'--boundary\r\nContent-Disposition: form-data; name="video"; filename="memo.mp4"\r\nContent-Type: video/mp4\r\n\r\n' + video + b'\r\n--boundary--\r\n'
        return body, 'multipart/form-data; boundary=boundary'

    def test_status_same_origin_and_configurable_external_origin(self):
        for origin in (self.origin, 'https://frontend.example'):
            status, headers, body = self.request('/api/drive/status', origin)
            self.assertEqual(status, 200)
            self.assertEqual(headers['Access-Control-Allow-Origin'], origin)
            self.assertFalse(json.loads(body)['connected'])
            self.assertNotIn('token', body.decode())

    def test_missing_null_wrong_origin_and_preflight_rejected(self):
        for origin in (None, 'null', self.origin + '.evil', 'https://evil.example'):
            for method in ('POST', 'OPTIONS'):
                status, headers, _ = self.request('/api/drive/auth/start', origin, method=method)
                self.assertEqual(status, 403)
                self.assertIsNone(headers['Access-Control-Allow-Origin'])
        self.drive.start_auth.assert_not_called()

    def test_upload_bytes_and_japanese_title(self):
        body, content_type = self.multipart()
        status, _, response = self.request('/api/drive/upload', body=body, content_type=content_type)
        self.assertEqual(status, 200, response)
        self.drive.upload.assert_called_once_with('memo', '日本語の攻略', b'\x00\x00\x00\x18ftypisomvideo')

    def test_oversized_invalid_duplicate_missing(self):
        body, content_type = self.multipart()
        for raw, ctype, expected in [(body * 100, content_type, 413), (b'{}', 'application/json', 400),
                                      (*self.multipart(b'bad video'), 400), (*self.multipart(duplicate=True), 400),
                                      (b'invalid', content_type, 400)]:
            status, _, _ = self.request('/api/drive/upload', body=raw, content_type=ctype)
            self.assertEqual(status, expected)
        self.drive.upload.assert_not_called()

    def test_memos_load_and_save(self):
        self.drive.load_memos.return_value = {'ok': True, 'exists': False}
        status, headers, data = self.request('/api/drive/memos/load')
        self.assertEqual((status, json.loads(data)), (200, {'ok': True, 'exists': False}))
        self.assertEqual(headers['Access-Control-Allow-Origin'], self.origin)
        self.drive.save_memos.return_value = {'ok': True, 'updatedAt': '2026-12-27T00:00:00Z'}
        payload = {'version': 1, 'memos': [], 'deleted': [], 'baseUpdatedAt': None, 'note': '日本語'}
        status, _, data = self.request('/api/drive/memos/save', body=json.dumps(payload).encode(), content_type='application/json')
        self.assertEqual((status, json.loads(data)['updatedAt']), (200, '2026-12-27T00:00:00Z'))
        self.drive.save_memos.assert_called_once_with(payload)

    def test_memos_origin_guard_and_post_only(self):
        for path in ('/api/drive/memos/load', '/api/drive/memos/save'):
            for origin in (None, 'null', 'https://evil.example'):
                for method in ('POST', 'OPTIONS'):
                    status, headers, _ = self.request(path, origin, b'{}', 'application/json', method)
                    self.assertEqual(status, 403)
                    self.assertIsNone(headers['Access-Control-Allow-Origin'])
            self.assertEqual(self.request(path, method='GET')[0], 405)
        self.drive.load_memos.assert_not_called()
        self.drive.save_memos.assert_not_called()

    def test_memos_save_rejects_bad_requests_and_reports_conflict(self):
        path = '/api/drive/memos/save'
        for raw, ctype, expected in [(b'', 'application/json', 400), (b'{', 'application/json', 400),
                                     (b'\xff', 'application/json', 400), (b'{}', 'text/plain', 400)]:
            self.assertEqual(self.request(path, body=raw, content_type=ctype)[0], expected)
        with patch.object(renderer, 'MAX_MEMOS_BYTES', 10):
            self.assertEqual(self.request(path, body=b'{"a": 12345}', content_type='application/json')[0], 413)
        self.drive.save_memos.assert_not_called()
        self.drive.save_memos.side_effect = renderer.DriveError('MEMOS_CONFLICT', 'conflict', 409)
        status, _, data = self.request(path, body=b'{}', content_type='application/json')
        self.assertEqual((status, json.loads(data)['errorCode']), (409, 'MEMOS_CONFLICT'))

    def test_font_environment_override(self):
        spec = importlib.util.spec_from_file_location('font_renderer', renderer.__file__)
        for value, expected in (('X:/fonts/custom.ttf', 'X:/fonts/custom.ttf'), ('', 'C:/Windows/Fonts/NotoSansJP-VF.ttf')):
            with patch.dict(os.environ, {'DQW_MEMO_FONT': value}):
                module = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(module)
            self.assertEqual(module.DEFAULT_FONT, Path(expected))

    def test_setup_error_and_auth_post_only(self):
        self.drive.start_auth.side_effect = renderer.DriveError('SETUP_REQUIRED', 'setup required', 503)
        status, _, data = self.request('/api/drive/auth/start')
        self.assertEqual(status, 503)
        self.assertEqual(json.loads(data)['errorCode'], 'SETUP_REQUIRED')
        status, _, _ = self.request('/api/drive/auth/start', method='GET')
        self.assertEqual(status, 405)

    def test_preflight_allowlist(self):
        status, headers, _ = self.request('/api/drive/upload', method='OPTIONS')
        self.assertEqual(status, 204)
        self.assertEqual(headers['Access-Control-Allow-Origin'], self.origin)

    def test_default_bind_and_mismatched_expected_still_starts(self):
        with tempfile.TemporaryDirectory(prefix='dqw-startup-') as tmp:
            config = {'google_dir': Path(tmp), 'allowed_origins': [], 'expected_ipv4': '192.0.2.11'}
            server = Mock(server_port=8782)
            server.serve_forever.side_effect = KeyboardInterrupt
            out = io.StringIO()
            with patch.object(renderer, 'load_config', return_value=config), \
                    patch.object(renderer, 'ThreadingHTTPServer', return_value=server) as make_server, \
                    patch.object(renderer, 'ensure_dirs'), patch.object(renderer, 'cleanup_jobs'), \
                    patch('server_config.lan_ipv4s', return_value=['192.0.2.10']), \
                    patch.object(sys, 'argv', ['render_server.py']), redirect_stdout(out):
                self.assertEqual(renderer.main(), 0)
            self.assertEqual(make_server.call_args.args[0], ('0.0.0.0', 8782))
            server.serve_forever.assert_called_once()
            self.assertIn('WARNING', out.getvalue())
            self.assertIn(str(renderer.DEFAULT_FONT), out.getvalue())
            self.assertIn('192.0.2.11', out.getvalue())

    def test_static_ui_revalidates(self):
        for path in ('/', '/index.html', '/app/js/app.js?v=0.9.1', '/app/css/style.css?v=0.9.1'):
            status, headers, _ = self.request(path, method='GET')
            self.assertEqual((status, headers.get_all('Cache-Control')), (200, ['no-cache']), path)
            self.assertEqual(headers['Access-Control-Allow-Origin'], '*')
            req = Request(self.origin + path, headers={'If-Modified-Since': headers['Last-Modified']})
            with self.assertRaises(HTTPError) as caught:
                urlopen(req, timeout=5)
            with caught.exception as response:
                self.assertEqual((response.status, response.headers.get_all('Cache-Control')), (304, ['no-cache']), path)

    def test_api_and_video_cache_headers_unchanged(self):
        with tempfile.TemporaryDirectory(prefix='dqw-videos-') as tmp:
            (Path(tmp) / 'job').mkdir()
            (Path(tmp) / 'job' / 'generated.mp4').write_bytes(b'video')
            with patch.object(renderer, 'JOBS_DIR', Path(tmp)):
                for path, method, expected in (('/api/drive/status', 'POST', 200), ('/api/render', 'POST', 400),
                                               ('/videos/job.mp4', 'GET', 200)):
                    status, headers, _ = self.request(path, body=b'{', content_type='application/json', method=method)
                    self.assertEqual((status, set(headers.get_all('Cache-Control'))), (expected, {'no-store'}), path)

    def test_static_localhost_and_current_lan(self):
        addresses = server_config.lan_ipv4s()
        if not addresses: self.skipTest('No LAN IPv4 available')
        server = renderer.ThreadingHTTPServer(('0.0.0.0', 0), renderer.RenderHandler)
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            for host in ('localhost', addresses[0]):
                with build_opener(ProxyHandler({})).open(f'http://{host}:{server.server_port}/', timeout=5) as response:
                    self.assertEqual(response.status, 200)
                    self.assertIn(b'pip-video', response.read())
                print(f'PASS static HTTP via {host}:{server.server_port}')
        finally:
            server.shutdown(); server.server_close(); worker.join()


if __name__ == '__main__': unittest.main(verbosity=2)
