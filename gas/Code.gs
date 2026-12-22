/**
 * 책 사이의 길 - 도서 정보 자동 검색 중계 서버 (Google Apps Script)
 *
 * 필수 스크립트 속성 (프로젝트 설정 > 스크립트 속성):
 *   - NL_API_KEY    : 국립중앙도서관 ISBN 서지정보 Open API 인증키
 *   - YES24_API_KEY : YES24 Open API Key (https://apis.yes24.com)
 * 선택 스크립트 속성 (AI 문맥 키워드 분석 — 무료 구간 전용):
 *   - GEMINI_API_KEY : Google AI Studio 무료 프로젝트 API Key (미등록 시 규칙 기반 자동 사용)
 *   - GEMINI_MODEL   : gemini-helium (기본) 또는 gemini-3.5-flash-lite
 *
 * 무료 할당량 보호 설정:
 *   - 도서 API 분당 요청 제한 : 30회 / 일일 1,000회 (한국시간 자정 초기화)
 *   - Gemini AI 분당 안전 제한 : 10회 / 일일 250회 (결제 미연결 무료 키 전용, 초과 시 규칙 기반 전환)
 *   - 검색 결과 및 ISBN별 AI 키워드 캐시 : 6시간 (21,600초, CacheService 최대값)
 *
 * 주의:
 *   - 코드나 GitHub에 실제 API 키를 절대 입력하지 마세요.
 *   - 코드 수정 후에는 반드시 [배포 > 배포 관리 > 새 버전]으로 재배포해야 반영됩니다.
 */

var CONFIG = {
  NL_SEOJI_URL: 'https://www.nl.go.kr/seoji/SearchApi.do',
  YES24_BASE_URL: 'https://apis.yes24.com/v1',
  GEMINI_API_URL: 'https://generativelanguage.googleapis.com/v1beta/interactions',
  GEMINI_MODEL: 'gemini-helium',
  GEMINI_FREE_MODELS: ['gemini-helium', 'gemini-3.5-flash-lite'],
  RATE_LIMIT_PER_MIN: 30,
  RATE_LIMIT_PER_DAY: 1000,
  AI_RATE_LIMIT_PER_MIN: 10,
  AI_RATE_LIMIT_PER_DAY: 250,
  CACHE_TTL_SECONDS: 21600, // 6시간
  AI_CACHE_TTL_SECONDS: 21600, // 6시간
  TIMEZONE: 'Asia/Seoul',
  MAX_RESULTS: 15,
  MAX_QUERY_LENGTH: 100,
  DAILY_PROP_KEY: 'RATE_LIMIT_DAILY_STATE',
  AI_DAILY_PROP_KEY: 'AI_RATE_LIMIT_DAILY_STATE',
};

// 기존 웹앱(index.html)의 분류 체계
var TOPICS = [
  '일상',
  '판타지·모험',
  '추리·미스터리',
  '역사',
  '스포츠',
  '로맨스',
  '사회',
  '동물',
  'SF',
];

/* ===== 웹 앱 진입점 ===== */
function doGet(e) {
  var params = (e && e.parameter) ? e.parameter : {};
  return handleRequest_({
    mode: params.mode || '',
    query: params.query || '',
  });
}

function doPost(e) {
  var body = {};
  try {
    if (e && e.postData && e.postData.contents) {
      body = JSON.parse(e.postData.contents);
    }
  } catch (err) {
    return jsonResponse_({
      ok: false,
      error: '요청 데이터(JSON) 형식이 올바르지 않습니다.',
      code: 'INVALID_JSON',
    });
  }
  return handleRequest_({
    mode: body.mode || '',
    query: body.query || '',
    context: body.context || null,
  });
}

/* ===== 설정 확인용 (Apps Script 편집기에서 수동 실행 가능) ===== */
function testSearchConfig() {
  var props = PropertiesService.getScriptProperties();
  var hasNl = Boolean(props.getProperty('NL_API_KEY'));
  var hasYes24 = Boolean(props.getProperty('YES24_API_KEY'));
  var hasGemini = Boolean(props.getProperty('GEMINI_API_KEY'));
  var aiState = getDailyUsageState_(props, CONFIG.AI_DAILY_PROP_KEY);
  Logger.log('NL_API_KEY 등록 여부: ' + hasNl);
  Logger.log('YES24_API_KEY 등록 여부: ' + hasYes24);
  Logger.log('GEMINI_API_KEY 등록 여부: ' + hasGemini);
  Logger.log('활성 Gemini 모델(무료 허용 목록): ' + getGeminiModel_(props));
  Logger.log('도서 API 제한: 분당 ' + CONFIG.RATE_LIMIT_PER_MIN + ' / 일일 ' + CONFIG.RATE_LIMIT_PER_DAY);
  Logger.log('AI 안전 제한: 분당 ' + CONFIG.AI_RATE_LIMIT_PER_MIN + ' / 일일 ' + CONFIG.AI_RATE_LIMIT_PER_DAY + ' (오늘 사용: ' + aiState.count + ')');
}

/* ===== Gemini 무료 모델 상태·연결 확인 (Apps Script 편집기에서 수동 실행) ===== */
function checkGeminiStatus() {
  var props = PropertiesService.getScriptProperties();
  var geminiKey = props.getProperty('GEMINI_API_KEY') || '';
  var model = getGeminiModel_(props);
  var aiState = getDailyUsageState_(props, CONFIG.AI_DAILY_PROP_KEY);
  Logger.log('모델: ' + model + ' / 오늘 AI 호출 수: ' + aiState.count + ' / ' + CONFIG.AI_RATE_LIMIT_PER_DAY);
  if (!geminiKey) {
    Logger.log('상태: GEMINI_API_KEY 미등록 (규칙 기반 키워드 추출로 동작 중)');
    return;
  }
  try {
    var res = UrlFetchApp.fetch(CONFIG.GEMINI_API_URL, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': geminiKey },
      payload: JSON.stringify({
        model: model,
        store: false,
        input: '응답 확인용입니다. OK 한 단어만 출력하세요.',
        generation_config: { thinking_level: 'low' },
      }),
      muteHttpExceptions: true,
    });
    var code = res.getResponseCode();
    if (code >= 200 && code < 300) {
      Logger.log('상태: 정상 사용 가능 (HTTP ' + code + ', 모델: ' + model + ')');
    } else if (code === 429) {
      Logger.log('상태: 무료 한도 초과 (HTTP 429) — 현재 규칙 기반 추출로 자동 전환됩니다.');
    } else if (code === 400 || code === 403) {
      Logger.log('상태: API 키 또는 권한 확인 필요 (HTTP ' + code + ')');
    } else if (code === 404) {
      Logger.log('상태: 모델 이름 확인 필요 (HTTP 404, 모델: ' + model + ')');
    } else {
      Logger.log('상태: 응답 오류 (HTTP ' + code + ')');
    }
  } catch (err) {
    Logger.log('상태 확인 실패: ' + err);
  }
}

