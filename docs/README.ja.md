# lineworks-mcp

[English](../README.md) · [繁體中文](README.zh-TW.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

lineworks-mcp は、自分のアカウントで既存の LINE WORKS トークルームを利用するための非公式プロジェクトです。ブラウザーのウィンドウで一度ログインすると、ローカルの常駐プログラムが接続を維持し、メッセージをお使いのコンピューターに保存して、AI アシスタントにトーク用のツールを提供します。オプションの監視プログラムを使うと、指定したトークルームの新着メッセージを Webhook に転送できます。

このプロジェクトは LINE WORKS が作成したものではなく、LINE WORKS とは関係ありません。公開 API ではなく LINE WORKS Web 版と同じエンドポイントを使うため、サービスの変更によって動作しなくなる可能性があります。アカウントを接続する前に、下記の免責事項をお読みください。

[Glama](https://glama.ai/mcp/servers/s950329/lineworks-mcp) にも掲載されています。

## 免責事項

- このプロジェクトは LINE WORKS の許諾を得ていません。[LINE WORKS プラットフォーム利用規約](https://line-works.com/terms/platform/)の第 10 条では、許諾を得ずに関連サービスを作成または配布する行為や、データを収集または抽出する行為が制限されています。このプロジェクトの利用は、規約違反と判断される可能性があります。
- 第 20 条により、違反した場合は利用停止や契約解除となり、保存データが失われる可能性があります。影響は自分のアカウントだけでなく、組織の契約全体に及ぶことがあります。
- 組織から提供されたアカウントを使う場合は、事前に管理者の許可を得てください。メッセージはお使いのコンピューターに保存され、アシスタントが読んだ内容は利用中の AI サービスに送信されます。
- 本ソフトウェアは [MIT ライセンス](../LICENSE)に基づき、現状のまま無保証で提供されます。利用は自己責任でお願いします。

## クイックスタート

Node.js 24 と Google Chrome をインストールし、次のコマンドを 1 つ実行します。`claude-code` は使用するアシスタントに置き換えてください。

```sh
npx lineworks-mcp init claude-code
```

このコマンドはパッケージを `~/.local/share/lineworks-mcp` にインストールし、アシスタントに登録します。続いて LINE WORKS にサインインするためのブラウザウィンドウを開き、ログイン時にデーモンが起動するよう設定し、最後に接続を確認します。自分で行うのはサインインだけです。完了したらアシスタントを開き直してください。

失敗した場合は、どの手順で止まったかが表示されます。同じコマンドをもう一度実行すると、完了した手順を保ったまま続きから再開します。`--read-only` を付けると、メッセージの送信、リアクション、既読の操作を禁止できます。ウォッチャーは別途設定します。下記を参照してください。

このページの残りの部分では、手動で設定する場合やソースコードから使う場合のために、各手順を説明します。

## AI アシスタントに登録する

Node.js 24 をインストールし、ソースコードのルートで以下を実行します。この例は Claude Code 用です。最初の setup コマンドで変更内容を確認し、次のコマンドでユーザー設定に登録します。登録後にアシスタントを開き直してください。

```sh
npm ci
node bin/lineworks-mcp.mjs setup claude-code --dry-run
node bin/lineworks-mcp.mjs setup claude-code
```

npm からインストールすることもできます。`npm install -g lineworks-mcp` を実行してください。以降、このページのコマンドでは `node bin/lineworks-mcp.mjs` の代わりに `lineworks-mcp` を使います。

指定できるアシスタントは `claude-code`、`claude-desktop`、`codex`、`gemini`、`cursor`、`vscode`、`windsurf`、`opencode` です。使用するアシスタントを先にインストールしてください。Claude Desktop の設定は macOS のみ対応しています。Linux では `claude-code` を使用してください。

setup は `lineworks-mcp` という名前で登録します。ソースや Node の移動後に名前の衝突が報告された場合は、既存の `lineworks-mcp` の登録を確認してから削除し、setup を再実行してください。Claude Code では `claude mcp remove --scope user lineworks-mcp` で削除できます。

lineworks-mcp は macOS と Linux に対応しています。Windows には現在対応していません。

## ログインして常駐プログラムを起動する

ソースコードのルートで `login` を実行するとブラウザーのウィンドウが開きます。2 段階認証も含めて、そのウィンドウでログインしてください。ログインが完了するとブラウザーは閉じ、ログイン情報は macOS ではキーチェーン、Linux では Secret Service に保存されます。ブラウザーのデータはディスクに残りません。Google Chrome がインストールされていれば Chrome を使います。ない場合は先に `npx playwright install chromium` を実行してください。

```sh
node bin/lineworks-mcp.mjs login
node bin/lineworks-mcp.mjs daemon install
```

常駐プログラムはコンピューターへのログイン時に起動し、停止すると自動で再起動します。macOS では launchd、Linux では systemd のユーザーサービスを使います。まずフォアグラウンドで試す場合は `node bin/lineworks-mcp.mjs daemon` を実行します。サービスを削除するには `daemon uninstall` を実行します。

インストール時の 2 組のオプションで動作を変更できます。再インストール時に指定しなければ、現在の設定がそのまま使われます。

- `--read-only` はメッセージ送信、リアクション、既読設定を無効にします。`--allow-send` で解除できます。
- `--keep-alive` は 5 分ごとに同期し、やり取りがなくても 24 時間後にログインが切れないようにします。`--no-keep-alive` で無効にできます。既定は無効で、常駐プログラムはリアルタイムのイベントを受け取ったときと、あなたがリクエストしたときだけ LINE WORKS に接続します。

ログインが切れたら、もう一度 `login` を実行してください。常駐プログラムは再起動しなくても 5 分以内に新しいログインを使い始めます。通知を受け取るには、設定ファイルに `alert_webhook_url` を設定します。設定がない場合は `watch.webhook_url` に送られます。通知は最大で 6 時間に 1 回です。

ログイン時に、アカウントが使うリアルタイム通知サーバーを記録します。検出できなかった場合は、Web 版が `/wmqtt` に接続するときのホスト名（例：`example.worksmobile.com`）を設定ファイルの `push_host` に指定し、もう一度ログインしてください。

## 接続を確認する

`node bin/lineworks-mcp.mjs doctor` を実行するか、アシスタントに `get_status` の実行を依頼します。どちらも同じ常駐プログラムの状態を取得します。doctor はさらに、バックグラウンドサービス、システムの安全な保存領域にログイン情報があるかどうか、監視プログラムの直近の送信結果も確認します。常駐プログラムが起動していれば、ログイン中のアカウント、リアルタイム接続、ログイン維持設定を確認できます。接続できない場合、コマンドは理由を表示してエラー終了します。確認だけでログインやセッションの延長が行われることはありません。

状態ディレクトリやポートを変更した場合は `LW_STATE_DIR` と `LW_API_PORT` を指定し、アシスタント側の MCP サーバーにも同じ環境変数を渡してください。既定のポートは `18765`、既定の状態ディレクトリは `~/.local/state/lineworks-mcp` です。

macOS ではログイン情報をキーチェーンに保存します。Linux ではデスクトップセッションの Secret Service を使い、`secret-tool`（Debian と Ubuntu では `libsecret-tools` パッケージ）と `gnome-keyring` などのサービスが必要です。ログイン情報の有無の確認には `gdbus` も使います。別のサービス名で保存する場合は `LW_KEYCHAIN_SERVICE` を設定し、`login`、`daemon install`、`doctor` で同じ値を使ってください。

ツールの実行結果はアシスタントで選択した AI サービスに渡されます。アカウント情報やトーク内容を共有する前に、組織の規定を確認してください。[アシスタントの操作ガイド](../skills/lineworks/SKILL.md) · [MIT ライセンス](../LICENSE)

## トーク用ツール

以下のツールは `lineworks-mcp` という名前でアシスタントに表示されます。たとえば `list_chats` でトークルーム番号を調べ、その番号で `get_messages` を使います。

| ツール | 内容 |
| --- | --- |
| `get_status` | アカウント、読み取り専用モード、ログイン維持、リアルタイム接続、ローカルデータの状態を確認します。 |
| `list_chats` | トークルーム、最新メッセージ、未読数を一覧表示します。名前や未読で絞り込めます。 |
| `get_chat_info` | トークルームの詳細とメンバーを表示します。 |
| `get_messages` | メッセージを時系列で 1 ページ読み込みます。`before_message_no` で以前のメッセージを読み込めます。 |
| `get_unread_messages` | 他の人からの未読メッセージをトークルームごとに読み込みます。 |
| `search_messages` | すべてのトークルーム、または 1 つのトークルームをキーワードで検索します。 |
| `search_contacts` | 名前、部署、メールアドレスで連絡先を検索します。 |
| `send_message` | `dry_run: true` でプレビューするか、承認済みのテキストをトークルームに送信します。メッセージを引用することもできます。 |
| `react_message` | メッセージにリアクションを追加または取り消します。 |
| `mark_as_read` | 指定したメッセージまで、または最新のメッセージまで既読にします。 |
| `sync_now` | 差分同期、またはトークルーム一覧の再取得を要求します。 |
| `wait_for_new_messages` | 新着メッセージを最大 300 秒待ちます。 |
| `download_media` | メッセージの添付ファイルをローカルに保存し、そのパスを返します。 |

## 指定したトークルームを監視する

監視プログラムは常駐プログラムのローカルデータベースを読み取り専用で読み、既存の記録より後に届いた、指定トークルームの新着メッセージを Webhook に送ります。各バッチにはトークルーム名、送信者名、本文、添付ファイル名、文脈としての自分の返信が含まれます。これらのメッセージを受け取る権限がある送信先を選んでください。

`~/.config/lineworks-mcp/config.json` を作成し、自分で管理する Webhook と、`list_chats` で調べたトークルーム番号を設定します。以下は例です。

```json
{
  "watch": {
    "chats": [101],
    "webhook_url": "https://example.invalid/events",
    "short_reply_patterns": ["ok(?:ay)?"]
  }
}
```

Webhook の URL には鍵が含まれることがあるため、ファイルを自分だけが読めるようにしてください：`chmod 600 ~/.config/lineworks-mcp/config.json`。

すべてのトークルームを監視するには `"chats": "all"` を設定します。監視しないトークルームは `"exclude_chats": [102, 103]` に指定します。この設定はトークルームのリストと併用することもできます。デーモンがリアルタイムで追跡するのは最近動きのあった約 20 件で、それ以外は次の同期で取得します。すべてを監視する場合は、デーモンを `--keep-alive` 付きでインストールしてください。

パッケージのディレクトリで以下を実行します。

```sh
node bin/lineworks-mcp.mjs watch run --dry-run
node bin/lineworks-mcp.mjs watch run --once
node bin/lineworks-mcp.mjs watch install
node bin/lineworks-mcp.mjs watch uninstall
```

`--dry-run` は送信待ちのバッチを表示するだけで、保存も送信もしません。開始位置を決めるには、データベースにアカウントが記録された後で `--once` を一度実行します。以降のポーリングでは新しく保存されたメッセージを探します。フォアグラウンドで監視するには `watch run` を使います。インストールすると、macOS では launchd、Linux では systemd のユーザーサービスに登録されます。Node やパッケージを移動したら再インストールしてください。ログは macOS では `~/Library/Logs/lineworks-mcp-watch.log`、Linux では `journalctl --user -u io.github.s950329.lineworks-mcp.watch.service` で確認します。

既定では 20 秒ごとにポーリングします。トークルームで 90 秒間メッセージがないか、合計 300 秒経つとバッチを送信します。10 分より古いメッセージはスキップします。送信に失敗した場合は同じバッチ ID で 30 分間再試行し、トークルーム内の順序は保たれます。受信側は `batch_id` で再送を判別できます。送信前に取り消し済みと記録されたメッセージはバッチから除かれます。これらの値は `watch` の下の `poll_seconds`、`quiet_seconds`、`max_wait_seconds`、`max_age_minutes`、`give_up_minutes` で変更できます。

既定のデータベースは状態ディレクトリ内の `lineworks.db` です。監視プログラムはキューを同じディレクトリの `watch/state.json` に保存し、送信結果を `watch/deliveries.jsonl` に書き込みます。設定ファイルを変更するには `LW_CONFIG`、既存のデータベースを使うには `LW_DB_PATH` を設定します。サービスは常駐プログラムと同じ環境変数でインストールしてください。

## メッセージフィルターを試す

プロジェクトのルートで Node.js 24 を使って `node --test` を実行してください。テストはサンプルメッセージを使用し、オフラインで実行できます。

[フィルターモジュール](../src/filter-message-batch.mjs)から `filterMessageBatch(batch, watch)` をインポートします。一度に 1 つのトークルームのメッセージを渡します。`messages` 配列の各要素には、`from_me`（自分が送信したかどうか）、`text`（本文）、`media_type`（テキストのみの場合は空文字列、添付ファイルの場合は `file` など）を指定します。

既定では短い返信も保持します。「OK」や「okay」を除外するには、次の設定を渡します。

```json
{ "short_reply_patterns": ["ok(?:ay)?"] }
```

受信した本文の前後の空白を取り除き、大文字と小文字を区別せずに全文を照合します。「OK, which day?」は残ります。添付ファイルは説明文が空でも条件に一致しても残ります。添付のない空白だけの受信メッセージは除外します。

受信メッセージが 1 件でも残る場合、関数は自分の返信を含めて元の順序でメッセージを返します。受信メッセージがすべて除外された場合は `null` を返します。
