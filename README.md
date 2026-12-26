# DQW-Memo

DQWを操作しながらメモを参照するためのWebアプリです。Editorのテキストを動画に変換し、iPhone SafariのシステムPicture-in-Picture（PiP）でDQW上に表示します。

このプロジェクトでは、Gitリポジトリ実体と `docs/devlog/` を一次情報とします。過去会話の推測で状態を補完しません。

## 基準状態と到達点

2026-09-06の引き継ぎ基準は `89bc6d5fedd60c743c52f7f152ee0eb85e021db5` です。引き継ぎ時の `main` のHEADとローカルの `origin/main` は一致し、追跡ファイルに未コミット変更はありませんでした。リモートへのfetchは実施していません。

| 段階 | コミット | 到達点 |
| --- | --- | --- |
| Phase 3.1 | `64cafa1` | 通常H.264 MP4 → iPhone Safari WebKit PiP → DQW上表示に成功 |
| Phase 3.2 D-3B | `bca3e27` | Editorのtitle/content → Python render server → ffmpeg H.264 MP4生成 → iPhone Safari PiP → DQW上表示に成功 |
| Phase 3.2 D-4 | `89bc6d5` | IndexedDBへのMP4 Blob保存 → CACHE HIT時はrender API再実行なし → Blob URL再生 → iPhone Safari WebKit PiP → DQW上表示に成功 |

**上記の実機成功は、ユーザーから提示・承認された今回の引き継ぎ情報として確認済みです。引き継ぎ当時にCodex自身が再実行した結果ではありません。** ソースとGit履歴から実装経路を確認しましたが、ブラウザー・生成API・iPhone実機の再試験は行っていません。端末機種、iOS/Safariのバージョン、実機ログなど未提示の条件は補完しません。

詳細は [Codex引き継ぎ記録](docs/devlog/2026-09-06-codex-handoff.md) を参照してください。

現在の標準キャッシュはArrayBuffer bytesです。v0.8.3.2-devでSafari / Chromeの実機HIT計13/13（リロード後6/6）、NotFoundError・cache read fallback 0をユーザー提供資料で確認しています。根本原因の断定はしていません。現状の検証は [bytes採用記録](docs/devlog/2026-09-09-cache-bytes-adoption.md) を参照してください。

## 現在のアーキテクチャ

フロントエンドはVanilla JavaScriptのES Modules、既存renderサーバーはPython標準ライブラリと外部コマンドffmpegで構成します。追加のGoogle Drive機能だけGoogle公式ライブラリを使用し、未導入・未設定でも既存PiPを利用できます。

| ファイル | 役割 |
| --- | --- |
| `index.html` | アプリの入口。画面切替領域とは別にPiP用video要素を保持 |
| `app/js/app.js` | 一覧・Editorの遷移、編集中データ、キャッシュ検索、動画生成・準備・PiP開始の統括 |
| `app/js/ui/list.js` / `editor.js` | メモ一覧と編集UI |
| `app/js/api.js` | localStorageの `dqw_memo_data` にメモ、`dqw_memo_deleted` に削除記録を保存 |
| `app/js/core/memo_sync.js` | メモのマージ、自動同期の待機・競合時の再試行、同期状態の通知 |
| `app/js/core/google_drive_client.js` | Drive認証の開始・待機、MP4とメモの送受信 |
| `app/js/core/video_render_client.js` | 同一オリジンの `POST /api/render`。要求タイムアウト120秒 |
| `app/js/core/video_cache.js` | IndexedDBへのMP4 bytes保存・旧Blob読込互換・metadata-only touch・LRU削除 |
| `app/js/core/video_pip.js` | video準備とPiP開始を分離。WebKit API優先、標準PiP APIにも対応 |
| `server/render_server.py` | 静的ファイル配信、動画生成、`GET /videos/<jobId>.mp4`、Drive APIの受付 |
| `server/google_drive.py` | OAuth認証、DriveへのMP4保存、`memos.json` の読み書き |
| `server/server_config.py` | repo外の設定読込、LAN IPv4の検出と起動時の表示 |

### 正式PiP経路

新規生成時：

