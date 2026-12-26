# jobd

定期ジョブと常駐サービスをMac上で管理するローカルアプリです。
Claude Code、Codex、任意のCLIを実行し、予定・実行履歴・失敗通知を同じ画面で確認します。
Node.js 24以上が必要です。

![jobdの定期ジョブ一覧と実行設定](docs/images/scheduled-jobs.png)

曜日・時刻・実行方法・モデル・プロンプトを、ジョブごとに確認・編集できます。
画像はデモデータを登録した実画面です。

<details>
<summary>実行履歴とログの画面を見る</summary>

![jobdの実行履歴とログ](docs/images/run-history.png)

ジョブの実行結果とログを同じ画面で確認できます。
画像には、デモ用CLIの正常終了と出力ログを表示しています。

</details>

## なぜ作ったか

AIエージェントのツールは入れ替わりが激しい。
ツールごとのスケジュール機能に定期ジョブを置くと、乗り換えるたびに移し替えが必要になる。
jobdはジョブの定義と実行履歴をツールから切り離して手元のMacに置き、実行するCLIだけを差し替えられるようにする。

## 起動

```sh
npm ci
node bin/jobd.mjs
```

画面は http://127.0.0.1:18770/ で開きます。
daemonは127.0.0.1とUnix socketだけで待ち受けます。
常時実行する場合はlaunchdから `bin/jobd.mjs` を起動します。

```sh
bash launchd/install.sh --register
```

launchdの既定ラベルは `local.jobd` と `local.jobd-watchdog` です。
既存の登録名を維持する場合は、`JOBD_LAUNCHD_LABEL_PREFIX` に既存のdaemonラベルを指定します。
既存の登録がある環境で別のラベルを登録すると二重起動になるため、更新時には既存のラベルを使います。
daemonが異常終了すると、常駐サービスのプロセスは動いたまま残ります。
次に起動したdaemonは、残ったプロセスを止めてから、自動起動のサービスを起動し直します。
記録したpidを別のプロセスが使っている場合は、開始時刻の違いで見分けて、そのプロセスを止めません。
`JOBD_PATH` でdaemonのPATHを指定できます。
Claude Codeの既定パスは利用者のホームディレクトリ内の `.local/bin/claude` です。
別の場所のClaude Codeを使う場合は、ジョブまたはprofileの実行設定に環境変数を指定します。
daemonを起動するシェルの環境変数は、ジョブへ自動では引き継ぎません。

```yaml
exec:
  command: [node, adapters/run-claude.mjs]
  env:
    CLAUDE_CLI_PATH: /opt/tools/claude
```

MacアプリはXcode Command Line Toolsを導入したMacで作成します。

```sh
bash scripts/install-macos-app.sh
open ~/Applications/jobd.app
```

Macアプリには独立したウィンドウ、Dockアイコン、メニューバーの操作があります。
アプリを終了してもdaemonとジョブは動作を続けます。
Macアプリを更新する場合はアプリだけを終了してインストールを再実行します。

## 使い方

1. 「定期実行」で「新規作成」を選びます。
2. タイトル、説明、実行方法、モデル、プロンプト、曜日または毎月の日付と時刻を設定します。
3. 「保存」で登録します。「停止」で保存すると定期実行は始まりません。
4. 対象ジョブの「実行設定を確認」で、コマンドを実行せず展開結果を確認します。
5. 「今すぐ実行」で実処理を始めます。結果は実行履歴で確認します。
6. 失敗は「通知」に残ります。通知から対象ジョブの該当実行ログ、または対象サービスのログを確認できます。

停止中のジョブは「再開」で有効にします。
毎月29〜31日を指定し、その日付がない月は実行を飛ばします。
実行履歴と失敗件数は最新30実行を表示します。
実行履歴と失敗通知には対象のタイトルを実行時・通知時の値として保存し、対象を削除した後もログと一緒に表示します。
削除したサービスの通知は、そのサービスに残っているログを表示します。同じIDでサービスを作り直しても、daemonを止めたあと設定へ同じIDを戻して起動しても、以前の通知は新しいサービスのログを表示しません。ログファイルが残っていなくても、以前の通知が新しいログを表示することはありません。
既存の履歴と通知は、初回のdaemon起動または補完が未実施の設定リロードで、登録中の対象から欠けたタイトルを一度だけ補完します。補完時に対象がない履歴は元のIDを表示し、同じIDを後から登録しても新しい対象のタイトルへ変えません。

モデル候補は、Claude Codeでは公式のモデルエイリアス一覧、Codexではインストール済みCLIのモデル一覧から取得します。
Claudeの候補表示は、アカウントで利用できることを保証しません。
候補を取得できない場合は画面に理由を表示し、既存設定を保持します。

