# 짓다 데스크톱

`desktop-electron` 셸을 바탕으로 한 짓다 데스크톱 앱입니다. 화면은 `packages/app`을 그대로 쓰고, opencode 서버 대신 pi를 품은 `packages/jitda-agentd`를 사이드카로 띄웁니다.

## 개발

```bash
bun install
JITDA_LLM_KEY=<팀 키> bun run --cwd packages/jitda-desktop dev
```

`predev`가 `jitda-agentd`를 단일 실행 파일로 컴파일해 `resources/jitda-agentd`에 둡니다.

| 환경 변수 | 기본값 | 설명 |
| --- | --- | --- |
| `JITDA_LLM_KEY` | 없음 | 짓다 게이트웨이 팀 키 |
| `JITDA_LLM_BASE_URL` | `https://hackathon.jitda.io/llm/v1` | 게이트웨이 주소 |
| `JITDA_LLM_API` | `openai-responses` | pi API 종류 |
| `JITDA_LLM_MODEL` | `jitda-chat` | 모델 별칭 |
| `JITDA_HOME` | `~/.jitda` | 세션·pi 설정 저장 위치 |

가짜 LLM으로 화면을 확인하려면 `bun packages/jitda-agentd/test/fake-llm.ts`를 띄우고 `JITDA_LLM_BASE_URL=http://localhost:4999/v1 JITDA_LLM_API=openai-completions JITDA_LLM_KEY=test JITDA_LLM_REASONING=false`로 실행합니다.
