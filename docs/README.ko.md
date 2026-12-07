# lineworks-mcp

[English](../README.md) · [繁體中文](README.zh-TW.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

lineworks-mcp는 본인 계정으로 기존 LINE WORKS 대화방을 이용하기 위한 비공식 프로젝트입니다. 이 미리 보기 버전에서는 AI 어시스턴트 등록, MCP 도구 `get_status`를 통한 상태 확인, 로컬 메시지 필터를 사용할 수 있습니다. 계정 연결 서비스와 실제 대화방의 메시지 수신·발신 기능은 개발 중입니다.

## AI 어시스턴트에 연결하기

Node.js 24를 설치한 다음 소스 코드의 루트 디렉터리에서 아래 명령을 실행하세요. 다음은 Cursor의 예입니다. 첫 번째 setup 명령은 변경 내용을 보여 주고, 두 번째 명령은 사용자 설정에 서버를 등록합니다. 등록 후 어시스턴트를 다시 여세요.

```sh
npm ci
node bin/lineworks-mcp.mjs setup cursor --dry-run
node bin/lineworks-mcp.mjs setup cursor
```

대상은 `claude-code`, `claude-desktop`, `codex`, `gemini`, `cursor`, `vscode`, `windsurf`, `opencode` 중에서 선택할 수 있습니다. 사용할 어시스턴트를 먼저 설치하세요. Claude Desktop 설정은 macOS에서만 지원합니다. Linux에서는 `claude-code`를 사용하세요.

미리 보기 버전의 등록 이름은 `lineworks-mcp-preview`입니다. 소스 코드나 Node 실행 파일을 옮긴 뒤 이름이 충돌하면 기존 항목이 이 미리 보기 버전을 가리키는지 확인한 후 해당 항목을 제거하고 setup을 다시 실행하세요. Claude Code에서는 `claude mcp remove --scope user lineworks-mcp-preview`로 확인한 항목을 제거할 수 있습니다.

이 미리 보기 버전은 macOS와 Linux를 지원하며, Windows는 아직 지원하지 않습니다. 업무용 계정을 연결하기 전에 조직에 적용되는 서비스 약관을 확인하세요. [LINE WORKS 서비스 약관](https://line-works.com/en/app/terms/)

## 연결 상태 확인하기

`npm run doctor`를 실행하거나 어시스턴트에 `get_status`를 호출해 달라고 요청하세요. 두 방법 모두 로컬 백그라운드 서비스의 상태를 확인합니다. 호환되는 서비스가 실행 중이면 로그인한 계정, 실시간 연결 상태, 로그인 유지 설정이 표시됩니다. 서비스에 연결할 수 없으면 명령이 이유를 표시하고 오류로 종료됩니다. 이 확인 과정에서 로그인하거나 세션을 연장하지 않습니다.

사용자 지정 설치에서는 `LW_STATE_DIR`와 `LW_API_PORT`로 상태 디렉터리와 포트를 지정하고, 어시스턴트가 MCP 서버를 실행할 때에도 같은 값을 전달하세요. 기본 포트는 `18765`이고, 기본 상태 디렉터리는 `~/.local/state/lineworks-mcp`입니다.

도구가 반환한 정보는 어시스턴트에서 선택한 AI 서비스에 전달됩니다. 계정이나 대화 정보를 공유하기 전에 조직의 정책을 확인하세요. [어시스턴트 사용 지침](../skills/lineworks/SKILL.md) · [MIT 라이선스](../LICENSE)

## 메시지 필터 사용하기

프로젝트 루트에서 Node.js 24로 `node --test`를 실행하세요. 테스트는 예시 메시지를 사용하며 오프라인에서 실행할 수 있습니다.

[필터 모듈](../src/filter-message-batch.mjs)에서 `filterMessageBatch(batch, watch)`를 가져옵니다. 한 번에 대화방 하나의 메시지 묶음을 전달합니다. `messages` 배열의 각 메시지에는 `from_me`(내가 보냈는지 여부), `text`(본문), `media_type`(텍스트만 있으면 빈 문자열, 첨부 파일이 있으면 `file` 등의 유형)을 지정합니다.

기본 설정에서는 짧은 답장도 유지합니다. “OK”나 “okay”를 제외하려면 다음 설정을 전달하세요.

```json
{ "short_reply_patterns": ["ok(?:ay)?"] }
```

받은 메시지의 앞뒤 공백을 제거한 뒤 대소문자를 구분하지 않고 본문 전체를 비교합니다. “OK, which day?”는 그대로 남습니다. 첨부 파일은 설명이 비어 있거나 패턴과 일치해도 유지합니다. 첨부 파일 없이 공백만 있는 수신 메시지는 제외합니다.

받은 메시지가 하나라도 남으면 내가 보낸 답장을 포함해 원래 순서대로 메시지 묶음을 반환합니다. 남은 수신 메시지가 없으면 `null`을 반환합니다.
