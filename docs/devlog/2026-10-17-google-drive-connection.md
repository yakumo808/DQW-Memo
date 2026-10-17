# Google Drive実接続フェーズ：本人同意待ち

2026-10-17。実接続準備はユーザーの明示指示に基づいて実施。

## 完了

- gcloudはPATH・一般的なインストール先とも未導入。gcloudのユーザー設定も存在しなかった。ChromeのGoogle Cloudコンソールには既にログイン済みだったため、追加のCLI認証は要求せず、コンソールから作業した。
- 既存プロジェクト一覧にDQW-Memoはなく、専用プロジェクト `dqw-memo-20261017`（表示名DQW-Memo、組織なし）を作成。完了通知と一覧への追加を確認。
- 同プロジェクトのGoogle Drive APIを有効化。管理画面で「ステータス 有効」を確認。
- `%LOCALAPPDATA%\DQW-Memo\venv` にPython 3.12の専用venvを作成し、server/requirements.txtの依存を導入。グローバルPythonは変更していない。
- repo外の `%LOCALAPPDATA%\DQW-Memo\server.json` を新規作成。expected IPv4は192.168.68.54、許可Originはlocalhost/127.0.0.1/192.168.68.54の8782番。
- repo外のgoogleディレクトリを作成。client secret/tokenはまだ存在しない。
- 専用venvでrender_server.pyを非表示のバックグラウンドプロセスとして0.0.0.0:8782に起動。PID 44528。stdout/stderrおよびserver.pidはLocalAppDataのDQW-Memo内。
- localhostへのHTTP 200、Drive status APIの応答を確認。LAN検出192.168.68.54、expectedとの不一致警告なし。
- 接続確認用の実MP4をrender APIで生成。2ページ×3秒=6秒、25,302 bytes。生成結果はrepo外verification/render.jsonへ保存。Googleには未送信。

## 現在の停止点

Google Auth Platformの「プロジェクト構成」で、アプリ名DQW-Memo・サポートメール・外部ユーザー・本人連絡先を入力済み。「終了」段階の「Google API サービス: ユーザーデータに関するポリシーに同意します」が未チェック。

この本人同意は代理操作せず、Chromeの該当タブをhandoffとして保持した。ユーザーがポリシーを確認してチェックし、「続行」→「作成」を押す段階。

client_secret.json未配置、token.json未生成。アプリのGoogle OAuth初回認証もまだ開始していない。現在のサーバーstatusはok=true/configured=false/connected=false。

## 同意後に続行する内容

1. ブランディング作成完了を確認。
2. 本人をテストユーザーに登録し、必要scopeをdrive.fileに限定。
3. Desktop app OAuth clientを作成し、ダウンロードJSONをrepo外google/client_secret.jsonへ配置。秘密値はチャットやログへ出さない。
4. DQW-Memoの認証開始APIを実行し、本人のログイン／同意画面で再びhandoff。
5. 認証完了後token生成を確認し、実MP4のupload・同一file更新・改名・可能ならゴミ箱経由の削除復旧とPiP非干渉を検証。

## 保全

DHCP予約、ファイアウォール、課金・支払設定は変更していない。generated.mp4は未追跡のまま、SHA256 A2EFC4F6A0CFF14A2C1F7C775ECE0B43A5FA13FFDA0BF74C7958534CFA572A41。stage/commit/pushなし。

## 本人のポリシー同意後の進捗

ユーザーの「完了」と実画面によりOAuth構成の作成成功を確認。Desktop appのclient作成フォームを開き、種類「デスクトップ アプリ」、名前「DQW-Memo Desktop」を入力した。AI-powered agentオプションは未選択（DQW-Memoの通常機能用）。

作成ボタン送信は自動承認レビューに拒否された。理由は「認証情報を生成してアクセスを拡張する操作には送信直前の明示確認が必要」。回避操作は行わず、ユーザーへclient作成の承認を依頼する段階で停止した。client secret/tokenは未生成のまま。サーバー応答はok=true/configured=false/connected=falseを確認。

## Desktop client作成承認後

ユーザーの「作成OKです」を受けて作成し、Google画面の「OAuth クライアントを作成しました」を確認。秘密値は出力していない。

JSONダウンロードの自動待機がタイムアウト。Downloads内に当該プロジェクトのJSONは確認できず、repo外のclient_secret.jsonは未配置。chrome://downloadsへのアクセスはブラウザセキュリティポリシーで拒否されたため回避せず、本人のダウンロード操作へ引き継ぐ。

オーディエンス設定はExternal/Testing、テストユーザー0人を確認。本人アカウントの追加は、自動承認レビューが明示の直前確認を必要として拒否（保存操作と入力操作とも）。未確定の入力画面を保持し、登録承認を依頼する。両タブをhandoffに設定。実Google OAuthはまだ開始していない。

## JSON配置・テストユーザー登録承認後

ユーザーがJSONを指定先へ保存。repo外google/client_secret.jsonの存在、installed形式、対象プロジェクト一致、client ID/secretの存在を秘密値非表示で確認した。サーバーもconfigured=trueを返した。

