# 固定LAN表示・Google Drive保存：実装とローカル検証

## 目的と境界

ユーザー確定仕様に従い、既存PiPを維持してGoogle Driveを追加出力先とした。コード実装とローカル自動テストまで実施。実Google Cloud設定変更・実Google認証・実Drive保存は未実施。DHCP予約・Windowsのネットワーク設定も変更していない。commit / push / stageは行っていない。

## OAuth現行仕様の再確認

実装前の2026-10-17にGoogle公式を再確認した。

- https://developers.google.com/identity/protocols/oauth2/native-app
- https://developers.google.com/workspace/drive/api/guides/api-specific-auth
- https://developers.google.com/identity/protocols/oauth2

Desktop app、PC上のloopback callback、一時空きポート、PKCE S256、state検証、drive.file、offline refresh tokenによる更新を採用。External / Testingのrefresh tokenはDrive scopeを含む場合に原則7日で失効する制約をREADMEに明記した。

## 変更ファイルと実装

- `app/js/core/memo_video.js` 新規：既存のキャッシュ検索・旧Blob読込診断・render・bytes保存・読戻し・直接Blob fallbackをapp.jsから移動。完成Blob/source/metaを返す。video要素、Object URL、PiP queueは操作しない。
- `app/js/app.js`：PiPは共通Blob取得の後に既存loadBlobIntoVideoへ渡す。キャッシュ動画のPiP準備失敗は既存どおり削除試行・render fallback。Driveは独立した取得状態でBlobを取得し、PiP準備を経由しない。
- `app/js/ui/editor.js`：ローカル保存処理を共通化。Driveボタンは保存済み内容を基準にし、画面遷移しない。成功・失敗・認証待ち・リンク・連打防止を追加。後続の編集は完了時に上書きしない。
- `app/js/core/google_drive_client.js` 新規：状態確認・初回認証開始・poll・取得済みBlobのFormData送信。tokenを受信・保存しない。
- `server/google_drive.py` 新規：Googleライブラリを遅延import。認証はバックグラウンド処理でPCの既定ブラウザを起動。公式InstalledAppFlowがPKCE/state検証とloopback受信を担当する。token更新・原子的JSON書込・フォルダ作成・ファイル更新・改名・削除復旧・ファイル名処理・プロセス内排他を実装。
- `server/server_config.py` 新規：repo外設定のみ許可。許可Originは完全一致、未設定時はDrive APIを拒否。LAN検出とexpected IPv4警告。
- `server/render_server.py`：Drive用POST APIの受付とOrigin保護。multipart項目・MP4 MIME/ヘッダー・UTF-8・サイズ・受信時間を検証。render本体とMP4生成仕様は維持。起動ログにLocal/LAN/Bindを表示。
- `server/requirements.txt` 新規：Google公式関連依存。既存PiPだけなら未導入でも動作する。
- `app/css/style.css`：長いDriveファイル名の折返し、リンクのタップ領域。
- `tests/google_drive.py`, `tests/drive_api.py`, `tests/drive-client.mjs`, `tests/drive-ui.cjs` 新規。
- `README.md`：設定、Google準備、保存先、API、制限、未検証範囲を追記。

既存 `video_cache.js` / `video_pip.js` / `video_render_client.js` / `api.js`は変更していない。キーpages-v2、DB構成、metadata-only touch、LRU 20件/1MiB、renderの120秒timeout、動画仕様を維持。新しい固定LAN URL・PC固有パスは本番ロジックへ追加していない。OAuthの127.0.0.1はDesktop loopbackプロトコル専用。

## ローカルテスト結果

環境：Python 3.12.14（Codex同梱）、Node 24.14.0、Chrome 155.0.8059.40、ffmpeg 9。テストはユーザーのブラウザプロファイル・メモ・tokenとは隔離している。

GoogleライブラリはGit管理外の `scripts/google-test-deps/` にのみpip --targetで導入し、テスト用PYTHONPATHで利用。グローバルPythonや実運用設定は変更していない。確認バージョン：google-api-python-client 2.201.0 / google-auth-oauthlib 1.5.0 / google-auth-httplib2 0.4.4。