/* ===== 메인 요청 처리 ===== */
function handleRequest_(input) {
  try {
    var mode = cleanText_(input.mode).toLowerCase();
    var rawQuery = cleanText_(input.query);

    // 공개 상태 조회: 키 값은 노출하지 않고 Gemini 호출 없이 설정·일일 사용량만 반환
    if (mode === 'status') {
      var sProps = PropertiesService.getScriptProperties();
      var aiState = getDailyUsageState_(sProps, CONFIG.AI_DAILY_PROP_KEY);
      return jsonResponse_({
        ok: true,
        aiConfigured: Boolean(sProps.getProperty('GEMINI_API_KEY')),
        model: getGeminiModel_(sProps),
        aiModelAllowlist: CONFIG.GEMINI_FREE_MODELS,
        aiMinLimit: CONFIG.AI_RATE_LIMIT_PER_MIN,
        aiDailyUsed: aiState.count,
        aiDailyLimit: CONFIG.AI_RATE_LIMIT_PER_DAY,
        aiDailyRemaining: Math.max(0, CONFIG.AI_RATE_LIMIT_PER_DAY - aiState.count),
        cacheTtlSeconds: CONFIG.AI_CACHE_TTL_SECONDS,
        billingSafe: true,
      });
    }

    if (mode !== 'isbn' && mode !== 'title' && mode !== 'detail') {
      return jsonResponse_({
        ok: false,
        error: '검색 방식(mode)이 올바르지 않습니다. (isbn, title, detail, status)',
        code: 'INVALID_MODE',
      });
    }
    if (!rawQuery || rawQuery.length > CONFIG.MAX_QUERY_LENGTH) {
      return jsonResponse_({
        ok: false,
        error: '검색어를 1~100자로 입력해 주세요.',
        code: 'INVALID_QUERY',
      });
    }

    var query = rawQuery;
    if (mode === 'isbn' || mode === 'detail') {
      var normalized = normalizeIsbn13_(rawQuery);
      var digits = cleanIsbnDigits_(rawQuery);
      if (mode === 'detail' && !normalized) {
        return jsonResponse_({
          ok: false,
          error: '상세 조회에는 올바른 ISBN-10 또는 ISBN-13이 필요합니다.',
          code: 'INVALID_ISBN',
        });
      }
      if (mode === 'isbn' && !normalized && digits.length < 8) {
        return jsonResponse_({
          ok: false,
          error: '올바른 ISBN 번호(8자리 이상)를 입력해 주세요.',
          code: 'INVALID_ISBN',
        });
      }
      query = normalized || digits;
    }

    // 1) 분당 전체 요청 제한 (캐시 여부와 무관하게 연속 스팸 방지)
    var minLimit = checkMinuteLimit_();
    if (!minLimit.allowed) {
      return jsonResponse_({
        ok: false,
        error: '요청이 많습니다. 잠시 후 다시 시도해 주세요. (분당 ' + CONFIG.RATE_LIMIT_PER_MIN + '회 제한)',
        code: 'RATE_LIMIT_MIN',
      });
    }

    // 2) 캐시 조회 (6시간)
    var cacheKey = makeCacheKey_(mode, query);
    var cache = CacheService.getScriptCache();
    var cached = cache.get(cacheKey);
    if (cached) {
      try {
        var parsedCache = JSON.parse(cached);
        parsedCache.cached = true;
        return jsonResponse_(parsedCache);
      } catch (e) {
        // 캐시 파싱 실패 시 새로 조회
      }
    }

    // 3) 스크립트 속성에서 API 키 읽기
    var props = PropertiesService.getScriptProperties();
    var nlKey = props.getProperty('NL_API_KEY') || '';
    var yes24Key = props.getProperty('YES24_API_KEY') || '';
    var geminiKey = props.getProperty('GEMINI_API_KEY') || '';
    var geminiModel = getGeminiModel_(props);

    if (!nlKey && !yes24Key) {
      return jsonResponse_({
        ok: false,
        error: 'Apps Script 스크립트 속성에 NL_API_KEY 또는 YES24_API_KEY가 등록되지 않았습니다.',
        code: 'MISSING_KEYS',
      });
    }

    // 4) 일일 외부 API 호출 제한 (1,000회, 캐시 미스일 때만 차감)
    var dayLimit = checkAndIncrementDailyLimit_();
    if (!dayLimit.allowed) {
      return jsonResponse_({
        ok: false,
        error: '오늘 자동 검색 한도(' + CONFIG.RATE_LIMIT_PER_DAY + '회)를 초과했습니다. 내일 다시 이용하거나 직접 입력해 주세요.',
        code: 'RATE_LIMIT_DAY',
      });
    }

    // 5) 외부 API 호출
    var result;
    if (mode === 'detail') {
      result = fetchYes24DetailOnly_(yes24Key, query, input.context);
    } else {
      result = fetchBothApis_({ nlKey: nlKey, yes24Key: yes24Key, mode: mode, query: query });
    }

    if (!result.ok) {
      return jsonResponse_(result);
    }

    // 5-1) Gemini 무료 AI 키워드 분석: 한 권당 1회만 수행 (isbn 상위 1건 / 선택한 detail 1건)
    if (result.items && result.items.length > 0 && (mode === 'isbn' || mode === 'detail')) {
      enrichItemKeywordsWithAi_(result.items[0], geminiKey, geminiModel, result.warnings);
      result.items[0].needsAiKeywords = false;
      for (var xi = 1; xi < result.items.length; xi++) {
        delete result.items[xi].analysisText;
      }
    } else if (result.items && mode === 'title') {
      // 제목 검색 목록 캐시 용량 절약을 위해 상세 본문 텍스트는 제외 (선택 시 1회 조회)
      for (var ti = 0; ti < result.items.length; ti++) {
        delete result.items[ti].analysisText;
      }
    }

    // 6) 결과 캐시 저장 (CacheService 항목당 최대 100KB 제한 보호)
    try {
      var serialized = JSON.stringify(result);
      if (serialized.length < 90000) {
        cache.put(cacheKey, serialized, CONFIG.CACHE_TTL_SECONDS);
      }
    } catch (cacheErr) {
      Logger.log('Cache put skipped: ' + cacheErr);
    }

    result.cached = false;
    return jsonResponse_(result);
  } catch (err) {
    Logger.log('handleRequest_ error: ' + err);
    return jsonResponse_({
      ok: false,
      error: '도서 검색 처리 중 오류가 발생했습니다. 잠시 후 다시 시도하거나 직접 입력해 주세요.',
      code: 'INTERNAL_ERROR',
    });
  }
}

/* ===== 호출 제한 (LockService + CacheService / PropertiesService) ===== */
function checkMinuteLimit_() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    return { allowed: false };
  }
  try {
    var cache = CacheService.getScriptCache();
    var minuteBucket = Math.floor(Date.now() / 60000);
    var key = 'rl_min_' + minuteBucket;
    var count = Number(cache.get(key) || '0');
    if (count >= CONFIG.RATE_LIMIT_PER_MIN) {
      return { allowed: false };
    }
    cache.put(key, String(count + 1), 120);
    return { allowed: true };
  } finally {
    lock.releaseLock();
  }
}

function getDailyUsageState_(props, propKey) {
  var today = Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'yyyy-MM-dd');
  var raw = props.getProperty(propKey);
  var state = { day: today, count: 0 };
  if (raw) {
    try {
      var parsed = JSON.parse(raw);
      if (parsed && parsed.day === today) {
        state = { day: today, count: Number(parsed.count || 0) };
      }
    } catch (e) {
      // 초기화
    }
  }
  return state;
}

function checkAndIncrementDailyLimit_() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    return { allowed: false };
  }
  try {
    // CacheService 최대 TTL이 6시간이므로, 일일 한도는 ScriptProperties에 KST 날짜와 함께 보관
    var props = PropertiesService.getScriptProperties();
    var state = getDailyUsageState_(props, CONFIG.DAILY_PROP_KEY);
    if (state.count >= CONFIG.RATE_LIMIT_PER_DAY) {
      return { allowed: false };
    }
    state.count += 1;
    props.setProperty(CONFIG.DAILY_PROP_KEY, JSON.stringify(state));
    return { allowed: true };
  } finally {
    lock.releaseLock();
  }
}

function checkAiRateLimits_() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    return { allowed: false, reason: 'busy' };
  }
  try {
    var cache = CacheService.getScriptCache();
    var minuteBucket = Math.floor(Date.now() / 60000);
    var minKey = 'ai_rl_min_' + minuteBucket;
    var minCount = Number(cache.get(minKey) || '0');
    if (minCount >= CONFIG.AI_RATE_LIMIT_PER_MIN) {
      return { allowed: false, reason: 'ai_rate_min' };
    }
    var props = PropertiesService.getScriptProperties();
    var dayState = getDailyUsageState_(props, CONFIG.AI_DAILY_PROP_KEY);
    if (dayState.count >= CONFIG.AI_RATE_LIMIT_PER_DAY) {
      return { allowed: false, reason: 'ai_rate_day' };
    }
    cache.put(minKey, String(minCount + 1), 120);
    dayState.count += 1;
    props.setProperty(CONFIG.AI_DAILY_PROP_KEY, JSON.stringify(dayState));
    return { allowed: true };
  } finally {
    lock.releaseLock();
  }
}

function getGeminiModel_(props) {
  var raw = cleanText_((props && props.getProperty('GEMINI_MODEL')) || '');
  if (raw && CONFIG.GEMINI_FREE_MODELS.indexOf(raw) !== -1) {
    return raw;
  }
  return CONFIG.GEMINI_MODEL;
}

function makeCacheKey_(mode, query) {
  var raw = 'book_' + mode + '_' + query.toLowerCase();
  var digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, raw);
  var hex = digest
    .map(function (b) {
      var v = b < 0 ? b + 256 : b;
      return (v < 16 ? '0' : '') + v.toString(16);
    })
    .join('')
    .slice(0, 40);
  return 'bs_v5_' + hex;
}

/* ===== 외부 API 병렬 호출 (UrlFetchApp.fetchAll) ===== */
function fetchBothApis_(opts) {
  var nlKey = opts.nlKey;
  var yes24Key = opts.yes24Key;
  var mode = opts.mode;
  var query = opts.query;

  var requests = [];
  var labels = [];
  var warnings = [];

  if (nlKey) {
    requests.push({
      url: buildNlUrl_(nlKey, mode, query),
      method: 'get',
      headers: { Accept: 'application/json' },
      muteHttpExceptions: true,
    });
    labels.push('nl');
  } else {
    warnings.push('국립중앙도서관 인증키가 등록되지 않았습니다.');
  }

  if (yes24Key) {
    requests.push({
      url: buildYes24Url_(mode, query),
      method: 'get',
      headers: {
        Accept: 'application/json',
        'X-Api-Key': yes24Key,
      },
      muteHttpExceptions: true,
    });
    labels.push('yes24');
  } else {
    warnings.push('YES24 API 키가 등록되지 않았습니다.');
  }

  var responses = UrlFetchApp.fetchAll(requests);
  var nlList = [];
  var y24List = [];
  var successCount = 0;

  for (var i = 0; i < responses.length; i++) {
    var label = labels[i];
    var res = responses[i];
    var code = res.getResponseCode();
    var text = res.getContentText('UTF-8');

    if (label === 'nl') {
      if (code >= 200 && code < 300) {
        try {
          nlList = parseNlResponse_(JSON.parse(text));
          successCount += 1;
        } catch (err) {
          Logger.log('NL parse error: ' + err);
          warnings.push('국립중앙도서관 응답을 해석하지 못했습니다.');
        }
      } else {
        Logger.log('NL HTTP error: ' + code);
        warnings.push('국립중앙도서관 API 응답을 받지 못했습니다.');
      }
    } else if (label === 'yes24') {
      if (code === 429) {
        warnings.push('YES24 API 일일/초당 한도에 도달했습니다.');
      } else if (code >= 200 && code < 300) {
        try {
          var parsed = parseYes24Response_(JSON.parse(text));
          if (parsed.ok) {
            y24List = parsed.items;
            successCount += 1;
          } else {
            warnings.push('YES24 API 오류: ' + parsed.message);
          }
        } catch (err) {
          Logger.log('YES24 parse error: ' + err);
          warnings.push('YES24 응답을 해석하지 못했습니다.');
        }
      } else {
        Logger.log('YES24 HTTP error: ' + code);
        warnings.push('YES24 API 응답을 받지 못했습니다.');
      }
    }
  }

  if (successCount === 0) {
    return {
      ok: false,
      error: (warnings.join(' ') || '외부 도서 API 연결에 실패했습니다.') + ' 직접 입력해 주세요.',
      code: 'UPSTREAM_FAILED',
    };
  }

  return {
    ok: true,
    items: mergeResults_(nlList, y24List),
    warnings: warnings,
  };
}

