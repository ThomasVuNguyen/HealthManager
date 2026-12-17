# ✚ healthmanager

a minimal medical file manager for you and your friends. built on cloudflare.

**live at [health.beenex.company](https://health.beenex.company)**

## stack

- **frontend** — vanilla html/css/js, buildspace-inspired design, no build step
- **api** — cloudflare workers (typescript)
- **database** — cloudflare d1 (sqlite)
- **storage** — cloudflare r2
- **images** — cloudflare images binding (thumbnails, downscaling for agents)
- **auth** — email + password (pbkdf2), session cookies; api keys for agents

## features

- add/manage people, with notes
- upload medical files (drag & drop), rename, move between people, add notes
- **test date** on every file (the date of the test itself, not the upload): files are grouped by month and sorted by it; set it when uploading or per file in the viewer
- built-in viewer: pdf (zoom, selectable text), csv/tsv and excel (sortable, filterable, sheet tabs), word (.docx), markdown, json, text, images (zoom, rotate), audio, video
- keyboard: ← → to flip through files, `i` for details, `+`/`-` to zoom pdfs, esc to close
- deep links: `/?file=<id>` opens a file in the viewer
- **mcp server** so ai agents can read and write everything

## mcp (ai agents)

endpoint: `https://health.beenex.company/mcp` (streamable http). create an api key in the app under **agents**.

```bash
# claude code
claude mcp add --transport http healthmanager https://health.beenex.company/mcp \
  --header "Authorization: Bearer hm_..."
```

```json
{ "mcpServers": { "healthmanager": { "type": "http", "url": "https://health.beenex.company/mcp",
  "headers": { "Authorization": "Bearer hm_..." } } } }
```

clients that only take a url (claude.ai / chatgpt connectors) can use `https://health.beenex.company/mcp?key=hm_...` — treat that url as a secret.

| tool | what it does |
| --- | --- |
| `get_overview` | everyone, file counts, storage, recent files |
| `list_people` / `get_person` | people with notes and their files |
| `create_person` / `update_person` / `delete_person` | write people (delete needs `confirm: true`) |
| `list_files` | list/search by person, type, text, test-date range or missing test date; sort (by test date by default) and page |
| `get_file` | one file's details |
| `read_file` | content: pdf text (by page), xlsx/xls/ods/csv as csv per sheet, docx text, text/json/md; images returned as images |
| `upload_file` | add a file from `text`, `content_base64` or `source_url`, with its `record_date` |
| `create_upload_link` | one-time url to `curl -T` a local file into a person's files |
| `get_download_link` | time-limited url for a file's original bytes |
| `update_file` | rename, set `record_date`, edit notes, change type, move to another person |
| `delete_file` | delete a file |

anywhere a `person_id` is asked for, the person's exact name works too.

### stdio bridge

for stdio-only clients, or to upload local files by path, `mcp/server.mjs` bridges stdio to the remote server (no dependencies, node 18+) and adds a `file_path` argument to `upload_file`:

```json
{ "mcpServers": { "healthmanager": { "command": "node", "args": ["/path/to/mcp/server.mjs"],
  "env": { "HEALTHMANAGER_API_KEY": "hm_..." } } } }
```

## setup

```bash
npm install
wrangler d1 create health-manager-db
wrangler r2 bucket create health-manager-files
# update database_id in wrangler.jsonc
wrangler d1 execute health-manager-db --remote --file=schema.sql
wrangler deploy
```

existing databases: apply `migrations/*.sql` in order with `wrangler d1 execute health-manager-db --remote --file=<file>`.

viewer libraries (pdf.js, sheetjs, mammoth, dompurify, marked) are served from `public/vendor`; refresh them with `scripts/vendor.sh` after changing their versions in `package.json`.
