# lineworks-mcp

[English](../README.md) · [繁體中文](README.zh-TW.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

lineworks-mcp 是以本人帳號處理既有 LINE WORKS 聊天室的非官方專案。這個預覽版提供 AI 助理安裝設定、查詢狀態的 MCP 工具 `get_status`，以及本機訊息過濾。連接本人帳號、實際讀寫聊天室的功能仍在開發中。

## 接到 AI 助理

安裝 Node.js 24 後，在原始碼目錄執行以下指令。以 Cursor 為例，第一個 setup 指令會預覽變更，第二個才會寫入你的使用者設定。完成後重新開啟助理。

```sh
npm ci
node bin/lineworks-mcp.mjs setup cursor --dry-run
node bin/lineworks-mcp.mjs setup cursor
```

可選的助理有 `claude-code`、`claude-desktop`、`codex`、`gemini`、`cursor`、`vscode`、`windsurf`、`opencode`。請先安裝要使用的助理。Claude Desktop 只能在 macOS 上設定，Linux 請改用 `claude-code`。

預覽版登記名稱為 `lineworks-mcp-preview`。如果移動原始碼或 Node 執行檔後出現名稱衝突，先確認舊項目指向這份預覽版，再從助理移除該項目並重新執行 setup。Claude Code 可使用 `claude mcp remove --scope user lineworks-mcp-preview` 移除已確認的舊項目。

這個預覽版支援 macOS 和 Linux，目前不支援 Windows。連接工作帳號前，請核對組織適用的服務條款。[LINE WORKS 服務條款](https://line-works.com/en/app/terms/)

## 檢查連線

執行 `npm run doctor`，或請助理使用 `get_status`。兩者都讀取本機常駐程式回報的狀態。相容的常駐程式正在執行時，可以看到登入帳號、即時連線和自動維持登入的設定。找不到常駐程式時，指令會回報原因並以錯誤狀態結束。檢查本身不會登入或延長登入時間。

自訂安裝可透過 `LW_STATE_DIR` 和 `LW_API_PORT` 指定狀態目錄和連接埠，助理啟動 MCP 時也要帶相同的值。預設連接埠為 `18765`，預設狀態目錄為 `~/.local/state/lineworks-mcp`。

助理使用 MCP 工具時，你選用的 AI 服務可取得工具回傳的內容。分享帳號或聊天資料前，請確認符合組織規定。[助理操作說明](../skills/lineworks/SKILL.md) · [MIT 授權](../LICENSE)

## 試用訊息過濾

在專案根目錄使用 Node.js 24 執行 `node --test`。測試只使用範例訊息，可離線執行。

從[過濾模組](../src/filter-message-batch.mjs)匯入 `filterMessageBatch(batch, watch)`。每次傳入一個聊天室的批次，其中的 `messages` 陣列包含每則訊息的 `from_me`（是否為本人發送）、`text`（文字）和 `media_type`（純文字填空字串，附件則填入類型，例如 `file`）。

預設保留短回覆。若要略過「OK」或「okay」，可傳入以下設定。

```json
{ "short_reply_patterns": ["ok(?:ay)?"] }
```

比對時會去除來訊前後的空白，整段文字都符合才略過，英文不分大小寫。「OK, which day?」會保留。附件一律保留，即使說明是空白或符合過濾條件。沒有附件的空白來訊會略過。

只要還有一則來訊，函式就會依原順序回傳保留的訊息，也會保留你在這批對話中的回覆，方便理解上下文。整批沒有留下任何來訊時回傳 `null`。
