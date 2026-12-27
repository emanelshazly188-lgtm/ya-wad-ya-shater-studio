# Data model

```mermaid
erDiagram
  USERS ||--o{ CLASSROOMS : teaches
  USERS ||--o{ MEMBERSHIPS : joins
  CLASSROOMS ||--o{ MEMBERSHIPS : contains
  CLASSROOMS ||--o{ MATERIALS : has
  USERS ||--o{ SUBMISSIONS : submits
  MATERIALS ||--o{ SUBMISSIONS : receives
  USERS ||--o{ PARENT_LINKS : guardian
  USERS ||--o{ PARENT_LINKS : student
  USERS ||--o{ NOTEBOOK_PREFS : customizes
  CLASSROOMS ||--o{ VIDEOS : contains
  VIDEOS ||--o{ VIDEO_PROGRESS : tracks
  USERS ||--o{ VIDEO_PROGRESS : watches
  VIDEOS ||--o{ VIDEO_NOTES : has
  USERS ||--o{ VIDEO_NOTES : writes
  VIDEOS ||--o{ VIDEO_QUESTIONS : asks
  USERS ||--o{ AI_USAGE : triggers
```

## Tables

- `users`: role, credentials, stage/grade, theme, companion, and guardian-link code.
- `sessions`: hashed opaque token, user, and expiry.
- `classrooms`, `memberships`: teacher-owned classes and student membership.
- `materials`: private file metadata, source text, editable notebook text, draft/published state, and teacher-authored quiz JSON.
- `submissions`: quiz answers, score, and submission time.
- `notebook_prefs`: per-student paper, ink, type size, and highlight settings per lesson.
- `parent_links`: explicit guardian-to-student link.
- `videos`, `video_progress`, `video_notes`, `video_questions`, `video_answers`: video library, resume state, timestamped notes, and interactive questions/results.
- `ai_settings`: provider settings and encrypted API key.
- `ai_usage`: provider/feature/status, latency, token counts, and estimate fields only; no request content.

The schema uses SQLite for the local MVP. A PostgreSQL migration is needed before a shared production deployment.
