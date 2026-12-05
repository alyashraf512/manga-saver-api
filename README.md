# Manga Saver — downloader + Arabic translator backend

Node.js + Express backend that turns a manga chapter URL into a PDF, with an
optional Arabic translation pass over the speech bubbles.

- `POST /api/jobs` `{ urls: [...], translate: true, ocrLang: "eng" }`
- `POST /api/jobs/status` `{ ids: [...] }`
- `GET /files/<name>.pdf` — the finished PDF
- `GET /api/health`

Free-tier friendly: CONCURRENCY=1 keeps memory inside 512 MB.
