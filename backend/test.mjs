import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Use isolated temp DB/storage for tests
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ywys-test-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_PATH = path.join(tmpDir, 'test.sqlite3');

const { createServer } = await import('./server.mjs');
const { db } = await import('./db.mjs');
const server = createServer();

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

class Client {
  constructor() {
    this.cookie = '';
  }
  async req(method, urlPath, body, extraHeaders = {}) {
    const headers = { ...extraHeaders };
    if (this.cookie) headers.Cookie = this.cookie;
    if (body !== undefined && typeof body !== 'string') {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { method, headers, body });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const pair = setCookie.split(';')[0];
      if (pair.endsWith('=')) this.cookie = '';
      else this.cookie = pair;
    }
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('application/json') ? await res.json() : await res.text();
    return { status: res.status, headers: res.headers, data };
  }
}

try {
  // 1. Static assets & healthcheck
  const health = await fetch(`${baseUrl}/api/health`).then((r) => r.json());
  assert.equal(health.ok, true, 'healthcheck ok');
  for (const asset of ['/', '/styles.css', '/app.js', '/assets/logo.svg']) {
    const r = await fetch(`${baseUrl}${asset}`);
    assert.equal(r.status, 200, `static ${asset} returns 200`);
  }
  const secretProbe = await fetch(`${baseUrl}/backend/storage/.secret.key`);
  assert.equal(secretProbe.status, 404, 'storage is never publicly exposed');

  // 2. Unauthenticated /api/me returns 200 with user: null
  const anon = new Client();
  const meAnon = await anon.req('GET', '/api/me');
  assert.equal(meAnon.status, 200);
  assert.equal(meAnon.data.user, null);

  // 3. Cannot self-register as admin
  const badAdmin = await anon.req('POST', '/api/register', {
    role: 'admin',
    name: 'Hacker',
    email: 'hacker@test.edu',
    password: 'Password123!',
  });
  assert.equal(badAdmin.status, 400);

  // 4. Register teacher, student, parent
  const teacher = new Client();
  const tReg = await teacher.req('POST', '/api/register', {
    role: 'teacher',
    name: 'أستاذة سلمى',
    email: 'salma@test.edu',
    password: 'Password123!',
    stage: 'إعدادي',
  });
  assert.equal(tReg.status, 201);
  assert.equal(tReg.data.user.role, 'teacher');

  const student = new Client();
  const sReg = await student.req('POST', '/api/register', {
    role: 'student',
    name: 'عمر حسن',
    email: 'omar@test.edu',
    password: 'Password123!',
    stage: 'إعدادي',
    grade: 'أولى إعدادي',
  });
  assert.equal(sReg.status, 201);
  assert.ok(sReg.data.user.parent_code, 'student receives parent_code');
  const studentParentCode = sReg.data.user.parent_code;

  const parent = new Client();
  const pReg = await parent.req('POST', '/api/register', {
    role: 'parent',
    name: 'حسن محمود',
    email: 'hassan@test.edu',
    password: 'Password123!',
  });
  assert.equal(pReg.status, 201);

  // 5. Teacher creates class, student joins
  const clsRes = await teacher.req('POST', '/api/classes', {
    name: 'فصل العلوم التفاعلي',
    subject: 'علوم',
    stage: 'إعدادي',
    grade: 'أولى إعدادي',
  });
  assert.equal(clsRes.status, 201);
  const classId = clsRes.data.class.id;
  const joinCode = clsRes.data.class.join_code;
  assert.ok(joinCode.length >= 6);

  const joinRes = await student.req('POST', '/api/classes/join', { join_code: joinCode });
  assert.equal(joinRes.status, 200);

  // 6. Teacher drafts a lesson (with minimal searchable PDF), student cannot see draft
  const miniPdf = '%PDF-1.4\n1 0 obj << /Length 36 >> stream\nBT /F1 12 Tf (Hello Science Lesson) Tj ET\nendstream endobj\n%%EOF';
  const pdfDataUrl = `data:application/pdf;base64,${Buffer.from(miniPdf, 'latin1').toString('base64')}`;
  const matRes = await teacher.req('POST', '/api/materials', {
    class_id: classId,
    title: 'الطاقة وتحولاتها',
    source_text: 'الطاقة لا تفنى ولا تستحدث من العدم.',
    file_data: pdfDataUrl,
    filename: 'science.pdf',
    mime: 'application/pdf',
  });
  assert.equal(matRes.status, 201);
  assert.equal(matRes.data.extraction, 'text');
  assert.equal(matRes.data.lesson.status, 'draft');
  const lessonId = matRes.data.lesson.id;

  const studentDraftTry = await student.req('GET', `/api/lessons/${lessonId}`);
  assert.equal(studentDraftTry.status, 403, 'student cannot view draft lesson');

  // 7. Teacher adds quiz questions and publishes lesson
  const pubRes = await teacher.req('PATCH', `/api/lessons/${lessonId}`, {
    title: 'الطاقة وتحولاتها (منشور)',
    notes_text: 'الطاقة لا تفنى ولا تستحدث من العدم ولكن تتحول من صورة إلى أخرى.',
    status: 'published',
    questions: [
      { prompt: 'هل الطاقة تفنى؟', choices: ['نعم', 'لا، تتحول من صورة لأخرى'], correct_index: 1 },
      { prompt: 'وحدة قياس الطاقة؟', choices: ['الجول', 'المتر'], correct_index: 0 },
    ],
  });
  assert.equal(pubRes.status, 200);
  assert.equal(pubRes.data.lesson.status, 'published');

  // 8. Student reads lesson (correct_index stripped), saves notebook pref, submits quiz, logs out & back in
  const sLesson = await student.req('GET', `/api/lessons/${lessonId}`);
  assert.equal(sLesson.status, 200);
  assert.equal(sLesson.data.lesson.questions[0].correct_index, undefined, 'correct_index hidden from student');

  const prefPut = await student.req('PUT', '/api/notebook/preferences', {
    material_id: lessonId,
    paper: 'grid',
    font_size: 22,
    ink: 'navy',
    highlight: 'gold',
  });
  assert.equal(prefPut.status, 200);
  const prefGet = await student.req('GET', `/api/notebook/preferences?material_id=${lessonId}`);
  assert.equal(prefGet.data.preferences.paper, 'grid');
  assert.equal(prefGet.data.preferences.font_size, 22);

  const subRes = await student.req('POST', `/api/lessons/${lessonId}/submissions`, { answers: [1, 0] });
  assert.equal(subRes.status, 201);
  assert.equal(subRes.data.submission.correct, 2);
  assert.equal(subRes.data.submission.percent, 100);

  await student.req('POST', '/api/logout', {});
  const sLogin = await student.req('POST', '/api/login', { email: 'omar@test.edu', password: 'Password123!' });
  assert.equal(sLogin.status, 200);
  const sProgress = await student.req('GET', '/api/progress');
  assert.equal(sProgress.data.submissions.length, 1);

  const tProgress = await teacher.req('GET', '/api/progress');
  assert.equal(tProgress.data.submissions.length, 1);
  assert.equal(tProgress.data.submissions[0].student_name, 'عمر حسن');

  // 9. Student profile theme/companion/interests persistence
  const profRes = await student.req('POST', '/api/profile', {
    stage: 'إعدادي',
    grade: 'ثانية إعدادي',
    theme: 'space',
    companion: 'falcon',
    interests: ['فضاء', 'علوم'],
  });
  assert.equal(profRes.status, 200);
  assert.equal(profRes.data.user.theme, 'space');
  assert.deepEqual(profRes.data.user.interests, ['فضاء', 'علوم']);

  // 10. Parent links student & sees only linked student
  const pBefore = await parent.req('GET', '/api/parent/children');
  assert.equal(pBefore.data.children.length, 0);
  const pLink = await parent.req('POST', '/api/parent/link', { parent_code: studentParentCode });
  assert.equal(pLink.status, 200);
  const pAfter = await parent.req('GET', '/api/parent/children');
  assert.equal(pAfter.data.children.length, 1);
  assert.equal(pAfter.data.children[0].average_percent, 100);

  // 11. Video studio: upload, publish, Range 206 stream, progress, notes, timestamped question & results
  const fakeMp4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d1122334455667788', 'hex');
  const vidRes = await teacher.req('POST', '/api/videos', {
    class_id: classId,
    title: 'شرح تجارب الطاقة',
    description: 'فيديو توضيحي قصير',
    transcript: 'مرحبًا بكم في شرح الطاقة.',
    captions: 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nمرحبًا بكم',
    filename: 'energy.mp4',
    mime: 'video/mp4',
    file_data: `data:video/mp4;base64,${fakeMp4.toString('base64')}`,
  });
  assert.equal(vidRes.status, 201);
  const videoId = vidRes.data.video.id;

  const vqRes = await teacher.req('POST', `/api/videos/${videoId}/questions`, {
    prompt: 'ما موضوع التجربة؟',
    choices: ['الطاقة', 'الجغرافيا'],
    correct_index: 0,
    seconds: 5,
  });
  assert.equal(vqRes.status, 201);
  const vqId = vqRes.data.question.id;

  // Draft video blocked for student
  const sVidBlocked = await student.req('GET', `/api/videos/${videoId}/stream`);
  assert.equal(sVidBlocked.status, 403);

  // Publish video
  const vPub = await teacher.req('PATCH', `/api/videos/${videoId}`, { published: true });
  assert.equal(vPub.status, 200);
  assert.equal(vPub.data.video.published, true);

  // Range streaming returns 206 Partial Content
  const rangeRes = await student.req('GET', `/api/videos/${videoId}/stream`, undefined, { Range: 'bytes=0-15' });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-range'), `bytes 0-15/${fakeMp4.length}`);

  // Student saves progress, notes, answers video question
  assert.equal((await student.req('POST', `/api/videos/${videoId}/progress`, { seconds: 14 })).status, 200);
  assert.equal((await student.req('POST', `/api/videos/${videoId}/notes`, { seconds: 10, text: 'نقطة مهمة' })).status, 201);
  const sNotes = await student.req('GET', `/api/videos/${videoId}/notes`);
  assert.equal(sNotes.data.notes.length, 1);

  const vAns = await student.req('POST', '/api/videos/answer', { question_id: vqId, selected_index: 0 });
  assert.equal(vAns.status, 200);
  assert.equal(vAns.data.correct, true);

  // Teacher reviews video progress & results
  const tVp = await teacher.req('GET', `/api/video-progress?video_id=${videoId}`);
  assert.equal(tVp.data.progress.length, 1);
  assert.equal(tVp.data.progress[0].seconds, 14);
  const tVr = await teacher.req('GET', `/api/video-results?video_id=${videoId}`);
  assert.equal(tVr.data.results.length, 1);
  assert.equal(tVr.data.results[0].is_correct, 1);

  // 12. Admin AI settings RBAC & encryption & honest unavailability
  assert.equal((await student.req('GET', '/api/admin/ai')).status, 403);
  assert.equal((await teacher.req('GET', '/api/admin/ai')).status, 403);
  const aiDisabled = await student.req('POST', '/api/ai/ask', { subject: 'علوم', text: 'نص', question: 'اشرح' });
  assert.equal(aiDisabled.status, 503);
  assert.ok(aiDisabled.data.error.includes('غير مفعّلة'), '503 exposes helpful Arabic AI unavailable message');

  const admin = new Client();
  const aLogin = await admin.req('POST', '/api/login', { email: 'admin@shater.edu', password: 'Admin1234!' });
  assert.equal(aLogin.status, 200);
  const aiSave = await admin.req('PUT', '/api/admin/ai', {
    provider: 'gemini',
    model: 'gemini-2.5-flash',
    base_url: 'https://generativelanguage.googleapis.com/v1beta',
    api_key: 'super-secret-test-key',
    monthly_request_limit: 100,
    enabled: false,
    fallback_enabled: false,
  });
  assert.equal(aiSave.status, 200);
  assert.equal(aiSave.data.settings.has_key, true);
  assert.equal(JSON.stringify(aiSave.data).includes('super-secret-test-key'), false, 'API key is never echoed');

  const aiTest = await admin.req('POST', '/api/ai/test', {
    provider: 'ollama',
    model: 'llama3.2',
    base_url: 'http://127.0.0.1:1',
  });
  assert.equal(aiTest.status, 200);
  assert.equal(aiTest.data.ok, false, 'unreachable provider honestly reports failure');

  console.log('ALL 12 END-TO-END TEST SUITES PASSED!');
} finally {
  server.close();
  try { db.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
