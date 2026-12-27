import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  db,
  MATERIALS_DIR,
  VIDEOS_DIR,
  nowIso,
  uid,
  hashPassword,
  verifyPassword,
  hashToken,
  generateUniqueClassCode,
  generateUniqueParentCode,
  formatUser,
} from './db.mjs';
import { extractSearchablePdfText } from './pdf.mjs';
import {
  encryptSecret,
  getRawAiSettings,
  sanitizeAiSettings,
  getMonthlyUsage,
  getUsageHistory,
  testAiConnection,
  runAiTask,
} from './ai.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_DIR = path.resolve(__dirname, '..', 'frontend');

const SESSION_COOKIE = 'ywys_session';
const SESSION_DAYS = 14;
const MAX_MATERIAL_BYTES = 16 * 1024 * 1024;
const MAX_VIDEO_BYTES = 96 * 1024 * 1024;

const ALLOWED_MATERIAL_MIMES = new Map([
  ['application/pdf', '.pdf'],
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
]);

const ALLOWED_VIDEO_MIMES = new Map([
  ['video/mp4', '.mp4'],
  ['video/webm', '.webm'],
  ['video/quicktime', '.mov'],
  ['video/x-m4v', '.m4v'],
  ['video/ogg', '.ogv'],
]);

const STATIC_FILES = new Map([
  ['/', { file: 'index.html', mime: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', mime: 'text/html; charset=utf-8' }],
  ['/styles.css', { file: 'styles.css', mime: 'text/css; charset=utf-8' }],
  ['/app.js', { file: 'app.js', mime: 'application/javascript; charset=utf-8' }],
  ['/assets/logo.svg', { file: 'assets/logo.svg', mime: 'image/svg+xml; charset=utf-8' }],
]);

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
}

function sendJson(res, status, data, extraHeaders = {}) {
  setSecurityHeaders(res);
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function isSecureRequest(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  return proto === 'https' || Boolean(req.socket?.encrypted);
}

function buildSessionCookie(req, token, maxAgeSeconds) {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isSecureRequest(req)) parts.push('Secure');
  return parts.join('; ');
}

function createSession(req, userId) {
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400 * 1000).toISOString();
  db.prepare(`
    INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
    VALUES (?, ?, ?, ?)
  `).run(tokenHash, userId, expiresAt, nowIso());
  return buildSessionCookie(req, rawToken, SESSION_DAYS * 86400);
}

function getAuthUser(req) {
  const cookies = parseCookies(req);
  const rawToken = cookies[SESSION_COOKIE];
  if (!rawToken) return null;
  const tokenHash = hashToken(rawToken);
  const row = db.prepare(`
    SELECT u.*, s.expires_at
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `).get(tokenHash);
  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }
  return row;
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        const err = new Error('حجم البيانات المرسلة أكبر من الحد المسموح.');
        err.status = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      if (!chunks.length) return resolve({});
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text.trim() ? JSON.parse(text) : {});
      } catch {
        const err = new Error('صيغة البيانات غير صالحة (JSON).');
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', () => {
      if (!aborted) {
        const err = new Error('تعذر قراءة الطلب.');
        err.status = 400;
        reject(err);
      }
    });
  });
}

function decodeDataUrl(dataUrl, fallbackMime = '') {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/s);
  if (!match) {
    const err = new Error('صيغة الملف المرفوع غير صالحة.');
    err.status = 400;
    throw err;
  }
  const mime = (match[1] || fallbackMime || '').toLowerCase().trim();
  const buffer = Buffer.from(match[2], 'base64');
  return { mime, buffer };
}

function parseQuestionsJson(raw, includeAnswers) {
  let arr = [];
  try {
    const parsed = JSON.parse(raw || '[]');
    if (Array.isArray(parsed)) arr = parsed;
  } catch {
    arr = [];
  }
  return arr.map((q) => {
    const cleanChoices = Array.isArray(q.choices) ? q.choices.map((c) => String(c ?? '')) : [];
    const base = {
      prompt: String(q.prompt || ''),
      choices: cleanChoices,
    };
    if (includeAnswers) {
      base.correct_index = Number.isInteger(Number(q.correct_index)) ? Number(q.correct_index) : 0;
    }
    return base;
  });
}

function canManageClass(user, classId) {
  if (user.role === 'admin') {
    return Boolean(db.prepare('SELECT 1 FROM classrooms WHERE id = ?').get(classId));
  }
  if (user.role === 'teacher') {
    return Boolean(db.prepare('SELECT 1 FROM classrooms WHERE id = ? AND teacher_id = ?').get(classId, user.id));
  }
  return false;
}

function isStudentInClass(studentId, classId) {
  return Boolean(db.prepare('SELECT 1 FROM memberships WHERE class_id = ? AND student_id = ?').get(classId, studentId));
}

function formatLessonRow(row, includeAnswers) {
  return {
    id: row.id,
    class_id: row.class_id,
    class_name: row.class_name || '',
    subject: row.subject || '',
    title: row.title,
    status: row.status,
    original_filename: row.original_filename || '',
    original_text: row.original_text || '',
    notes_text: row.notes_text || '',
    questions: parseQuestionsJson(row.questions_json, includeAnswers),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function formatVideoRow(row) {
  return {
    id: row.id,
    class_id: row.class_id,
    class_name: row.class_name || '',
    title: row.title,
    description: row.description || '',
    transcript: row.transcript || '',
    captions: row.captions || '',
    published: Boolean(row.published),
    stream_url: `/api/videos/${row.id}/stream`,
    resume_seconds: Number(row.resume_seconds || 0),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function serveStatic(req, res, pathname) {
  const entry = STATIC_FILES.get(pathname);
  if (!entry) return false;
  const fullPath = path.join(FRONTEND_DIR, entry.file);
  if (!fs.existsSync(fullPath)) {
    sendError(res, 404, 'الملف غير موجود.');
    return true;
  }
  const content = fs.readFileSync(fullPath);
  setSecurityHeaders(res);
  res.writeHead(200, {
    'Content-Type': entry.mime,
    'Content-Length': content.length,
    'Cache-Control': pathname === '/' ? 'no-cache' : 'public, max-age=300',
  });
  res.end(content);
  return true;
}

function streamVideoFile(req, res, video) {
  const filePath = path.join(VIDEOS_DIR, path.basename(video.storage_path || ''));
  if (!video.storage_path || !fs.existsSync(filePath)) {
    sendError(res, 404, 'ملف الفيديو غير موجود على الخادم.');
    return;
  }
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const mime = video.mime_type || 'video/mp4';
  const range = req.headers.range;

  setSecurityHeaders(res);

  if (range) {
    const match = range.match(/bytes=(\d*)-(\d*)/);
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
      res.end();
      return;
    }
    const start = match[1] ? parseInt(match[1], 10) : 0;
    const end = match[2] ? Math.min(parseInt(match[2], 10), fileSize - 1) : fileSize - 1;
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= fileSize) {
      res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
      res.end();
      return;
    }
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': mime,
      'Cache-Control': 'private, max-age=0',
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Accept-Ranges': 'bytes',
      'Content-Length': fileSize,
      'Content-Type': mime,
      'Cache-Control': 'private, max-age=0',
    });
    fs.createReadStream(filePath).pipe(res);
  }
}