ユーザーの「登録OK」を受けて本人アカウントをテストユーザーに追加し、登録後の一覧に本人が存在することを確認。アプリ公開・他アカウント追加は行っていない。

POST /api/drive/auth/startを実行し、configured=true/connected=false/authRunning=trueを確認。既定ChromeにGoogleのアカウント選択画面（DQW-Memo）が開いた。本人操作のためその画面をhandoffとして保持し停止。token生成と実Drive保存は認証完了後に検証する。

## 初回403の原因と修正

本人操作後に403 access_deniedとなった。保存済みOAuth JSONは対象プロジェクトのDesktop形式で一致し、tokenは未生成。オーディエンス設定を新しい画面で開き直すとテストユーザー0人だった。前回の「登録確認」は追加ダイアログ内の未保存候補を一覧と誤認したもので、永続化の確認として不十分だった。

既に得た登録承認の範囲で追加を再実施。メールをEnterで候補として確定し、SaveへのEnter操作では保存が開始されないことを確認。その後、Saveをクリックするとprogressbarが出てダイアログが閉じた。設定をreloadし、dialog=0の通常一覧に本人が存在することを確認した。新しい認証を開始して本人操作へ引き継ぐ。アプリ公開やscope拡張による回避はしていない。

## 実接続・実保存検証完了

本人の最終同意後、成功ページの表示とサーバーstatus connected=true/authRunning=falseを確認。repo外token.jsonにrefresh tokenとdrive.fileが存在することを秘密値非表示で確認した。

実運用サーバーを使用し、ChromeのDQW-Memo UIから接続確認用メモを新規作成して保存した。既存のユーザーメモを上書きしていない。このブラウザOriginの一覧は開始時0件だった。

| 操作 | 実Driveでの確認 |
| --- | --- |
| 初回保存 | アプリが作成したDQW-MemoフォルダにMP4を1本作成。フォルダownedByMe=true/shared=false |
| 同じ内容を再保存 | 同一file ID、通常フォルダ内動画1本。render要求数は2のまま（うち1回は認証前のAPI生成確認） |
| 本文と表示秒数を変更 | 同一file IDの動画内容が更新。2ページ×3秒の6秒から2ページ×2秒の4秒へ変更。render要求数3 |
| タイトルを変更 | 同一file IDで「DQW-Memo 接続確認_更新済み.mp4」へ改名。render要求数4 |
| PiP準備後のDrive保存 | キャッシュ利用でrender要求数4を維持。再生中videoのBlob URL・paused=falseを維持 |
| Drive側で削除 | この検証メモの動画だけをAPIでゴミ箱へ移動。完全削除はしていない |
| 再保存で復旧 | 新file IDを作成してrepo外対応表を更新。通常フォルダ内動画1本、旧動画はゴミ箱。再renderなし |
| access token期限切れを模擬 | メモリ上のexpiryだけを過去へ設定し、実refresh tokenによるGoogleへの更新要求・token保存が成功 |
| サーバー再起動 | 対象プロセスのコマンドラインを検証して再起動。新プロセスID 44464（起動時の親PID）。接続済みを認識し、UIから再ログインなしで実動画更新成功。新しいログにrender要求なし |

各段階でDrive APIからMP4をダウンロードし、API上のMD5と実データを照合、さらにローカル生成MP4とSHA256およびbytes一致を確認。最終動画は25,372 bytes。ffprobeで初回6秒・更新後4秒、H.264/640x360/yuv420pを確認した。通常フォルダ内動画数が各段階1本であることも確認。

