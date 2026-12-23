# lineworks-mcp

[English](../README.md) · [繁體中文](README.zh-TW.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

lineworks-mcp 是以本人帳號處理既有 LINE WORKS 聊天室的非官方專案。你在瀏覽器視窗登入一次後，本機常駐程式會維持連線、把訊息存在你的電腦上，並提供聊天工具給 AI 助理使用。另有選用的監看程式，可以把指定聊天室的新訊息轉送到 webhook。

本專案並非由 LINE WORKS 製作，也與其沒有關聯。它使用 LINE WORKS 網頁版的介面，不是公開的 API，服務變更時可能失效。連接帳號前，請先讀下方的免責聲明。

本專案也收錄在 [Glama](https://glama.ai/mcp/servers/s950329/lineworks-mcp)。

## 免責聲明

- 本專案未取得 LINE WORKS 許可。[LINE WORKS 平台使用條款](https://line-works.com/tw/terms/platform/)第 10 條限制未經許可製作或散布相關服務，也限制蒐集和擷取平台資料。使用本專案可能被認定違反條款。
- 依第 20 條，違反條款可能遭停用或終止契約，已儲存的資料也可能失去。影響的可能是組織的整份契約，不只你的帳號。
- 帳號由組織提供時，請先取得管理員同意。訊息會存在你的電腦上，助理讀到的內容會傳給你使用的 AI 服務。
- 本軟體依 [MIT 授權](../LICENSE)按現狀提供，不附任何保證。使用後果由使用者自行負責。

## 快速開始

先安裝 Node.js 24 和 Google Chrome，再執行一行指令。把 `claude-code` 換成你用的助理。

```sh
npx lineworks-mcp init claude-code
```

這個指令會把套件安裝到 `~/.local/share/lineworks-mcp`，註冊到助理，開啟瀏覽器視窗讓你登入 LINE WORKS，設定背景服務在登入電腦時啟動，最後檢查連線。你只需要親手完成登入。結束後重新開啟助理。

哪一步失敗，指令會說明。重新執行同一行指令就會接著做，已完成的步驟會保留。加上 `--read-only` 可以禁止傳送訊息、回應表情和標示已讀。監看程式要另外設定，見下方說明。

本頁其餘內容說明各個步驟，供手動設定或從原始碼安裝時參考。

## 接到 AI 助理

安裝 Node.js 24 後，在原始碼目錄執行以下指令。以 Claude Code 為例，第一個 setup 指令會預覽變更，第二個才會寫入你的使用者設定。完成後重新開啟助理。

```sh
npm ci
node bin/lineworks-mcp.mjs setup claude-code --dry-run
node bin/lineworks-mcp.mjs setup claude-code
```

也可以從 npm 安裝：執行 `npm install -g lineworks-mcp`。之後本頁所有指令裡的 `node bin/lineworks-mcp.mjs` 都改用 `lineworks-mcp`。

可選的助理有 `claude-code`、`claude-desktop`、`codex`、`gemini`、`cursor`、`vscode`、`windsurf`、`opencode`。請先安裝要使用的助理。Claude Desktop 只能在 macOS 上設定，Linux 請改用 `claude-code`。

setup 會以 `lineworks-mcp` 的名稱登記。如果移動原始碼或 Node 執行檔後出現名稱衝突，先確認現有的 `lineworks-mcp` 項目，再從助理移除並重新執行 setup。Claude Code 可使用 `claude mcp remove --scope user lineworks-mcp`。

lineworks-mcp 支援 macOS 和 Linux，目前不支援 Windows。

## 登入並啟動常駐程式

在原始碼目錄執行 `login` 後會開啟瀏覽器視窗，請在視窗中登入，包含兩步驟驗證。登入完成後瀏覽器會自動關閉，登入資料存進 macOS 的鑰匙圈或 Linux 的 Secret Service，磁碟上不留瀏覽器資料。有安裝 Google Chrome 時會使用 Chrome，否則請先執行 `npx playwright install chromium`。

```sh
node bin/lineworks-mcp.mjs login
node bin/lineworks-mcp.mjs daemon install
```

常駐程式會在登入電腦時啟動，停止後自動重啟。macOS 使用 launchd，Linux 使用 systemd 使用者服務。想先在前景試用，可執行 `node bin/lineworks-mcp.mjs daemon`。要移除服務請執行 `daemon uninstall`。

安裝時有兩組選項會改變常駐程式的行為。重新安裝時沒有指定，會沿用目前的設定。

- `--read-only` 會停用發送訊息、表情回應和標記已讀，改用 `--allow-send` 可以解除。
- `--keep-alive` 會每 5 分鐘同步一次，沒有訊息往來時登入也不會在 24 小時後失效，改用 `--no-keep-alive` 可以關閉。預設為關閉，常駐程式只在收到即時事件或你發出請求時連到 LINE WORKS。

登入失效時再執行一次 `login`，常駐程式會在 5 分鐘內接上新的登入，不需要重新啟動。若要收到失效通知，請在設定檔設定 `alert_webhook_url`，沒有設定時會送到 `watch.webhook_url`。通知最多每 6 小時送一次。

登入時會記下你的帳號使用的即時推送伺服器。如果偵測不到，請在設定檔的 `push_host` 填入網頁版連線 `/wmqtt` 時使用的主機名稱（例如 `example.worksmobile.com`），再重新登入。

## 檢查連線

執行 `node bin/lineworks-mcp.mjs doctor`，或請助理使用 `get_status`。兩者都讀取同一份常駐程式狀態。doctor 另外會檢查背景服務、系統安全儲存裡有沒有登入資料，以及監看程式最近一次的送出結果。常駐程式正在執行時，可以看到登入帳號、即時連線和自動維持登入的設定。找不到常駐程式時，指令會回報原因並以錯誤狀態結束。檢查本身不會登入或延長登入時間。

自訂安裝可透過 `LW_STATE_DIR` 和 `LW_API_PORT` 指定狀態目錄和連接埠，助理啟動 MCP 時也要帶相同的值。預設連接埠為 `18765`，預設狀態目錄為 `~/.local/state/lineworks-mcp`。

macOS 的登入資料存放在鑰匙圈。Linux 使用桌面工作階段的 Secret Service，需要 `secret-tool`（Debian 和 Ubuntu 的套件為 `libsecret-tools`）以及 `gnome-keyring` 等服務，檢查登入資料時另外會用到 `gdbus`。若要用不同的服務名稱存放登入資料，請設定 `LW_KEYCHAIN_SERVICE`，並在執行 `login`、`daemon install` 和 `doctor` 時帶相同的值。

助理使用 MCP 工具時，你選用的 AI 服務可取得工具回傳的內容。分享帳號或聊天資料前，請確認符合組織規定。[助理操作說明](../skills/lineworks/SKILL.md) · [MIT 授權](../LICENSE)

## 聊天工具

以下工具會以 `lineworks-mcp` 的名稱出現在助理中。例如先用 `list_chats` 找到聊天室編號，再用 `get_messages` 讀取該聊天室。

| 工具 | 用途 |
| --- | --- |
| `get_status` | 查看帳號、唯讀模式、自動維持登入、即時連線和本機資料狀態。 |
| `list_chats` | 列出聊天室、最新訊息和未讀數，可依名稱或未讀篩選。 |
| `get_chat_info` | 查看聊天室的詳細資料和成員。 |
| `get_messages` | 依時間順序讀取一頁訊息。帶 `before_message_no` 可讀取更早的訊息。 |
| `get_unread_messages` | 依聊天室分組讀取別人傳來的未讀訊息。 |
| `search_messages` | 用關鍵字搜尋所有聊天室或單一聊天室。 |
| `search_contacts` | 依姓名、部門或電子郵件尋找聯絡人。 |
| `send_message` | 用 `dry_run: true` 預覽，或把確認過的文字發到聊天室，可引用一則訊息。 |
| `react_message` | 對訊息新增或取消表情回應。 |
| `mark_as_read` | 把聊天室標為已讀，到指定訊息或最新一則。 |
| `sync_now` | 要求增量同步，或重新抓取完整的聊天室清單。 |
| `wait_for_new_messages` | 最多等待 300 秒，接收新進訊息。 |
| `download_media` | 把訊息附件存到本機並回傳路徑。 |

## 監看指定聊天室

監看程式以唯讀方式讀取常駐程式的本機資料庫，從現有紀錄之後開始，把指定聊天室的新訊息送到你的 webhook。每一批包含聊天室名稱、發話人名稱、訊息文字、附件名稱，以及你自己的回覆作為脈絡。請選擇有權接收這些訊息的目的地。

建立 `~/.config/lineworks-mcp/config.json`，填入你管理的 webhook，以及從 `list_chats` 查到的聊天室編號。以下是範例值。

```json
{
  "watch": {
    "chats": [101],
    "webhook_url": "https://example.invalid/events",
    "short_reply_patterns": ["ok(?:ay)?"]
  }
}
```

webhook 網址可能含金鑰，請把檔案設成只有你能讀：`chmod 600 ~/.config/lineworks-mcp/config.json`。

要監看所有聊天室，請設定 `"chats": "all"`。不想監看的聊天室列在 `"exclude_chats": [102, 103]`，這個設定也能搭配聊天室清單使用。背景服務只會即時追蹤約 20 個最近有動靜的聊天室，其他聊天室要等下次同步才會收到，所以監看所有聊天室時請用 `--keep-alive` 安裝背景服務。

在套件目錄執行以下指令。

```sh
node bin/lineworks-mcp.mjs watch run --dry-run
node bin/lineworks-mcp.mjs watch run --once
node bin/lineworks-mcp.mjs watch install
node bin/lineworks-mcp.mjs watch uninstall
```

`--dry-run` 只列出待送的批次，不儲存也不送出。要設定起點時，請在資料庫已記錄帳號後執行一次 `--once`，之後每次輪詢都會找新存入的訊息。想在前景監看可執行 `watch run`。安裝指令在 macOS 用 launchd、在 Linux 用 systemd 使用者服務登記監看程式。移動 Node 或套件後請重新安裝。macOS 的紀錄在 `~/Library/Logs/lineworks-mcp-watch.log`，Linux 請用 `journalctl --user -u io.github.s950329.lineworks-mcp.watch.service`。

監看程式預設每 20 秒輪詢一次。聊天室安靜 90 秒，或累積滿 300 秒，就會送出該批。超過 10 分鐘的訊息會略過。送出失敗時會用同一個批次編號重試 30 分鐘，同一聊天室內的順序不變，接收端可以用 `batch_id` 辨認重送。送出前已記錄為收回的訊息會從該批移除。這些數值可以在 `watch` 底下用 `poll_seconds`、`quiet_seconds`、`max_wait_seconds`、`max_age_minutes` 和 `give_up_minutes` 調整。

預設資料庫是狀態目錄下的 `lineworks.db`。監看程式的佇列存在該目錄的 `watch/state.json`，送出結果寫在 `watch/deliveries.jsonl`。自訂設定檔請設定 `LW_CONFIG`，指定既有資料庫請設定 `LW_DB_PATH`。安裝服務時請帶和常駐程式相同的環境變數。

## 試用訊息過濾

在專案根目錄使用 Node.js 24 執行 `node --test`。測試只使用範例訊息，可離線執行。

從[過濾模組](../src/filter-message-batch.mjs)匯入 `filterMessageBatch(batch, watch)`。每次傳入一個聊天室的批次，其中的 `messages` 陣列包含每則訊息的 `from_me`（是否為本人發送）、`text`（文字）和 `media_type`（純文字填空字串，附件則填入類型，例如 `file`）。

預設保留短回覆。若要略過「OK」或「okay」，可傳入以下設定。

```json
{ "short_reply_patterns": ["ok(?:ay)?"] }
```

比對時會去除來訊前後的空白，整段文字都符合才略過，英文不分大小寫。「OK, which day?」會保留。附件一律保留，即使說明是空白或符合過濾條件。沒有附件的空白來訊會略過。

只要還有一則來訊，函式就會依原順序回傳保留的訊息，也會保留你在這批對話中的回覆，方便理解上下文。整批沒有留下任何來訊時回傳 `null`。
