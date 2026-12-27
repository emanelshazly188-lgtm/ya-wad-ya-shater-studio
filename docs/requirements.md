# Product requirements — يا واد يا شاطر يا لعيب

## Product goal

Build an Arabic-first learning platform for students, teachers, and guardians. The platform should help a teacher publish one lesson and let each student study it in a preferred visual style, while keeping the academic material reviewable and the student's progress persistent.

## Users

- **Student:** joins a class, chooses a learning theme and companion, reads a lesson notebook, answers teacher-approved questions, and resumes progress after signing in again.
- **Teacher:** creates classes, uploads lesson files or text, reviews extracted material, adds questions, publishes lessons and videos, and checks results.
- **Guardian:** links to a student with a one-time-style join code and sees that student's learning activity.
- **Administrator:** configures optional AI providers and reviews non-content usage status.

## MVP workflows

1. Register and sign in with an account role.
2. Teacher creates a class and shares its join code.
3. Teacher creates a draft lesson from text or an uploaded PDF/image. Text PDFs are extracted locally when the optional PDF package is installed; image OCR is only available when a local OCR engine is installed. Otherwise the teacher can paste or edit the source text.
4. Teacher reviews the notebook text and authors multiple-choice questions before publishing.
5. Student joins the class, opens the published lesson, chooses notebook paper/ink settings, answers the quiz, and sees saved progress.
6. Teacher views quiz submissions and class results.
7. Guardian links to the student's account and sees the linked student's progress.
8. Teacher uploads a video, adds a manual transcript or captions, and publishes it. Student playback position and timestamped notes persist. Teacher-created questions can be placed at timestamps.
9. Administrator can configure an optional provider. AI features stay clearly unavailable until a real provider responds; the non-AI lesson workflow remains usable.

## Experience requirements

- Arabic RTL is the default; the UI must also remain readable when Arabic and English appear together.
- Theme choices come from student preference, not gender.
- Use original, age-appropriate illustrations and a reduced-motion option.
- Do not display public student profiles, public contact details, or student locations.
- Generated educational material is a draft until a teacher approves it.
- Quran learning content must come from teacher-supplied or trusted sources; AI must not generate or alter Quranic text.
- No student needs to provide an API key. Provider credentials are entered only by an administrator and kept on the server.
- Demo/mock behavior must be labeled and must never be presented as a successful external AI request.

## Scope boundaries

The working first version is a responsive local web MVP so it can be tried on a Windows computer and opened on other devices on the same network. It is not yet a signed Windows, Android, or iOS app. Managed cloud deployment, formal guardian consent flows, hosted OCR, audio transcription, offline sync, and production child-privacy review remain later work.

## Success criteria

- A teacher can create a class, draft and publish a lesson, and see a student's submitted score.
- A student can register, join the class, choose a theme, study, submit a quiz, sign out, and recover saved progress at sign-in.
- A guardian can link to a student and see only linked student data.
- A teacher can upload and publish a video; the student can resume it and save timestamped notes.
- A teacher can review saved video watch progress and timestamped question results.
- Missing provider credentials, failed requests, unsupported OCR, or unavailable transcription are reported honestly and do not block core learning.
