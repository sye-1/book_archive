# Google Apps Script 무료 중계 서버 설정 안내

Firebase **Spark(무료)** 요금제를 유지하면서 국립중앙도서관·YES24 API 키를 GitHub와 브라우저에 노출하지 않기 위한 설정 순서입니다.

## 1. Apps Script 프로젝트 만들기
1. [Google Apps Script](https://script.google.com)에 접속해 **새 프로젝트**를 만듭니다.
2. 기본 `Code.gs` 내용을 모두 지우고, 이 저장소의 `/gas/Code.gs` 내용을 그대로 붙여넣고 저장합니다.

## 2. 스크립트 속성에 API 키 등록 (GitHub·코드에 입력 금지)
1. 왼쪽 메뉴 **프로젝트 설정(톱니바퀴)** → 아래쪽 **스크립트 속성** → **스크립트 속성 추가**.
2. 아래 항목을 정확히 입력하고 저장합니다.
   - `NL_API_KEY` : 국립중앙도서관 Open API 인증키 (필수)
   - `YES24_API_KEY` : YES24 Developers 포털 API Key (필수)
   - `GEMINI_API_KEY` : **결제 계정이 연결되지 않은** Google AI Studio 무료 프로젝트 API Key (선택 — 미등록 또는 한도 초과 시 기존 규칙 기반 키워드로 자동 전환)
   - `GEMINI_MODEL` : 선택 입력 (`gemini-helium` 기본값, 경량 대체 `gemini-3.5-flash-lite`만 허용)
3. 편집기 상단에서 아래 함수를 실행해 키 값 노출 없이 상태를 확인할 수 있습니다.
   - `testSearchConfig` : 3개 API 키 등록 여부, 활성 모델, 일일 호출 수 확인
   - `checkGeminiStatus` : Gemini 무료 모델의 실제 응답 가능 여부(200/429/403/404) 확인

## 3. 웹 앱 배포
1. 오른쪽 위 **배포 → 새 배포** 클릭. (이미 배포된 프로젝트는 **배포 관리 → 연필 아이콘 → 버전: 새 버전 → 배포**로 업데이트)
2. 유형 선택(톱니바퀴) → **웹 앱** 선택.
3. 설정:
   - **다음 사용자 권한으로 실행**: `나` (본인 Google 계정)
   - **액세스 권한**: `모든 사용자` (GitHub Pages에서 호출하기 위해 필요)
4. **배포**를 누르고 권한 승인 후 표시되는 **웹 앱 URL**(`https://script.google.com/macros/s/.../exec`)을 복사합니다.
   - `/dev` 주소가 아니라 반드시 `/exec` 주소를 사용하세요.

## 4. `index.html`에 웹 앱 URL 연결
1. `/index.html`에서 `const GAS_SEARCH_URL = "";` 부분을 찾아 복사한 `/exec` URL을 입력합니다.
   ```js
   const GAS_SEARCH_URL = "https://script.google.com/macros/s/여기에_배포_ID/exec";
   ```
2. 기존 `index.html`의 `firebaseConfig`와 Firestore CRUD 코드는 건드리지 않습니다.

## 5. 적용된 무료 보호 설정
- **도서 API 호출 제한**: 분당 30회 / 일일 1,000회 (한국시간 자정 초기화, 캐시된 결과는 차감하지 않음)
- **Gemini AI 안전 제한**: 분당 10회 / 일일 250회 (결제 미연결 무료 키 사용 시 초과하면 자동 과금 없이 429 반환 후 규칙 기반 키워드로 전환)
- **캐시**: 검색 결과 및 ISBN별 AI 키워드 결과 모두 6시간 (`CacheService` 최대값 21,600초)
- **상태 조회**: 웹 앱 URL에 `{"mode":"status","query":"check"}` POST 요청 시 키 노출 및 Gemini 호출 없이 설정 여부·모델·일일 사용량을 확인할 수 있습니다.

## 6. 코드 수정 시 주의사항
- `Code.gs`를 나중에 수정하면 **배포 → 배포 관리 → 연필 아이콘 → 버전: 새 버전 → 배포**를 해야 기존 `/exec` URL에 반영됩니다.
- Google Apps Script `doGet`/`doPost`는 요청자 IP를 제공하지 않으므로 IP별 차단은 불가능합니다. 위 전역 한도·캐시·프런트엔드 쿨다운(1.5초)으로 무료 할당량을 보호합니다.
- 무료 구간에서 Google AI Studio에 결제 계정을 연결하지 않으면 초과 사용 시 유료로 자동 전환되지 않습니다.
