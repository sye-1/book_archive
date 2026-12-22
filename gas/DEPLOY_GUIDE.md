# Google Apps Script 무료 중계 서버 설정 안내

Firebase **Spark(무료)** 요금제를 유지하면서 국립중앙도서관·YES24 API 키를 GitHub와 브라우저에 노출하지 않기 위한 설정 순서입니다.

## 1. Apps Script 프로젝트 만들기
1. [Google Apps Script](https://script.google.com)에 접속해 **새 프로젝트**를 만듭니다.
2. 기본 `Code.gs` 내용을 모두 지우고, 이 저장소의 `/gas/Code.gs` 내용을 그대로 붙여넣고 저장합니다.

## 2. 스크립트 속성에 API 키 등록 (GitHub·코드에 입력 금지)
1. 왼쪽 메뉴 **프로젝트 설정(톱니바퀴)** → 아래쪽 **스크립트 속성** → **스크립트 속성 추가**.
2. 아래 두 항목을 정확히 입력하고 저장합니다.
   - `NL_API_KEY` : 국립중앙도서관 Open API 인증키
   - `YES24_API_KEY` : YES24 Developers 포털 API Key
3. 편집기 상단에서 `testSearchConfig` 함수를 선택해 **실행**하면, 키 값 자체는 출력하지 않고 등록 여부만 로그로 확인할 수 있습니다.

## 3. 웹 앱 배포
1. 오른쪽 위 **배포 → 새 배포** 클릭.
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
- **분당 호출 제한**: 30회 (캐시 여부와 무관하게 연속 스팸 차단)
- **일일 외부 API 호출 제한**: 1,000회 (한국시간 자정 초기화, 캐시된 검색 결과는 차감하지 않음)
- **검색 결과 캐시**: 6시간 (`CacheService` 최대값 21,600초)

## 6. 코드 수정 시 주의사항
- `Code.gs`를 나중에 수정하면 **배포 → 배포 관리 → 연필 아이콘 → 버전: 새 버전 → 배포**를 해야 기존 `/exec` URL에 반영됩니다.
- Google Apps Script `doGet`/`doPost`는 요청자 IP를 제공하지 않으므로 IP별 차단은 불가능합니다. 위 전역 한도·캐시·프런트엔드 쿨다운(1.5초)으로 무료 할당량을 보호합니다.