function fetchYes24DetailOnly_(yes24Key, isbn13, context) {
  var ctx = context && typeof context === 'object' ? context : {};
  var nlStub = (ctx.subject || ctx.nlDesc || ctx.title) ? {
    source: 'nl',
    isbn: isbn13,
    isbn13: isbn13,
    title: cleanText_(ctx.title).slice(0, 200),
    author: cleanAuthorNames_(ctx.author).slice(0, 200),
    publisher: cleanText_(ctx.publisher).slice(0, 120),
    subject: cleanText_(ctx.subject).slice(0, 300),
    desc: cleanText_(ctx.nlDesc).slice(0, 1200),
    kdc: '',
    eaAddCode: '',
  } : null;

  if (!yes24Key) {
    if (nlStub) {
      return {
        ok: true,
        items: [mergeRecords_(nlStub, null)],
        warnings: ['YES24 API 키가 없어 상세 소개를 생략했습니다.'],
      };
    }
    return { ok: true, items: [], warnings: ['YES24 API 키가 없어 상세 소개를 생략했습니다.'] };
  }
  var res = UrlFetchApp.fetch(buildYes24Url_('detail', isbn13), {
    method: 'get',
    headers: {
      Accept: 'application/json',
      'X-Api-Key': yes24Key,
    },
    muteHttpExceptions: true,
  });

  var code = res.getResponseCode();
  if (code < 200 || code >= 300) {
    return {
      ok: true,
      items: nlStub ? [mergeRecords_(nlStub, null)] : [],
      warnings: ['YES24 상세 소개를 불러오지 못했습니다. 기본 정보만 채워집니다.'],
    };
  }
  try {
    var parsed = parseYes24Response_(JSON.parse(res.getContentText('UTF-8')));
    if (!parsed.ok || !parsed.items.length) {
      return { ok: true, items: nlStub ? [mergeRecords_(nlStub, null)] : [], warnings: [] };
    }
    return {
      ok: true,
      items: [mergeRecords_(nlStub, parsed.items[0])],
      warnings: [],
    };
  } catch (err) {
    Logger.log('YES24 detail parse error: ' + err);
    return { ok: true, items: nlStub ? [mergeRecords_(nlStub, null)] : [], warnings: [] };
  }
}

/* ===== 요청 URL 생성 ===== */
function buildNlUrl_(apiKey, mode, query) {
  var params = [
    'cert_key=' + encodeURIComponent(apiKey),
    'result_style=json',
    'page_no=1',
    'page_size=10',
  ];
  if (mode === 'isbn') {
    params.push('isbn=' + encodeURIComponent(cleanIsbnDigits_(query)));
  } else {
    params.push('title=' + encodeURIComponent(query));
  }
  return CONFIG.NL_SEOJI_URL + '?' + params.join('&');
}

function buildYes24Url_(mode, query) {
  if (mode === 'isbn' || mode === 'detail') {
    var isbnVal = normalizeIsbn13_(query) || cleanIsbnDigits_(query);
    return (
      CONFIG.YES24_BASE_URL +
      '/goods/itemDetail?searchType=ISBN13&query=' +
      encodeURIComponent(isbnVal) +
      '&detail=Y'
    );
  }
  return (
    CONFIG.YES24_BASE_URL +
    '/goods/itemList?query=' +
    encodeURIComponent(query) +
    '&category=BOOK&sort=RELATION&page=1&pageSize=10&detail=N'
  );
}

/* ===== 응답 파싱 ===== */
function parseNlResponse_(data) {
  var docs = data && Array.isArray(data.docs) ? data.docs : [];
  return docs.map(function (doc) {
    var rawIsbn = cleanIsbnDigits_(doc.EA_ISBN || doc.SET_ISBN || '');
    var isbn13 = normalizeIsbn13_(rawIsbn);
    var vol = cleanText_(doc.VOL);
    return {
      source: 'nl',
      isbn: isbn13 || rawIsbn,
      isbn13: isbn13,
      title: cleanText_(doc.TITLE) + (vol ? ' ' + vol : ''),
      author: cleanAuthorNames_(doc.AUTHOR),
      publisher: cleanText_(doc.PUBLISHER),
      // 책 소개 본문 텍스트가 응답에 실제 포함된 경우에만 보조 사용
      desc: cleanText_(doc.BOOK_INTRODUCTION || doc.BOOK_SUMMARY || ''),
      cover: safeHttpUrl_(doc.TITLE_URL),
      subject: cleanText_(doc.SUBJECT),
      kdc: cleanText_(doc.KDC),
      eaAddCode: cleanText_(doc.EA_ADD_CODE),
      publishDate: cleanText_(doc.REAL_PUBLISH_DATE || doc.PUBLISH_PREDATE),
    };
  });
}

function parseYes24Response_(body) {
  if (body && body.success === false) {
    return { ok: false, message: cleanText_(body.message) || 'API 요청 실패', items: [] };
  }
  var items = body && body.data && Array.isArray(body.data.items) ? body.data.items : [];
  return {
    ok: true,
    items: items.map(function (item) {
      var isbn13 = normalizeIsbn13_(item.isbn13 || item.isbn10 || '');
      var content = item.contentDetail || {};
      var intro = cleanText_(content.bookIntroduction || '');
      var summary = cleanText_(content.bookSummary || '');
      var toc = cleanText_(content.tableOfContents || '');
      var desc = intro || summary;
      return {
        source: 'yes24',
        itemId: item.itemId ? String(item.itemId) : '',
        isbn: isbn13 || cleanIsbnDigits_(item.isbn13 || item.isbn10 || ''),
        isbn13: isbn13,
        title: cleanText_(item.title),
        author: cleanAuthorNames_(item.author),
        publisher: cleanText_(item.publisher),
        goodsSortNm: cleanText_(item.goodsSortNm || item.goodsType),
        desc: desc,
        // 키워드 분석 전용 원본 텍스트 (홍보용 desc와 별도로 요약·목차까지 참고)
        analysisText: [intro, summary, toc].filter(Boolean).join(' '),
        cover: upgradeYes24Cover_(safeHttpUrl_(item.cover)),
        // YES24 본문(상품 상세) URL의 뒤 숫자(itemId)로 미리보기 뷰어 URL 생성 (storeUrl과 별도 보관)
        preview: buildYes24PreviewUrl_(item.itemId, safeHttpUrl_(item.link)),
        storeUrl: safeHttpUrl_(item.link),
        publishDate: cleanText_(item.publishDate),
      };
    }),
  };
}

/* ===== 두 API 결과 병합 (사용자 지정 우선순위) =====
 * - ISBN, 제목, 저자, 출판사 : 국립중앙도서관 우선
 * - 책 소개, 표지 이미지, 온라인 서점 URL(storeUrl) : YES24 우선
 * - preview : 실제 미리보기 URL이 제공되는 경우에만 사용 (storeUrl/link 대체 금지)
 * - 문학구분, 국가구분, 주제분류, 키워드 : 역할 분리 (주제 분류 단어는 키워드에서 제외)
 */
