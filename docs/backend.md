# VidWiz Backend

## Purpose
Describe the FastAPI backend: structure, auth rules, and the request/worker lifecycle.

## Structure
- **App factory**: `backend/src/main.py` configures the FastAPI app and routers.
- **Settings**: `backend/src/config.py` (DB, JWT, OAuth, AWS, queues, S3, OpenRouter, Wiz quotas).
- **Domains**: `auth`, `videos`, `moments`, `library`, `conversations`, `shares`, `internal` follow `models/schemas/service/router/dependencies`. `shares/preview.py` composes link preview text.
- **Transcripts**: `backend/src/transcripts.py` stores and loads transcript JSON in S3 and extracts moment quotes.
- **Migrations**: Alembic in `backend/migrations`. Revision `0001` reproduces the
  pre-v3 production schema; existing databases are stamped at `0001` once, then
  upgraded. The Compose `migrate` service runs `alembic upgrade head` before the API starts.

## Auth & Access
- **JWT**: Required for most `/v2` endpoints.
- **Personal API tokens**: Accepted only by capture endpoints (`POST /v2/captures` and the legacy extension route). Tokens are opaque `vw_…` strings stored as SHA-256 hashes in `api_tokens`, with a name, hint, last-used time, and revocation. Long-term JWTs from before v3 were hashed into the same table and keep working.
- **Guest sessions**: `X-Guest-Session-ID` enables Wiz chat without a JWT.
- **Admin token**: Required for `/v2/internal/*` endpoints.
- **Public share reads**: `/v2/public/shares/*` take an optional JWT through
  `get_optional_user_id`, which returns the user's ID or `None` and never
  raises. An invalid or expired JWT, an API token, or a guest header counts as
  signed out, so these endpoints never return `401`.
- **Signup defaults**: New users created via `POST /v2/auth/register` start with `profile_data.ai_moments_default = true`. Captures without an explicit `ai` flag use this setting.
- **Secrets**: `SECRET_KEY` is required for JWT issuance and verification; the server does not start when it is missing or empty.
- **JWT expiry**: `JWT_EXPIRY_HOURS` controls JWT lifetime (default 168 hours, or 7 days).
- **Token payloads**: JWTs include `user_id`, `email`, `name`, `profile_image_url`, `exp`. A JWT with `type=long_term` is never accepted as a session; it is checked by hash like any API token.

## Validation Rules (Selected)
- **video_id**: Normalized from YouTube IDs or URLs; supports `youtube.com/watch`, `/shorts/`, `/live/`, `/embed/`, and `youtu.be`. Playlist URLs are rejected. An invalid ID in a route path returns `422 VALIDATION_ERROR`, after any auth check.
- **Capture time (`at`)**: Seconds, `m:ss`, or `h:mm:ss`; never negative. Times beyond a known video duration are rejected. See [workflow health](workflow-health.md) for delayed metadata and invalid captures.
- **Moment text**: Empty/whitespace notes are normalized to `null`.
- **Chat message**: Must be non-empty after trimming.
- **Transcript payload**: Items must be dicts containing at least `text`.

## Key Behavior
- **Video lookup**: `GET /v2/videos/{video_id}` is JWT-only but is not scoped to the user; it returns the video if it exists.
- **Task scheduling**: Capturing, saving, or starting a conversation upserts the video and schedules transcript/metadata tasks when missing.
  Metadata without a non-blank `uploader` (channel name) counts as missing. Missing metadata is not fetched again when the latest metadata task for the video failed after its retries (private, deleted or unavailable), or once the video has had `METADATA_MAX_FETCHES` (3) metadata tasks in total. This also applies to videos with no metadata at all, which earlier got a new task on every capture after a final failure. IDs that are not 11-character YouTube IDs get no tasks.
- **Wiz quotas**: Daily message limits enforced separately for users and guests via `WIZ_USER_DAILY_QUOTA` and `WIZ_GUEST_DAILY_QUOTA`.
- **Wiz token budget**: `WIZ_MAX_TOKENS` (default 8192) controls the max completion tokens per Wiz response, including model reasoning. The larger ceiling accommodates structured evidence on long transcripts; explicit environment overrides remain authoritative.

### Moments and captures
- A moment is a capture on a video: `at_seconds`, a `quote` (transcript lines
  overlapping 10 seconds before to 5 seconds after the capture, capped at
  350 characters, with
  `quote_start_seconds`), an optional `ai_text`, and an optional user `note`.
- **`POST /v2/captures`** accepts `video` (URL or ID) or `title` (+ optional
  `channel`), `at`, `note`, `ai`, and `source` (`phone`, `extension`, `web`,
  `api`). It returns `{moment, merged}` with `201`, or `200` when merged.
- **Dedupe**: a capture within 10 seconds of the user's existing moment on the
  same video merges into it. A new note is appended on a new line. Merging is
  never charged again.
- **Title captures**: a title matching a video already in the user's library
  (case-insensitive) resolves immediately. Otherwise the moment is saved with
  `video_id = null`, `resolve_status = resolving`, and a `resolve_title` task.
  The title helper searches YouTube with yt-dlp, preferring a matching channel,
  then an exact title. On success the moment gets its video (or merges into a
  nearby moment); after the final failed retry it becomes `unresolved`.
  A later successful title lookup or candidate choice also recovers earlier
  failed captures for that user with the same captured title (ignoring case
  and surrounding spaces) and the same channel value, including both absent.
  Captures still resolving or awaiting a candidate choice are left alone.
  Recovery uses the same attachment and merge rules and resumes any original
  AI request, including requests marked `failed` by title-lookup failure.