CLIのコマンドは、実行ファイルと引数を1件ずつ入力します。高度な設定ではJSON文字列配列も編集できます。
例は `["node", "my script.js", "hello world"]` です。
空白を含む引数も1つの要素として保持します。

## 設定とデータ

| 内容 | 既定の場所 |
|---|---|
| 基本設定 | `~/.config/jobd/config.yaml` |
| 共通実行設定 | `~/.config/jobd/profiles.yaml` |
| ジョブ・サービス | `~/.config/jobd/jobs.d/*.yaml` |
| 実行履歴・通知 | `~/.local/state/jobd/state.db` |
| ログ | `~/.local/state/jobd/logs/` |

`JOBD_CONFIG_DIR` と `JOBD_STATE_DIR` で設定と実行データを分離できます。
検証用daemonは本番と異なるディレクトリ・ポートを指定します。
秘密情報や実際の依頼内容をリポジトリへ保存しません。

定期ジョブの設定例は次のとおりです。
`~/.config/jobd/jobs.d/example.yaml` に置き、`node bin/jobctl.mjs reload` で読み込みます（ディレクトリが無ければ `mkdir -p ~/.config/jobd/jobs.d`）。
`enabled: false` のジョブは停止中で、定期実行も「今すぐ実行」も飛ばします。

```yaml
- kind: scheduled
  id: example-job
  description: サンプル実行
  enabled: true
  schedule:
    type: calendar
    timezone: Asia/Tokyo
    weekday: weekdays
    hour: 9
    minute: 0
  exec:
    command: [node, -e, 'console.log("hello")']
    resultProtocol: exit-code
  timeoutSeconds: 60
```

曜日によって時刻が違うジョブは、`hour`・`minute`・`weekday`（または `monthday`）の組を `rules` に並べます。
どれかの組に当たる時刻に実行し、組が重なる時刻は1回だけ実行します。
`rules` を使うときは、`rules` の外に `hour` などを書けません。
画面では時刻と次回の実行日時を確認でき、組の変更は YAML で行います。

```yaml
  schedule:
    type: calendar
    timezone: Asia/Tokyo
    rules:
      - {weekday: weekdays, hour: 9, minute: 0}
      - {weekday: [6, 0], hour: 12, minute: 0}
```

常駐サービスの設定例は次のとおりです。
jobdの起動と一緒に起こすには、`enabled` と `autostart` の両方を `true` にします。
`command` と `cwd` は、実行ファイルとディレクトリの絶対パスに置き換えます。

```yaml
- kind: service
  id: example-service
  title: サンプル常駐
  enabled: true
  autostart: true
  restart:
    policy: always
    minDelaySeconds: 2
    maxDelaySeconds: 60
    crashLoopThreshold: {failures: 5, withinSeconds: 60}
  exec:
    command: [/usr/bin/python3, -m, http.server, '8000', --bind, 127.0.0.1]
    cwd: /Users/you/public
```

`timeoutSeconds` は、Macが起きている時間だけで数えます。
電池駆動のスリープ中に短いDarkWakeで始まった実行は、Macと一緒に止まり、次に起きたときに続きから動きます。
`preventSleep` の `caffeinate -i` はDarkWake中のスリープを止めないため、スリープしていた時間を数えると、数秒しか動いていない実行が時間切れになります。

## 通知と監視

ジョブ失敗、サービスの連続異常終了、ヘルスチェック失敗をSQLiteへ保存します。
通知処理はSlack認証や外部送信コマンドを使用しません。
同じ実行の通知は重複保存せず、既読状態は再起動後も保持します。

監視コードは `src/monitor/`、実行スクリプトは `scripts/pipeline-health.mjs` です。
監視設定は `~/.config/jobd/pipeline-health.json` に保存します。
`assistantRoot`、`sourceDir`、`sortedDirs`、`otherDir`、`extractTargets` を指定します。
`excludedNameIncludes` は監視から除く名前です。
通知の保存に成功した場合だけ通知済み状態を更新します。

```sh
node scripts/pipeline-health.mjs --dry-run
```

## API

- `GET /api/jobs`、`GET /api/services`、`GET /api/profiles`
- `GET /api/runs?jobId=<id>`
- `GET /api/logs/<jobId>?runId=<runId>`
- `GET /api/notifications`
- `GET /api/notifications/<id>/log`
- `POST /api/notifications/<id>/read`

## 検証

```sh
npm test
```

画面の設計は `DESIGN.md`、編集操作の仕様は `docs/editor-ux.md` を参照してください。
実データを含むQA記録はGit管理外の `.qa-reports/` に保存します。
