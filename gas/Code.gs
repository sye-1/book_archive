/**
 * 책 사이의 길 - 도서 정보 자동 검색 중계 서버 (Google Apps Script)
 *
 * 필수 스크립트 속성 (프로젝트 설정 > 스크립트 속성):
 *   - NL_API_KEY    : 국립중앙도서관 ISBN 서지정보 Open API 인증키
 *   - YES24_API_KEY : YES24 Open API Key (https://apis.yes24.com)
 *
 * 무료 할당량 보호 설정:
 *   - 분당 요청 제한 : 30회
 *   - 일일 외부 API 요청 제한 : 1,000회 (한국시간 자정 초기화)
 *   - 검색 결과 캐시 : 6시간 (21,600초, CacheService 최대값)
 *
 * 주의:
 *   - 코드나 GitHub에 실제 API 키를 절대 입력하지 마세요.
 *   - 코드 수정 후에는 반드시 [배포 > 배포 관리 > 새 버전]으로 재배포해야 반영됩니다.
 */

var CONFIG = {
  NL_SEOJI_URL: 'https://www.nl.go.kr/seoji/SearchApi.do',
  YES24_BASE_URL: 'https://apis.yes24.com/v1',
  RATE_LIMIT_PER_MIN: 30,
  RATE_LIMIT_PER_DAY: 1000,
  CACHE_TTL_SECONDS: 21600, // 6시간
  TIMEZONE: 'Asia/Seoul',
  MAX_RESULTS: 15,
  MAX_QUERY_LENGTH: 100,
  DAILY_PROP_KEY: 'RATE_LIMIT_DAILY_STATE',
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
  });
}

/* ===== 설정 확인용 (Apps Script 편집기에서 수동 실행 가능) ===== */
function testSearchConfig() {
  var props = PropertiesService.getScriptProperties();
  var hasNl = Boolean(props.getProperty('NL_API_KEY'));
  var hasYes24 = Boolean(props.getProperty('YES24_API_KEY'));
  Logger.log('NL_API_KEY 등록 여부: ' + hasNl);
  Logger.log('YES24_API_KEY 등록 여부: ' + hasYes24);
  Logger.log('분당 제한: ' + CONFIG.RATE_LIMIT_PER_MIN + ', 일일 제한: ' + CONFIG.RATE_LIMIT_PER_DAY + ', 캐시(초): ' + CONFIG.CACHE_TTL_SECONDS);
}