検証時のmemo ID/file ID/folder ID、各段階のメタデータ、MP4、ハッシュ、まとめはすべて `%LOCALAPPDATA%\DQW-Memo\verification\` に保存。実ID対応をrepoの文書へ転記していない。実検証補助コードはGit管理外scripts/verify-drive-live.pyに置き、資格情報や実IDはハードコードしていない。

DriveのWeb画面でも最終ファイル名を確認した。ただしGoogle側の動画プレビューは確認時「まだ再生処理中」だった。保存・ダウンロード内容の検証成功と、Drive側のプレビュー処理完了は区別する。

### PiPの確認境界

今回の実Chrome操作で、bytes HIT→Blob準備→Standard PiP開始成功のログを確認した。Drive再保存前後でvideoのBlob URLとpaused=falseを維持した。一方、後続の観測ではdocument.pictureInPictureElementがfalseだったため、今回の実接続操作で「PiPウィンドウが保存中ずっと維持された」とは断定しない。原因の特定やiPhone実機再試験は未実施。前段の隔離ブラウザテストでは実PiP表示中のDriveモック成功/失敗非干渉を確認済みであり、今回の実Google接続結果とは別の証拠である。

### 継続利用と残り

サーバーは0.0.0.0:8782で起動したまま。localhost/LANの許可Originとexpected IPv4設定を維持。OAuthはExternal/Testingのためrefresh tokenの原則7日制限があり、長期運用前の公開設定は未変更。今回の実接続範囲（認証・実MP4保存・更新・改名・削除復旧・実token更新・再起動後の再利用）は検証完了。

DHCP予約変更・アプリ公開・外部プレイヤーPiP/loop検証は実施していない。generated.mp4のSHA256は保全欄と同一。stage/commit/pushなし。

## OAuth本番公開に向けた確認（同日・公開前で停止）

Google公式資料を再確認した。drive.fileはNon-sensitiveで、本人または少数の知人だけのPersonal useはverification申請の例外に該当する。ただし公開設定の入力条件とは別である。

- https://developers.google.com/workspace/drive/api/guides/api-specific-auth
- https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification#exceptions_to_verification_requirements
- https://support.google.com/cloud/answer/15549945?hl=en
- https://developers.google.com/identity/protocols/oauth2

実ConsoleはExternal/Testing。Audienceの「アプリを公開」は無効。ボタンの補足説明は、本番モードへ切り替えるには有効なアプリ名・サポートメール・ホームページURL・プライバシーポリシーURLが必要と明示している。Brandingで名前・メール・連絡先は設定済み、ホームページURLとプライバシーポリシーURLは未設定だった。代替URLの捏造やverification申請、サイト公開は行わず停止した。

repo外tokenのscopeはdrive.fileのみ、refresh tokenあり、サーバーstatusはconnected=trueを確認。既存tokenはTesting時に発行されており、公開変更が既発行tokenの7日期限を遡って延長するという保証は公式資料では確認できない。公開後は必要に応じ同じclient・scopeで再認証し、本番状態で発行したrefresh tokenを取得してから再起動・Drive保存を検証する。現時点では公開変更も再認証もサーバー再起動も未実施で、今回の公開後検証は保留。client・scope・資格情報・課金設定は変更していない。

## 本番移行・再認証・再起動後の検証完了（2026-10-18追記）

以下は上記「公開前で停止」以降の実施結果。ユーザー承認を受け、Google Auth PlatformのAudienceをExternal / In production（画面上「外部」「本番環境」）へ変更し、再読込後も反映を確認した。verification申請・課金設定変更・OAuth client変更・scope追加は実施していない。

privacy.htmlだけをcommit 432bbf5でpushし、GitHub Pagesのホームとprivacy.htmlのHTTP 200、および公開ポリシー本文とローカルの一致を確認済み。指定されたホームページURLとプライバシーポリシーURL、入力検証に必要なyakumo808.github.ioドメインをBrandingへ保存し、再読込で永続化を確認した。本体変更は未commit・未push。

本番移行後に同じDesktop client・drive.fileで本人が再認証した。Google認証ページの500は再読込で解消したが、その後の操作時に180秒のloopback待受が期限切れになったため、新しい認証要求でやり直した。2026-10-17 23:05:59 JSTに認証が成功し、repo外token.jsonのrefresh tokenが認証前から変更されたことをハッシュ比較で確認。client_secret.jsonのハッシュは不変、tokenのscopeはdrive.fileのみ。値は出力していない。

新しいrefresh tokenによる実Google token更新も成功。サーバーを0.0.0.0:8782で再起動し、既存Chromeの専用検証メモ「DQW-Memo 接続確認_更新済み」から再ログインなしでDrive保存成功を確認した。Driveから読み返すと同一file IDのversionが増加し、25,372 bytesのMP4はローカル生成物とSHA256一致。保存済み対応表は6メモだったため、検証対象は以前の証跡に紐づく専用メモ1件だけに限定し、他のメモは変更していない。

再起動直後のログファイルが空だったため、そのログだけから再renderの有無を断定しない。UIでは「キャッシュから準備完了」とDrive保存成功を確認済み。今回PiPの追加検証はしていない。

2026-10-18の作業再開時は8782の待受が停止していたため再度起動。再ログインなしでconnected=trueと、実Drive上の同一検証ファイル・MP4内容の一致を再確認した。検証証跡はrepo外verification/production-baseline.json、production-check.jsonに保存。generated.mp4のハッシュは保全欄と同一、未追跡のまま。本体のstage/commit/pushは実施していない。

本番状態での新refresh token取得によりTesting時発行tokenへの依存を解消した。7日間の実時間経過テストは未実施であり、ユーザーによる権限取り消しなど通常のtoken失効条件までなくなるわけではない。

## 最終Git監査（2026-10-18）

ユーザーのcommit/push指示を受けて監査した。追跡済みおよび追加候補68ファイルを一般的なsecretパターンとrepo外の実client secret/client ID/access token/refresh token/folder・file ID対応情報に照合し、混入0件。generated.mp4は明示的に除外し、未追跡を確認。Pythonキャッシュ・認証情報JSON・ローカル設定JSONの誤追加を.gitignoreで防止した。監査用補助スクリプトは既存のGit管理外scripts/内に置き、資格情報は含めていない。

最終再検証はPython 47件とDrive clientの3グループがPASS。一括unittest discoverは同名のgoogle_driveモジュール衝突があるためスイート別に実行した。sandbox内一時フォルダACLによる失敗は、通常権限環境の隔離一時フォルダで再実行し解消した。実Googleへの書き込みはこの再検証では行っていない。git diff --checkもPASS。機能・テスト・文書・ignore設定のみを明示stageし、生成MP4・ローカル設定・資格情報・Pythonキャッシュはcommit対象外とする。