- **AI status** is explicit: `not_requested`, `waiting_transcript`, `queued`,
  `ready`, `failed`, `invalid_timestamp`, `no_transcript`, or `insufficient_credits`.
  - With a transcript, a request charges `AI_MOMENT_COST` once per moment and
    queues the job (`queued`). Without credits the moment is kept as
    `insufficient_credits`.
  - Without a transcript the moment waits (`waiting_transcript`). After the
    transcript upload the dispatcher calls
    `POST /v2/internal/videos/{video_id}/pending-moments`, which charges and
    queues those moments. A transcript task that fails for the last time marks
    them `no_transcript`. A later capture of the video fetches the transcript
    again and puts its `no_transcript` moments back to `waiting_transcript`.
  - A capture sends its job after the response, so a saved moment does not wait
    on SQS. The response says `queued` even if the send then fails.
  - If sending the job to SQS fails, the moment becomes `failed`. Requesting AI
    again (`POST /v2/moments/{id}/ai`) does not charge again. That request sends
    its job before responding, so the retry shows the result right away.
  - The worker stores its result through `PUT /v2/internal/moments/{id}/ai`;
    `ai_text: null` marks a queued generation `failed` and leaves a ready line
    alone.
  - The sweep marks lines queued for over 30 minutes `failed`, for jobs whose
    result never arrived.
- **Quotes** are filled at capture when the transcript exists, and for all of a
  video's moments without quotes when its transcript arrives. Filling or
  recomputing quotes preserves `updated_at` and the library order.
- **Saved passages**: `POST /v2/moments/passages` keeps a cited range as a
  moment whose quote is the transcript text in that range. No AI, no credits;
  merges like a capture.
- **Ambiguous titles**: when the title helper cannot pick one video
  confidently, the moment becomes `unresolved` with `resolve_candidates`;
  `POST /v2/moments/{id}/resolve` with one of their ids completes it (or merges
  it into a nearby moment), keeping any pending AI request.
- **Export**: `GET /v2/videos/{video_id}/export.md` and
  `GET /v2/library/export.md` return Markdown with timestamped YouTube links.
- **Legacy route**: `POST /v2/videos/{video_id}/notes` keeps the published 2.x
  extension working (`timestamp`, `text`, `video_title`). An empty `text`
  requests AI if the user setting allows it. Remove it once the 3.x extension
  is live.

### Resurfacing
- `GET /v2/moments/resurface?skip=0` returns `{state: "found", moment: ...}`
  or `{state: "none"}`. It reads only the signed-in user's resolved moments,
  strictly older than 60 days at the database day's start. The first non-empty
  AI line, note, or quote must have at least 15 characters after trimming.
- Ordering by the hash of moment ID and database date keeps the pick stable
  for that day. Incrementing `skip` walks the order; past its end returns
  `none`. No model call, credit charge, or data write is involved.

### Sharing
- A share is a `shares` row that points at one moment, or at the owner's
  moments on one video, under an 11-character random token
  (`secrets.token_urlsafe(8)`, 64 bits). The web app's page for it is
  `/s/<token>`; clients build that URL from their own origin.
- **Live links.** The public read loads the moment and video at request time,
  so edits and new AI lines show up, and a video share lists moments added
  later. A share is live while `ended_at` is null and, for a video share, while
  the video is in the owner's library.
- **One live link per target.** Partial unique indexes allow one live share per
  moment and one per user and video. `POST /v2/shares` is get-or-create: it
  returns `201` with a new share, or `200` with the live one, unchanged.
  Concurrent creates wait on the same row locks (below) and resolve to one row;
  the indexes back that up (`INSERT ... ON CONFLICT DO NOTHING`, then read the
  winner). A token collision gets one retry.
- **Creating.** A moment must be the caller's (`404`), resolved, and within
  its video: a moment flagged `invalid_timestamp`, or past the video's known
  length, is `409 MOMENT_UNRESOLVED` too. `include_notes` starts true only when
  it already has a note. A video must be in the caller's library (`404`); `include_notes`
  starts false, so a later moment's note never goes public by default. Sharing
  costs no credits.
- **Shared mark.** The web app creates the share when its share sheet opens.
  `PATCH /v2/shares/{token}` with `shared: true` sets `shared_at` on the first
  copy or send and does nothing after that. `GET /v2/shares` lists only live
  shares with `shared_at` set, newest first, at most 1,000, optionally for one
  `video_id`. `include_notes` can be changed with the same `PATCH`; a `PATCH`
  with neither field is `400`.