/* ===== 메인 요청 처리 ===== */
function handleRequest_(input) {
  try {
    var mode = cleanText_(input.mode).toLowerCase();
    var rawQuery = cleanText_(input.query);

    if (mode !== 'isbn' && mode !== 'title' && mode !== 'detail') {
      return jsonResponse_({
        ok: false,
        error: '검색 방식(mode)이 올바르지 않습니다. (isbn, title, detail)',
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
      result = fetchYes24DetailOnly_(yes24Key, query);
    } else {
      result = fetchBothApis_({ nlKey: nlKey, yes24Key: yes24Key, mode: mode, query: query });
    }

    if (!result.ok) {
      return jsonResponse_(result);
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

function checkAndIncrementDailyLimit_() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    return { allowed: false };
  }
  try {
    // CacheService 최대 TTL이 6시간이므로, 일일 한도는 ScriptProperties에 KST 날짜와 함께 보관
    var props = PropertiesService.getScriptProperties();
    var today = Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'yyyy-MM-dd');
    var raw = props.getProperty(CONFIG.DAILY_PROP_KEY);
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
  return 'bs_v3_' + hex;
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

function fetchYes24DetailOnly_(yes24Key, isbn13) {
  if (!yes24Key) {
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
      items: [],
      warnings: ['YES24 상세 소개를 불러오지 못했습니다. 기본 정보만 채워집니다.'],
    };
  }
  try {
    var parsed = parseYes24Response_(JSON.parse(res.getContentText('UTF-8')));
    if (!parsed.ok || !parsed.items.length) {
      return { ok: true, items: [], warnings: [] };
    }
    return {
      ok: true,
      items: [mergeRecords_(null, parsed.items[0])],
      warnings: [],
    };
  } catch (err) {
    Logger.log('YES24 detail parse error: ' + err);
    return { ok: true, items: [], warnings: [] };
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
  var analysisParts = [];
  if (y24 && y24.analysisText) analysisParts.push(y24.analysisText);
  else if (desc) analysisParts.push(desc);
  if (nl && nl.desc && (!y24 || !y24.analysisText || y24.analysisText.indexOf(nl.desc) === -1)) {
    analysisParts.push(nl.desc);
  }
  var analysisText = analysisParts.join(' ');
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
    desc: analysisText,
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
    publishDate: (nl && nl.publishDate) || (y24 && y24.publishDate) || '',
    sources: sources,
    needsDetail: Boolean(y24 && !y24.desc && (y24.isbn13 || isbn)),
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

/* ===== 기존 웹앱 분류 체계 매핑 + 내용 근거 키워드 추출 ===== */
function classifyTaxonomy_(info) {
  var subjectText = cleanText_(info.subject);
  var combinedSubject = subjectText + ' ' + cleanText_(info.goodsSortNm);
  var descText = cleanText_(info.desc);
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
  var excluded = {};
  var topicNorms = [];

  // 선택된 주제 분류 및 그 하위 단어(예: 판타지·모험 -> 판타지, 모험)를 키워드에서 제외
  for (var t = 0; t < info.topics.length; t++) {
    var tp = info.topics[t];
    var parts = tp.split(/[·/\s]+/).concat([tp]);
    for (var p = 0; p < parts.length; p++) {
      var normPart = normalizeKeyText_(parts[p]);
      if (normPart) {
        excluded[normPart] = true;
        topicNorms.push(normPart);
      }
    }
  }

  // 출판사 소개 상투어/메타 단어 및 기존 대분류어 제외
  var stopList = [
    '국내도서', '해외도서', '외국도서', '도서', '문학', '총류', '기타', '일반', '아동', '청소년', '어린이',
    '소설', '장편소설', '단편소설', '동화', '에세이', '책', '작품', '이야기', '작가', '저자', '독자', '출판사',
    '출간', '발간', '번역', '옮긴이', '엮은이', '그림', '글', '수록', '개정판', '특별판', '완결', '시리즈',
    '베스트셀러', '화제작', '추천', '선정', '수상', '수상작', '화제', '인기', '최고', '최초', '세계적',
    '대한민국', '한국', '우리', '사람', '사람들', '자신', '그들', '그녀', '그것', '이것', '저것', '모두',
    '모든', '많은', '어떤', '그런', '이런', '그리고', '하지만', '그러나', '또한', '때문', '위해', '통해',
    '함께', '가장', '대한', '관한', '에서', '으로', '로서', '로써', '있는', '없는', '되는', '하는', '했던',
    '된다', '한다', '있다', '없다', '같은', '다른', '다시', '계속', '너무', '정말', '매우', '아주',
    '이번', '당시', '그날', '이후', '이전', '사이', '가운데', '하나', '둘', '가지', '부분', '모습', '마음',
    '생각', '세상', '세계', '시간', '순간', '오늘', '내일', '어제', '지금', '여기', '거기', '어디', '누구',
    '무엇', '어떻게', '왜', '것이', '것을', '것은', '것이다', '수', '등', '및', '중', '내', '외', '간',
    '속', '속에', '속에서', '앞', '앞에', '앞에서', '뒤', '동안', '정도', '관련', '대해', '통한', '위한',
    '살아남', '남은', '만난', '펼쳐', '담은', '담겨', '보여', '전하는', '그린', '쓴', '읽는', '만드는',
    '친구', '친구가', '친구들', '우정', '가족', '부모', '성장', '용기', '비밀', '진실', '상처', '기억', '증언',
  ];
  for (var s = 0; s < stopList.length; s++) {
    excluded[normalizeKeyText_(stopList[s])] = true;
  }

  // 작가명·출판사명 토큰은 키워드 중복 방지를 위해 제외
  var metaTokens = (info.author + ' ' + info.publisher + ' ' + info.title)
    .split(/[\s:,;·/()[\]]+/)
    .map(function (w) { return w.replace(/(지은이|옮긴이|저자|글|그림|기획|감수)$/g, ''); });
  for (var m = 0; m < metaTokens.length; m++) {
    var mn = normalizeKeyText_(metaTokens[m]);
    if (mn && mn.length >= 2) excluded[mn] = true;
  }

  var fullText = [info.subject, info.desc].filter(Boolean).join(' ');
  if (!fullText) return [];

  var results = [];
  var seenNorms = [];
  var seenCanonical = {};

  function isExcludedOrDup(phrase, canonical) {
    var norm = normalizeKeyText_(phrase);
    if (!norm || norm.length < 2 || norm.length > 18) return true;
    if (excluded[norm]) return true;
    if (canonical && seenCanonical[canonical]) return true;
    // 문학 구분과 중복되는 단어 및 선택된 주제 분류와 동일한 단어 제외
    if (norm === '아동' || norm === '청소년' || norm === '아동문학' || norm === '청소년문학') return true;
    for (var ti = 0; ti < topicNorms.length; ti++) {
      if (norm === topicNorms[ti]) return true;
    }
    // 유사/중복 구절 확인 (이미 담긴 키워드와 동일하거나 포함 관계인 경우 중복 방지)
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
    var cleaned = cleanText_(phrase).replace(/^[,.;:!?'"“”‘’()[\]·]+|[,.;:!?'"“”‘’()[\]·]+$/g, '');
    if (!cleaned || isExcludedOrDup(cleaned, canonical)) return false;
    results.push(cleaned);
    seenNorms.push(normalizeKeyText_(cleaned));
    if (canonical) seenCanonical[canonical] = true;
    return true;
  }

  // (A) 실제 텍스트에 등장하는 구체적 사건·구절·핵심 개념 사전 (근거 없이 추측 추가 금지)
  var conceptPatterns = [
    ['5·18 민주화 운동', /5[·.\s]?18|오월\s*광주|광주\s*항쟁|광주\s*민주화/, 'may18'],
    ['국가 폭력', /국가\s*폭력|계엄군|군부\s*독재|권력의\s*폭력/, 'state_violence'],
    ['학교 폭력', /학교\s*폭력|따돌림|괴롭힘|왕따/, 'school_violence'],
    ['기후 위기', /기후\s*위기|기후\s*변화|지구\s*온난화/, 'climate_crisis'],
    ['환경 보호', /환경\s*보호|생태계|플라스틱|재활용|환경\s*오염/, 'env_protect'],
    ['인간 존엄', /인간의?\s*존엄|존엄성|존엄/, 'dignity'],
    ['기억과 증언', /증언|살아남은|생존자|기억하|잊지\s*않/, 'memory_witness'],
    ['상실과 애도', /애도|장례|죽음|희생|잃어버린|상실/, 'grief'],
    ['트라우마와 치유', /트라우마|상처|치유|회복/, 'healing'],
    ['자유와 저항', /저항|항거|민주주의|투쟁/, 'resistance'],
    ['인공지능·윤리', /인공지능\s*윤리|AI\s*윤리|기술\s*윤리/, 'ai_ethics'],
    ['인공지능·로봇', /인공지능|AI|로봇|알고리즘/, 'ai_robot'],
    ['시간 여행', /시간\s*여행|타임\s*슬립|과거로|미래로/, 'time_travel'],
    ['우주 탐사', /우주선|외계|행성|우주\s*탐사/, 'space_explore'],
    ['가족 관계', /가족|부모|형제|자매|어머니|아버지|할머니|할아버지/, 'family'],
    ['우정과 연대', /우정|친구|벗|연대|함께\s*싸우/, 'friendship'],
    ['성장과 자아 찾기', /정체성|자아|사춘기|성장|어른이/, 'identity'],
    ['용기와 선택', /용기|결단|선택|도전/, 'courage'],
    ['차별과 편견', /차별|편견|소수자|불평등|선입견/, 'prejudice'],
    ['공감과 배려', /공감|배려|이해|위로|화해/, 'empathy'],
    ['생명 존중', /생명|공존|유기견|길고양이|멸종/, 'life'],
    ['진실과 비밀', /진실|비밀|단서|진상|실종/, 'truth'],
    ['권력과 정의', /권력|부정부패|정의|불의|진실\s*규명/, 'justice'],
    ['전쟁과 평화', /전쟁|피난|평화|분단|참전/, 'war_peace'],
    ['가난과 노동', /가난|빈곤|노동|생계|일자/, 'labor'],
    ['고독과 소외', /고독|외로움|소외|고립/, 'solitude'],
    ['꿈과 진로', /꿈|진로|열정|목표|재능/, 'dream'],
    ['사랑과 이별', /사랑|이별|그리움|마음을\s*전/, 'love'],
  ];

  // 1차: 핵심 개념·사건·가치 (실제 텍스트에 나타난 것만 추가)
  var conceptAdded = [];
  for (var c = 0; c < conceptPatterns.length; c++) {
    var label = conceptPatterns[c][0];
    var regex = conceptPatterns[c][1];
    var canonical = conceptPatterns[c][2];
    if (regex.test(info.desc) || regex.test(info.subject)) {
      conceptAdded.push({ label: label, canonical: canonical });
    }
  }

  // (B) SUBJECT에서 추출한 구체적 소재/분야 (주제 분류와 겹치는 단어 제외)
  var subjectParts = info.subject
    .split(/[>/,;·|]+/)
    .map(function (s) { return s.trim(); })
    .filter(function (s) { return s.length >= 2 && s.length <= 16; });
  for (var sp = 0; sp < subjectParts.length && results.length < 2; sp++) {
    pushKeyword(subjectParts[sp], '');
  }

  // (C) 본문 기반 핵심 소재/대상 명사 추출 (조사 제거 + 어미/불용어 제외 + 빈도 기반)
  var rawWords = info.desc
    .replace(/[^가-힣A-Za-z0-9·\s]/g, ' ')
    .split(/\s+/);
  var freq = {};
  for (var w = 0; w < rawWords.length; w++) {
    var rawWord = cleanText_(rawWords[w]);
    var token = stripKoreanJosa_(rawWord);
    var normTok = normalizeKeyText_(token);
    if (!normTok || normTok.length < 2 || normTok.length > 8) continue;
    if (/^\d+$/.test(normTok)) continue;
    if (/(하다|하는|하며|했다|된다|되는|같은|있는|없는|남은|속에|에서|에게|으로|부터|까지|하|되|내어|풀며|보여|이며)$/.test(token)) continue;
    if (excluded[normTok] || excluded[normalizeKeyText_(rawWord)]) continue;
    // 주제어와 동일하면 건너뜀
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

  // 핵심 개념/구절 우선 추가 (최대 4개)
  for (var ca = 0; ca < conceptAdded.length && results.length < 5; ca++) {
    pushKeyword(conceptAdded[ca].label, conceptAdded[ca].canonical);
  }

  // 본문 반복 핵심 소재 명사로 보완 (최대 7개까지 균형 조합)
  for (var rt = 0; rt < rankedTokens.length && results.length < 7; rt++) {
    pushKeyword(freq['_orig_' + rankedTokens[rt]], '');
  }

  // 여전히 적다면 남은 개념 키워드로 보완 (최대 7개)
  for (var cb = 0; cb < conceptAdded.length && results.length < 7; cb++) {
    pushKeyword(conceptAdded[cb].label, conceptAdded[cb].canonical);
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
