# System architecture

## MVP deployment

```mermaid
flowchart LR
  Browser[Responsive Arabic web app] -->|same-origin JSON, session cookie| API[Python standard-library HTTP API]
  API --> DB[(SQLite for local MVP)]
  API --> Files[(Private local file storage)]
  API --> AI[Optional provider adapter]
  AI --> Ollama[Local Ollama]
  AI --> Gemini[Gemini API]
  AI --> OpenAI[OpenAI Responses API]
  AI --> Compat[OpenAI-compatible endpoint]
```

The product brief recommends Flutter, FastAPI, and PostgreSQL for the long-term multi-platform product. This project is intentionally a dependency-light, browser-based MVP because the workspace has no existing Flutter or backend project. The API and database boundaries are kept modular so the frontend and storage layer can later move to Flutter/FastAPI/PostgreSQL without changing the product workflows.

## Modules

- `backend/server.py`: HTTP routing, session management, authorization, AI adapters, file handling, and database access.
- `database/schema.sql`: documented relational model; runtime SQLite schema is initialized by the backend.
- `frontend/`: RTL web screens and interaction logic.
- `backend/storage/`: local uploaded files and server-only encryption key; excluded from version control.
- `docs/`: requirements, data model, screen map, roadmap, and operating-cost categories.

## Security boundaries

- Passwords use salted scrypt hashes. Sessions are opaque random tokens stored only as hashes in SQLite and sent in HttpOnly, SameSite cookies.
- Every class, lesson, video, parent link, and submission endpoint checks role and membership on the server.
- Provider keys are encrypted at rest with Fernet when `cryptography` is installed; they never appear in API responses or logs. The encryption key is local server state, ignored by Git.
- Provider requests are made only from the backend. Student identifiers and personal files are not sent to providers by default.
- File type, size, and generated storage names are validated. Files are not exposed through a public static directory.

## External provider adapter

- Ollama uses its local `/api/chat` endpoint and needs no key for local inference.
- Gemini uses `generateContent` with an API key in a request header.
- OpenAI uses the Responses API.
- Custom providers use an OpenAI-compatible chat-completions endpoint.
- Connection tests send a short non-personal prompt. Logs store provider, feature, timing, status, and token counts, not prompt or answer text.
- Requests are opt-in, bounded by configured request limits, and never silently fall back to a paid provider.
- If the administrator explicitly enables the local fallback, a failed non-local request may retry with the configured Ollama model. Otherwise the request fails visibly.

## Video behavior

Videos are stored privately on disk and streamed through an authorization-checked endpoint with byte-range support. Playback position and timestamped notes are stored per student. Teachers may enter transcript/captions manually. Automatic speech transcription is not claimed unless a compatible transcription service is separately added and tested.
