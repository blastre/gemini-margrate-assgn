# Meet Margaret

**Meet Margaret** is a lightweight AI-powered elderly-care voice simulation built with React, Vite, TypeScript, Tailwind CSS, and Cloudflare Workers with Static Assets using Groq REST APIs via native `fetch`.

## Architecture & AI Pipeline

Every spoken turn flows through a server-side Cloudflare Worker pipeline (`/api/turn`):

1. **Speech-to-Text (`whisper-large-v3-turbo`)**: Transcribes recorded WebM/WAV audio from the browser `MediaRecorder`.
2. **Distress Safety Gate**: Deterministic pre-LLM check for genuine student distress. If detected, stops Margaret's roleplay immediately, breaks character, advises contacting a trainer, and suspends the session.
3. **Conversation LLM (`GROQ_CHAT_MODEL`)**: Single main LLM call using compact state (`mood`, `trust`, `consent`, `memories`, `distress`) and a short recent history window.
4. **Two-Layer Verification**:
   - **Layer 1**: Rule-based checks on every response (valid JSON/fields, <=195 characters / <=48 words, consent rules, non-coercive language, distress/trust consistency).
   - **Layer 2**: Conditional verifier LLM call only when Layer 1 fails or flags sensitive transitions; at most **one** corrective LLM call, followed by a safe in-character fallback if needed.
5. **Text-to-Speech (`canopylabs/orpheus-v1-english`, voice `hannah`)**: Synthesizes WAV audio (`audio/wav`). TTS failures never discard the transcript or session state.
6. **Final Feedback (`/api/feedback`)**: Evaluates Communication, Consent, and Dignity strictly from actual student statements in the transcript.

## Required Environment Variables & Secrets

See [`.env.example`](.env.example):

- `GROQ_API_KEY`: Your Groq API key (Worker Secret).
- `GROQ_CHAT_MODEL`: Active Groq chat model ID, for example `openai/gpt-oss-20b` or `qwen/qwen3.8-27b`.

> **Important Groq Console Setup**: Before using Orpheus TTS (`canopylabs/orpheus-v1-english`), accept the model terms once in your Groq Console at `https://console.groq.com/playground?model=canopylabs%2Forpheus-v1-english`.

## Local Development

1. Install dependencies:
   ```bash
   npm install
   ```
2. Create `.dev.vars` for local Wrangler execution (never commit this file):
   ```env
   GROQ_API_KEY=your_groq_api_key
   GROQ_CHAT_MODEL=openai/gpt-oss-20b
   ```
3. Build the frontend and start the Worker locally (serves both `/api/*` and `./dist`):
   ```bash
   npm run build
   npm run preview
   ```
   Or run Vite dev server (`http://localhost:5173`) alongside `npm run dev:worker` (`http://127.0.0.1:8787`), which proxies `/api/*` to Wrangler.
4. Run unit/integration tests and typecheck:
   ```bash
   npm test
   npm run typecheck
   ```

## Cloudflare Workers Git Deployment

1. Push this repository to GitHub (`main` branch).
2. Open **Cloudflare Dashboard → Workers & Pages → Create application → Import a repository**.
3. Authorize GitHub and select your repository.
4. Set:
   - **Build command**: `npm run build`
   - **Deploy command**: `npx wrangler deploy`
   - **Production branch**: `main`
   - **Worker name**: `meet-margaret` (matches `name` in `wrangler.jsonc`)
5. Add **Environment Variables / Secrets** in the Worker settings:
   - `GROQ_API_KEY` (Secret)
   - `GROQ_CHAT_MODEL` (Variable or Secret, e.g. `openai/gpt-oss-20b`)
6. Deploy and open your `workers.dev` URL.

## Known Limitations

- **No Database**: Session state is held in Worker memory and mirrored in browser `sessionStorage` per session; clearing browser storage starts a fresh session.
- **Orpheus TTS Terms & 200-Char Limit**: Groq requires one-time terms acceptance for `canopylabs/orpheus-v1-english` in the Groq Console, and replies are capped below 200 characters.
- **Browser Mic Permissions**: Voice turn-taking requires `MediaRecorder` and microphone permission; a toggleable text input fallback is included for environments without a microphone.
