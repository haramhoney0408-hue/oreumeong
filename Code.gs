/**
 * 오르멍 게시판 — Google Sheets 저장소 (Google Apps Script)
 *
 * 사용 방법
 * 1. 새 Google 스프레드시트를 만들고 [확장 프로그램] → [Apps Script]를 엽니다.
 * 2. 이 파일 내용을 Code.gs에 붙여 넣고 저장합니다.
 * 3. [배포] → [새 배포] → 유형 '웹 앱'
 *    - 실행 사용자: 나
 *    - 액세스 권한: 모든 사용자
 * 4. 나온 웹 앱 URL(…/exec)을 script.js의 CONFIG.SHEET_API_URL에 붙여 넣습니다.
 * 코드를 고친 뒤에는 [배포 관리]에서 새 버전으로 다시 배포해야 반영돼요.
 */

const SHEET_NAME = 'posts';
const FOLDER_NAME = '오르멍_첨부사진';
const HEADERS = ['id', 'createdAt', 'nickname', 'oreumId', 'oreumName', 'category', 'content', 'imageUrl', 'status', 'statusUpdatedAt', 'sensitive'];
const STATUS = { OPEN: '해결 미완료', PROGRESS: '신고 완료 및 조치 중', DONE: '해결 완료' };
const CATEGORIES = ['등산로 훼손', '불쾌감 유발', '제공된 정보와 불일치', '기타'];
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

function doGet() {
  try {
    return json({ ok: true, posts: readPosts() });
  } catch (err) {
    return json({ ok: false, error: String(err.message || err) });
  }
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
    const body = JSON.parse(e.postData.contents);
    if (body.action === 'create') return json({ ok: true, post: createPost(body.post || {}, body.image) });
    if (body.action === 'updateStatus') return json({ ok: true, post: updateStatus(body.id, body.status) });
    return json({ ok: false, error: 'UNKNOWN_ACTION' });
  } catch (err) {
    return json({ ok: false, error: String(err.message || err) });
  } finally {
    try { lock.releaseLock(); } catch (ignore) {}
  }
}

function getSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
    sheet.appendRow(HEADERS);
    sheet.setFrozenRows(1);
  }
  // 기존 시트에는 새 'sensitive' 열 제목을 추가
  const head = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  if (head.indexOf('sensitive') === -1) sheet.getRange(1, head.length + 1).setValue('sensitive');
  return sheet;
}

function readPosts() {
  const values = getSheet().getDataRange().getValues();
  const head = values.shift();
  return values
    .filter(function (row) { return row[0]; })
    .map(function (row) {
      const post = {};
      head.forEach(function (key, i) {
        const v = row[i];
        post[key] = v instanceof Date ? v.toISOString() : String(v).replace(/^'/, '');
      });
      return post;
    });
}

// 줄바꿈은 남기고 제어문자 제거, 길이 제한
function clean(value, max) {
  return String(value == null ? '' : value).replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, ' ').trim().slice(0, max);
}
// =, +, -, @ 로 시작하면 시트 수식으로 실행될 수 있어 앞에 ' 를 붙임
function safeCell(value) {
  const s = String(value == null ? '' : value);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function createPost(p, image) {
  const nickname = clean(p.nickname, 12);
  const content = clean(p.content, 1000);
  const category = clean(p.category, 20);
  if (nickname.length < 2) throw new Error('INVALID_NICKNAME');
  if (content.length < 10) throw new Error('INVALID_CONTENT');
  if (CATEGORIES.indexOf(category) === -1) throw new Error('INVALID_CATEGORY');

  const post = {
    id: Utilities.getUuid(),
    createdAt: new Date().toISOString(),
    nickname: nickname,
    oreumId: clean(p.oreumId, 40),
    oreumName: clean(p.oreumName, 40),
    category: category,
    content: content,
    imageUrl: '',
    sensitive: image && p.sensitive === 'Y' ? 'Y' : '',
    status: STATUS.OPEN,
    statusUpdatedAt: '',
  };
  if (image && image.data) post.imageUrl = saveImage(image, post.id);

  getSheet().appendRow(HEADERS.map(function (h) { return safeCell(post[h]); }));
  return post;
}

function saveImage(image, id) {
  const allowed = ['image/jpeg', 'image/png', 'image/webp'];
  if (allowed.indexOf(image.type) === -1) throw new Error('INVALID_IMAGE');
  const bytes = Utilities.base64Decode(image.data);
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error('IMAGE_TOO_LARGE');
  const blob = Utilities.newBlob(bytes, image.type, id + '.jpg');
  const file = getFolder().createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  return 'https://drive.google.com/thumbnail?id=' + file.getId() + '&sz=w1200';
}

function getFolder() {
  const it = DriveApp.getFoldersByName(FOLDER_NAME);
  return it.hasNext() ? it.next() : DriveApp.createFolder(FOLDER_NAME);
}

// 해결 미완료 → 해결 완료 / 신고 완료 및 조치 중, 조치 중 → 해결 완료 만 허용
function updateStatus(id, status) {
  if (status !== STATUS.DONE && status !== STATUS.PROGRESS) throw new Error('INVALID_STATUS');
  const sheet = getSheet();
  const values = sheet.getDataRange().getValues();
  const head = values[0];
  const idCol = head.indexOf('id');
  const stCol = head.indexOf('status');
  const upCol = head.indexOf('statusUpdatedAt');
  for (let i = 1; i < values.length; i++) {
    if (String(values[i][idCol]) === String(id)) {
      const current = values[i][stCol];
      if (current === STATUS.DONE) throw new Error('ALREADY_DONE');
      if (current === STATUS.PROGRESS && status === STATUS.PROGRESS) throw new Error('ALREADY_PROGRESS');
      const now = new Date().toISOString();
      sheet.getRange(i + 1, stCol + 1).setValue(status);
      sheet.getRange(i + 1, upCol + 1).setValue(now);
      const post = {};
      head.forEach(function (key, c) { post[key] = String(values[i][c]); });
      post.status = status;
      post.statusUpdatedAt = now;
      return post;
    }
  }
  throw new Error('NOT_FOUND');
}

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