function mergeRecords_(nl, y24) {
  var title = (nl && nl.title) || (y24 && y24.title) || '';
  var author = cleanAuthorNames_((nl && nl.author) || (y24 && y24.author) || '');
  var publisher = (nl && nl.publisher) || (y24 && y24.publisher) || '';
  var isbn = (nl && (nl.isbn13 || nl.isbn)) || (y24 && (y24.isbn13 || y24.isbn)) || '';
  var desc = (y24 && y24.desc) || (nl && nl.desc) || '';
  var yes24Text = cleanText_((y24 && y24.analysisText) || (y24 && y24.desc) || '');
  var nlDesc = cleanText_((nl && nl.desc) || '');
  var cover = (y24 && y24.cover) || (nl && nl.cover) || '';
  var storeUrl = (y24 && y24.storeUrl) || '';
  // 실제 미리보기 URL이 제공되지 않으면 빈 값 유지 (storeUrl을 복사하지 않음)
  var preview = (y24 && y24.preview) || '';

  var taxonomy = classifyTaxonomy_({
    subject: nl ? nl.subject : '',
    kdc: nl ? nl.kdc : '',
    eaAddCode: nl ? nl.eaAddCode : '',
    goodsSortNm: y24 ? y24.goodsSortNm : '',
    title: title,
    author: author,
    publisher: publisher,
    desc: desc,
    yes24Text: yes24Text,
    nlDesc: nlDesc,
  });

  var sources = [];
  if (nl) sources.push('국립중앙도서관');
  if (y24) sources.push('YES24');

  return {
    isbn: isbn,
    isbn13: (nl && nl.isbn13) || (y24 && y24.isbn13) || '',
    title: title,
    author: author,
    publisher: publisher,
    desc: desc,
    cover: cover,
    preview: preview,
    storeUrl: storeUrl,
    genre: taxonomy.genre,
    country: taxonomy.country,
    topics: taxonomy.topics,
    keywords: taxonomy.keywords,
    keywordSource: 'rule',
    subject: nl ? cleanText_(nl.subject).slice(0, 300) : '',
    nlDesc: nl ? cleanText_(nl.desc).slice(0, 1200) : '',
    analysisText: yes24Text.slice(0, 2600),
    publishDate: (nl && nl.publishDate) || (y24 && y24.publishDate) || '',
    sources: sources,
    needsDetail: Boolean(y24 && !y24.desc && (y24.isbn13 || isbn)),
    needsAiKeywords: Boolean(isbn),
  };
}

function mergeResults_(nlList, y24List) {
  var map = {};
  var order = [];

  function makeKey(item, fallbackIdx) {
    if (item.isbn13) return 'isbn:' + item.isbn13;
    var t = normalizeKeyText_(item.title);
    var p = normalizeKeyText_(item.publisher);
    if (t) return 'tp:' + t + '|' + p;
    return 'raw:' + item.source + '_' + fallbackIdx;
  }

  for (var i = 0; i < nlList.length; i++) {
    var k1 = makeKey(nlList[i], i);
    if (!map[k1]) {
      map[k1] = { nl: nlList[i], y24: null };
      order.push(k1);
    }
  }

  for (var j = 0; j < y24List.length; j++) {
    var k2 = makeKey(y24List[j], j);
    if (map[k2]) {
      if (!map[k2].y24) map[k2].y24 = y24List[j];
    } else {
      map[k2] = { nl: null, y24: y24List[j] };
      order.push(k2);
    }
  }

  var merged = order.map(function (k) {
    return mergeRecords_(map[k].nl, map[k].y24);
  });

  // 두 API가 모두 매칭된 항목을 상단에 정렬
  merged.sort(function (a, b) {
    return b.sources.length - a.sources.length;
  });

  return merged.slice(0, CONFIG.MAX_RESULTS);
}

/* ===== Gemini 무료 AI 문맥 키워드 분석 (실패/한도 초과 시 규칙 기반 자동 전환) ===== */
function enrichItemKeywordsWithAi_(item, geminiKey, geminiModel, warnings) {
  if (!item) return item;
  item.needsAiKeywords = false;
  var isbnKey = normalizeIsbn13_(item.isbn13 || item.isbn || '');
  var cacheKey = isbnKey ? 'ai_kw_v1_' + isbnKey : '';
  var cache = CacheService.getScriptCache();

  // 1) 동일 ISBN의 AI 분석 결과 캐시 우선 확인 (중복 호출 방지)
  if (cacheKey) {
    var cachedKw = cache.get(cacheKey);
    if (cachedKw) {
      try {
        var parsedKw = JSON.parse(cachedKw);
        var cleanCached = sanitizeAiKeywords_(parsedKw, item);
        if (cleanCached.length > 0) {
          item.keywords = cleanCached;
          item.keywordSource = 'gemini-cache';
          item.needsAiKeywords = false;
          delete item.analysisText;
          delete item.nlDesc;
          return item;
        }
      } catch (e) {
        // 캐시 파싱 실패 시 재조회
      }
    }
  }

  // 2) 키 미등록 시 즉시 규칙 기반 유지
  if (!geminiKey) {
    item.keywordSource = 'rule';
    delete item.analysisText;
    delete item.nlDesc;
    return item;
  }

  // 3) 분석 가능한 본문·주제 텍스트가 전혀 없으면 호출 생략
  var hasText = Boolean(cleanText_(item.analysisText) || cleanText_(item.desc) || cleanText_(item.nlDesc) || cleanText_(item.subject));
  if (!hasText) {
    item.keywordSource = 'rule';
    delete item.analysisText;
    delete item.nlDesc;
    return item;
  }

  // 4) AI 안전 한도 확인 (분당 10회 / 일일 250회)
  var aiLimit = checkAiRateLimits_();
  if (!aiLimit.allowed) {
    if (Array.isArray(warnings)) {
      warnings.push('AI 무료 사용 한도에 도달하여 규칙 기반 키워드로 대체했습니다.');
    }
    item.keywordSource = 'rule';
    delete item.analysisText;
    delete item.nlDesc;
    return item;
  }

  // 5) Gemini API 호출
  var aiRes = analyzeKeywordsWithGemini_(item, geminiKey, geminiModel);
  if (aiRes.ok && aiRes.keywords.length > 0) {
    item.keywords = aiRes.keywords;
    item.keywordSource = 'gemini';
    item.needsAiKeywords = false;
    if (cacheKey) {
      try {
        cache.put(cacheKey, JSON.stringify(aiRes.keywords), CONFIG.AI_CACHE_TTL_SECONDS);
      } catch (cacheErr) {
        Logger.log('AI keyword cache skipped: ' + cacheErr);
      }
    }
  } else {
    item.keywordSource = 'rule';
    if (Array.isArray(warnings) && aiRes.reason === 'quota') {
      warnings.push('Gemini 무료 한도를 초과하여 규칙 기반 키워드로 대체했습니다.');
    }
  }

  delete item.analysisText;
  delete item.nlDesc;
  return item;
}

function buildGeminiKeywordPrompt_(item) {
  var yes24Text = cleanText_(item.analysisText || item.desc || '');
  var nlDesc = cleanText_(item.nlDesc || '');
  var subject = cleanText_(item.subject || '');
  var useNlDesc = nlDesc && (!yes24Text || yes24Text.length < 120) && yes24Text.indexOf(nlDesc) === -1;

  var lines = [
    '[도서 정보]',
    '제목: ' + cleanText_(item.title || ''),
    '저자(제외 대상): ' + cleanText_(item.author || ''),
    '출판사(제외 대상): ' + cleanText_(item.publisher || ''),
    '문학 구분(제외 대상): ' + (cleanText_(item.genre || '') || '미정'),
    '선택된 주제 분류(제외 대상): ' + ((item.topics && item.topics.length) ? item.topics.join(', ') : '없음'),
    '국립중앙도서관 SUBJECT: ' + (subject || '없음'),
    '',
    '[YES24 책 소개·요약·목차]',
    yes24Text ? yes24Text.slice(0, 2400) : '없음',
  ];
  if (useNlDesc) {
    lines.push('');
    lines.push('[국립중앙도서관 책 소개 (보완 자료)]');
    lines.push(nlDesc.slice(0, 1200));
  }
  return lines.join('\n');
}

function analyzeKeywordsWithGemini_(item, geminiKey, model) {
  var systemInstruction = [
    '당신은 대한민국 학교·공공 도서관의 전문 사서입니다.',
    '제공된 도서 정보(국립중앙도서관 SUBJECT, YES24 책 소개·요약·목차, 필요 시 국립중앙도서관 책 소개)만 근거로 도서관 검색에 적합한 핵심 키워드를 최대 7개 추출하세요.',
    '',
    '[분석 영역]',
    '1. 핵심 사건 및 소재 (예: 살인사건, 실종, 전쟁, 시간여행, 동물구조)',
    '2. 핵심 주제 및 가치 (예: 우정, 가족, 성장, 자유, 평등, 책임, 존중)',
    '3. 인물 및 관계 (예: 친구, 부모, 형제, 이웃)',
    '4. 갈등 및 사회적 문제 (예: 편견, 소문, 마녀사냥, 차별, 학교폭력)',
    '5. 핵심 개념 (예: 진실, 신뢰, 기억, 증언, 정체성)',
    '',
    '[작성 규칙]',
    '- 최종 키워드는 최대 7개, 개별 단어 또는 짧은 명사형 표현으로 작성하세요.',
    '- "우정과 연대" 대신 "우정", "연대"처럼 분리하세요. "트라우마와 치유" 대신 "트라우마", "치유"로 분리하세요.',
    '- 책의 실제 내용으로 뒷받침되는 개념만 사용하고, 추측·과장하지 마세요.',
    '- 작가명, 등장인물 고유 이름, 출판사명, 상 이름, "아동", "청소년", 선택된 주제 분류 단어, 홍보 상투어, 일반 명사는 제외하세요.',
    '- 의미가 비슷한 키워드는 중복하지 마세요.',
    '- 출력 전 각 후보가 사건·주제·갈등·인물 관계·도서관 검색 적합성을 충족하는지 스스로 검토하세요.',
  ].join('\n');

  var payload = {
    model: model || CONFIG.GEMINI_MODEL,
    store: false,
    system_instruction: systemInstruction,
    input: buildGeminiKeywordPrompt_(item),
    generation_config: { thinking_level: 'low' },
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: {
        type: 'object',
        properties: {
          keywords: {
            type: 'array',
            items: { type: 'string' },
          },
          reviewed: {
            type: 'boolean',
          },
        },
        required: ['keywords'],
      },
    },
  };

  try {
    var res = UrlFetchApp.fetch(CONFIG.GEMINI_API_URL, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': geminiKey },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
    });
    var code = res.getResponseCode();
    if (code === 429) {
      Logger.log('Gemini quota exceeded (HTTP 429)');
      return { ok: false, keywords: [], reason: 'quota' };
    }
    if (code < 200 || code >= 300) {
      Logger.log('Gemini HTTP error: ' + code);
      return { ok: false, keywords: [], reason: 'http_' + code };
    }

    var body = JSON.parse(res.getContentText('UTF-8'));
    var rawText = extractGeminiOutputText_(body);
    if (!rawText) {
      return { ok: false, keywords: [], reason: 'empty' };
    }
    var stripped = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    var parsed = JSON.parse(stripped);
    var arr = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.keywords) ? parsed.keywords : []);
    var cleaned = sanitizeAiKeywords_(arr, item);
    if (!cleaned.length) {
      return { ok: false, keywords: [], reason: 'filtered_empty' };
    }
    return { ok: true, keywords: cleaned, reason: 'ok' };
  } catch (err) {
    Logger.log('Gemini call error: ' + err);
    return { ok: false, keywords: [], reason: 'exception' };
  }
}

