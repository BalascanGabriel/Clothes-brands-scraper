# wearr scraper

Small Puppeteer microservice for scraping listing pages and exporting results to JSON.

## Run

```bash
npm install
npm run dev
```

Server starts on `http://localhost:4000` by default.

## Endpoints

- `GET /health`
- `POST /scrape/fashiondays`

## Request example

```json
{
  "startUrl": "https://www.fashiondays.ro/c/femei-imbracaminte/",
  "maxPages": 1,
  "maxItems": 40,
  "exportToFile": true,
  "outputDir": "outputs",
  "headless": true
}
```

## Response shape

```json
{
  "items": [],
  "stats": {},
  "errors": [],
  "export": {
    "enabled": true,
    "filePath": "/absolute/path/to/output.json"
  }
}
```
