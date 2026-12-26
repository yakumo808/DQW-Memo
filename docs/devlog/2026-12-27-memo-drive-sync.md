# メモのDrive同期（Phase 1）とドキュメント追随（v0.9.1-dev）

## 目的

- Phase 1（commit `dddfcd9`）：メモ本体をGoogle Drive経由で同期し、PCとiPhoneで同じメモを使えるようにする。フォントのパスを環境変数で変更できるようにする。
- 今回（DQM-DOC-20261227）：Phase 1の仕様にprivacy.htmlとREADME.mdを合わせ、記録を残す。

Phase 1の節は、commitの差分とテストコードを読んで記載した。Phase 1実装時のテスト実行結果はrepo内に記録がなく、ここでは合否を記載しない。

## Phase 1の実装内容

- `app/js/core/memo_sync.js` 新規：メモごとに更新日時が新しい方を採用してマージ（同時刻はDrive側）。保存・削除後は2秒待って同期。409は読み直して1回だけ再試行。
- 初回アップロードは「今すぐ同期」だけで行う。Driveに `memos.json` があれば、起動時と編集後に自動同期する。
- `app/js/api.js`：削除記録を `dqw_memo_deleted` に保存。記録に失敗したら削除を取り消す。更新日時は前の値より必ず後にする。
- `app/js/core/google_drive_client.js`：認証待ちを `connectDrive` に分け、メモの読込・保存を追加。
- `app/js/app.js`、`app/js/ui/list.js`、`app/css/style.css`：同期の起動、一覧の同期状態と「今すぐ同期」ボタン。
- `app/js/ui/editor.js`：編集中のメモが他端末の削除で消えていた場合、入力を新規メモとして保存。
- `server/google_drive.py`：`memos.json` の検索・読込・検証・保存。`baseUpdatedAt` の不一致は409。削除記録は90日を過ぎると保存時に除く。解釈できないファイルは上書きしない。
- `server/render_server.py`：`/api/drive/memos/load` と `/save`（上限16MiB）。フォントを `DQW_MEMO_FONT` で指定可能にし、起動時にパスと有無を表示。
- テスト：`tests/memo-sync.mjs` と `tests/memo-sync-ui.cjs` を新規追加。`tests/google_drive.py` と `tests/drive_api.py` にケースを追加。

## 今回の変更ファイル

- `privacy.html`：同期で送信・保存・読み戻す内容、初回は明示操作で以降は自動であること、保持と停止方法を追記。MP4保存は明示操作のまま。第三者への販売や広告利用をしない旨などは維持。最終更新日を2026-12-27へ変更。
- `README.md`：メモ同期の節とAPIを追加し、フォント、起動パス、CORSの記述を実装に合わせた。LAN IPの固定値とNIC情報を外し、`server.json` を現在のLAN IPに合わせる注意へ置き換えた。
- `app/js/ui/list.js`：DEV_VERSIONを `v0.9.0-dev` から `v0.9.1-dev` へ変更。
- `tests/memo-delete.cjs`、`tests/video-metadata-retry.cjs`：版表示の期待値を変更。
- 本ログ。

版を上げた根拠は、[2026-09-07の更新方針](2026-09-07-metadata-retry.md)の「実機再確認が必要になる変更のたびにDEV_VERSIONを更新する」。Phase 1は一覧UIとメモ保存処理を変えたが、版は据え置きだった。採番の規則はrepo内にないため、3桁目を1つ上げた。

## 検証結果

Windows、Chrome 159、ffmpeg 9で各1回実行した。

- `memo-delete.cjs`：全件PASS、pageErrors 0。幅320/390/1280で `v0.9.1-dev` の表示を確認。
- `video-metadata-retry.cjs`：全件PASS。隔離した保存先とテスト用ポートを使い、サーバーはPython 3.14で起動。

同期処理は変更していないため、同期のテストと全体テストは実行していない。実Driveとの通信と本番サーバーの起動も行っていない。

## 実機確認

未実施。iPhone Safari / Chromeで一覧の `v0.9.1-dev` を確認してから、次を試す。

- PCで「今すぐ同期」を押し、iPhoneで開いて同じメモが出ること。
- iPhoneでの編集・削除がPCの再読み込み後に反映されること。
- 同期の追加後も、動画の準備、PiP開始、DQW上の表示維持に問題がないこと。

## 失敗・迷走

今回の作業での手戻りはなし。既定のPythonは3.11で、サーバーの要件（3.12以上）を満たさないため、テストには3.14を指定した。

## Git状態

ブランチ `feat/drive-sync-myunode`、開始HEAD `dddfcd9`。変更ファイルを明示してstageし、commitする。push・mainへのマージはしない。`spikes/003-ffmpeg-memo-video/generated.mp4` は未追跡のまま変更なし（SHA256 A2EFC4F6A0CFF14A2C1F7C775ECE0B43A5FA13FFDA0BF74C7958534CFA572A41）。

## 次の課題

- 実Driveでの初回同期と、上記の実機確認。
- サーバーPCの `server.json` を現在のLAN IPに合わせる。
- `privacy.html` の公開版は、mainへ反映してGitHub Pagesが更新されるまで旧版のまま。同期の利用開始前に公開するか判断する。