```text
Editor（未保存のtitle/contentも利用）
  → render server
  → ffmpeg H.264 MP4
  → fetchでBlob取得
  → arrayBuffer()で動画バイト列を取得
  → IndexedDBへbytes保存・再読込確認
  → new Blob([bytes], { type })
  → Blob URL
  → iPhone Safari WebKit PiP
  → DQW上表示
```

CACHE HIT時はrenderを省略し、IndexedDBのbytesから毎回new Blobを作ってBlob URL→prepare→PiPへ進みます。旧Blob形式は読込互換のみ残し、正常なら再生、読込・準備失敗なら削除を試行してrenderへfallbackします。再生成後は同じキーをbytes形式で保存します。一括migrationは行いません。

bytes変換・保存・保存後読戻しに失敗しても、取得済みの生成Blobがあれば直接再生へ進みます。metadata更新失敗も再生を止めません。stale判定で旧準備結果を破棄し、PiP中のURLは保護します。別動画の準備は「PiP終了待ち」となり、終了後に切り替わります。

メモ本文の端末内の保存先はlocalStorage、動画の保存先はIndexedDBであり、別の保存領域です。メモはGoogle Driveの `memos.json` とも同期します（[メモのDrive同期](#メモのdrive同期)）。旧canvas.captureStream／MediaStreamとfloating関連コードは残っていますが、現在の本体の正式PiP経路には使いません。

### 動画準備とPiP開始を分離する理由

最初の「動画を準備」でキャッシュ検索・必要な生成・videoのメタデータ読込を済ませ、準備完了後の別タップ「PiPで表示」で `play()` とPiP APIを呼びます。長い非同期生成処理をPiP開始操作から分離し、ユーザー操作を起点とする開始経路を保つためです。PiP開始時は再度 `load()` せず、`readyState >= 1` と `videoWidth > 0` を確認します。

## 必要環境と起動

- Python 3.12以上：既存のジョブ削除処理でPath.is_junction()を使用します。今回のローカル自動テストはPython 3.12.14で確認しました。
- ffmpeg：`libx264`、AAC、drawtext、lavfiを利用できるビルド。PATH上の `ffmpeg`、または環境変数 `FFMPEG` で実行ファイルを指定します。
- 日本語フォント：既定は `C:/Windows/Fonts/NotoSansJP-VF.ttf` です。環境変数 `DQW_MEMO_FONT` で別のフォントファイルを指定できます。
- iPhone Safariと、同一LANに接続されたサーバーPC。

Windows PowerShellでリポジトリルートから起動します。

```powershell
cd D:\AI\Projects\DQW-Memo
python server/render_server.py --host 0.0.0.0 --port 8782
```

必要な場合のみ、起動前にffmpegとフォントの実際のパスを設定します。

```powershell
$env:FFMPEG = 'C:\実際の配置先\ffmpeg.exe'
$env:DQW_MEMO_FONT = 'C:\実際の配置先\フォント.ttf'
```

使用するフォントのパスは起動ログの `font:` に表示します。ファイルがなければ `WARNING: not found` と表示して起動を続けますが、動画生成は失敗します。

PCでは `http://127.0.0.1:8782/` を開きます。iPhoneは同一LANに接続し、Safariで `http://<PCのLAN IPv4アドレス>:8782/` を開きます。PCのアドレスは `ipconfig` で確認し、Windowsファイアウォール等でLANからTCP 8782への接続が許可されていることを確認してください。`0.0.0.0` は待受指定であり、iPhoneで開く宛先ではありません。

このPythonサーバーがフロントエンドと生成APIを同じオリジンで配信します。`python -m http.server` のみでは `/api/render` は動作しません。現在は利用者認証なし・リポジトリルート配信のローカル検証構成です。CORSは静的配信・`/api/render`・`/videos/` が全許可、Drive API（`/api/drive/`）は `server.json` の許可Originのみです。

今回の引き継ぎ確認では指定フォントの存在を確認しましたが、確認用シェルの `Get-Command` ではPython・ffmpeg・ffprobeを解決できませんでした。未インストールとは断定せず、実際に起動するシェルのPATHや配置先を確認してください。上記の起動手順は現コードから記載したもので、引き継ぎ当時は実行していません。

## 保存場所と動画仕様

生成ジョブは次の場所に保存します。

```text
%LOCALAPPDATA%\DQW-Memo\render-jobs\<jobId>\
  input.txt       title、空行、contentをUTF-8で保存
  generated.mp4   生成動画
  ffmpeg.log      実行コマンドとffmpeg出力
```

`LOCALAPPDATA` が未設定の場合は、ホーム配下の `AppData/Local` を使用します。起動時とrender開始時に24時間TTLのjob cleanupを行います。生成中jobを保護し、削除失敗はログを残して継続します。

IndexedDBはDB名 `DQW-Memo`、version `2`。両storeのkeyPathは `key` です。

- `videoCache`：新規保存は `bytes: ArrayBuffer`、`type`、`size`、作成時刻、幅・高さ・秒数、source、styleVersion等。旧 `blob` recordは読込互換のみ。
- `videoCacheAccess`：`key` と `lastAccessedAt`。HIT時はこのmetadataだけ更新し、bytes/Blob本体を再putしません。
- LRU上限は20件・1MiB。bytes.byteLength（旧形式はblob.size）で容量計算し、保存時に古いアクセスから削除します。専用metadataがなければ旧recordの時刻へfallback。削除・保存は両storeを同じtransactionで扱います。

キーは `JSON.stringify(['pages-v2', title, content, pageSeconds])` です。本文中の全ページ・順序・表示秒数を含み、暗号学的ハッシュではありません。旧キーは新レイアウトでは再利用せずLRUに任せます。オリジンやブラウザーが変わると保存領域も変わります。IndexedDBからの削除と再生中Object URLの寿命は別管理です。

生成動画の設定：

| 項目 | 設定 |
| --- | --- |
| 解像度 | 640×360 |
| フレームレート | 30fps |
| 映像 | H.264 High（libx264） |
| ピクセル形式 | yuv420p |
| 音声 | AAC無音、48kHzステレオ、96kbps |
| MP4配置 | faststart |
| 長さ | 自動分割後ページ数 × 選択秒数（2/3/4/5秒、初期3秒）。video側はloop再生 |
| 文字 | NotoSansJP-VF.ttf（`DQW_MEMO_FONT` で変更可）、白・影付き。日本語自動折返し、本文28→24→22→20px、本文の収まらない行は追加ページへ分割。タイトルは従来どおり最大2行 |

## Spikeとローカル資産

- `spikes/002-ios-video-pip/`：通常MP4の再生・PiP検証。`sample.mp4` はGit管理対象。READMEは当時の手順で、未記入の合格チェックや「commit前」の古い記述が残っています。
- `spikes/003-ffmpeg-memo-video/`：`memo.txt` と `drawtext.filter` による日本語動画生成検証。
- `spikes/004-indexeddb-video-cache/`：固定キー `d4a-test-video` でBlob保存・再生・削除を確認する独立画面。PiP操作はありません。

**`spikes/003-ffmpeg-memo-video/generated.mp4` は意図的にGit管理外のローカル検証資産です。削除・commitしないでください。** 現在の `.gitignore` では除外されておらず、未追跡として表示されます。一括 `git add .` を避け、追加対象を明示してください。このファイルはGitだけからは復元できません。

## 既知の技術的負債

- DB upgradeが旧タブでブロックされた場合の待機対応と、DB接続失敗Promiseの保持が残っています。
- 旧Blob互換用の診断・再試行を維持しています。bytesの長時間放置・ブラウザ終了・端末再起動後の耐久性は継続観測事項です。
- キャッシュキーと開発ログには本文が含まれます。開発ログは折りたたみ・全文コピーに対応しています。
- 自動分割で動画が長くなると生成時間・サイズも増えます。LRU上限を超える動画は直接再生へfallbackします。
- 認証・外部公開向けの対応はありません。ローカルLAN用途です。

メモの個別削除は左スワイプでボタンを表示し、明示タップで削除します。動画キャッシュは連動削除せずLRUに任せます。過去の引き継ぎ時点の課題と解決経緯はdocs/devlogを参照してください。

## 実機回帰確認と開発ログ

次の変更では、iPhone SafariのPiP開始だけでなく、DQWを前面にした状態での表示維持まで回帰確認します。

- 動画形式、コーデック、音声、尺、解像度、faststart、ffmpeg設定。
- video要素のDOM配置・表示方法・属性、`load()`／`play()`、PiP APIの順序や待機処理。
- 準備ボタン、非同期処理、編集・画面切替・PiP終了、Blob URL解放。
- IndexedDB保存・読込、キャッシュキー、破損・容量不足時の処理。
- 配信元、URL、ポート、HTTP配信方法などアクセス経路。

少なくとも新規生成とCACHE HITの両経路、HIT時のrender API未実行、Blob URL再生、WebKit PiP、DQWへの切替を確認し、端末・OS・ブラウザー・コミット・操作・結果を記録します。

各Phaseまたは大きな変更の完了時には `docs/devlog/` にMarkdownを残します。最低限、目的、変更ファイル、実装内容、検証結果、実機確認、失敗・迷走、Git状態、次の課題を記録します。引き継いだ成功報告と自分で実行した検証を区別し、未検証事項は明記してください。

## 複数ページメモ（v0.9.0-dev）
本文textareaは1つのまま、完全一致する単独行 `--- page ---` で手動改ページします。「改ページをコピー」はLAN HTTPにもfallback対応。前後に空行があれば本文の空行として保持し、空の手動ページも数えます。手動7ページ以上は生成前にエラーになります。
各手動ページは描画行数と余白・タイトル領域・文字サイズから容量を計算し、必要なら自動分割します。自動分割後の6ページ超過は許可します。文字幅は既存の保守的な1文字1em折返しを使用します。タイトルは各ページへ表示します。
表示時間はメモごとに保存され、未設定の旧メモは3秒。APIはtitle/content/pageSecondsを受け、pageCount/pageSeconds/総durationを返します。生成するのは1周分だけです。PiPの一時停止は現在フレームを止め、再開でページ送りを再開します（v0.9.0-devでiPhone Safari / Chrome実機確認済み。確認範囲はdocs/devlog/2026-09-09-multipage-pip.mdを参照）。
ffmpegフィルターはjob内のpages.filterへ保存し、`-/filter:v`で読み込みます。このオプションに対応するビルドが必要です（今回ffmpeg 9で検証）。新しい固定LAN URLやPC固有パスは追加していません。クラウド移行は未実装です。

## Google Drive保存と固定LAN運用（2026-10-17追加）

「Google Driveへ保存」は、現在編集中のタイトル・本文・表示秒数を先にローカルメモへ保存します。保存失敗時は動画取得・Drive操作へ進みません。画面はEditorのままです。保存時点の内容を固定してMP4を取得し、途中で編集された値を完了時に上書きしません。既存メモのその他の保存値もupdateで保持します。

共通の `app/js/core/memo_video.js` がキャッシュ検索→必要なrender→bytes保存／読戻し→完成Blobを返します。PiPは完成Blobを既存の準備処理へ渡し、従来の別タップで開始します。Drive保存はBlobをFormDataでサーバーへ送るだけで、video要素・PiP queue・PiP終了待ち・Object URLを操作しません。bytes HITではrenderしません。キャッシュ保存・読戻し失敗時も、取得済みBlobがあれば利用します。PiP用の旧Blob診断・再試行・準備失敗fallbackは維持しています。

Drive保存の状態表示はPiPと独立しています。連打はボタン無効化で防止します。Driveが失敗してもPiPの準備状態・再生状態は変更しません。動画を生成・取得済みの場合は、後から既存PiPボタンで利用できます。

### LANとrepo外設定

既定の待受は引き続き `0.0.0.0:8782` です。起動時にlocalhostと検出できたLAN IPv4のURLを表示します。複数候補があれば外向きルートのアドレスを先頭にし、他の候補も表示します。検出失敗やexpected IPv4不一致は警告のみで起動を継続します。

**`server.json` の `allowed_origins` と `expected_ipv4` は、サーバーPCの現在のLAN IPv4アドレスに合わせてください。** アドレスは起動ログの `LAN:` または `ipconfig` で確認します。PCの変更やDHCPで変わった場合は両方を更新し、サーバーを再起動します。`allowed_origins` が古いままだと、そのLAN URLからはDrive保存とメモ同期を利用できません。ルーターのDHCP予約とWindows側の固定IP・ファイアウォールは、このアプリからは設定しません。

設定ファイルは `%LOCALAPPDATA%\DQW-Memo\server.json` です。以下は配置例です。`<PCのLAN IPv4アドレス>` は2か所とも実際の値に置き換えます。置き換えないとサーバーは起動しません。

```json
{
  "expected_ipv4": "<PCのLAN IPv4アドレス>",
  "allowed_origins": [
    "http://localhost:8782",
    "http://127.0.0.1:8782",
    "http://<PCのLAN IPv4アドレス>:8782"
  ],
  "max_upload_bytes": 67108864
}
```

`allowed_origins`は実際にブラウザで開くURLのoriginを完全一致で指定します。末尾の `/` は付けません。ワイルドカード・null・欠落Originは許可しません。未設定ならDrive APIだけ拒否し、既存render/PiPは通常利用できます。設定変更後はサーバーを再起動します。`DQW_MEMO_CONFIG`環境変数で別のrepo外設定ファイルも指定できます。任意の `google_dir` を指定する場合もrepo外だけを許可します。

Drive関連APIに既存のCORS全許可を適用しません。許可Originだけを応答し、拒否時はCORS許可ヘッダーを返しません。リクエストのHostから許可Originを自動決定しません。OAuth callbackは専用loopback受信処理でstateとPKCEを検証します。

将来の外部Originを追加できる構造ですが、GitHub PagesからHTTPのLANサーバーへそのまま接続できるという意味ではありません。HTTPS・ブラウザのローカルネットワーク制約・API接続先・認証付き外部公開は別途設計します。現在のサーバーは引き続きLAN用です。

### Google側で必要な準備（ユーザー確認後に実施）

1. Google Cloudで使用するプロジェクトを作成／選択し、**Google Drive API**を有効にします。
2. Google Auth PlatformのBranding／Audience／Data Access（OAuth consent screen相当）を設定します。個人GoogleアカウントならExternal、開発中は本人をテストユーザーに登録します。
3. OAuth clientを **Desktop app** として作成し、JSONをダウンロードします。Web application用クライアントは使いません。
4. JSONを `%LOCALAPPDATA%\DQW-Memo\google\client_secret.json` へ配置します。repoやブラウザの保存領域へ置きません。
5. Python 3.12以上の実行環境に `server/requirements.txt` の依存を導入します。例えばrepo外のvenvを使用します（以下は手順であり今回未実施）。

```powershell
# pythonが3.12以上であることを先に確認
python --version
python -m venv "$env:LOCALAPPDATA\DQW-Memo\venv"
& "$env:LOCALAPPDATA\DQW-Memo\venv\Scripts\python.exe" -m pip install -r server/requirements.txt
& "$env:LOCALAPPDATA\DQW-Memo\venv\Scripts\python.exe" server/render_server.py --host 0.0.0.0 --port 8782
```

6. 上記server.jsonでアクセス元Originを許可してから、Editorの「Google Driveへ保存」または一覧の「今すぐ同期」を押します。初回のみサーバーPCの既定ブラウザが開くため、そのPCでGoogleログインと許可を行います。iPhoneから保存を始めても、初回認証はPC側です。認証待ちは180秒で終了し、やり直せます。

OAuthはAuthorization Code＋PKCE（S256）＋state検証、scopeは **`https://www.googleapis.com/auth/drive.file`のみ**です。redirect URIはDesktop app用の `http://127.0.0.1:<一時空きポート>/` です。8782やLAN IPへ固定せず、DesktopクライアントにはWebアプリ用のredirect URI登録やJavaScript Origin登録を行いません。一時ポートはOAuth専用で、アプリの通常ポートは8782のままです。

初回のoffline認証でrefresh tokenを取得し、以降は期限切れaccess tokenを更新して保存します。ExternalかつTesting状態ではDrive権限付きrefresh tokenは原則7日で失効するため、継続利用前に公開ステータスを確認してください。本番状態でもユーザーの許可取消等により再認証が必要になる場合があります。設定や認証はユーザー確認後に実施します。

2026-10-17にGoogle公式の現行仕様を再確認しました：
- [Desktop app・loopback・PKCE・state](https://developers.google.com/identity/protocols/oauth2/native-app)
- [Drive scopeの範囲](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)
- [refresh tokenと失効条件](https://developers.google.com/identity/protocols/oauth2)

### サーバー保存とDrive更新

```text
%LOCALAPPDATA%\DQW-Memo\
  server.json
  google\
    client_secret.json
    token.json
    drive.json
```

`token.json`はtoken／refresh token、`drive.json`はfolder ID、memo ID→動画のfile ID対応、`memos.json` のfile IDです。初回認証・保存時に必要なファイルを作成します。repo内の保存先は拒否し、設定書込は一時ファイルから置換します。ファイルはJSONの平文なので、Windowsのユーザープロファイルのアクセス権で保護される場所を使用してください。今回ユーザーの実token・設定ファイルは作成していません。

最初の保存でアプリ自身がマイドライブ直下へ「DQW-Memo」を作成します。同名の手動作成フォルダは検索も流用もしません。以降は保存したfolder IDを使います。フォルダが削除済みなら再作成します。

同一memo IDは同一file IDの動画とファイル名を更新します。動画が削除済み／ゴミ箱内／更新時404なら新規作成して対応を更新します。403・5xx・通信失敗は新規作成へ切り替えずエラーを表示します。サーバー内のロックで同時保存・token更新・対応情報の書込を直列化します。同じgoogleディレクトリを複数サーバープロセスから同時利用する構成は対象外です。

### メモのDrive同期

メモはブラウザ・OriginごとのlocalStorageに保存したうえで、Driveの `DQW-Memo/memos.json` と同期します。同じサーバーを使うPCとiPhoneで同じメモを扱えます。LAN URLが変わってlocalStorageが空になっても、変更後のOriginを許可すればDriveから読み戻します。

- **初回は手動**：Driveに `memos.json` がない間は自動で作成しません。一覧の「今すぐ同期」を押すと、必要に応じてGoogle認証を行い、最初のアップロードをします。
- **以降は自動**：`memos.json` があれば、ページを開いたときに読み込んでマージし、差分があれば保存します。メモの保存・削除後は約2秒待って同期します。「今すぐ同期」はいつでも使えます。
- **他端末の変更**：開いたままの画面には自動で届きません。再読み込みするか「今すぐ同期」を押すと取り込みます。
- **同期する内容**：メモのID・タイトル・本文・表示秒数・更新日時と、削除記録（ID・削除日時）。MP4は対象外で、従来どおり「Google Driveへ保存」を押したときだけ送信します。
- **マージ**：メモごとに更新日時が新しい方を採用し、同時刻ならDrive側を採用します。同じメモを2台で編集した場合、古い方の編集は残りません。
- **削除**：削除記録で他端末にも反映します。削除後に更新されたメモは残します。90日を過ぎた削除記録は次回保存時に除くため、それ以上同期していない端末からは削除済みメモが戻る場合があります。
- **競合**：保存時にDrive側が更新されていれば409を返し、読み直してマージしたうえで1回だけ再試行します。
- **失敗時**：メモは端末内に残り、一覧に「未同期（端末内には保存済み）」と理由を表示します。読み込みに失敗した場合や `memos.json` を解釈できない場合は、Drive側を上書きしません。
- **自動同期の停止**：画面に停止設定はありません。Driveの `memos.json` を削除すると、次に「今すぐ同期」を押すまでアップロードしません。

サーバーは `memos.json` をfile IDで管理します。IDが不明なら、アプリが付けた識別情報を持つ同名ファイルを探して引き継ぎます。

### Drive APIと制限

- `POST /api/drive/status`：接続・認証進行状態のみ。tokenやfile ID対応表は返しません。
- `POST /api/drive/auth/start`：PCブラウザの認証をバックグラウンド開始。未設定なら準備手順を案内します。
- `POST /api/drive/upload`：FormDataの`memoId`・`title`・`video`。既存のrender APIとは別です。
- `POST /api/drive/memos/load`：`memos.json` の内容を返します。なければ `exists: false` を返し、Driveには何も作成しません。
- `POST /api/drive/memos/save`：JSONの`version`（1）・`memos`・`deleted`・`baseUpdatedAt`。`baseUpdatedAt` がDrive側の `updatedAt` と異なれば409（`MEMOS_CONFLICT`）です。

全APIで許可Originが必須です。uploadは既定64MiB（multipart全体）、メモ保存は16MiB固定、受信タイムアウトはどちらも120秒、Google HTTPは60秒、フロントの各API要求は180秒です。MP4のMIME／ヘッダー、UTF-8、必須項目・重複項目・サイズを検証します。日本語ファイル名、禁止文字・Windows予約名、長さ制限、空タイトルの日時名に対応します。動画は既存の1周分MP4と同一bytesで、Drive用の再エンコードはしません。

### 実装時点の検証範囲（実接続前）

ローカル自動テストはPython 3.12.14、Chrome 155、ffmpeg 9で実行しました。GoogleライブラリはGit管理外の`scripts/google-test-deps/`へテスト用に導入し、テスト時だけPYTHONPATHを設定しました。実Google通信・ログイン・Cloud設定変更は行っていません。

- `tests/google_drive.py`：19件。フォルダ作成、更新・改名・削除復旧、エラー時の重複防止、同時保存、ファイル名、設定、token更新、PKCE/state、公式Drive clientの構築。
- `tests/drive_api.py`：8件。実loopback HTTPでOrigin、preflight、multipart bytes、サイズ、不正入力、未設定エラー、既定bind/port、IP不一致時の起動継続を検証。PC自身からlocalhost・現在LAN IPv4へのHTTPも一時ポートで確認。
- `tests/drive-client.mjs`：認証開始／待機／成功／拒否／再認証案内。fetchモック使用。
- `tests/drive-ui.cjs`：実Chrome・render・IndexedDBを使用。Drive側のみモック。ローカル保存先行、MISS/HIT、送信bytes一致、Drive時のprepare／Object URL操作0、実PiP維持、失敗、連打、編集中変更、Google未設定、保存失敗、幅320/390/1280を検証。
- 既存Python20件とブラウザ8本の回帰を実行。詳細は開発記録を参照。

**未検証：実Googleへの初回認証・サーバー再起動後の実token更新・実Driveでの保存／更新。** これらはGoogle側準備とユーザー確認後に実施します。今回の変更後のiPhone Safari／Chrome実機PiPも未検証です。外部プレイヤーのPiP／ループは完成条件に含めず、後日iPhoneで確認します。

[実装・ローカル検証記録](docs/devlog/2026-10-17-google-drive-lan.md)

### 実Google Drive接続確認の追記（2026-10-17）

上記の「実接続前」の未実施事項は履歴です。その後、本人の承認・Googleログイン／同意を経て、実Drive接続まで検証しました。

- Desktop client JSON・token・refresh token・server.json・folder/file ID対応はrepo外へ配置済み。
- 実UIでMP4保存、同じfile IDでの再保存、本文／秒数更新、タイトル変更時の改名に成功。
- アプリ作成フォルダは本人所有・非共有。各段階で通常フォルダ内の動画は1本。
- 接続確認動画をゴミ箱へ移動して再保存し、新file IDへの更新と再作成に成功。旧動画はゴミ箱に残す。
- 各MP4を実Driveから取得し、生成元とのbytes一致を確認。最終動画はH.264/640×360/4秒。
- 実refresh tokenによる更新と、サーバー再起動後の再ログイン不要な実保存に成功。
- bytes HITでrender要求が増えず、Drive保存前後のvideo Blob URLと再生状態を維持。

実接続操作でのPiP開始成功ログは確認しましたが、後続観測時にはPiPが解除されていたため、保存中ずっとPiPウィンドウが維持されたとは断定していません。変更後のiPhone実機PiPと外部プレイヤー動作は未検証です。DriveのWebプレビューは確認時にGoogle側で処理中でしたが、保存済みMP4の取得・内容検証は成功しています。

OAuth公開ステータスは本人承認後にExternal / In productionへ変更済みです（2026-10-18追記）。同じDesktop client・drive.fileで本番移行後に再認証し、新refresh tokenのrepo外保存、実token更新、サーバー再起動後の再ログイン不要な実Drive保存を確認しました。同一file IDのversion増加とMP4内容の一致も確認済みです。verification申請・課金設定変更は行っていません。7日間の実時間経過テストは未実施で、権限取り消し等による通常のtoken失効は引き続きあり得ます。現在のサーバーは0.0.0.0:8782で起動中ですが、PC再起動後の自動起動設定は追加していません。

[実接続の操作・検証記録](docs/devlog/2026-10-17-google-drive-connection.md)