async function handleApi(req, res, url) {
  const { pathname, searchParams } = url;
  const method = req.method || 'GET';

  // Healthcheck (public)
  if (method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, service: 'ya-wad-ya-shater-studio', time: nowIso() });
  }

  // Auth: current user
  if (method === 'GET' && pathname === '/api/me') {
    const user = getAuthUser(req);
    return sendJson(res, 200, { user: formatUser(user) });
  }

  // Auth: register
  if (method === 'POST' && pathname === '/api/register') {
    const body = await readJsonBody(req);
    const role = String(body.role || 'student').trim();
    if (!['student', 'teacher', 'parent'].includes(role)) {
      return sendError(res, 400, 'نوع الحساب غير مسموح بالتسجيل المباشر.');
    }
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const stage = String(body.stage || '').trim().slice(0, 60);
    const grade = String(body.grade || '').trim().slice(0, 60);

    if (name.length < 2) return sendError(res, 400, 'من فضلك اكتب اسمك (حرفين على الأقل).');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendError(res, 400, 'البريد الإلكتروني غير صحيح.');
    if (password.length < 8) return sendError(res, 400, 'كلمة المرور يجب أن تكون 8 أحرف على الأقل.');

    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (existing) return sendError(res, 409, 'البريد الإلكتروني مسجّل بالفعل. جرّب تسجيل الدخول.');

    const id = uid();
    const parentCode = role === 'student' ? generateUniqueParentCode() : null;
    const ts = nowIso();
    db.prepare(`
      INSERT INTO users (id, role, name, email, password_hash, stage, grade, theme, companion, interests_json, parent_code, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'football', 'robot', '[]', ?, ?)
    `).run(id, role, name, email, hashPassword(password), stage, grade, parentCode, ts);

    const userRow = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    const cookie = createSession(req, id);
    return sendJson(res, 201, { user: formatUser(userRow) }, { 'Set-Cookie': cookie });
  }

  // Auth: login
  if (method === 'POST' && pathname === '/api/login') {
    const body = await readJsonBody(req);
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const userRow = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!userRow || !verifyPassword(password, userRow.password_hash)) {
      return sendError(res, 401, 'البريد الإلكتروني أو كلمة المرور غير صحيحة.');
    }
    const cookie = createSession(req, userRow.id);
    return sendJson(res, 200, { user: formatUser(userRow) }, { 'Set-Cookie': cookie });
  }

  // Auth: logout
  if (method === 'POST' && pathname === '/api/logout') {
    const cookies = parseCookies(req);
    if (cookies[SESSION_COOKIE]) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(cookies[SESSION_COOKIE]));
    }
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildSessionCookie(req, '', 0) });
  }

  // Everything below requires authentication
  const user = getAuthUser(req);
  if (!user) {
    return sendError(res, 401, 'يجب تسجيل الدخول أولًا.');
  }

  // Profile update
  if (method === 'POST' && pathname === '/api/profile') {
    const body = await readJsonBody(req);
    const stage = String(body.stage ?? user.stage ?? '').trim().slice(0, 60);
    const grade = String(body.grade ?? user.grade ?? '').trim().slice(0, 60);
    const allowedThemes = ['anime', 'football', 'racing', 'space', 'nature'];
    const allowedCompanions = ['robot', 'falcon', 'book'];
    const theme = allowedThemes.includes(body.theme) ? body.theme : (user.theme || 'football');
    const companion = allowedCompanions.includes(body.companion) ? body.companion : (user.companion || 'robot');
    const interests = Array.isArray(body.interests)
      ? body.interests.map((x) => String(x).trim()).filter(Boolean).slice(0, 12)
      : [];

    db.prepare(`
      UPDATE users SET stage = ?, grade = ?, theme = ?, companion = ?, interests_json = ?
      WHERE id = ?
    `).run(stage, grade, theme, companion, JSON.stringify(interests), user.id);

    const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    return sendJson(res, 200, { user: formatUser(updated) });
  }

  // Classes: list
  if (method === 'GET' && pathname === '/api/classes') {
    if (user.role === 'teacher') {
      const classes = db.prepare(`
        SELECT c.*, (SELECT COUNT(*) FROM memberships m WHERE m.class_id = c.id) AS student_count
        FROM classrooms c
        WHERE c.teacher_id = ?
        ORDER BY c.created_at DESC
      `).all(user.id);
      return sendJson(res, 200, { classes });
    }
    if (user.role === 'admin') {
      const classes = db.prepare(`
        SELECT c.*, u.name AS teacher_name,
               (SELECT COUNT(*) FROM memberships m WHERE m.class_id = c.id) AS student_count
        FROM classrooms c
        JOIN users u ON u.id = c.teacher_id
        ORDER BY c.created_at DESC
      `).all();
      return sendJson(res, 200, { classes });
    }
    if (user.role === 'student') {
      const classes = db.prepare(`
        SELECT c.id, c.name, c.subject, c.stage, c.grade, c.created_at, u.name AS teacher_name
        FROM memberships m
        JOIN classrooms c ON c.id = m.class_id
        JOIN users u ON u.id = c.teacher_id
        WHERE m.student_id = ?
        ORDER BY m.joined_at DESC
      `).all(user.id);
      return sendJson(res, 200, { classes });
    }
    return sendJson(res, 200, { classes: [] });
  }

  // Classes: create
  if (method === 'POST' && pathname === '/api/classes') {
    if (!['teacher', 'admin'].includes(user.role)) {
      return sendError(res, 403, 'إنشاء الفصول متاح للمدرس أو المسؤول فقط.');
    }
    const body = await readJsonBody(req);
    const name = String(body.name || '').trim();
    const subject = String(body.subject || '').trim();
    const stage = String(body.stage || '').trim().slice(0, 60);
    const grade = String(body.grade || '').trim().slice(0, 60);
    if (!name || !subject) return sendError(res, 400, 'اسم الفصل والمادة مطلوبان.');

    const id = uid();
    const joinCode = generateUniqueClassCode();
    const ts = nowIso();
    db.prepare(`
      INSERT INTO classrooms (id, teacher_id, name, subject, stage, grade, join_code, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, user.id, name, subject, stage, grade, joinCode, ts);

    const created = db.prepare('SELECT *, 0 AS student_count FROM classrooms WHERE id = ?').get(id);
    return sendJson(res, 201, { class: created });
  }

  // Classes: join
  if (method === 'POST' && pathname === '/api/classes/join') {
    if (user.role !== 'student') {
      return sendError(res, 403, 'الانضمام بكود الفصل مخصص للطلاب.');
    }
    const body = await readJsonBody(req);
    const code = String(body.join_code || '').trim().toUpperCase();
    if (!code) return sendError(res, 400, 'اكتب كود الفصل.');

    const cls = db.prepare('SELECT * FROM classrooms WHERE join_code = ?').get(code);
    if (!cls) return sendError(res, 404, 'كود الفصل غير صحيح. تأكد منه مع المدرس.');

    db.prepare(`
      INSERT OR IGNORE INTO memberships (class_id, student_id, joined_at)
      VALUES (?, ?, ?)
    `).run(cls.id, user.id, nowIso());

    return sendJson(res, 200, { class: cls });
  }

  // Lessons: list
  if (method === 'GET' && pathname === '/api/lessons') {
    if (user.role === 'teacher') {
      const rows = db.prepare(`
        SELECT m.id, m.class_id, m.title, m.status, m.created_at, m.updated_at,
               c.name AS class_name, c.subject
        FROM materials m
        JOIN classrooms c ON c.id = m.class_id
        WHERE c.teacher_id = ?
        ORDER BY m.updated_at DESC
      `).all(user.id);
      return sendJson(res, 200, { lessons: rows });
    }
    if (user.role === 'admin') {
      const rows = db.prepare(`
        SELECT m.id, m.class_id, m.title, m.status, m.created_at, m.updated_at,
               c.name AS class_name, c.subject
        FROM materials m
        JOIN classrooms c ON c.id = m.class_id
        ORDER BY m.updated_at DESC
      `).all();
      return sendJson(res, 200, { lessons: rows });
    }
    if (user.role === 'student') {
      const rows = db.prepare(`
        SELECT m.id, m.class_id, m.title, m.status, m.created_at, m.updated_at,
               c.name AS class_name, c.subject
        FROM materials m
        JOIN classrooms c ON c.id = m.class_id
        JOIN memberships mem ON mem.class_id = c.id
        WHERE mem.student_id = ? AND m.status = 'published'
        ORDER BY m.updated_at DESC
      `).all(user.id);
      return sendJson(res, 200, { lessons: rows });
    }
    return sendJson(res, 200, { lessons: [] });
  }

  // Materials: create draft lesson
  if (method === 'POST' && pathname === '/api/materials') {
    if (!['teacher', 'admin'].includes(user.role)) {
      return sendError(res, 403, 'إضافة الدروس متاحة للمدرس أو المسؤول فقط.');
    }
    const body = await readJsonBody(req, 24 * 1024 * 1024);
    const classId = String(body.class_id || '').trim();
    const title = String(body.title || '').trim();
    const sourceText = String(body.source_text || '').trim();

    if (!classId || !title) return sendError(res, 400, 'الفصل وعنوان الدرس مطلوبان.');
    if (!canManageClass(user, classId)) return sendError(res, 403, 'لا يمكنك إضافة درس لهذا الفصل.');

    let originalFilename = '';
    let storagePath = '';
    let mimeType = '';
    let extraction = 'none';
    let extractedText = '';

    if (body.file_data) {
      const decoded = decodeDataUrl(body.file_data, body.mime);
      if (decoded.buffer.length > MAX_MATERIAL_BYTES) {
        return sendError(res, 413, 'حجم الملف أكبر من 16 MB.');
      }
      const ext = ALLOWED_MATERIAL_MIMES.get(decoded.mime);
      if (!ext) {
        return sendError(res, 400, 'نوع الملف غير مدعوم. يُسمح بـ PDF أو صور PNG/JPG/WebP فقط.');
      }
      originalFilename = path.basename(String(body.filename || `upload${ext}`)).slice(0, 140);
      storagePath = `${uid()}${ext}`;
      mimeType = decoded.mime;
      fs.writeFileSync(path.join(MATERIALS_DIR, storagePath), decoded.buffer);

      if (decoded.mime === 'application/pdf') {
        const pdfText = extractSearchablePdfText(decoded.buffer);
        if (pdfText) {
          extractedText = pdfText;
          extraction = 'text';
        } else {
          extraction = 'manual_review_needed';
        }
      } else {
        // Image OCR is not fabricated when no OCR engine is installed
        extraction = 'manual_review_needed';
      }
    }

    const combinedText = [extractedText, sourceText].filter(Boolean).join('\n\n').trim();
    const id = uid();
    const ts = nowIso();
    db.prepare(`
      INSERT INTO materials (
        id, class_id, teacher_id, title, original_filename, storage_path, mime_type,
        original_text, notes_text, questions_json, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 'draft', ?, ?)
    `).run(id, classId, user.id, title, originalFilename, storagePath, mimeType, combinedText, combinedText, ts, ts);

    const row = db.prepare(`
      SELECT m.*, c.name AS class_name, c.subject
      FROM materials m
      JOIN classrooms c ON c.id = m.class_id
      WHERE m.id = ?
    `).get(id);

    return sendJson(res, 201, { lesson: formatLessonRow(row, true), extraction });
  }

  // Lesson detail & update: /api/lessons/:id
  const lessonMatch = pathname.match(/^\/api\/lessons\/([^/]+)$/);
  if (lessonMatch) {
    const lessonId = decodeURIComponent(lessonMatch[1]);
    const row = db.prepare(`
      SELECT m.*, c.name AS class_name, c.subject, c.teacher_id AS class_teacher_id
      FROM materials m
      JOIN classrooms c ON c.id = m.class_id
      WHERE m.id = ?
    `).get(lessonId);

    if (!row) return sendError(res, 404, 'الدرس غير موجود.');

    if (method === 'GET') {
      const isManager = user.role === 'admin' || (user.role === 'teacher' && row.class_teacher_id === user.id);
      if (!isManager) {
        if (user.role !== 'student' || row.status !== 'published' || !isStudentInClass(user.id, row.class_id)) {
          return sendError(res, 403, 'ليس لديك صلاحية فتح هذا الدرس.');
        }
      }
      return sendJson(res, 200, { lesson: formatLessonRow(row, isManager) });
    }

    if (method === 'PATCH') {
      const isManager = user.role === 'admin' || (user.role === 'teacher' && row.class_teacher_id === user.id);
      if (!isManager) return sendError(res, 403, 'تعديل الدرس متاح لمدرس الفصل أو المسؤول فقط.');

      const body = await readJsonBody(req, 2 * 1024 * 1024);
      const title = body.title !== undefined ? String(body.title).trim() : row.title;
      const notesText = body.notes_text !== undefined ? String(body.notes_text) : row.notes_text;
      const status = body.status !== undefined ? String(body.status) : row.status;
      if (!title) return sendError(res, 400, 'عنوان الدرس مطلوب.');
      if (!['draft', 'published'].includes(status)) return sendError(res, 400, 'حالة الدرس غير صالحة.');

      let questionsJson = row.questions_json;
      if (Array.isArray(body.questions)) {
        const cleaned = [];
        for (const q of body.questions) {
          const prompt = String(q?.prompt || '').trim();
          if (!prompt) continue;
          const choices = Array.isArray(q.choices)
            ? q.choices.map((c) => String(c ?? '').trim()).filter(Boolean)
            : [];
          if (choices.length < 2) {
            return sendError(res, 400, `السؤال "${prompt}" يحتاج اختيارين على الأقل.`);
          }
          let correctIndex = Number(q.correct_index || 0);
          if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex >= choices.length) {
            correctIndex = 0;
          }
          cleaned.push({ prompt, choices, correct_index: correctIndex });
        }
        questionsJson = JSON.stringify(cleaned);
      }

      const ts = nowIso();
      db.prepare(`
        UPDATE materials
        SET title = ?, notes_text = ?, questions_json = ?, status = ?, updated_at = ?
        WHERE id = ?
      `).run(title, notesText, questionsJson, status, ts, lessonId);

      const updated = db.prepare(`
        SELECT m.*, c.name AS class_name, c.subject
        FROM materials m
        JOIN classrooms c ON c.id = m.class_id
        WHERE m.id = ?
      `).get(lessonId);

      return sendJson(res, 200, { lesson: formatLessonRow(updated, true) });
    }
  }

  // Lesson quiz submission: POST /api/lessons/:id/submissions
  const subMatch = pathname.match(/^\/api\/lessons\/([^/]+)\/submissions$/);
  if (method === 'POST' && subMatch) {
    if (user.role !== 'student') {
      return sendError(res, 403, 'تسليم الكويز مخصص للطلاب.');
    }
    const lessonId = decodeURIComponent(subMatch[1]);
    const lesson = db.prepare('SELECT * FROM materials WHERE id = ?').get(lessonId);
    if (!lesson || lesson.status !== 'published') return sendError(res, 404, 'الدرس غير متاح.');
    if (!isStudentInClass(user.id, lesson.class_id)) return sendError(res, 403, 'لست منضمًا لهذا الفصل.');

    const questions = parseQuestionsJson(lesson.questions_json, true);
    if (!questions.length) return sendError(res, 400, 'لا توجد أسئلة في هذا الدرس بعد.');

    const body = await readJsonBody(req);
    const answers = Array.isArray(body.answers) ? body.answers.map((x) => Number(x)) : [];
    let correct = 0;
    for (let i = 0; i < questions.length; i++) {
      if (answers[i] === questions[i].correct_index) correct++;
    }
    const total = questions.length;
    const percent = total ? Math.round((correct * 100) / total) : 0;
    const id = uid();
    const ts = nowIso();
    db.prepare(`
      INSERT INTO submissions (id, material_id, student_id, answers_json, correct, total, percent, submitted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, lessonId, user.id, JSON.stringify(answers), correct, total, percent, ts);

    return sendJson(res, 201, {
      submission: { id, lesson_id: lessonId, correct, total, percent, submitted_at: ts },
    });
  }

  // Progress / submissions list
  if (method === 'GET' && pathname === '/api/progress') {
    if (user.role === 'student') {
      const submissions = db.prepare(`
        SELECT s.id, s.student_id, s.material_id AS lesson_id, s.correct, s.total, s.percent, s.submitted_at,
               m.title AS lesson_title, c.name AS class_name
        FROM submissions s
        JOIN materials m ON m.id = s.material_id
        JOIN classrooms c ON c.id = m.class_id
        WHERE s.student_id = ?
        ORDER BY s.submitted_at DESC
      `).all(user.id);
      return sendJson(res, 200, { submissions });
    }
    if (user.role === 'teacher') {
      const submissions = db.prepare(`
        SELECT s.id, s.student_id, u.name AS student_name, s.material_id AS lesson_id,
               s.correct, s.total, s.percent, s.submitted_at,
               m.title AS lesson_title, c.name AS class_name
        FROM submissions s
        JOIN users u ON u.id = s.student_id
        JOIN materials m ON m.id = s.material_id
        JOIN classrooms c ON c.id = m.class_id
        WHERE c.teacher_id = ?
        ORDER BY s.submitted_at DESC
      `).all(user.id);
      return sendJson(res, 200, { submissions });
    }
    if (user.role === 'admin') {
      const submissions = db.prepare(`
        SELECT s.id, s.student_id, u.name AS student_name, s.material_id AS lesson_id,
               s.correct, s.total, s.percent, s.submitted_at,
               m.title AS lesson_title, c.name AS class_name
        FROM submissions s
        JOIN users u ON u.id = s.student_id
        JOIN materials m ON m.id = s.material_id
        JOIN classrooms c ON c.id = m.class_id
        ORDER BY s.submitted_at DESC
      `).all();
      return sendJson(res, 200, { submissions });
    }
    return sendJson(res, 200, { submissions: [] });
  }

  // Notebook preferences
  if (pathname === '/api/notebook/preferences') {
    if (method === 'GET') {
      const materialId = String(searchParams.get('material_id') || '').trim();
      if (!materialId) return sendJson(res, 200, { preferences: null });
      const pref = db.prepare(`
        SELECT paper, font_size, ink, highlight
        FROM notebook_prefs
        WHERE user_id = ? AND material_id = ?
      `).get(user.id, materialId);
      return sendJson(res, 200, { preferences: pref || null });
    }
    if (method === 'PUT') {
      const body = await readJsonBody(req);
      const materialId = String(body.material_id || '').trim();
      if (!materialId) return sendError(res, 400, 'معرف الدرس مطلوب.');
      const paper = ['plain', 'lined', 'grid'].includes(body.paper) ? body.paper : 'lined';
      const fontSize = Math.min(30, Math.max(14, Number(body.font_size || 18)));
      const ink = String(body.ink || 'navy').slice(0, 30);
      const highlight = String(body.highlight || 'gold').slice(0, 30);
      db.prepare(`
        INSERT INTO notebook_prefs (user_id, material_id, paper, font_size, ink, highlight, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, material_id) DO UPDATE SET
          paper = excluded.paper,
          font_size = excluded.font_size,
          ink = excluded.ink,
          highlight = excluded.highlight,
          updated_at = excluded.updated_at
      `).run(user.id, materialId, paper, fontSize, ink, highlight, nowIso());
      return sendJson(res, 200, { preferences: { paper, font_size: fontSize, ink, highlight } });
    }
  }

  // Parent: link child
  if (method === 'POST' && pathname === '/api/parent/link') {
    if (!['parent', 'admin'].includes(user.role)) {
      return sendError(res, 403, 'ربط حساب الطالب مخصص لولي الأمر.');
    }
    const body = await readJsonBody(req);
    const code = String(body.parent_code || '').trim().toUpperCase();
    if (!code) return sendError(res, 400, 'اكتب كود الربط.');
    const student = db.prepare("SELECT id, name, stage, grade FROM users WHERE role = 'student' AND UPPER(parent_code) = ?").get(code);
    if (!student) return sendError(res, 404, 'كود الربط غير صحيح. تأكد منه من صفحة «ملفي» لدى الطالب.');
    db.prepare(`
      INSERT OR IGNORE INTO parent_links (parent_id, student_id, linked_at)
      VALUES (?, ?, ?)
    `).run(user.id, student.id, nowIso());
    return sendJson(res, 200, { ok: true, student });
  }

  // Parent: list linked children
  if (method === 'GET' && pathname === '/api/parent/children') {
    if (!['parent', 'admin'].includes(user.role)) {
      return sendError(res, 403, 'هذه الصفحة مخصصة لولي الأمر.');
    }
    const children = db.prepare(`
      SELECT u.id, u.name, u.stage, u.grade,
             COUNT(s.id) AS submissions,
             COALESCE(AVG(s.percent), 0) AS average_percent
      FROM parent_links pl
      JOIN users u ON u.id = pl.student_id
      LEFT JOIN submissions s ON s.student_id = u.id
      WHERE pl.parent_id = ?
      GROUP BY u.id
      ORDER BY pl.linked_at DESC
    `).all(user.id);
    return sendJson(res, 200, { children });
  }

  // Videos: list & upload
  if (pathname === '/api/videos') {
    if (method === 'GET') {
      if (user.role === 'teacher') {
        const rows = db.prepare(`
          SELECT v.*, c.name AS class_name, 0 AS resume_seconds
          FROM videos v
          JOIN classrooms c ON c.id = v.class_id
          WHERE c.teacher_id = ?
          ORDER BY v.created_at DESC
        `).all(user.id);
        return sendJson(res, 200, { videos: rows.map(formatVideoRow) });
      }
      if (user.role === 'admin') {
        const rows = db.prepare(`
          SELECT v.*, c.name AS class_name, 0 AS resume_seconds
          FROM videos v
          JOIN classrooms c ON c.id = v.class_id
          ORDER BY v.created_at DESC
        `).all();
        return sendJson(res, 200, { videos: rows.map(formatVideoRow) });
      }
      if (user.role === 'student') {
        const rows = db.prepare(`
          SELECT v.*, c.name AS class_name, COALESCE(vp.seconds, 0) AS resume_seconds
          FROM videos v
          JOIN classrooms c ON c.id = v.class_id
          JOIN memberships m ON m.class_id = c.id
          LEFT JOIN video_progress vp ON vp.video_id = v.id AND vp.student_id = ?
          WHERE m.student_id = ? AND v.published = 1
          ORDER BY v.created_at DESC
        `).all(user.id, user.id);
        return sendJson(res, 200, { videos: rows.map(formatVideoRow) });
      }
      return sendJson(res, 200, { videos: [] });
    }

    if (method === 'POST') {
      if (!['teacher', 'admin'].includes(user.role)) {
        return sendError(res, 403, 'رفع الفيديوهات متاح للمدرس أو المسؤول فقط.');
      }
      const body = await readJsonBody(req, 136 * 1024 * 1024);
      const classId = String(body.class_id || '').trim();
      const title = String(body.title || '').trim();
      const description = String(body.description || '').trim();
      const transcript = String(body.transcript || '').trim();
      const captions = String(body.captions || '').trim();

      if (!classId || !title) return sendError(res, 400, 'الفصل وعنوان الفيديو مطلوبان.');
      if (!canManageClass(user, classId)) return sendError(res, 403, 'لا يمكنك رفع فيديو لهذا الفصل.');
      if (!body.file_data) return sendError(res, 400, 'اختر ملف فيديو.');

      const decoded = decodeDataUrl(body.file_data, body.mime);
      if (decoded.buffer.length > MAX_VIDEO_BYTES) {
        return sendError(res, 413, 'حجم الفيديو أكبر من 96 MB.');
      }
      const ext = ALLOWED_VIDEO_MIMES.get(decoded.mime);
      if (!ext) {
        return sendError(res, 400, 'صيغة الفيديو غير مدعومة (MP4, WebM, MOV, M4V, OGV فقط).');
      }
      const id = uid();
      const storagePath = `${id}${ext}`;
      const originalFilename = path.basename(String(body.filename || `video${ext}`)).slice(0, 140);
      fs.writeFileSync(path.join(VIDEOS_DIR, storagePath), decoded.buffer);

      const ts = nowIso();
      db.prepare(`
        INSERT INTO videos (
          id, class_id, teacher_id, title, description, transcript, captions,
          original_filename, storage_path, mime_type, published, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      `).run(id, classId, user.id, title, description, transcript, captions, originalFilename, storagePath, decoded.mime, ts, ts);

      const row = db.prepare(`
        SELECT v.*, c.name AS class_name, 0 AS resume_seconds
        FROM videos v
        JOIN classrooms c ON c.id = v.class_id
        WHERE v.id = ?
      `).get(id);
      return sendJson(res, 201, { video: formatVideoRow(row) });
    }
  }

  // Video question answer: POST /api/videos/answer
  if (method === 'POST' && pathname === '/api/videos/answer') {
    if (user.role !== 'student') return sendError(res, 403, 'الإجابة على أسئلة الفيديو مخصصة للطلاب.');
    const body = await readJsonBody(req);
    const questionId = String(body.question_id || '').trim();
    const selectedIndex = Number(body.selected_index);
    const q = db.prepare(`
      SELECT q.*, v.class_id, v.published
      FROM video_questions q
      JOIN videos v ON v.id = q.video_id
      WHERE q.id = ?
    `).get(questionId);
    if (!q || !q.published || !isStudentInClass(user.id, q.class_id)) {
      return sendError(res, 403, 'هذا السؤال غير متاح لك.');
    }
    const isCorrect = selectedIndex === Number(q.correct_index) ? 1 : 0;
    db.prepare(`
      INSERT INTO video_answers (id, question_id, video_id, student_id, selected_index, is_correct, answered_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(uid(), q.id, q.video_id, user.id, selectedIndex, isCorrect, nowIso());

    return sendJson(res, 200, {
      correct: Boolean(isCorrect),
      message: isCorrect ? 'إجابة ممتازة! كمل الفيديو 👏' : 'إجابة تحتاج مراجعة — ركّز في الجزء ده وكمل الفيديو 💡',
    });
  }

  // Video-specific routes: /api/videos/:id/...
  const videoSingleMatch = pathname.match(/^\/api\/videos\/([^/]+)$/);
  if (videoSingleMatch && method === 'PATCH') {
    const videoId = decodeURIComponent(videoSingleMatch[1]);
    const video = db.prepare(`
      SELECT v.*, c.teacher_id AS class_teacher_id
      FROM videos v JOIN classrooms c ON c.id = v.class_id
      WHERE v.id = ?
    `).get(videoId);
    if (!video) return sendError(res, 404, 'الفيديو غير موجود.');
    const isManager = user.role === 'admin' || (user.role === 'teacher' && video.class_teacher_id === user.id);
    if (!isManager) return sendError(res, 403, 'تعديل الفيديو متاح للمدرس أو المسؤول فقط.');

    const body = await readJsonBody(req);
    const published = body.published !== undefined ? (body.published ? 1 : 0) : video.published;
    const title = body.title !== undefined ? String(body.title).trim() || video.title : video.title;
    const description = body.description !== undefined ? String(body.description) : video.description;
    const transcript = body.transcript !== undefined ? String(body.transcript) : video.transcript;
    const captions = body.captions !== undefined ? String(body.captions) : video.captions;

    db.prepare(`
      UPDATE videos SET published = ?, title = ?, description = ?, transcript = ?, captions = ?, updated_at = ?
      WHERE id = ?
    `).run(published, title, description, transcript, captions, nowIso(), videoId);

    const updated = db.prepare(`
      SELECT v.*, c.name AS class_name, 0 AS resume_seconds
      FROM videos v JOIN classrooms c ON c.id = v.class_id
      WHERE v.id = ?
    `).get(videoId);
    return sendJson(res, 200, { video: formatVideoRow(updated) });
  }

  const videoSubMatch = pathname.match(/^\/api\/videos\/([^/]+)\/(stream|questions|notes|progress)$/);
  if (videoSubMatch) {
    const videoId = decodeURIComponent(videoSubMatch[1]);
    const action = videoSubMatch[2];
    const video = db.prepare(`
      SELECT v.*, c.teacher_id AS class_teacher_id
      FROM videos v JOIN classrooms c ON c.id = v.class_id
      WHERE v.id = ?
    `).get(videoId);
    if (!video) return sendError(res, 404, 'الفيديو غير موجود.');

    const isManager = user.role === 'admin' || (user.role === 'teacher' && video.class_teacher_id === user.id);
    const isAllowedStudent = user.role === 'student' && Boolean(video.published) && isStudentInClass(user.id, video.class_id);

    if (action === 'stream' && method === 'GET') {
      if (!isManager && !isAllowedStudent) return sendError(res, 403, 'ليس لديك صلاحية مشاهدة هذا الفيديو.');
      return streamVideoFile(req, res, video);
    }

    if (action === 'questions') {
      if (method === 'GET') {
        if (!isManager && !isAllowedStudent) return sendError(res, 403, 'غير مصرح بالوصول.');
        const rows = db.prepare('SELECT * FROM video_questions WHERE video_id = ? ORDER BY seconds ASC, created_at ASC').all(videoId);
        const questions = rows.map((q) => {
          let choices = [];
          try { choices = JSON.parse(q.choices_json || '[]'); } catch { choices = []; }
          const item = { id: q.id, video_id: q.video_id, seconds: q.seconds, prompt: q.prompt, choices };
          if (isManager) item.correct_index = q.correct_index;
          return item;
        });
        return sendJson(res, 200, { questions });
      }
      if (method === 'POST') {
        if (!isManager) return sendError(res, 403, 'إضافة أسئلة الفيديو متاحة للمدرس فقط.');
        const body = await readJsonBody(req);
        const prompt = String(body.prompt || '').trim();
        const choices = Array.isArray(body.choices) ? body.choices.map((c) => String(c).trim()).filter(Boolean) : [];
        const seconds = Math.max(0, Math.floor(Number(body.seconds || 0)));
        let correctIndex = Number(body.correct_index || 0);
        if (!prompt) return sendError(res, 400, 'اكتب نص السؤال.');
        if (choices.length < 2) return sendError(res, 400, 'أضف اختيارين على الأقل.');
        if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex >= choices.length) correctIndex = 0;

        const id = uid();
        db.prepare(`
          INSERT INTO video_questions (id, video_id, seconds, prompt, choices_json, correct_index, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(id, videoId, seconds, prompt, JSON.stringify(choices), correctIndex, nowIso());
        return sendJson(res, 201, { question: { id, video_id: videoId, seconds, prompt, choices, correct_index: correctIndex } });
      }
    }

    if (action === 'notes') {
      if (!isAllowedStudent && !isManager) return sendError(res, 403, 'غير مصرح بالوصول.');
      if (method === 'GET') {
        const notes = db.prepare(`
          SELECT id, video_id, seconds, text, created_at
          FROM video_notes
          WHERE video_id = ? AND student_id = ?
          ORDER BY seconds ASC, created_at ASC
        `).all(videoId, user.id);
        return sendJson(res, 200, { notes });
      }
      if (method === 'POST') {
        const body = await readJsonBody(req);
        const text = String(body.text || '').trim();
        const seconds = Math.max(0, Math.floor(Number(body.seconds || 0)));
        if (!text) return sendError(res, 400, 'اكتب نص الملاحظة.');
        const id = uid();
        const ts = nowIso();
        db.prepare(`
          INSERT INTO video_notes (id, video_id, student_id, seconds, text, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(id, videoId, user.id, seconds, text, ts);
        return sendJson(res, 201, { note: { id, video_id: videoId, seconds, text, created_at: ts } });
      }
    }

    if (action === 'progress' && method === 'POST') {
      if (!isAllowedStudent && !isManager) return sendError(res, 403, 'غير مصرح بالوصول.');
      const body = await readJsonBody(req);
      const seconds = Math.max(0, Math.floor(Number(body.seconds || 0)));
      if (user.role === 'student') {
        db.prepare(`
          INSERT INTO video_progress (video_id, student_id, seconds, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(video_id, student_id) DO UPDATE SET
            seconds = excluded.seconds,
            updated_at = excluded.updated_at
        `).run(videoId, user.id, seconds, nowIso());
      }
      return sendJson(res, 200, { ok: true, seconds });
    }
  }

  // Teacher video progress & results
  if (method === 'GET' && pathname === '/api/video-progress') {
    if (!['teacher', 'admin'].includes(user.role)) return sendError(res, 403, 'غير مصرح بالوصول.');
    const videoId = String(searchParams.get('video_id') || '').trim();
    const video = db.prepare('SELECT v.*, c.teacher_id AS class_teacher_id FROM videos v JOIN classrooms c ON c.id = v.class_id WHERE v.id = ?').get(videoId);
    if (!video) return sendError(res, 404, 'الفيديو غير موجود.');
    if (user.role === 'teacher' && video.class_teacher_id !== user.id) return sendError(res, 403, 'غير مصرح بالوصول.');
    const progress = db.prepare(`
      SELECT vp.student_id, u.name AS student_name, c.name AS class_name, vp.seconds, vp.updated_at
      FROM video_progress vp
      JOIN users u ON u.id = vp.student_id
      JOIN videos v ON v.id = vp.video_id
      JOIN classrooms c ON c.id = v.class_id
      WHERE vp.video_id = ?
      ORDER BY vp.updated_at DESC
    `).all(videoId);
    return sendJson(res, 200, { progress });
  }

  if (method === 'GET' && pathname === '/api/video-results') {
    if (!['teacher', 'admin'].includes(user.role)) return sendError(res, 403, 'غير مصرح بالوصول.');
    const videoId = String(searchParams.get('video_id') || '').trim();
    const video = db.prepare('SELECT v.*, c.teacher_id AS class_teacher_id FROM videos v JOIN classrooms c ON c.id = v.class_id WHERE v.id = ?').get(videoId);
    if (!video) return sendError(res, 404, 'الفيديو غير موجود.');
    if (user.role === 'teacher' && video.class_teacher_id !== user.id) return sendError(res, 403, 'غير مصرح بالوصول.');
    const results = db.prepare(`
      SELECT va.id, va.student_id, u.name AS student_name, q.prompt, q.seconds,
             va.selected_index, va.is_correct, va.answered_at
      FROM video_answers va
      JOIN users u ON u.id = va.student_id
      JOIN video_questions q ON q.id = va.question_id
      WHERE va.video_id = ?
      ORDER BY va.answered_at DESC
    `).all(videoId);
    return sendJson(res, 200, { results });
  }

  // Admin AI settings
  if (pathname === '/api/admin/ai') {
    if (user.role !== 'admin') return sendError(res, 403, 'إعدادات الذكاء الاصطناعي متاحة لحساب المسؤول فقط.');
    if (method === 'GET') {
      const row = getRawAiSettings();
      return sendJson(res, 200, {
        settings: sanitizeAiSettings(row),
        usage: getMonthlyUsage(),
        history: getUsageHistory(25),
      });
    }
    if (method === 'PUT') {
      const body = await readJsonBody(req);
      const current = getRawAiSettings();
      const allowedProviders = ['ollama', 'gemini', 'openai', 'compatible'];
      const provider = allowedProviders.includes(body.provider) ? body.provider : current.provider;
      const model = String(body.model ?? current.model).trim();
      const baseUrl = String(body.base_url ?? current.base_url).trim();
      const rawKey = String(body.api_key || '').trim();
      const encryptedKey = rawKey ? encryptSecret(rawKey) : current.encrypted_api_key;
      const monthlyLimit = Math.max(0, Math.floor(Number(body.monthly_request_limit ?? current.monthly_request_limit ?? 0)));
      const parsePrice = (v) => (v === '' || v === null || v === undefined ? null : Math.max(0, Number(v)));
      const inPrice = parsePrice(body.input_price_per_1k);
      const outPrice = parsePrice(body.output_price_per_1k);
      const fallbackEnabled = body.fallback_enabled ? 1 : 0;
      const fallbackModel = String(body.fallback_model ?? current.fallback_model ?? 'llama3.2').trim();
      const fallbackUrl = String(body.fallback_url ?? current.fallback_url ?? 'http://127.0.0.1:11434').trim();
      const enabled = body.enabled ? 1 : 0;

      db.prepare(`
        UPDATE ai_settings SET
          provider = ?, model = ?, base_url = ?, encrypted_api_key = ?,
          monthly_request_limit = ?, input_price_per_1k = ?, output_price_per_1k = ?,
          fallback_enabled = ?, fallback_model = ?, fallback_url = ?, enabled = ?, updated_at = ?
        WHERE id = 1
      `).run(
        provider,
        model,
        baseUrl,
        encryptedKey,
        monthlyLimit,
        Number.isFinite(inPrice) ? inPrice : null,
        Number.isFinite(outPrice) ? outPrice : null,
        fallbackEnabled,
        fallbackModel,
        fallbackUrl,
        enabled,
        nowIso()
      );

      return sendJson(res, 200, { ok: true, settings: sanitizeAiSettings(getRawAiSettings()) });
    }
  }

  // Admin AI connection test
  if (method === 'POST' && pathname === '/api/ai/test') {
    if (user.role !== 'admin') return sendError(res, 403, 'اختبار الاتصال متاح لحساب المسؤول فقط.');
    const body = await readJsonBody(req);
    const result = await testAiConnection(user.id, body);
    return sendJson(res, 200, result);
  }

  // AI Draft generation (teacher/admin)
  if (method === 'POST' && pathname === '/api/ai/generate') {
    if (!['teacher', 'admin'].includes(user.role)) {
      return sendError(res, 403, 'إنشاء مسودة الدرس متاح للمدرس أو المسؤول فقط.');
    }
    const body = await readJsonBody(req);
    const subject = String(body.subject || '').trim().slice(0, 80);
    const text = String(body.text || '').trim().slice(0, 12000);
    if (!text) return sendError(res, 400, 'اكتب نص الدرس أولًا.');

    const systemPrompt = [
      'أنت مساعد تربوي عربي تساعد المدرس في تنظيم مسودة كشكول درس واضح ومنظّم للطلاب.',
      'التزم بدقة بالمحتوى العلمي الموجود في النص دون اختراع معلومات غير دقيقة.',
      'إذا احتوى النص على آيات قرآنية كريمة، احتفظ بها حرفيًا كما وردت ولا تغيّر أو تؤلف أي نص قرآني أبدًا.',
      'رتّب المسودة بعناوين واضحة ونقاط مرتبة وأمثلة مبسطة لتكون جاهزة لمراجعة المدرس.',
    ].join(' ');
    const userPrompt = `المادة: ${subject || 'عام'}\n\nمحتوى الدرس المراد تنظيمه كمسودة:\n${text}`;
    const answer = await runAiTask({ userId: user.id, feature: 'lesson_draft', systemPrompt, userPrompt });
    return sendJson(res, 200, { answer });
  }

  // AI Tutor (student/teacher/admin — uses lesson text only, zero student PII)
  if (method === 'POST' && pathname === '/api/ai/ask') {
    const body = await readJsonBody(req);
    const subject = String(body.subject || '').trim().slice(0, 80);
    const text = String(body.text || '').trim().slice(0, 12000);
    const question = String(body.question || '').trim().slice(0, 1000);
    if (!question) return sendError(res, 400, 'اكتب سؤالك أولًا.');

    const systemPrompt = [
      'أنت معلم مساعد مشجّع تشرح للطلاب بلغة عربية واضحة ومبسطة اعتمادًا على محتوى الدرس المعطى فقط.',
      'إذا كان السؤال خارج محتوى الدرس، وضّح ذلك بلطف وشجّع الطالب على الرجوع لمعلمه.',
      'لا تؤلّف أو تعدّل أي نص قرآني أبدًا.',
    ].join(' ');
    const userPrompt = `المادة: ${subject || 'عام'}\n\nمحتوى الدرس:\n${text}\n\nسؤال الطالب:\n${question}`;
    const answer = await runAiTask({ userId: user.id, feature: 'lesson_tutor', systemPrompt, userPrompt });
    return sendJson(res, 200, { answer });
  }

  return sendError(res, 404, 'نقطة النهاية غير موجودة.');
}

export function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const host = req.headers.host || 'localhost';
      const url = new URL(req.url || '/', `http://${host}`);

      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url);
        return;
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        if (serveStatic(req, res, url.pathname)) return;
        // SPA fallback for client routes (never exposes backend/storage)
        if (!url.pathname.includes('.')) {
          if (serveStatic(req, res, '/')) return;
        }
      }

      sendError(res, 404, 'الصفحة غير موجودة.');
    } catch (err) {
      const status = err?.status && Number.isInteger(err.status) ? err.status : 500;
      const isExpectedError = status < 500 || status === 502 || status === 503;
      const message = isExpectedError
        ? (err?.message || 'طلب غير صالح.')
        : 'حصل خطأ داخلي في الخادم. جرّب مرة تانية.';
      if (!isExpectedError) {
        console.error('[server error]', err);
      }
      if (!res.headersSent) {
        sendError(res, status, message);
      } else {
        res.end();
      }
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const PORT = Number(process.env.PORT || 8080);
  const HOST = process.env.HOST || '0.0.0.0';
  const server = createServer();
  server.listen(PORT, HOST, () => {
    console.log(`Ya Wad Ya Shater Ya Laeeb running on http://${HOST}:${PORT}`);
  });
}