function extractGeminiOutputText_(body) {
  if (!body) return '';
  if (typeof body.output_text === 'string' && body.output_text.trim()) {
    return body.output_text.trim();
  }
  if (Array.isArray(body.steps)) {
    for (var i = body.steps.length - 1; i >= 0; i--) {
      var step = body.steps[i];
      if (step && step.type === 'model_output' && Array.isArray(step.content)) {
        var texts = [];
        for (var j = 0; j < step.content.length; j++) {
          var part = step.content[j];
          if (part && part.type === 'text' && part.text) texts.push(part.text);
        }
        if (texts.length) return texts.join('').trim();
      }
    }
  }
  return '';
}

function sanitizeAiKeywords_(rawList, item) {
  if (!Array.isArray(rawList)) return [];
  var excluded = { '아동': true, '청소년': true, '아동문학': true, '청소년문학': true };
  var topicsList = (item && Array.isArray(item.topics)) ? item.topics : [];
  for (var t = 0; t < topicsList.length; t++) {
    var tp = topicsList[t];
    var tpParts = tp.split(/[·/\s]+/).concat([tp]);
    for (var p = 0; p < tpParts.length; p++) {
      var nt = normalizeKeyText_(tpParts[p]);
      if (nt) excluded[nt] = true;
    }
  }
  var metaRaw = ((item && item.author) || '') + ' ' + ((item && item.publisher) || '');
  metaRaw.split(/[\s:,;·/()[\]]+/).forEach(function (tok) {
    var nm = normalizeKeyText_(tok);
    if (nm && nm.length >= 2) excluded[nm] = true;
  });

  var out = [];
  var seenNorms = [];
  for (var i = 0; i < rawList.length && out.length < 7; i++) {
    var raw = cleanText_(rawList[i]);
    if (!raw) continue;
    // 혹시라도 남은 "우정과 연대", "트라우마와 치유" 같은 복합 표현을 개별 명사로 분리
    var parts = raw.split(/\s*[,/·]\s*|\s*(?:및|그리고)\s*|(?<=.{2,})(?:과|와)\s+/);
    for (var k = 0; k < parts.length && out.length < 7; k++) {
      var kw = cleanText_(parts[k])
        .replace(/^#/, '')
        .replace(/^[,.;:!?'"“”‘’()[\]·]+|[,.;:!?'"“”‘’()[\]·]+$/g, '')
        .replace(/\s+/g, '');
      var norm = normalizeKeyText_(kw);
      if (!norm || norm.length < 2 || norm.length > 10) continue;
      if (excluded[norm]) continue;
      var dup = false;
      for (var r = 0; r < seenNorms.length; r++) {
        if (norm === seenNorms[r] || norm.indexOf(seenNorms[r]) !== -1 || seenNorms[r].indexOf(norm) !== -1) {
          dup = true;
          break;
        }
      }
      if (dup) continue;
      seenNorms.push(norm);
      out.push(kw);
    }
  }
  return out;
}

/* ===== 기존 웹앱 분류 체계 매핑 + 내용 근거 키워드 추출 ===== */
function classifyTaxonomy_(info) {
  var subjectText = cleanText_(info.subject);
  var combinedSubject = subjectText + ' ' + cleanText_(info.goodsSortNm);
  var primaryText = cleanText_(info.yes24Text || info.desc || '');
  var fallbackText = cleanText_(info.nlDesc || '');
  var descText = primaryText;
  // YES24 텍스트가 없거나 부족한 경우(120자 미만) 국립중앙도서관 책 소개를 보완 자료로 활용
  if (fallbackText && (!primaryText || primaryText.length < 120)) {
    if (!primaryText || primaryText.indexOf(fallbackText) === -1) {
      descText = [primaryText, fallbackText].filter(Boolean).join(' ');
    }
  }
  var titleText = cleanText_(info.title);
  var combinedAll = combinedSubject + ' ' + titleText + ' ' + descText;
  var addCode = cleanText_(info.eaAddCode).replace(/\D/g, '');
  var kdcDigits = cleanText_(info.kdc).replace(/[^0-9.]/g, '');

  // 1) 문학 구분: 국립중앙도서관 부가기호(EA_ADD_CODE) 첫째 자리 4=청소년, 7=아동
  var genre = '';
  if (addCode.length >= 1) {
    if (addCode.charAt(0) === '7') genre = '아동문학';
    else if (addCode.charAt(0) === '4') genre = '청소년문학';
  }
  if (!genre) {
    if (/아동|어린이|초등|동화|그림책/.test(combinedSubject)) genre = '아동문학';
    else if (/청소년|중학생|고등학생/.test(combinedSubject)) genre = '청소년문학';
  }

  // 2) 국가 구분: KDC 810~819=한국문학(국내문학), 820~899=외국문학(해외문학)
  var country = '';
  var kdcNum = kdcDigits ? parseFloat(kdcDigits) : NaN;
  if (!isNaN(kdcNum) && kdcNum >= 800 && kdcNum < 900) {
    if (kdcNum >= 810 && kdcNum < 820) country = '국내문학';
    else if (kdcNum >= 820 && kdcNum < 900) country = '해외문학';
  }
  if (!country) {
    if (/한국문학|한국소설|한국시|한국동화/.test(combinedSubject)) {
      country = '국내문학';
    } else if (/영미|미국|영국|일본|중국|프랑스|독일|러시아|스페인|이탈리아|외국|세계|해외/.test(combinedSubject)) {
      country = '해외문학';
    }
  }

  // 3) 주제 분류 (기존 9개 항목, 복수 선택 가능)
  var topicRules = [
    ['SF', /SF|공상\s*과학|사이언스\s*픽션|우주|로봇|인공지능|디스토피아|타임\s*슬립|시간\s*여행/i],
    ['판타지·모험', /판타지|모험|마법|드래곤|이세계|탐험|신화|요정/i],
    ['추리·미스터리', /추리|미스터리|탐정|사건|살인|비밀|수수께끼|스릴러|범죄/i],
    ['역사', /역사|조선|고려|삼국|근현대사|전쟁|일제|세계사|한국사|시대|5[·.\s]?18|오월\s*광주|광주\s*항쟁|계엄군|민주화/i],
    ['스포츠', /스포츠|축구|야구|농구|수영|배구|달리기|육상|올림픽|선수/i],
    ['로맨스', /로맨스|연애|첫사랑|멜로/i],
    ['동물', /동물|고양이|강아지|반려|숲속|야생|호랑이/i],
    ['사회', /사회|인권|환경|기후|차별|빈곤|민주|정치|경제|미디어|공동체/i],
    ['일상', /일상|학교|우정|가족|성장|사춘기|에세이|동네/i],
  ];

  var topics = [];
  for (var i = 0; i < topicRules.length; i++) {
    var name = topicRules[i][0];
    var regex = topicRules[i][1];
    if (regex.test(combinedAll) && TOPICS.indexOf(name) !== -1) {
      topics.push(name);
    }
    if (topics.length >= 3) break;
  }

  // 4) 키워드 추출 (주제 분류 단어 반복 금지, 실제 본문/소개/주제어 근거만 사용)
  var keywords = extractContentKeywords_({
    subject: subjectText,
    title: titleText,
    author: cleanText_(info.author),
    publisher: cleanText_(info.publisher),
    desc: descText,
    topics: topics,
  });

  return { genre: genre, country: country, topics: topics, keywords: keywords };
}

function extractContentKeywords_(info) {
  var MAX_KEYWORDS = 7;
  var MAX_SUBJECT_KEYWORDS = 2;
  var excluded = {};
  var topicNorms = [];

  // 선택된 주제 분류 및 그 하위 단어(예: 판타지·모험 -> 판타지, 모험)를 키워드에서 제외
  var topicsList = Array.isArray(info.topics) ? info.topics : [];
  for (var t = 0; t < topicsList.length; t++) {
    var tp = topicsList[t];
    var parts = tp.split(/[·/\s]+/).concat([tp]);
    for (var p = 0; p < parts.length; p++) {
      var normPart = normalizeKeyText_(parts[p]);
      if (normPart) {
        excluded[normPart] = true;
        topicNorms.push(normPart);
      }
    }
  }

  // 문학 구분·홍보 상투어·메타 단어 제외 (우정·가족·성장·친구·부모 등 핵심 내용 단어는 허용)
  var stopList = [
    '국내도서', '해외도서', '외국도서', '도서', '문학', '총류', '기타', '일반',
    '아동', '청소년', '아동문학', '청소년문학', '어린이', '유아', '초등', '중학생', '고등학생',
    '국내문학', '해외문학', '한국문학', '한국소설', '한국시', '한국동화', '외국문학', '영미문학', '일본문학',
    '소설', '장편소설', '단편소설', '중편소설', '동화', '그림책', '에세이', '시집', '산문', '산문집',
    '장편', '단편', '중편', '책', '작품', '이야기', '작가', '저자', '독자', '출판사', '출판',
    '출간', '발간', '번역', '번역본', '완역', '원서', '초판', '신간', '옮긴이', '엮은이', '그림', '글',
    '수록', '수록작', '개정판', '특별판', '한정판', '특별한정판', '기념판', '증보판', '완결', '완결판',
    '양장', '양장본', '반양장', '문고', '문고판', '전자책', '오디오북', '시리즈', '전집', '합본', '세트',
    '베스트셀러', '화제작', '기대작', '대표작', '처녀작', '데뷔작', '등단작', '등단', '선정작', '추천',
    '추천사', '선정', '수상', '수상작', '후보', '화제', '인기', '최고', '최초', '최다', '최장', '독점',
    '세계적', '전세계', '인터내셔널', '부커상', '문학상', '신인상', '노벨문학상', '평론가', '에디터',
    '편집자', '서평', '찬사', '호평', '울림', '감동', '재미', '매력', '필독', '필독서', '교과서',
    '연재', '예약', '증정', '굿즈', '판매', '누적', '돌파', '표지', '본문', '목차', '머리말', '해설', '부록',
    '대한민국', '한국', '우리', '사람', '사람들', '자신', '그들', '그녀', '그것', '이것', '저것', '누구나',
    '모두', '모든', '많은', '어떤', '그런', '이런', '서로', '그리고', '하지만', '그러나', '또한', '그래서',
    '때문', '위해', '통해', '대한', '관한', '인한', '따라', '함께', '가장', '에서', '으로', '로서', '로써',
    '있는', '없는', '되는', '하는', '했던', '된다', '한다', '있다', '없다', '같은', '다른', '다시', '계속',
    '너무', '정말', '매우', '아주', '점점', '항상', '언제나', '자주', '결국', '마침내', '비롯해', '특히',
    '이번', '당시', '그날', '이후', '이전', '사이', '가운데', '하나', '둘', '가지', '부분', '모습', '마음',
    '생각', '세상', '세계', '시간', '순간', '오늘', '내일', '어제', '지금', '여기', '거기', '어디', '누구',
    '무엇', '어떻게', '왜', '것이', '것을', '것은', '것이다', '수', '등', '및', '중', '내', '외', '간',
    '속', '속에', '속에서', '앞', '앞에', '앞에서', '뒤', '동안', '정도', '관련', '대해', '통한', '위한',
    '살아남', '남은', '만난', '펼쳐', '담은', '담겨', '보여', '전하는', '그린', '쓴', '읽는', '만드는',
    '주인공', '인물', '소재', '배경', '전개', '결말', '문체', '문장', '페이지', '분량', '내용', '구성',
    '형식', '과정', '결과', '이유', '방식', '경우', '사실', '자체', '존재', '상태', '상황', '느낌', '감정',
    '태도', '역할', '의미', '가치', '중요', '필요', '가능', '시작', '끝', '마지막', '처음', '하루', '며칠',
    '올해', '지난해', '내년', '요즘', '시절', '세월', '나이', '이름', '목소리', '표정', '눈빛', '시선',
    '손길', '발걸음', '마음속', '가슴', '시대',
  ];
  for (var s = 0; s < stopList.length; s++) {
    excluded[normalizeKeyText_(stopList[s])] = true;
  }

  // 작가명·출판사명·제목 토큰은 키워드 중복 방지를 위해 제외
  var metaTokens = ((info.author || '') + ' ' + (info.publisher || '') + ' ' + (info.title || ''))
    .split(/[\s:,;·/()[\]]+/)
    .map(function (w) { return w.replace(/(지은이|옮긴이|저자|글|그림|기획|감수)$/g, ''); });
  for (var m = 0; m < metaTokens.length; m++) {
    var mn = normalizeKeyText_(metaTokens[m]);
    if (mn && mn.length >= 2) excluded[mn] = true;
  }

  var subjectRaw = cleanText_(info.subject || '');
  var bodyText = cleanText_(info.desc || '');
  if (!subjectRaw && !bodyText) return [];

  var results = [];
  var seenNorms = [];
  var seenCanonical = {};

  function isExcludedOrDup(phrase, canonical) {
    var norm = normalizeKeyText_(phrase);
    if (!norm || norm.length < 2 || norm.length > 10) return true;
    if (excluded[norm]) return true;
    if (canonical && seenCanonical[canonical]) return true;
    if (norm === '아동' || norm === '청소년' || norm === '아동문학' || norm === '청소년문학') return true;
    // 선택된 주제 분류와 동일한 단어 제외
    for (var ti = 0; ti < topicNorms.length; ti++) {
      if (norm === topicNorms[ti]) return true;
    }
    // 이미 담긴 키워드와 동일하거나 포함 관계인 중복 제거
    for (var ri = 0; ri < seenNorms.length; ri++) {
      var prev = seenNorms[ri];
      if (norm === prev) return true;
      if (norm.length >= 2 && prev.length >= 2) {
        if (norm.indexOf(prev) !== -1 || prev.indexOf(norm) !== -1) {
          return true;
        }
      }
    }
    return false;
  }

  function pushKeyword(phrase, canonical) {
    if (results.length >= MAX_KEYWORDS) return false;
    var cleaned = cleanText_(phrase)
      .replace(/^[,.;:!?'"“”‘’()[\]·]+|[,.;:!?'"“”‘’()[\]·]+$/g, '')
      .replace(/\s+/g, '');
    if (!cleaned || isExcludedOrDup(cleaned, canonical)) return false;
    results.push(cleaned);
    seenNorms.push(normalizeKeyText_(cleaned));
    if (canonical) seenCanonical[canonical] = true;
    return true;
  }

  // (1) 국립중앙도서관 SUBJECT에서 구체적인 소재와 분야 최대 2개 추출
  if (subjectRaw) {
    var subjectChunks = subjectRaw.split(/[>/,;·|]+/);
    var subjectCount = 0;
    for (var sp = 0; sp < subjectChunks.length && subjectCount < MAX_SUBJECT_KEYWORDS; sp++) {
      var chunk = cleanText_(subjectChunks[sp]);
      // "우정과 연대", "환경과 생태" 같은 복합 표현은 개별 명사로 분리
      var subTokens = chunk
        .split(/\s*(?:및|또는|그리고)\s*|(?<=.{2,})(?:과|와)\s+/)
        .map(function (tok) { return stripKoreanJosa_(tok.trim()); });
      for (var st = 0; st < subTokens.length && subjectCount < MAX_SUBJECT_KEYWORDS; st++) {
        var sTok = subTokens[st];
        if (!sTok || /\s/.test(sTok)) continue;
        if (/^\d+(?:년|월|일|권|부|편|장|회|차|주년|세|살|위)?$/.test(sTok)) continue;
        if (pushKeyword(sTok, '')) {
          subjectCount++;
        }
      }
    }
  }

  // (2) 개별 명사형 키워드 사전 (복합 표현 사용 금지, 우선순위: 갈등·사건 → 핵심 주제 → 핵심 가치 → 인물·관계)
  // [키워드, 정규식, 우선순위 그룹, 의미 중복 방지 키]
  var keywordRules = [
    // --- 갈등 및 사건 (priority 1) ---
    ['학교폭력', /학교\s*폭력|학폭/, 'conflict', 'school_violence'],
    ['국가폭력', /국가\s*폭력|계엄군|군부\s*독재/, 'conflict', 'state_violence'],
    ['마녀사냥', /마녀\s*사냥/, 'conflict', 'witch_hunt'],
    ['기후위기', /기후\s*위기|기후\s*변화|지구\s*온난화/, 'conflict', 'climate_crisis'],
    ['환경오염', /환경\s*오염|플라스틱\s*오염|미세\s*먼지/, 'conflict', 'env_pollution'],
    ['편견', /편견|선입견/, 'conflict', 'bias'],
    ['소문', /소문|헛소문|루머/, 'conflict', 'rumor'],
    ['차별', /차별|불평등/, 'conflict', 'discrimination'],
    ['실종', /실종/, 'conflict', 'missing'],
    ['따돌림', /따돌림|왕따/, 'conflict', 'bully'],
    ['괴롭힘', /괴롭힘|괴롭히/, 'conflict', 'harass'],
    ['트라우마', /트라우마/, 'conflict', 'trauma'],
    ['상처', /상처/, 'conflict', 'wound'],
    ['폭력', /폭력/, 'conflict', 'violence'],
    ['전쟁', /전쟁|피난|참전/, 'conflict', 'war'],
    ['분단', /분단/, 'conflict', 'division'],
    ['민주화', /민주화|5[·.\s]?18|광주\s*항쟁/, 'conflict', 'democratization'],
    ['저항', /저항|항거|투쟁/, 'conflict', 'resistance'],
    ['범죄', /범죄|살인|범행/, 'conflict', 'crime'],
    ['갈등', /갈등/, 'conflict', 'conflict'],
    ['배신', /배신/, 'conflict', 'betrayal'],
    ['오해', /오해/, 'conflict', 'misunderstanding'],
    ['거짓말', /거짓말/, 'conflict', 'lie'],
    ['소외', /소외|고립/, 'conflict', 'alienation'],
    ['가난', /가난|빈곤/, 'conflict', 'poverty'],
    ['노동', /노동|생계/, 'conflict', 'labor'],
    ['상실', /상실/, 'conflict', 'loss'],
    ['죽음', /죽음|희생/, 'conflict', 'death'],
    ['이별', /이별/, 'conflict', 'parting'],
    ['부정부패', /부정\s*부패|불의/, 'conflict', 'corruption'],
    ['재난', /재난|재해/, 'conflict', 'disaster'],

    // --- 핵심 주제 (priority 2) ---
    ['우정', /우정/, 'theme', 'friendship'],
    ['가족', /가족/, 'theme', 'family'],
    ['성장', /성장|사춘기/, 'theme', 'growth'],
    ['연대', /연대/, 'theme', 'solidarity'],
    ['사랑', /사랑/, 'theme', 'love'],
    ['자유', /자유/, 'theme', 'freedom'],
    ['평화', /평화/, 'theme', 'peace'],
    ['치유', /치유|회복/, 'theme', 'healing'],
    ['기억', /기억/, 'theme', 'memory'],
    ['증언', /증언|생존자/, 'theme', 'witness'],
    ['애도', /애도|장례/, 'theme', 'grief'],
    ['정체성', /정체성|자아/, 'theme', 'identity'],
    ['고독', /고독|외로움/, 'theme', 'loneliness'],
    ['비밀', /비밀/, 'theme', 'secret'],
    ['진실', /진실|진상/, 'theme', 'truth'],
    ['도전', /도전/, 'theme', 'challenge'],
    ['모험', /모험|탐험/, 'theme', 'adventure'],
    ['생존', /생존|살아남/, 'theme', 'survival'],
    ['공존', /공존/, 'theme', 'coexistence'],
    ['생명', /생명/, 'theme', 'life'],
    ['환경', /환경|생태계|재활용/, 'theme', 'environment'],
    ['인공지능', /인공\s*지능|\bAI\b/i, 'theme', 'ai'],
    ['로봇', /로봇/, 'theme', 'robot'],
    ['우주', /우주선|우주\s*탐사|외계|행성/, 'theme', 'space'],
    ['시간여행', /시간\s*여행|타임\s*슬립/, 'theme', 'time_travel'],
    ['희망', /희망/, 'theme', 'hope'],
    ['꿈', /(?:^|[^가-힣])꿈/, 'theme', 'dream'],
    ['진로', /진로/, 'theme', 'career'],

    // --- 핵심 가치 및 개념 (priority 3) ---
    ['신뢰', /신뢰|믿음/, 'value', 'trust'],
    ['책임', /책임/, 'value', 'responsibility'],
    ['존중', /존중/, 'value', 'respect'],
    ['평등', /평등/, 'value', 'equality'],
    ['정의', /정의/, 'value', 'justice'],
    ['용기', /용기/, 'value', 'courage'],
    ['공감', /공감/, 'value', 'empathy'],
    ['배려', /배려/, 'value', 'care'],
    ['화해', /화해/, 'value', 'reconciliation'],
    ['위로', /위로/, 'value', 'comfort'],
    ['이해', /이해/, 'value', 'understanding'],
    ['협력', /협력|협동/, 'value', 'cooperation'],
    ['정직', /정직/, 'value', 'honesty'],
    ['인권', /인권/, 'value', 'human_rights'],
    ['존엄', /존엄성|존엄/, 'value', 'dignity'],
    ['나눔', /나눔/, 'value', 'sharing'],
    ['관용', /관용/, 'value', 'tolerance'],
    ['공정', /공정/, 'value', 'fairness'],
    ['자존감', /자존감/, 'value', 'self_esteem'],
    ['양심', /양심/, 'value', 'conscience'],
    ['인내', /인내/, 'value', 'patience'],
    ['약속', /약속/, 'value', 'promise'],

    // --- 인물 및 관계 (priority 4) ---
    ['친구', /친구|단짝/, 'relation', 'friend'],
    ['부모', /부모님|부모/, 'relation', 'parents'],
    ['형제', /형제|남매/, 'relation', 'siblings'],
    ['자매', /자매/, 'relation', 'sisters'],
    ['할머니', /할머니/, 'relation', 'grandma'],
    ['할아버지', /할아버지/, 'relation', 'grandpa'],
    ['어머니', /(?<!할)어머니|엄마/, 'relation', 'mother'],
    ['아버지', /(?<!할)아버지|아빠/, 'relation', 'father'],
    ['선생님', /선생님|교사/, 'relation', 'teacher'],
    ['이웃', /이웃/, 'relation', 'neighbor'],
    ['동료', /동료/, 'relation', 'colleague'],
    ['반려동물', /반려\s*(?:동물|견|묘)/, 'relation', 'pet'],
    ['고양이', /고양이|길고양이/, 'relation', 'cat'],
    ['강아지', /강아지|유기견/, 'relation', 'dog'],
  ];

  var buckets = { conflict: [], theme: [], value: [], relation: [] };
  var matchSourceText = [bodyText, subjectRaw].filter(Boolean).join(' ');
  for (var c = 0; c < keywordRules.length; c++) {
    var rule = keywordRules[c];
    if (rule[1].test(matchSourceText)) {
      buckets[rule[2]].push({ label: rule[0], canonical: rule[3] });
    }
  }

  // 갈등·사건 → 핵심 주제 우선 추가
  var prioOrder = ['conflict', 'theme', 'value', 'relation'];
  for (var po = 0; po < prioOrder.length && results.length < MAX_KEYWORDS; po++) {
    var list = buckets[prioOrder[po]];
    for (var li = 0; li < list.length && results.length < MAX_KEYWORDS; li++) {
      pushKeyword(list[li].label, list[li].canonical);
    }
  }

  // (3) 여전히 7개 미만이면 본문 반복 핵심 명사(2회 이상)로 보완
  if (results.length < MAX_KEYWORDS && bodyText) {
    var rawWords = bodyText
      .replace(/[^가-힣A-Za-z0-9\s]/g, ' ')
      .split(/\s+/);
    var freq = {};
    for (var w = 0; w < rawWords.length; w++) {
      var rawWord = cleanText_(rawWords[w]);
      var token = stripKoreanJosa_(rawWord);
      var normTok = normalizeKeyText_(token);
      if (!normTok || normTok.length < 2 || normTok.length > 8) continue;
      if (/^\d+(?:년|월|일|권|부|편|장|회|차|주년|만|억|천|배|개|명|살|세|위|종)?$/.test(normTok)) continue;
      if (/(?:문학상|신인상|한정판|기념판|개정판|특별판|증보판|완결판|문고판|양장본|수상작|선정작)$/.test(token)) continue;
      if (/(하다|하는|하며|했다|된다|되는|같은|있는|없는|남은|속에|에서|에게|으로|부터|까지|하|되|내어|풀며|보여|이며|받고|하며|하고)$/.test(token)) continue;
      if (excluded[normTok] || excluded[normalizeKeyText_(rawWord)]) continue;
      if (topicNorms.indexOf(normTok) !== -1) continue;
      freq[normTok] = (freq[normTok] || 0) + 1;
      if (!freq['_orig_' + normTok]) freq['_orig_' + normTok] = token;
    }

    var rankedTokens = Object.keys(freq)
      .filter(function (k) { return k.indexOf('_orig_') !== 0 && freq[k] >= 2; })
      .sort(function (a, b) {
        if (freq[b] !== freq[a]) return freq[b] - freq[a];
        return b.length - a.length;
      });

    for (var rt = 0; rt < rankedTokens.length && results.length < MAX_KEYWORDS; rt++) {
      pushKeyword(freq['_orig_' + rankedTokens[rt]], '');
    }
  }

  return results;
}

function stripKoreanJosa_(word) {
  var s = cleanText_(word);
  if (s.length <= 2) return s;
  // 모호한 1글자 어미(이/가/에/로)는 고양이·어린이·미래 등의 명사 훼손 방지를 위해 제외
  var suffixes = [
    '에서는', '으로는', '에게는', '까지는', '부터는', '이라는', '이지만',
    '에서', '에게', '으로', '부터', '까지', '처럼', '보다', '라고', '라는', '이며',
    '이고', '으나', '지만', '들이', '들의', '들을', '들과', '들도', '들은', '에는',
    '에도', '에의', '와의', '과의', '은', '는', '을', '를', '의', '와', '과', '도', '만', '들',
  ];
  for (var i = 0; i < suffixes.length; i++) {
    var suf = suffixes[i];
    if (s.length - suf.length >= 2 && s.slice(-suf.length) === suf) {
      return s.slice(0, s.length - suf.length);
    }
  }
  return s;
}

/* ===== 공통 유틸리티 ===== */
function jsonResponse_(payload) {
  return ContentService.createTextOutput(JSON.stringify(payload)).setMimeType(
    ContentService.MimeType.JSON
  );
}

function cleanText_(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanAuthorNames_(raw) {
  var s = cleanText_(raw);
  if (!s) return '';

  // 보호: 글/그림, 글,그림 같은 복합 역할 표기를 단일 토큰으로 정규화
  s = s.replace(/글\s*[·ㆍ\/,&]\s*그림/g, '글·그림');

  // 괄호 안의 역할 표기 뒤 이어지는 다음 인물 앞에 구분자 삽입
  // 예: "한강 (지은이) 김철수 (옮긴이)" -> "한강 (지은이); 김철수 (옮긴이)"
  s = s.replace(/(\(\s*(?:글·그림|글그림|지은이|지음|저자|공저|저|글|그림|일러스트레이터|일러스트|작가|원작자|원작|엮은이|엮음|편저|편자|감수|기획|각색|만화|구성|사진|옮긴이|옮김|역자|번역자|번역가|번역|역)\s*\))\s+(?=[^\s;,|])/g, '$1; ');

  // 중간에 등장하는 콜론형 역할 접두어 앞에 구분자 삽입
  // 예: "지은이: 한강 그림: 김철수 옮긴이: 박민수"
  s = s.replace(/\s+(?=(?:글·그림|글그림|지은이|저자|엮은이|원작자|원작|편저|편자|감수|기획|옮긴이|역자|번역자|번역가|번역|일러스트레이터|일러스트|글|그림|역)\s*[:：])/g, '; ');

  var transPrefixRe = /^(?:우리말로?\s*옮김|옮긴이|옮김|역자|번역자|번역가|번역|역|translated\s+by|trans\.?)\s*(?:[:：]\s*|\s+)/i;
  var transSuffixRe = /(?:\(\s*(?:우리말로?\s*옮김|옮긴이|옮김|역자|번역자|번역가|번역|역)\s*\)|\s+(?:우리말로?\s*옮김|옮긴이|옮김|역자|번역자|번역가|번역|역))\s*$/i;
  var authorPrefixRe = /^(?:글·그림|글그림|지은이|지음|저자|공저|저|글|그림|일러스트레이터|일러스트|작가|원작자|원작|엮은이|엮음|편저|편자|감수|기획|각색|만화|구성|사진)\s*(?:[:：]\s*|\s+)/i;
  var authorSuffixRe = /(?:\(\s*(?:글·그림|글그림|지은이|지음|저자|공저|저|글|그림|일러스트레이터|일러스트|작가|원작자|원작|엮은이|엮음|편저|편자|감수|기획|각색|만화|구성|사진)\s*\)|\s+(?:글·그림|글그림|지은이|지음|저자|공저|저|글|그림|일러스트레이터|일러스트|작가|원작자|원작|엮은이|엮음|편저|편자|감수|기획|각색|만화|구성|사진))\s*$/i;
  var pureRoleRe = /^(?:글·그림|글그림|지은이|지음|저자|공저|저|글|그림|일러스트레이터|일러스트|작가|원작자|원작|엮은이|엮음|편저|편자|감수|기획|각색|만화|구성|사진|옮긴이|옮김|역자|번역자|번역가|번역|역|외|등)$/i;

  var authorRoleAnyRe = /(?:글·그림|글그림|지은이|지음|저자|공저|일러스트레이터|일러스트|원작자|원작|엮은이|엮음|편저|편자|감수|기획|각색|만화|구성|사진|\(\s*(?:저|글|그림)\s*\)|(?:저|글|그림)\s*[:：]|\s+(?:저|글|그림)(?:\s*[,/]|$))/i;

  var groups = s.split(/[;|]+/);
  var names = [];
  var seen = {};

  for (var g = 0; g < groups.length; g++) {
    var grp = groups[g].trim();
    if (!grp) continue;

    // 그룹 전체가 번역자 표기로 시작하거나 끝나고 저자 역할이 전혀 없는 경우 전체 제외
    var grpIsTrans = false;
    if (transPrefixRe.test(grp) && !authorRoleAnyRe.test(grp)) {
      grpIsTrans = true;
    } else if (transSuffixRe.test(grp)) {
      var withoutTransSuf = grp.replace(transSuffixRe, '').trim();
      if (!authorRoleAnyRe.test(withoutTransSuf)) {
        grpIsTrans = true;
      }
    }
    if (grpIsTrans) continue;

    // 그룹 접두 저자 역할 표기 제거 (예: "지은이: 한강, 김철수")
    while (authorPrefixRe.test(grp)) {
      grp = grp.replace(authorPrefixRe, '').trim();
    }
    // 그룹 끝 저자 역할 표기 제거 (예: "홍길동, 김철수 공저")
    while (authorSuffixRe.test(grp)) {
      grp = grp.replace(authorSuffixRe, '').trim();
    }

    var parts = grp.split(/[,/]+/);
    var activeTrans = false;
    for (var p = 0; p < parts.length; p++) {
      var part = parts[p].trim();
      if (!part) continue;

      if (transPrefixRe.test(part)) {
        activeTrans = true;
        continue;
      }
      if (authorPrefixRe.test(part)) {
        activeTrans = false;
        while (authorPrefixRe.test(part)) {
          part = part.replace(authorPrefixRe, '').trim();
        }
      } else if (transSuffixRe.test(part)) {
        continue;
      } else if (activeTrans) {
        if (authorSuffixRe.test(part)) {
          activeTrans = false;
        } else {
          continue;
        }
      }

      while (authorSuffixRe.test(part)) {
        part = part.replace(authorSuffixRe, '').trim();
      }
      // 남은 괄호 역할이나 단독 구분 기호 정리
      part = part
        .replace(/\(\s*(?:글·그림|글그림|지은이|지음|저자|공저|저|글|그림|일러스트레이터|일러스트|작가|원작자|원작|엮은이|엮음|편저|편자|감수|기획|각색|만화|구성|사진)\s*\)/g, '')
        .replace(/\s+(?:외|등)$/g, '')
        .replace(/^[:：,·ㆍ/\-()\s]+|[:：,·ㆍ/\-()\s]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();

      if (!part || pureRoleRe.test(part)) continue;
      // 괄호 안의 중복 표기 제거 예: "한강 (한강)"
      part = part.replace(/^(.+?)\s*\(\1\)$/i, '$1').trim();
      var key = part.toLowerCase().replace(/\s+/g, '');
      if (seen[key]) continue;
      seen[key] = true;
      names.push(part);
    }
  }

  return names.join(', ');
}

function safeHttpUrl_(url) {
  var raw = cleanText_(url);
  if (!raw) return '';
  return /^https?:\/\/[^\s"'<>]+$/i.test(raw) ? raw : '';
}

function upgradeYes24Cover_(url) {
  if (!url) return '';
  if (/^https:\/\/image\.yes24\.com\/goods\/\d+\/L$/i.test(url)) {
    return url.replace(/\/L$/i, '/XL');
  }
  return url;
}

function buildYes24PreviewUrl_(itemId, storeUrl) {
  var id = String(itemId || '').trim();
  if (!/^\d+$/.test(id) && storeUrl) {
    var m = String(storeUrl).match(/^https?:\/\/(?:www\.)?yes24\.com\/product\/goods\/(\d+)/i);
    if (m) id = m[1];
  }
  return /^\d+$/.test(id) ? 'https://www.yes24.com/Product/Viewer/Preview/' + id : '';
}

function cleanIsbnDigits_(value) {
  return String(value || '')
    .toUpperCase()
    .replace(/[^0-9X]/g, '');
}

function isbn10To13_(isbn10) {
  if (!/^\d{9}[\dX]$/.test(isbn10)) return '';
  var core = '978' + isbn10.slice(0, 9);
  var sum = 0;
  for (var i = 0; i < 12; i++) {
    sum += Number(core.charAt(i)) * (i % 2 === 0 ? 1 : 3);
  }
  var check = (10 - (sum % 10)) % 10;
  return core + String(check);
}

function normalizeIsbn13_(value) {
  var raw = cleanIsbnDigits_(value);
  if (/^\d{13}$/.test(raw)) return raw;
  if (/^\d{9}[\dX]$/.test(raw)) return isbn10To13_(raw);
  return '';
}

function normalizeKeyText_(value) {
  return cleanText_(value)
    .toLowerCase()
    .replace(/[\s:·.,!?()[\]{}'"`~\-_/\\]/g, '');
}