| テスト | 結果 |
| --- | --- |
| google_drive.py | 19件PASS。作成・再起動後のID再利用・更新・改名・404/ゴミ箱復旧・403/5xx時の重複防止・同時保存・日本語/長名/禁止文字・repo外保存・token更新・通信失敗時token保持・認証失敗・PKCE/state。公式ライブラリの認証URL生成とDrive client組立てもネットワーク要求を禁止して確認 |
| drive_api.py | 8件PASS。実loopback HTTPでOrigin欠落/null/不許可403、許可Origin反映、preflight、multipart bytes、日本語、サイズ、不正/重複項目、未設定エラー、POST限定、既定bind/port、IP不一致でも起動継続。localhostと現在のLAN IPv4への静的HTTP成功 |
| render_job_cleanup.py | 既存12件PASS |
| render_text_layout.py | 既存6件PASS。実MP4含む |
| render_pages.py | 既存2件PASS。2/3/4/5秒、実動画仕様、フレーム数・ページ境界を確認 |
| drive-client.mjs | 認証開始→poll→成功→Blob送信、認証拒否、再認証案内PASS。fetchモック |
| drive-ui.cjs | 実Chrome/ffmpeg/IndexedDB、Driveだけモック。保存先行・MISS/HIT・送信bytes一致・Drive時prepare/URL操作0・実PiP中の成功/失敗非干渉・連打・途中編集・未設定・localStorage失敗・長名表示・幅320/390/1280 PASS |
| video-cache-fallback.cjs | 既存全ケースPASS。bytes/legacy、保存/読戻し/破損/容量失敗、stale、実PiP |
| video-prepare-race.cjs | 既存13グループPASS。実生成・HIT render0・stale・並列準備・MP4と5件のキャッシュSHA256一致 |
| video-lifecycle.cjs | 既存7グループPASS。URL生成8/解放8、不適切解放0、pageErrors0 |
| video-cache-lru.cjs | 既存全件PASS。上限・metadata・rollback・再生中のキャッシュ削除・実PiP |
| video-metadata-retry.cjs | 既存全件PASS。legacy再試行・再取得・Blob再構築・PiP中保護・stale |
| multipage.cjs | 既存全件PASS。ページ/尺/cache/秒数変更/PiP一時停止再開/コピー/幅 |
| memo-delete.cjs | 既存全件PASS。幅320/390/1280、実touch、縦スクロール、作成/保存 |
| mobile-ui.cjs | 既存全件PASS。幅320/390/768/1280、コピー、LAN fallback、ログ、保存/再表示 |

Python計47件、ブラウザ9本、追加clientテスト1本がPASS。git diff --checkも確認。

LAN HTTPはPC自身から `localhost:63013` と `192.168.68.54:63013`（一時ポート）で200を確認。既定0.0.0.0:8782は起動処理テストで確認し、常用ポート8782のサーバーを起動したままにはしていない。iPhoneからのLANアクセスを再試験したという意味ではない。

表示確認：`C:\Users\shiny\AppData\Local\Temp\dqw-drive-ui-n8fyQS\drive-success-mobile.png` および同ディレクトリの `drive-ui.png`。UIのスクリーンショットも目視確認した。テスト内Drive成功はモックであり、実Drive保存成功ではない。

## 途中の失敗と対処

- 初回のsandbox内テストはloopback通信がWinError10013、同梱Pythonの一時ディレクトリ書込も権限制限で失敗。自動承認を経て隔離テストを実行した。Google Cloud操作の承認を求めたものではない。
- PATHのPythonは3.11で、既存テストのPath.is_junction()要件は3.12以上。同梱3.12へ切替。ジョブ削除ロジック自体は変更していない。
- Node 24では --experimental-default-type=module が使用できなかったため、構文確認は --input-type=module --check を標準入力で使用した。
- ファイル名テストの禁止文字数の期待値を修正した。
- 長い英数字ファイル名による画面はみ出しを防ぐためDrive状態欄に折返しを追加し、追加テストを通した。

## Git状態と保存物

開始HEAD：d33a3c2（feat: add multipage PiP memo videos）。開始時の未追跡はspikes/003-ffmpeg-memo-video/generated.mp4のみ。今回も同ファイルは変更・削除・stageしていない。SHA256：A2EFC4F6A0CFF14A2C1F7C775ECE0B43A5FA13FFDA0BF74C7958534CFA572A41。

git add . / commit / pushなし。変更は作業ツリーに残している。Google関連の実token・client secret・folder/file ID設定はrepo内外とも作成していない。テストの偽token・偽IDは隔離された一時領域のみ。

## 実接続前に停止・次の手順

ユーザー確認後にGoogle CloudでDrive APIを有効化、consent screen、Desktop app client、drive.fileを設定する。ダウンロードしたJSONをrepo外google/client_secret.jsonへ配置し、server.jsonのallowed_originsとexpected_ipv4を設定する。実運用Pythonへ依存を導入して起動し、初回のPCブラウザ認証を行う。詳しい配置・操作手順はREADME参照。

未実施：実Google認証、実refresh token更新、サーバー再起動後の実自動認証、実Driveフォルダ作成・upload/update/改名/削除復旧。これらの成功を今回のモック結果から断定しない。変更後のiPhone Safari/ChromeでのPiPとDQW切替も未検証。外部プレイヤーのPiP/loop保証は今回の完成条件から除外する。
