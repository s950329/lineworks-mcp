# lineworks-mcp

[English](../README.md) · [繁體中文](README.zh-TW.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

lineworks-mcp는 본인 계정으로 기존 LINE WORKS 대화방을 이용하기 위한 비공식 프로젝트입니다. 브라우저 창에서 한 번 로그인하면 로컬 백그라운드 프로그램이 연결을 유지하고, 메시지를 내 컴퓨터에 저장하며, AI 어시스턴트에 대화용 도구를 제공합니다. 선택 사항인 감시 프로그램을 사용하면 지정한 대화방의 새 메시지를 웹훅으로 전달할 수 있습니다.

이 프로젝트는 LINE WORKS가 만든 것이 아니며 LINE WORKS와 관련이 없습니다. 공개 API가 아니라 LINE WORKS 웹 버전과 같은 엔드포인트를 사용하므로 서비스가 바뀌면 작동하지 않을 수 있습니다. 계정을 연결하기 전에 아래의 면책 조항을 읽어 주세요.

[Glama](https://glama.ai/mcp/servers/s950329/lineworks-mcp)에도 등록되어 있습니다.

## 면책 조항

- 이 프로젝트는 LINE WORKS의 허락을 받지 않았습니다. [LINE WORKS 플랫폼 이용약관](https://line-works.com/terms/platform/)(일본어) 제10조는 허락 없이 관련 서비스를 만들거나 배포하는 행위와 데이터를 수집하거나 추출하는 행위를 제한합니다. 이 프로젝트를 사용하면 약관 위반으로 판단될 수 있습니다.
- 제20조에 따라 약관을 위반하면 이용이 정지되거나 계약이 해지될 수 있으며, 저장된 데이터를 잃을 수 있습니다. 본인 계정뿐 아니라 조직의 계약 전체에 영향을 줄 수 있습니다.
- 조직에서 제공한 계정이라면 먼저 관리자의 허락을 받으세요. 메시지는 내 컴퓨터에 저장되며, 어시스턴트가 읽은 내용은 사용 중인 AI 서비스로 전송됩니다.
- 이 소프트웨어는 [MIT 라이선스](../LICENSE)에 따라 어떠한 보증도 없이 있는 그대로 제공됩니다. 사용에 따른 책임은 사용자에게 있습니다.

## 빠른 시작

Node.js 24와 Google Chrome을 설치한 다음 명령 하나를 실행하세요. `claude-code`는 사용하는 어시스턴트로 바꾸세요.

```sh
npx lineworks-mcp init claude-code
```

이 명령은 패키지를 `~/.local/share/lineworks-mcp`에 설치하고 어시스턴트에 등록합니다. 이어서 LINE WORKS에 로그인할 브라우저 창을 열고, 컴퓨터에 로그인할 때 데몬이 시작되도록 설정한 뒤 연결을 확인합니다. 직접 해야 하는 일은 로그인뿐입니다. 끝나면 어시스턴트를 다시 여세요.

실패하면 어느 단계에서 멈췄는지 알려 줍니다. 같은 명령을 다시 실행하면 완료된 단계는 유지한 채 이어서 진행합니다. `--read-only`를 붙이면 메시지 전송, 반응, 읽음 표시를 막을 수 있습니다. 감시 프로그램은 따로 설정합니다. 아래 설명을 참고하세요.

이 페이지의 나머지 부분은 직접 설정하거나 소스 코드에서 사용할 때를 위해 각 단계를 설명합니다.

## AI 어시스턴트에 연결하기

Node.js 24를 설치한 다음 소스 코드의 루트 디렉터리에서 아래 명령을 실행하세요. 다음은 Claude Code의 예입니다. 첫 번째 setup 명령은 변경 내용을 보여 주고, 두 번째 명령은 사용자 설정에 서버를 등록합니다. 등록 후 어시스턴트를 다시 여세요.

```sh
npm ci
node bin/lineworks-mcp.mjs setup claude-code --dry-run
node bin/lineworks-mcp.mjs setup claude-code
```

npm으로 설치할 수도 있습니다. `npm install -g lineworks-mcp`를 실행하세요. 그런 다음 이 페이지의 모든 명령에서 `node bin/lineworks-mcp.mjs` 대신 `lineworks-mcp`를 사용하세요.

대상은 `claude-code`, `claude-desktop`, `codex`, `gemini`, `cursor`, `vscode`, `windsurf`, `opencode` 중에서 선택할 수 있습니다. 사용할 어시스턴트를 먼저 설치하세요. Claude Desktop 설정은 macOS에서만 지원합니다. Linux에서는 `claude-code`를 사용하세요.

setup은 `lineworks-mcp`라는 이름으로 등록합니다. 소스 코드나 Node 실행 파일을 옮긴 뒤 이름이 충돌하면 기존 `lineworks-mcp` 항목을 확인한 후 제거하고 setup을 다시 실행하세요. Claude Code에서는 `claude mcp remove --scope user lineworks-mcp`로 제거할 수 있습니다.

lineworks-mcp는 macOS와 Linux를 지원하며, Windows는 아직 지원하지 않습니다.

## 로그인하고 백그라운드 프로그램 시작하기

소스 코드의 루트 디렉터리에서 `login`을 실행하면 브라우저 창이 열립니다. 2단계 인증을 포함해 그 창에서 로그인하세요. 로그인이 끝나면 브라우저가 닫히고, 로그인 정보는 macOS에서는 키체인, Linux에서는 Secret Service에 저장됩니다. 브라우저 데이터는 디스크에 남지 않습니다. Google Chrome이 설치되어 있으면 Chrome을 사용합니다. 설치되어 있지 않으면 먼저 `npx playwright install chromium`을 실행하세요.

```sh
node bin/lineworks-mcp.mjs login
node bin/lineworks-mcp.mjs daemon install
```

백그라운드 프로그램은 컴퓨터에 로그인할 때 시작되고, 멈추면 자동으로 다시 시작됩니다. macOS에서는 launchd, Linux에서는 systemd 사용자 서비스를 사용합니다. 먼저 포그라운드에서 사용해 보려면 `node bin/lineworks-mcp.mjs daemon`을 실행하세요. 서비스를 제거하려면 `daemon uninstall`을 실행하세요.

설치할 때 두 가지 옵션으로 동작을 바꿀 수 있습니다. 다시 설치할 때 지정하지 않으면 현재 설정이 유지됩니다.

- `--read-only`는 메시지 전송, 반응, 읽음 표시를 막습니다. `--allow-send`로 해제할 수 있습니다.
- `--keep-alive`는 5분마다 동기화하여 대화가 없어도 24시간 뒤에 로그인이 만료되지 않게 합니다. `--no-keep-alive`로 끌 수 있습니다. 기본값은 꺼짐이며, 이때 백그라운드 프로그램은 실시간 이벤트를 받거나 사용자가 요청할 때만 LINE WORKS에 연결합니다.

로그인이 만료되면 `login`을 다시 실행하세요. 백그라운드 프로그램은 다시 시작하지 않아도 5분 안에 새 로그인을 사용합니다. 만료 알림을 받으려면 설정 파일에 `alert_webhook_url`을 지정하세요. 지정하지 않으면 `watch.webhook_url`로 보냅니다. 알림은 최대 6시간에 한 번 보냅니다.

로그인할 때 계정이 사용하는 실시간 알림 서버를 기록합니다. 감지하지 못한 경우 웹 버전이 `/wmqtt`에 연결할 때 사용하는 호스트 이름(예: `example.worksmobile.com`)을 설정 파일의 `push_host`에 지정하고 다시 로그인하세요.

## 연결 상태 확인하기

`node bin/lineworks-mcp.mjs doctor`를 실행하거나 어시스턴트에 `get_status`를 호출해 달라고 요청하세요. 두 방법 모두 같은 백그라운드 프로그램의 상태를 확인합니다. doctor는 백그라운드 서비스, 시스템 보안 저장소의 로그인 정보 유무, 감시 프로그램의 최근 전송 결과도 확인합니다. 백그라운드 프로그램이 실행 중이면 로그인한 계정, 실시간 연결 상태, 로그인 유지 설정이 표시됩니다. 연결할 수 없으면 명령이 이유를 표시하고 오류로 종료됩니다. 이 확인 과정에서 로그인하거나 세션을 연장하지 않습니다.

사용자 지정 설치에서는 `LW_STATE_DIR`와 `LW_API_PORT`로 상태 디렉터리와 포트를 지정하고, 어시스턴트가 MCP 서버를 실행할 때에도 같은 값을 전달하세요. 기본 포트는 `18765`이고, 기본 상태 디렉터리는 `~/.local/state/lineworks-mcp`입니다.

macOS에서는 로그인 정보를 키체인에 저장합니다. Linux에서는 데스크톱 세션의 Secret Service를 사용하며 `secret-tool`(Debian과 Ubuntu에서는 `libsecret-tools` 패키지)과 `gnome-keyring` 같은 서비스가 필요합니다. 로그인 정보 유무를 확인할 때는 `gdbus`도 사용합니다. 다른 서비스 이름으로 저장하려면 `LW_KEYCHAIN_SERVICE`를 설정하고 `login`, `daemon install`, `doctor`에서 같은 값을 사용하세요.

도구가 반환한 정보는 어시스턴트에서 선택한 AI 서비스에 전달됩니다. 계정이나 대화 정보를 공유하기 전에 조직의 정책을 확인하세요. [어시스턴트 사용 지침](../skills/lineworks/SKILL.md) · [MIT 라이선스](../LICENSE)

## 대화 도구

다음 도구는 어시스턴트에 `lineworks-mcp`라는 이름으로 표시됩니다. 예를 들어 `list_chats`로 대화방 번호를 찾은 다음 그 번호로 `get_messages`를 사용합니다.

| 도구 | 기능 |
| --- | --- |
| `get_status` | 계정, 읽기 전용 모드, 로그인 유지, 실시간 연결, 로컬 데이터 상태를 확인합니다. |
| `list_chats` | 대화방, 최신 메시지, 읽지 않은 메시지 수를 표시합니다. 이름이나 읽지 않음으로 필터링할 수 있습니다. |
| `get_chat_info` | 대화방의 세부 정보와 구성원을 표시합니다. |
| `get_messages` | 메시지를 시간순으로 한 페이지 읽습니다. `before_message_no`로 이전 메시지를 읽을 수 있습니다. |
| `get_unread_messages` | 다른 사람이 보낸 읽지 않은 메시지를 대화방별로 읽습니다. |
| `search_messages` | 모든 대화방 또는 한 대화방에서 키워드로 검색합니다. |
| `search_contacts` | 이름, 부서, 이메일로 연락처를 찾습니다. |
| `send_message` | `dry_run: true`로 미리 보거나, 승인된 텍스트를 대화방에 보냅니다. 메시지를 인용할 수도 있습니다. |
| `react_message` | 메시지에 반응을 추가하거나 취소합니다. |
| `mark_as_read` | 지정한 메시지 또는 최신 메시지까지 읽음으로 표시합니다. |
| `sync_now` | 증분 동기화 또는 전체 대화방 목록 다시 가져오기를 요청합니다. |
| `wait_for_new_messages` | 새 메시지를 최대 300초 동안 기다립니다. |
| `download_media` | 메시지 첨부 파일을 로컬에 저장하고 경로를 반환합니다. |

## 지정한 대화방 감시하기

감시 프로그램은 백그라운드 프로그램의 로컬 데이터베이스를 읽기 전용으로 읽고, 기존 기록 이후에 들어온 지정 대화방의 새 메시지를 웹훅으로 보냅니다. 각 묶음에는 대화방 이름, 보낸 사람 이름, 메시지 본문, 첨부 파일 이름, 맥락을 위한 내 답장이 포함됩니다. 이 메시지를 받을 권한이 있는 대상을 선택하세요.

`~/.config/lineworks-mcp/config.json`을 만들고 직접 관리하는 웹훅과 `list_chats`로 찾은 대화방 번호를 지정하세요. 다음은 예시 값입니다.

```json
{
  "watch": {
    "chats": [101],
    "webhook_url": "https://example.invalid/events",
    "short_reply_patterns": ["ok(?:ay)?"]
  }
}
```

웹훅 URL에 키가 들어갈 수 있으므로 본인만 읽을 수 있게 설정하세요: `chmod 600 ~/.config/lineworks-mcp/config.json`.

모든 대화방을 감시하려면 `"chats": "all"`로 설정하세요. 감시하지 않을 대화방은 `"exclude_chats": [102, 103]`에 적습니다. 이 설정은 대화방 목록과 함께 쓸 수도 있습니다. 데몬은 최근 활동이 있는 약 20개 대화방만 실시간으로 따라가고 나머지는 다음 동기화 때 가져옵니다. 모든 대화방을 감시할 때는 데몬을 `--keep-alive`로 설치하세요.

패키지 디렉터리에서 다음 명령을 실행하세요.

```sh
node bin/lineworks-mcp.mjs watch run --dry-run
node bin/lineworks-mcp.mjs watch run --once
node bin/lineworks-mcp.mjs watch install
node bin/lineworks-mcp.mjs watch uninstall
```

`--dry-run`은 보낼 묶음을 표시할 뿐 저장하거나 보내지 않습니다. 시작 지점을 정하려면 데이터베이스에 계정이 기록된 뒤 `--once`를 한 번 실행하세요. 이후 폴링에서는 새로 저장된 메시지를 찾습니다. 포그라운드에서 감시하려면 `watch run`을 사용하세요. 설치하면 macOS에서는 launchd, Linux에서는 systemd 사용자 서비스에 등록됩니다. Node나 패키지를 옮긴 뒤에는 다시 설치하세요. 로그는 macOS에서는 `~/Library/Logs/lineworks-mcp-watch.log`, Linux에서는 `journalctl --user -u io.github.s950329.lineworks-mcp.watch.service`로 확인합니다.

기본적으로 20초마다 폴링합니다. 대화방에 90초 동안 메시지가 없거나 총 300초가 지나면 묶음을 보냅니다. 10분보다 오래된 메시지는 건너뜁니다. 전송에 실패하면 같은 묶음 ID로 30분 동안 다시 시도하며, 대화방 안의 순서는 유지됩니다. 받는 쪽은 `batch_id`로 재전송을 구분할 수 있습니다. 전송 전에 취소된 것으로 기록된 메시지는 묶음에서 제외됩니다. 이 값들은 `watch` 아래의 `poll_seconds`, `quiet_seconds`, `max_wait_seconds`, `max_age_minutes`, `give_up_minutes`로 바꿀 수 있습니다.

기본 데이터베이스는 상태 디렉터리의 `lineworks.db`입니다. 감시 프로그램은 대기열을 같은 디렉터리의 `watch/state.json`에 저장하고 전송 결과를 `watch/deliveries.jsonl`에 기록합니다. 설정 파일을 바꾸려면 `LW_CONFIG`, 기존 데이터베이스를 사용하려면 `LW_DB_PATH`를 설정하세요. 서비스는 백그라운드 프로그램과 같은 환경 변수로 설치하세요.

## 메시지 필터 사용하기

프로젝트 루트에서 Node.js 24로 `node --test`를 실행하세요. 테스트는 예시 메시지를 사용하며 오프라인에서 실행할 수 있습니다.

[필터 모듈](../src/filter-message-batch.mjs)에서 `filterMessageBatch(batch, watch)`를 가져옵니다. 한 번에 대화방 하나의 메시지 묶음을 전달합니다. `messages` 배열의 각 메시지에는 `from_me`(내가 보냈는지 여부), `text`(본문), `media_type`(텍스트만 있으면 빈 문자열, 첨부 파일이 있으면 `file` 등의 유형)을 지정합니다.

기본 설정에서는 짧은 답장도 유지합니다. “OK”나 “okay”를 제외하려면 다음 설정을 전달하세요.

```json
{ "short_reply_patterns": ["ok(?:ay)?"] }
```

받은 메시지의 앞뒤 공백을 제거한 뒤 대소문자를 구분하지 않고 본문 전체를 비교합니다. “OK, which day?”는 그대로 남습니다. 첨부 파일은 설명이 비어 있거나 패턴과 일치해도 유지합니다. 첨부 파일 없이 공백만 있는 수신 메시지는 제외합니다.

받은 메시지가 하나라도 남으면 내가 보낸 답장을 포함해 원래 순서대로 메시지 묶음을 반환합니다. 남은 수신 메시지가 없으면 `null`을 반환합니다.