- **Ending.** Ending sets `ended_at`; rows are never deleted, so `view_count`
  and `save_count` survive, and the next share of the same target gets a new
  token. Every path ends shares in the same transaction as its cause:
  `DELETE /v2/shares/{token}` (owner), `DELETE /v2/internal/shares/{token}`
  (admin takedown), moment delete (ends the moment's share), and library
  removal (ends the user's shares of both kinds on the video). A deleted moment
  sets the share's `moment_id` to null, and a check constraint requires such a
  share to be ended. Database triggers back this up: deleting a `moments` row
  ends its share, and deleting a `library_items` row ends the user's shares on
  that video. So a delete that does not end shares itself (an earlier app
  version during a rollback, or a manual delete) still succeeds, and the link
  stays ended if the video is saved again. Shares ended only by a trigger are
  not logged or counted. Share
  creation, moment delete and library removal lock the library row and then the
  moment, in that order, so a share made during a delete is either ended by it
  or refused with `404`, and a removed video's old link stays ended when the
  video is saved again. A public read that finds a moment share's moment gone
  is `404`.
- **Owner endpoints** return `404` for any token that is not the caller's live
  share, which also hides whether it exists.
- **Public read.** `GET /v2/public/shares/{token}` returns `kind`,
  `sharer_name` (first word of the owner's name, at most 40 characters,
  `Someone` if empty or an email address), `viewer_is_owner`, `created_at`,
  `video` (`video_id`, `title`, `channel`, `duration_seconds`, and `overview`
  with `summary` and `key_points` for a video share once the overview is
  ready), `moments`, and `preview`. A moment share has one moment; a video share lists up to 200 of
  the owner's moments by `at_seconds`. Each moment has `at_seconds`, `quote`,
  `quote_start_seconds`, `ai_text` (only when ready) and `note` (only when
  notes are included). The response has its own models, never `MomentRead` or
  `VideoRead`, and carries no internal IDs; a test pins its keys. A token that
  is not 11 URL-safe characters is `404` without a query. The read never counts
  a view.
- **Views.** `POST /v2/public/shares/{token}/views` adds one to `view_count`
  with a single `UPDATE` when the share is live and the viewer is not the owner,
  and returns `204`; `404` when the share is not live.
- **Preview text** (`shares/preview.py`), for the web app's Worker to write
  into the page's meta tags:
  - Moment: title `{m:ss or h:mm:ss} · {video title}`, or
    `{time} · A moment on YouTube` without a title. Description
    `{name}: {note}` when the note is included, else the ready AI line, else
    the quote, else `{name} shared a moment.`
  - Video: title `{video title}` or `A video on YouTube`. Description
    `{name} shared {N} moments from this video.` (`1 moment`; `a video` when
    there are none).
  - Preview quotes strip leading speaker arrows, bracketed caption tags and
    zero-width characters before whitespace collapse and truncation. A quote
    emptied by cleaning uses the fallback; the public `quote` stays unchanged.
  - Descriptions collapse whitespace and are cut at 200 characters on a word
    boundary, ending in `…`.
  - Creating a share makes one outbound HEAD request to YouTube's image host,
    `https://i.ytimg.com/vi/{video_id}/hq720.jpg`, with a 1.5-second timeout and
    no retries. A 200 selects `hq720` (1280×720); any other status or request
    failure selects `mqdefault` (320×180). The choice is stored on the share;
    finding an existing share before creation or reading its preview makes no
    image request. Concurrent creators can each probe before one inserts; the
    other returns the winner's stored choice.
    `preview` includes `image_url`, `image_width` and `image_height`.
  - The image request holds no database transaction or row locks. Creation
    rechecks the target and existing share under library-then-moment locks
    afterwards, so deletion during the request still prevents insertion.
- **Saving.** `POST /v2/shares/{token}/save` (any signed-in user except the
  owner, who gets `409 OWN_SHARE`; `404` when not live) saves the video to the
  recipient's library and schedules missing transcript or metadata tasks, as a
  capture does. For a moment share, `moments.service.save_from_share()` returns
  the recipient's moment within 10 seconds of the shared time, merged with
  nothing appended (`200`), or creates one at that time (`201`) with
  `source = web`, no AI request, no note and no charge; its quote comes from
  the transcript with the capture window. A video share saves only the video
  (`200`, `{"kind": "video", "video_id"}`). Each save adds one to
  `save_count`. The video's length can arrive after a moment is shared. A
  shared moment found past the end then still shows on the public read, but a
  save of it is `409 MOMENT_UNRESOLVED` with nothing written, because its time
  could not be captured and would not merge with an earlier save.
  Saves lock the recipient's library entry through commit, so overlapping
  saves for the same recipient and video check for nearby moments one at a
  time. A removal that wins the lock first can be followed by a new save. A
  removal that gets the lock after a save deletes the saved moment too. The
  save response describes the moment as it was saved, even if it's deleted
  immediately after commit.

### Search
- Stored transcripts are split into ~45-second passages in `transcript_chunks`
  (written whenever a transcript is stored; `python -m src.management.backfill
  chunks [--missing-only]` fills existing videos from S3).
- Moments and passages have generated `tsvector` columns (English stemming) with
  GIN indexes. The user's note and AI line weigh more than the quote.
- `GET /v2/search?q=` requires every term as a word prefix and ranks moments
  (boosted ×1.5) and passages from saved videos together. Results carry a `kind`
  discriminator (`moment` or `passage`), the video, a start time, and a snippet
  split into highlighted and plain parts. With no full-text match, trigram word
  similarity (threshold 0.45) tolerates typos and the response says
  `match: fuzzy`; `none` means nothing matched. `video_id` limits the search to
  one video.
- Videos have a generated `card_search` tsvector with a GIN index over the
  video card: title and channel (weighted higher), summary, and key point text.
  Search does not use it yet.

### Embeddings
- `transcript_chunks.embedding`, `moments.embedding` and
  `videos.card_embedding` are nullable pgvector `vector(1024)` columns. Null
  means not embedded yet. There is no vector index, so scans are exact. Library
  Ask's search uses them; the search page does not.
- `src/shared/embeddings.py` calls OpenRouter's `/embeddings` endpoint with
  `EMBEDDING_MODEL` (default `qwen/qwen3-embedding-8b`), pinned to the Nebius
  and DeepInfra providers without fallbacks. Inputs are clipped to 6000
  characters and sent 48 per request with a 20-second timeout. Vectors are
  requested as base64 little-endian float32, about a quarter the size of a
  JSON array of numbers; a plain list is still accepted if a provider ignores
  the setting. The first 1024 of the model's 4096 numbers are kept. Queries get an instruction prefix;
  documents are sent as they are.
- What is embedded: a passage's text; a moment's note, AI line and quote, one
  per line; a video card's title, `Channel: <name>`, summary and key points.
  Text that is only whitespace counts as none. Moments with no text, and videos
  without a title, summary or key point text, are not selected, so they are
  never retried and never hold back other rows; they qualify once text arrives.
  A response is used only when every input has exactly one valid vector and the
  token usage is a number; anything else is an embedding error.
- A change to a moment's note, AI line or quote, or a video's title, channel,
  summary or key points, sets its embedding back to null. Replaced passages are
  new rows. These write paths never call the embedding API; only the sweep and
  the backfill do. Writing an embedding keeps `updated_at`, and is skipped if
  the row's text changed while the request was in flight.

### Library Ask
- `POST /v2/conversations` with `{"scope": "library"}` (no `video_id`) starts a
  library conversation for a signed-in user. It is free within the daily
  message quota; one question is one message, however many tool calls it makes.
- Each question runs a short tool loop (`src/ask/loop.py` `run_ask()`) with
  `ASK_MODEL` (default `z-ai/glm-5.3-flash`, temperature 0, 2500 tokens, low
  reasoning effort). The messages are the system prompt (with today's date in
  the user's time zone), the last ten messages before the question, and the
  question. The message's optional `time_zone` (an IANA name; the web app sends
  the browser's, and unknown or missing zones use UTC) decides local dates.
- Up to five streamed completions. Tool rounds carry the tools below and no
  answer schema; their tool calls are run and fed back, and their text is
  never shown (a reply over 400 characters without tool calls is cut off).
  Until a tool other than `find_videos` has run, a tool round requires a tool
  call, and text instead of one gets a user message asking for a lookup. A
  tool round that ends without tool calls, after something was read, leads to
  the answer round: the strict answer schema, no tools, and a user message to
  answer now. Its JSON is decoded, split, cited and streamed exactly like video
  chat. Offered tools and the schema together, the model often answered before
  looking anything up, and the schema was not enforced beside tools.
- At most six tool calls and four `search` calls run per question; a call past
  a limit gets an error result telling the model to answer. Round five, or
  any round after six calls, is the answer round.
- After each `search` call, Jev (`JEV_MODEL`, a pinned dated version, through
  OpenRouter's decisions endpoint) scores every returned source against the
  user's question. Each result gets `"match": "strong"` (at or above
  `ASK_RELEVANCE_THRESHOLD`, 0.5) or `"weak"`, and a `note` says when nothing
  is strong. Results are never dropped. With `JEV_ENABLED=false`, a Jev
  failure, or no reply within three seconds, results go unmarked.
- Stream events: `status` (`{"type": "status", "text": ...}`) when a tool
  starts, never stored; `block` parts as they complete; then `digest` (from
  the last successful `moments_in`: true counts, up to 50 moments per video
  and 100 videos, moment ids `m<id>`) and `stats` (from the last successful
  `library_stats`: `video_count`, or `group_by` with `groups`); then `done`
  or `error`. Digest and stats parts are stored after the blocks, and their
  short text forms ("Digest: 79 moments in 17 videos, ...", "Stats: 649
  videos") go into the saved text and the replayed history. An answer of
  only those parts is valid.
- Source ids are `m<moment id>` or `c<chunk id>`, and resolved citations carry
  `video_id` (null in video conversations). An id no tool returned in this
  question is dropped. Earlier answers replay without their citations.
- No content, an incomplete or invalid answer, or a failed completion in any
  round sends an `error` event and saves no answer. A client disconnect stops
  the loop and saves nothing. Each question logs one `Library Ask loop:` line
  with the outcome, rounds, each tool with its duration, the number of
  searches, and whether a limit was reached.
- `src/ask/loop.py` `ask()` runs the same loop without a stream or a
  conversation and returns the answer text, cited sources, events and result.
  Its `relevance=False` skips the Jev marks.

### Library Ask tools
- `src/ask/search.py` `search()` is the hybrid search behind the `search`
  tool. A keyword ranking (any query word as a prefix, stop words dropped, at
  most 20 terms; top 40 passages from saved videos and top 40 of the user's
  moments, moments weighted ×1.5) and an embedding ranking (cosine distance to
  the query's embedding, top 40 embedded passages and moments) are merged with
  reciprocal rank fusion (k = 60), at most two sources per video. Video cards
  are ranked the same way from `card_search` and `card_embedding`, top 3.
  Without an embedding (no API key, or the call failed) only the keyword
  rankings are used. Rows with a null embedding never match by meaning.
- `src/ask/tools.py` defines five tools with OpenAI-style specs
  (`TOOL_SPECS`): `find_videos`, `search`, `moments_in`, `library_stats` and
  `fetch`. `run_tool()` runs one by name with the model's raw arguments and
  returns the result plus the sources it showed. Bad arguments, an unknown
  tool or a failure become `{"error": ...}`; a database error rolls the
  session back. Everything is scoped to the signed-in user's library and
  moments, and dates are local dates in the given time zone.
- Channel filters compare names lowercased with only letters and digits; a
  channel matches when either name contains the other. A name that normalises
  to nothing matches nothing. With no match the tool returns a note with up to
  five close names instead of videos.
- `fetch` reads only source ids an earlier tool returned in the same request:
  a passage with one neighbour on each side, or a moment's parts with the
  passages around its timestamp. `run_tool()` records each call's returned
  source ids in the context; `moments_in` returns only the moments it lists.
- `moments_in` and `library_stats` also return the digest or stats the app
  shows under the answer.

### Conversations
- `GET /v2/conversations` lists the user's conversations that have at least one
  question, latest first, with the first question as a title. Filter by
  `scope` or `video_id` to resume a chat.

### Transcripts and overviews
- **Transcript status** (`videos.transcript_status`) is explicit: `pending`,
  `ready`, or `unavailable`. Storing a transcript makes it `ready`. A
  transcript task that fails for the last time, or succeeds without segments,
  makes it `unavailable`; a later capture schedules a new task and sets it back
  to `pending`.
- **Overview status** (`videos.overview_status`, changed at
  `overview_status_at`):

  ```
  pending ──transcript ready──▶ queued ──worker saves──▶ ready
     │                            │  ▲
     │                            │  └── retry, backfill ── failed, ready
     │                            └── worker gives up, sweep ──▶ failed
     └── transcript unavailable ──▶ no_transcript ── transcript ready ──▶ queued
  ```

  - The API is the only place that queues an overview: when it stores a
    transcript (from `pending`, `no_transcript`, or `failed`), on a retry, and
    in the backfill. If sending the job fails, the overview becomes `failed`.
  - The worker saves through `POST /v2/internal/videos/{id}/summary`, which
    marks it `ready`, or reports `POST /v2/internal/videos/{id}/overview/failed`,
    which fails only a queued overview.
  - `POST /v2/videos/{video_id}/overview/retry` (signed in, free) queues a
    failed overview again.
  - The sweep marks overviews queued for over two hours `failed`.
  - Summaries from before key points count as `ready`; the backfill rewrites
    them.
- `GET /v2/videos/{video_id}/transcript` returns `status` (the transcript
  status) and, when `ready`, the segments. JWT or guest session.
- **Models are recorded on every AI output**: `moments.ai_model` for AI
  lines, `miscellaneous_data.overview_model` and `overview_generated_at` for
  overviews (`VideoRead.overview_model`), and a `models` object in saved
  answer metadata (`model`, plus `relevance_model` for library answers;
  null when no search was scored).
- `VideoRead.key_points` exposes the overview's key points
  (`text`, `start_seconds`, `end_seconds`), stored in
  `miscellaneous_data.key_points`. Writes that omit key points keep the
  existing ones.

### Library
- `library_items` records saved videos per user. Capturing a moment or sending
  a chat message saves the video. `PUT /v2/library/{video_id}` saves
  explicitly. `DELETE` removes the item with that user's moments and video
  chats in one transaction, and ends that user's shares on the video. The shared video, transcript, and overview stay, as
  does the `wiz_chat` ledger entry, so saving the video again costs no credits.
- `GET /v2/library` returns moment and chat counts, a latest-moment preview
  (note, AI line, or quote), transcript/overview status, `added_at`, and
  `last_activity_at` (latest of added, opened, moment update, or chat message).
  A chat counts once when it has a user question; empty chats are excluded.
- Sorts: `activity_desc` (default), `added_desc`, `title_asc`, `title_desc`,
  `moments_desc`, and `chats_desc`. Ties use recent activity and video ID.
- `q` (2+ characters) matches titles and channel names literally, ignoring case,
  or an exact video ID. `view` selects `all`, `with_moments`, or `with_chats`.
  Response `counts` includes all three views after search, before the selected
  view and pagination; `total` and `total_pages` describe the selected view.

## Async + Workers Integration
- **Tasks**: Metadata, transcript, and title-resolution tasks are stored in the `tasks` table and polled via `/v2/internal/tasks`.
- **Task polling**: `/v2/internal/tasks?type=transcript|metadata|resolve_title` blocks up to a configurable timeout and returns `204` when no work is available.
- **Task lifecycle**: On claim, a task is marked `in_progress`, `started_at` is set, and `retry_count` increments. Stale `in_progress` tasks can be reclaimed after a timeout.
- **Transcript storage**: Transcripts are written to S3 when `S3_TRANSCRIPT_BUCKET_NAME` is configured, using the application's required AWS credentials; the transcript is still marked `ready` when the bucket is not configured.
- **Sweep**: `python -m src.management.sweep --every 600` runs beside the API and fails jobs that stayed queued past the limits above.
  Each pass also embeds up to 144 pending passages, moments and video cards
  each. It skips this without `OPENROUTER_API_KEY`; a failure is logged and the
  next pass tries again.
  It also deletes conversations created over 7 days ago that have no
  messages. Opening Ask creates a conversation before the first question, so
  abandoned opens would otherwise pile up. Deleting one does not lock a paid
  video chat again: the unlock is the `wiz_chat` credits ledger entry for the
  video. A message saved during the sweep makes the delete fail on the
  messages foreign key, and the next pass tries again.
- **Backfills**: `python -m src.management.backfill chunks [--missing-only]` stores search passages; `python -m src.management.backfill overviews --limit N --estimate-usd-per-overview COST --reserve-usd RESERVE` plans up to N overviews that are missing, failed, or older than key points, most recently used videos first. Add `--apply` to queue after the budget check; without it no jobs are queued. `python -m src.management.backfill quotes` fills missing moment quotes on transcript-ready videos; use it for bulk imports whose moments arrive after their transcripts. Add `--all` to recompute existing quotes with the current window while preserving each moment's `updated_at`. `python -m src.management.backfill embeddings [--max-tokens N]` embeds everything pending, committing each batch, so it is safe to stop and rerun. It logs progress and tokens, checks the tokens used after every request, and sends no more once they pass `--max-tokens` (default 30,000,000). A failed request stops it with a message that still counts the batches already saved.
- **Wiz chat**: Requires S3 transcript access and `OPENROUTER_API_KEY`. If transcript is not ready, `POST /v2/conversations/{id}/messages` returns `202 Accepted` with `status=processing`. If the transcript flag is set but S3 data is missing, the request errors with `Transcript data missing`.

## Streaming (SSE)
- **Wiz responses**: `/v2/conversations/{id}/messages` emits JSON SSE data with a
  `type` discriminator: `block`, `done`, or `error`. Each `block` event contains
  one complete Markdown block in `text` and its resolved `citations`. `done`
  includes the persisted `message_id`; failures end with `error` and a safe
  `message`. There is no `[DONE]` sentinel. EOF without a terminal event is
  interruption.

### Wiz structured responses

OpenRouter receives a strict JSON schema for an ordered `parts` array of blocks.
Requests require a provider supporting structured outputs. FastAPI
incrementally frames complete JSON objects, validates them, resolves
references, and streams each block. It validates the full envelope and checks
successful model completion before saving. Malformed or truncated output ends
with an error. Already emitted blocks remain visible in the client but failed
partial assistant responses are not saved. The system prompt is fixed in
`backend/src/conversations/prompts.py`.

Wiz normalizes existing transcript segments at read time. IDs combine a SHA-256
transcript revision prefix with the original segment index. They remain stable
for the same transcript snapshot. Start times use `offset`; end times use
`offset + duration`. Missing duration uses the next later valid offset, or the
start time if none exists. Invalid timing leaves text in context without a
citable ID. Fractional seconds are preserved. S3 objects and workers are unchanged.

Message requests accept an optional `parts_version`, which must be `2`. The
model supplies `references` with `chunk_ids` and a nullable
`list_item_index`: null targets the whole Markdown block; an integer targets a
zero-based top-level list item, including its nested content. A Markdown parser
validates targets. Invalid targets and unknown source IDs are omitted and logged
without discarding the answer text. The prompt asks for one complete Markdown
element per block, but models often return a whole answer as one block. FastAPI
therefore splits each block into one block per top-level element, slicing the
original source lines so text is preserved exactly. References are re-targeted:
an integer `list_item_index` applies to the block's only list, and `null` applies
to the last non-heading element. References that cannot be placed (several lists,
index out of range, only headings) are dropped and counted by reason. Blocks with
several elements and link reference definitions are left whole, because splitting
would separate a definition from its uses; their references are dropped and
counted as `link_definitions`. Each split block is streamed, stored
and replayed as its own block.

After every response FastAPI logs one INFO line starting with
`Wiz structure:` with the model, `blocks_in`, `blocks_out`, `blocks_split`
(input blocks that needed splitting), distinct chunk IDs `referenced` by the
model and `kept` in the final citations, and `dropped_<reason>` counts. Grep it
with `docker logs vidwiz-app | grep "Wiz structure"`; `blocks_split` shows how
often the model ignores the structure rule.

Resolved citations contain `list_item_index` and `passages`, each with
`chunk_ids`, `start_seconds`, and `end_seconds`. Within each target, sources are
deduplicated and sorted; ranges merge with gaps up to 5 seconds and a combined
length up to 60 seconds. Individual longer captions are preserved. Separate
claims and distant passages remain separate. The model cannot supply timestamps.

Completed assistant parts are stored in message metadata with `parts_version: 2`
and `parts`. The `content` column contains text joined by blank lines. Message
reads expose typed `parts`. Messages saved before this format keep their stored
`text` and `citation` parts (`parts_version: 1`), and plain older messages
become one text part. Follow-up model context replays history as blocks and
discards IDs absent from the current transcript. Older text parts replay as
blocks without references; their standalone citations are not replayed, because
they have no block association. Stored citation timestamps remain unchanged when
a transcript is replaced.

## Wiz Starter Questions
- `VideoRead.suggested_questions` exposes only the validated question list; the
  complete `miscellaneous_data` object is not part of the public API.
- Videos without generated questions return `suggested_questions=null` and
  retain the existing metadata + transcript + summary readiness rules.
- The internal summary write accepts summary text plus nested miscellaneous
  data and shallow-merges it into the existing object. Unrelated top-level keys
  are preserved, duplicate top-level keys are overwritten, and nested objects
  are replaced rather than recursively merged.

## Error Shape
- API errors are normalized to `{"error": {"code", "message", "details"}}` for handled exceptions.
## Response Conventions
- Datetimes are serialized as `YYYY-MM-DDTHH:MM:SS±HHMM` (local timezone offset).

## Data Model (Core Tables)
- **users**: Email/password or Google login; stores `profile_data` (`ai_moments_default`) and `credits_balance`.
- **videos**: Metadata JSON, `transcript_status`, optional `summary`,
  `overview_status` and `overview_status_at`, and
  general-purpose `miscellaneous_data` JSON. Wiz starter questions are stored
  under `miscellaneous_data.suggested_questions`.
- **moments**: Captures tied to a user and (once resolved) a video, with explicit `ai_status`, `resolve_status`, and `source`, enforced by CHECK constraints.
- **library_items**: Saved videos per user (composite key `user_id, video_id`).
- **api_tokens**: Hashed personal API tokens.
- **conversations/messages**: Chat history with a `scope` of `video` (with `video_id`) or `library` (without); supports guest sessions.
- **tasks**: Internal work queue with `task_details`, `worker_details`, and retry metadata.
- **shares**: Share links: `token`, owner, `kind` (`moment` or `video`), the
  moment (null once deleted) and video, `include_notes`, `view_count`,
  `save_count`, and `created_at`, `shared_at`, `ended_at`.

## Public API Surface (By Domain)
### Auth
- `POST /v2/auth/register`, `POST /v2/auth/login`, `POST /v2/auth/google`
- `GET /v2/auth/tokens`, `POST /v2/auth/tokens`, `DELETE /v2/auth/tokens/{token_id}`
- `GET /v2/users/me`, `PATCH /v2/users/me`

### Videos
- `GET /v2/videos/{video_id}`
- `GET /v2/videos/{video_id}/stream`
- `GET /v2/videos/{video_id}/transcript`

### Moments
- `POST /v2/captures`
- `GET /v2/moments` (recent moments across the library)
- `GET /v2/videos/{video_id}/moments`
- `PATCH /v2/moments/{moment_id}`, `DELETE /v2/moments/{moment_id}`
- `POST /v2/moments/{moment_id}/ai`
- `POST /v2/videos/{video_id}/notes` (legacy 2.x extension)

- `POST /v2/moments/passages`, `POST /v2/moments/{moment_id}/resolve`
- `GET /v2/videos/{video_id}/export.md`, `GET /v2/library/export.md`

### Library
- `GET /v2/library`
- `PUT /v2/library/{video_id}`, `DELETE /v2/library/{video_id}`

### Resurfacing
- `GET /v2/moments/resurface?skip=0` returns `{state: "found", moment: ...}`
  or `{state: "none"}`. It reads only the signed-in user's resolved moments,
  strictly older than 60 days at the database day's start. The first non-empty
  AI line, note, or quote must have at least 15 characters after trimming.
- Ordering by the hash of moment ID and database date keeps the pick stable
  for that day. Incrementing `skip` walks the order; past its end returns
  `none`. No model call, credit charge, or data write is involved.

### Search
- `GET /v2/search`

### Shares
- `POST /v2/shares`, `GET /v2/shares`
- `PATCH /v2/shares/{token}`, `DELETE /v2/shares/{token}`
- `POST /v2/shares/{token}/save`
- `GET /v2/public/shares/{token}`, `POST /v2/public/shares/{token}/views`
  (optional JWT)

### Conversations
- `GET /v2/conversations`
- `POST /v2/conversations`
- `GET /v2/conversations/{id}`
- `GET /v2/conversations/{id}/messages`
- `POST /v2/conversations/{id}/messages` (SSE)

### Internal
- `GET /v2/internal/tasks`
- `POST /v2/internal/tasks/{id}/result`
- `POST /v2/internal/videos/{video_id}/pending-moments`
  returns HTTP 409 while the transcript is `pending`, without charging credits
  or changing moments. It returns already-queued moments again without charging
  so dispatch retries can recover lost responses. The dispatcher retries as
  described in [Workers](workers.md).
- `POST /v2/internal/videos/{video_id}/transcript`
- `POST /v2/internal/videos/{video_id}/metadata`
- `POST /v2/internal/videos/{video_id}/summary`
- `GET /v2/internal/videos/{video_id}`
- `PUT /v2/internal/moments/{moment_id}/ai`
- `DELETE /v2/internal/shares/{token}` ends a link reported for abuse.

### Payments
- `GET /v2/payments/products`
- `POST /v2/payments/checkout`
- `POST /v2/payments/webhooks/dodo`

## Operational Notes
- The generated OpenAPI schema is available at `/openapi.json` and interactive
  Swagger UI is available at `/docs` in every environment. ReDoc is disabled.
- Swagger includes public, internal, and payment webhook routes. Protected
  operations still require their existing JWT, guest-session, or admin
  credentials.
- `DB_URL` must point to PostgreSQL in every environment. Migrations and search
  use PostgreSQL features, so other databases are not supported.
- CORS allows all origins with credentials enabled and exposes `X-Request-ID`,
  `X-Correlation-ID`, and `Retry-After` to browser clients; browsers will reject credentialed
  requests with wildcard origins.
- Rate limiting uses SlowAPI with an in-memory store by default and IP-only keys.
  - Env vars: `RATE_LIMIT_ENABLED`, `RATE_LIMIT_DEFAULT`, `RATE_LIMIT_AUTH`, `RATE_LIMIT_CONVERSATIONS`, `RATE_LIMIT_VIDEOS`, `RATE_LIMIT_SHARES` (default `30/minute`, share owner endpoints and saves), `RATE_LIMIT_SHARES_PUBLIC` (default `120/minute`, the public share read and view count; higher because mobile carriers put many recipients behind one address).
  - `/v2/internal/*` endpoints are exempt.
  - A public share read whose `X-Share-Preview-Key` header matches
    `SHARE_PREVIEW_KEY` (compared with `hmac.compare_digest`) skips its limit.
    The web app's Worker sends it when it builds link previews, because its
    requests all come from the edge network's addresses. The key only lifts a
    limit on a public read-only endpoint; rotate it by setting a new value in
    the API and the Worker. The view count has no such exemption.
- Prometheus metrics are exposed at `GET /v2/internal/metrics` and require the admin token.
  `/health` is a liveness check; `/ready` reports the last observed database connectivity.

## Metrics and correlation

See [workflow health](workflow-health.md) for current-item classification,
budget safeguards, capture validation, and lifecycle markers. The snapshot now
separates unavailable content, unknown history, user choices, and blocked work.


The API refreshes database aggregates in a background task immediately after
startup and about every 60 seconds. Scraping `/v2/internal/metrics` only reads
the in-memory registry. Aggregate statements have a five-second PostgreSQL
statement timeout; pool checkout and connection establishment each time out
after five seconds. TCP connections enable keepalives after ten idle seconds,
with five-second intervals and three missed probes. A 20-second TCP user timeout
bounds unacknowledged data on supported systems. These libpq settings detect
lost connections; they are not a deadline for a responsive server.
A ten-second collector deadline marks a slow snapshot
failed without cancelling its worker thread. The loop retains that thread and
does not start another snapshot until it finishes. Shutdown drains any
in-flight snapshot before logging shuts down. Each app instance owns a separate
registry with Python GC, platform, and process collectors for runtime metrics.

The application metrics have bounded label values:

| Metric | Labels | Values / meaning |
| --- | --- | --- |
| `vidwiz_workflow_backlog` | `workflow`, `state` | `title_resolution`: `resolving`, `awaiting_user`, `not_found`, `failed`; `metadata`: `pending`, `in_progress`, `failed`, `unavailable`; `transcript`: `pending`, `failed`, `unavailable`, `unknown`; `ai_moment`: `waiting_transcript`, `queued`, `failed`, `invalid_timestamp`, `waiting_title`, `blocked`; `overview`: `pending`, `queued`, `failed`, `blocked`. Wiz has no persisted backlog and is omitted. |
| `vidwiz_workflow_oldest_age_seconds` | `workflow`, `state` | Age for the corresponding backlog series. Zero means no rows after a successful snapshot. |
| `vidwiz_workflow_events_total` | `workflow`, `event`, `reason` | `workflow`: `title_resolution`, `metadata`, `transcript`, `ai_moment`, `overview`, `wiz_chat`. `event`: `task_queued`, `task_claimed`, `task_retrying`, `task_completed`, `task_failed`, `title_candidates_offered`, `title_resolved`, `title_failed`, `transcript_ready`, `transcript_unavailable`, `overview_queued`, `overview_ready`, `overview_failed`, `ai_queued`, `ai_ready`, `ai_failed`, `ai_waiting_transcript`, `ai_insufficient_credits`, `ai_no_transcript`, `wiz_processing`, `wiz_completed`, `wiz_failed`, `wiz_interrupted`, `attempt_failed`. `reason`: `none`, `queue_error`, `worker_error`, `stale`, `no_transcript`, `insufficient_credits`, `invalid_output`, `empty_response`, `model_error`, `title_unresolved`, `interrupted`, plus the dependency reasons below, only in valid event combinations. |
| `vidwiz_wiz_stream_duration_seconds` | `scope`, `outcome` | `scope`: `video`, `library`; `outcome`: `completed`, `failed`, `interrupted`. Explicit finite bucket boundaries are 0.5, 1, 2, 5, 10, 20, 30, 60, 120, and 300 seconds. |
| `vidwiz_database_ready` | none | `-1` unknown, `0` last connectivity check failed, `1` `SELECT 1` succeeded. |
| `vidwiz_metrics_snapshot_success` | none | `-1` unknown, `0` latest aggregate snapshot failed, `1` latest snapshot completed. |
| `vidwiz_metrics_snapshot_timestamp_seconds` | none | Unix timestamp of last successful snapshot. |
| `vidwiz_workflow_last_success_timestamp_seconds` | `workflow` | Latest completion per workflow, read from the database in each snapshot so it survives restarts. `NaN` until a snapshot finds one. Tasks use `completed_at`, overviews `overview_status_at`, Wiz the newest assistant message, and AI moments the time this API process last saw a generation succeed. Until it sees one after a restart, AI moments fall back to the newest ready row's `updated_at`, which user edits can move forward. |
| `vidwiz_helper_last_poll_timestamp_seconds` | `workflow` | When a helper of this task type (`title_resolution`, `metadata`, `transcript`) last asked for work. Helpers long-poll, so a healthy helper refreshes it about every 30 seconds. Per API process. |
| `vidwiz_llm_budget_limit_usd`, `vidwiz_llm_budget_remaining_usd` | none | The OpenRouter key's spending limit and what remains in the current period, read every 5 minutes from OpenRouter's key endpoint. `NaN` when unknown or when the key has no limit. A failed read keeps the last values. The API and the AI workers share this key. |
| `vidwiz_llm_budget_checked_timestamp_seconds` | none | When the budget was last read successfully. |
| `vidwiz_share_events_total` | `kind`, `event`, `recipient` | `kind`: `moment`, `video`. `event`: `created`, `shared` (first copy or send), `ended`, `viewed`, `saved`, `not_found` (a read of a link that existed but is no longer live; unknown tokens have no kind and are not counted). `recipient`: `new` for saves by an account created in the last 24 hours, `existing` for other saves, `none` for every other event. Tokens are never labels. |

Failure reasons name the dependency that broke. Helpers send an `error_kind`
with each failed task result, recorded as the reason on `task_retrying` and
`task_failed`: `youtube_blocked`, `proxy_error`, `timeout`, `not_found`,
`provider_error`, or `worker_error` when unknown or sent by an older helper.
The AI note and overview workers report each failed attempt to
`POST /v2/internal/workflows/{ai_moment|overview}/attempt-failures` before SQS
retries it; the API counts it as `attempt_failed` with `provider_quota`
(OpenRouter 402, or a 403 whose error names a limit or credit),
`provider_rate_limit` (429), `provider_error`, `timeout`, `invalid_output`, or
`worker_error`. Reporting never changes how the job is handled.

Backlog and age values start as `NaN`; snapshot success starts at `-1`, and the
snapshot timestamp starts as `NaN`. Dashboards should gate these series on
`vidwiz_metrics_snapshot_success == 1` and use the timestamp to assess
freshness. Failed snapshots retain the prior values and timestamp while
setting snapshot success to zero. The success gauge is also zeroed while a
completed snapshot is being published, so scrapes during that short update are
gated out. A snapshot query/code failure does not by
itself mark the database unavailable: connectivity is checked separately, and
database readiness changes only when that check fails or the DB driver reports
an invalidated connection. `/ready` reflects that last connectivity check;
`/health` remains an independent liveness response.

Readiness rejects database checks older than 120 seconds. Database checks use
a statement timeout; rollback failure cannot preserve a ready result. Wiz
histogram combinations are initialized before the first stream.

Oldest-age precision follows the current schema. Tasks use `created_at` while
pending and `started_at` while in progress or failed. Title resolution and AI
moment ages use row `created_at`, since those states have no transition time.
An old moment retried today can therefore overstate time queued. Do not use
this age as an exact queue-latency measurement.
Transcript pending age uses `videos.updated_at`, which can change for other
video updates. Overview age uses the exact `overview_status_at` transition
timestamp. Candidate-bearing unresolved titles appear as `awaiting_user`, not
failure. Retried tasks remain `pending` in the database; retries are visible
as `task_retrying` events and are not terminal failures.

The aggregate HTTP latency histogram has finite bucket bounds through 300
seconds; the route histogram has bounds through 30 seconds and exclude time after response headers for streaming
responses. Wiz's histogram measures full stream duration independently. A
stream can finish with a `200` HTTP response while emitting an SSE error, so
its outcome must be read from the Wiz histogram/events rather than inferred
from HTTP status. A `202` waiting-for-transcript response emits
`wiz_processing`; it has no stream duration.

`X-Correlation-ID` is distinct from `X-Request-ID`. The API accepts only
1–128 ASCII letters, digits, `.`, `_`, `:`, or `-` in an incoming correlation
header, otherwise generates a new value. It is echoed in the response and
propagated as optional metadata through task details, SQS messages, worker
callbacks, and structured logs. The identifier is not a metric label. Existing
helpers and queued messages without it remain valid; no database migration is
needed. During a mixed-version rollout, old workers may start a new correlation
chain at their callback because they do not return the optional field.

## Logging
- API requests log a single structured entry with request/response metadata.
- Share links log one INFO event per change: `share.created`, `share.shared`,
  and `share.ended` (with `reason`: `stopped`, `taken_down`, `moment_deleted`,
  or `video_removed`), each with `user_id`, `share_id`, `kind`, and `video_id`,
  never the token. Request logs record paths, which include tokens; a token
  gives the same access as the message that carried it.
- `X-Request-ID` is generated if missing and echoed in responses.
- Request/response bodies are logged for JSON/text content types, redacted and truncated.
- Logging skips the metrics endpoint and Loki excludes `/v2/internal/tasks`.
- Log output includes endpoint name and source location when resolvable.
- Severity mapping: `INFO` for 2xx/3xx, `WARNING` for 4xx, `ERROR` for 5xx.
- Truncation defaults: 8KB for request bodies and 8KB for response bodies.
- Redaction applies to: `password`, `token`, `access_token`, `refresh_token`, `long_term_token`, `authorization`, `secret`, `api_key`, `key`, `cookie`, `set-cookie`, `session`, `csrf`, `jwt`.
- Default JSON fields include (when available):
  - `timestamp`, `level`, `logger`, `message`, `request_id`
  - `http_method`, `http_path`, `http_query`, `http_status`, `duration_ms`
  - `client_ip`, `user_agent`
  - `endpoint`, `endpoint_source`
  - `request_content_type`, `request_body`, `request_body_bytes`, `request_body_truncated`
  - `response_content_type`, `response_body`, `response_body_bytes`, `response_content_length`, `response_body_truncated`
- `client_ip` extraction precedence matches rate limiting: `X-Forwarded-For` (first IP), then `X-Real-IP`, then socket client host.
- Stdout is pretty-printed for readability; Loki receives JSON.
- Configure Loki via:
  - `LOKI_URL` (Grafana Cloud Loki push URL)
  - `LOKI_USERNAME`, `LOKI_PASSWORD`
  - Optional: `LOG_LEVEL`, `LOG_SERVICE_NAME`

## Startup Requirements
The server fails on startup if any of the following env vars are missing. `ENVIRONMENT`,
`DB_URL`, `SECRET_KEY`, `VIDWIZ_INTERNAL_API_ADMIN_TOKEN`, `GOOGLE_CLIENT_ID`, and
`SHARE_PREVIEW_KEY` must also be non-empty:
- `ENVIRONMENT`
- `DB_URL`
- `SECRET_KEY`
- `VIDWIZ_INTERNAL_API_ADMIN_TOKEN`
- `GOOGLE_CLIENT_ID`
- `SQS_AI_NOTE_QUEUE_URL`
- `SQS_AI_SUMMARY_QUEUE_URL`
- `AWS_ACCESS_KEY_ID`
- `AWS_SECRET_ACCESS_KEY`
- `DODO_PAYMENTS_API_KEY`
- `DODO_PAYMENTS_WEBHOOK_KEY`
- `DODO_PAYMENTS_ENVIRONMENT`
- `DODO_PAYMENTS_RETURN_URL`
- `DODO_CREDIT_PRODUCTS`
- `SHARE_PREVIEW_KEY` (the same random value the web app's Worker sends; any
  value works locally)
