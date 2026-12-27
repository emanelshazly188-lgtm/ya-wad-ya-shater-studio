import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

export const STORAGE_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, 'storage');

export const MATERIALS_DIR = path.join(STORAGE_DIR, 'materials');
export const VIDEOS_DIR = path.join(STORAGE_DIR, 'videos');
export const DB_PATH = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.join(STORAGE_DIR, 'app.sqlite3');

for (const dir of [STORAGE_DIR, MATERIALS_DIR, VIDEOS_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

const schemaSql = fs.readFileSync(path.join(ROOT_DIR, 'database', 'schema.sql'), 'utf8');
db.exec(schemaSql);

export function nowIso() {
  return new Date().toISOString();
}

export function uid() {
  return crypto.randomUUID();
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function generateCode(length = 6) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

export function generateUniqueClassCode() {
  for (let attempt = 0; attempt < 25; attempt++) {
    const code = generateCode(6);
    const exists = db.prepare('SELECT 1 FROM classrooms WHERE join_code = ?').get(code);
    if (!exists) return code;
  }
  return generateCode(8);
}

export function generateUniqueParentCode() {
  for (let attempt = 0; attempt < 25; attempt++) {
    const code = generateCode(6);
    const exists = db.prepare('SELECT 1 FROM users WHERE parent_code = ?').get(code);
    if (!exists) return code;
  }
  return generateCode(8);
}

export function formatUser(row) {
  if (!row) return null;
  let interests = [];
  try {
    const parsed = JSON.parse(row.interests_json || '[]');
    if (Array.isArray(parsed)) interests = parsed;
  } catch {
    interests = [];
  }
  return {
    id: row.id,
    role: row.role,
    name: row.name,
    email: row.email,
    stage: row.stage || '',
    grade: row.grade || '',
    theme: row.theme || 'football',
    companion: row.companion || 'robot',
    interests,
    parent_code: row.role === 'student' ? (row.parent_code || '') : undefined,
    created_at: row.created_at,
  };
}

export function ensureInitialData() {
  const aiRow = db.prepare('SELECT id FROM ai_settings WHERE id = 1').get();
  if (!aiRow) {
    db.prepare(`
      INSERT INTO ai_settings (
        id, provider, model, base_url, encrypted_api_key,
        monthly_request_limit, input_price_per_1k, output_price_per_1k,
        fallback_enabled, fallback_model, fallback_url, enabled, updated_at
      ) VALUES (1, 'ollama', 'llama3.2', 'http://127.0.0.1:11434', '', 250, NULL, NULL, 0, 'llama3.2', 'http://127.0.0.1:11434', 0, ?)
    `).run(nowIso());
  }

  if (process.env.DISABLE_DEMO_SEED === '1') return;

  const userCount = db.prepare('SELECT COUNT(*) AS count FROM users').get().count;
  if (userCount > 0) return;

  const ts = nowIso();
  const teacherId = uid();
  const studentId = uid();
  const parentId = uid();
  const adminId = uid();

  const insertUser = db.prepare(`
    INSERT INTO users (id, role, name, email, password_hash, stage, grade, theme, companion, interests_json, parent_code, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insertUser.run(
    teacherId,
    'teacher',
    'أ. كريم المنصوري',
    'teacher@shater.edu',
    hashPassword('Demo1234!'),
    'إعدادي',
    'أولى إعدادي',
    'nature',
    'book',
    JSON.stringify(['علوم']),
    null,
    ts
  );

  insertUser.run(
    studentId,
    'student',
    'آدم طارق',
    'student@shater.edu',
    hashPassword('Demo1234!'),
    'إعدادي',
    'أولى إعدادي',
    'football',
    'robot',
    JSON.stringify(['كرة القدم', 'فضاء', 'روبوتات']),
    'ADAM26',
    ts
  );

  insertUser.run(
    parentId,
    'parent',
    'طارق عبد الرحمن',
    'parent@shater.edu',
    hashPassword('Demo1234!'),
    '',
    '',
    'nature',
    'book',
    '[]',
    null,
    ts
  );

  insertUser.run(
    adminId,
    'admin',
    'مسؤول المنصة',
    'admin@shater.edu',
    hashPassword('Admin1234!'),
    '',
    '',
    'space',
    'robot',
    '[]',
    null,
    ts
  );

  const classId = uid();
  db.prepare(`
    INSERT INTO classrooms (id, teacher_id, name, subject, stage, grade, join_code, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(classId, teacherId, 'أبطال أولى إعدادي', 'رياضيات', 'إعدادي', 'أولى إعدادي', 'MATH26', ts);

  db.prepare(`
    INSERT INTO memberships (class_id, student_id, joined_at)
    VALUES (?, ?, ?)
  `).run(classId, studentId, ts);

  db.prepare(`
    INSERT INTO parent_links (parent_id, student_id, linked_at)
    VALUES (?, ?, ?)
  `).run(parentId, studentId, ts);

  const lessonText = [
    'الدرس الأول: الأعداد النسبية وتمثيلها على خط الأعداد',
    '',
    '١) ما هو العدد النسبي؟',
    'العدد النسبي هو أي عدد يمكن كتابته على صورة بسط ومقام (أ / ب)، بشرط أن يكون أ و ب عددين صحيحين، وأن يكون المقام ب لا يساوي الصفر.',
    '',
    '٢) أمثلة سريعة:',
    '- العدد 3/4 عدد نسبي لأن البسط 3 والمقام 4 والمقام لا يساوي صفرًا.',
    '- العدد الصحيح 5 هو أيضًا عدد نسبي لأنه يساوي 5/1.',
    '- الكسر العشري 0.5 عدد نسبي لأنه يساوي 1/2.',
    '',
    '٣) فكرة مهمة للمراجعة:',
    'إذا تساوى البسط مع الصفر وكان المقام لا يساوي صفرًا، فإن قيمة العدد النسبي تساوي صفرًا (مثل 0/7 = 0).',
  ].join('\n');

  const sampleQuestions = [
    {
      prompt: 'ما الشرط الأساسي لكي يكون الكسر (أ / ب) عددًا نسبيًا؟',
      choices: [
        'أن يكون المقام (ب) لا يساوي الصفر',
        'أن يكون البسط أكبر من المقام دائمًا',
        'أن يكون البسط عددًا زوجيًا',
        'أن يكون المقام يساوي صفرًا',
      ],
      correct_index: 0,
    },
    {
      prompt: 'أي مما يلي يمثّل العدد 0.25 في صورة عدد نسبي؟',
      choices: ['1 / 2', '1 / 4', '3 / 4', '2 / 5'],
      correct_index: 1,
    },
    {
      prompt: 'ما قيمة العدد النسبي (0 / 9)؟',
      choices: ['9', '1', '0', 'غير معرّف'],
      correct_index: 2,
    },
  ];

  const materialId = uid();
  db.prepare(`
    INSERT INTO materials (
      id, class_id, teacher_id, title, original_filename, storage_path, mime_type,
      original_text, notes_text, questions_json, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, '', '', '', ?, ?, ?, 'published', ?, ?)
  `).run(
    materialId,
    classId,
    teacherId,
    'مقدمة الأعداد النسبية',
    lessonText,
    lessonText,
    JSON.stringify(sampleQuestions),
    ts,
    ts
  );
}

ensureInitialData();
