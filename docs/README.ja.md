# lineworks-mcp

[English](../README.md) · [繁體中文](README.zh-TW.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

lineworks-mcp は、自分のアカウントで既存の LINE WORKS トークルームを利用するための非公式プロジェクトです。プレビュー版では AI アシスタントへの登録、MCP ツール `get_status` による状態確認、ローカルでのメッセージの絞り込みを利用できます。アカウント接続サービスとトークの送受信機能は開発中です。

## AI アシスタントに登録する

Node.js 24 をインストールし、ソースコードのルートで以下を実行します。この例は Cursor 用です。最初の setup コマンドで変更内容を確認し、次のコマンドでユーザー設定に登録します。登録後にアシスタントを開き直してください。

```sh
npm ci
node bin/lineworks-mcp.mjs setup cursor --dry-run
node bin/lineworks-mcp.mjs setup cursor
```

指定できるアシスタントは `claude-code`、`claude-desktop`、`codex`、`gemini`、`cursor`、`vscode`、`windsurf`、`opencode` です。使用するアシスタントを先にインストールしてください。Claude Desktop の設定は macOS のみ対応しています。Linux では `claude-code` を使用してください。

プレビュー版の登録名は `lineworks-mcp-preview` です。ソースや Node の移動後に名前の衝突が報告された場合は、古い登録がこのプレビュー版を指していることを確認してから、その登録を削除して setup を再実行してください。Claude Code では `claude mcp remove --scope user lineworks-mcp-preview` で削除できます。

このプレビュー版は macOS と Linux に対応しています。Windows には現在対応していません。業務用アカウントを接続する前に、組織に適用される利用規約を確認してください。[LINE WORKS サービス利用規約](https://line-works.com/app/terms/line-works/)

## 接続を確認する

`npm run doctor` を実行するか、アシスタントに `get_status` の実行を依頼します。どちらもローカルの常駐サービスの状態を取得します。対応するサービスが起動していれば、ログイン中のアカウント、リアルタイム接続、ログイン維持設定を確認できます。サービスに接続できなければ、コマンドは理由を表示してエラー終了します。確認だけでログインやセッションの延長が行われることはありません。

状態ディレクトリやポートを変更した場合は `LW_STATE_DIR` と `LW_API_PORT` を指定し、アシスタント側の MCP サーバーにも同じ環境変数を渡してください。既定のポートは `18765`、既定の状態ディレクトリは `~/.local/state/lineworks-mcp` です。

ツールの実行結果はアシスタントで選択した AI サービスに渡されます。アカウント情報やトーク内容を共有する前に、組織の規定を確認してください。[アシスタントの操作ガイド](../skills/lineworks/SKILL.md) · [MIT ライセンス](../LICENSE)

## メッセージフィルターを試す

プロジェクトのルートで Node.js 24 を使って `node --test` を実行してください。テストはサンプルメッセージを使用し、オフラインで実行できます。

[フィルターモジュール](../src/filter-message-batch.mjs)から `filterMessageBatch(batch, watch)` をインポートします。一度に 1 つのトークルームのメッセージを渡します。`messages` 配列の各要素には、`from_me`（自分が送信したかどうか）、`text`（本文）、`media_type`（テキストのみの場合は空文字列、添付ファイルの場合は `file` など）を指定します。

既定では短い返信も保持します。「OK」や「okay」を除外するには、次の設定を渡します。

```json
{ "short_reply_patterns": ["ok(?:ay)?"] }
```

受信した本文の前後の空白を取り除き、大文字と小文字を区別せずに全文を照合します。「OK, which day?」は残ります。添付ファイルは説明文が空でも条件に一致しても残ります。添付のない空白だけの受信メッセージは除外します。

受信メッセージが 1 件でも残る場合、関数は自分の返信を含めて元の順序でメッセージを返します。受信メッセージがすべて除外された場合は `null` を返します。
