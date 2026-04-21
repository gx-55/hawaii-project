# Hawaii Travel Coordinate Agent

An automated agent that monitors Gmail for Hawaii travel booking confirmations, uses Claude AI to extract structured data, and syncs everything to a Google Sheet for trip planning.

## What It Does

1. **Polls Gmail** for Hawaii-related booking emails (flights, hotels, restaurants, activities)
2. **Extracts structured data** using Claude Opus 4.7 with extended thinking
3. **Syncs to Google Sheets** — a Main Index tab and an auto-generated daily schedule tab

## Sheet Categories

All entries are classified into exactly four categories:

| Category | Meaning |
|----------|---------|
| 食 | Food & Dining |
| 住 | Accommodation |
| 行 | Transportation |
| 游 | Sightseeing & Activities |

## Setup

### Prerequisites

- Node.js >= 18
- A Google Cloud project with Gmail API and Google Sheets API enabled
- An Anthropic API key

### Installation

```bash
npm install
```

### Configuration

```bash
cp .env.example .env
```

Fill in `.env`:

```env
ANTHROPIC_API_KEY=your_key_here
SPREADSHEET_ID=your_google_sheet_id
```

### Google OAuth

Run the auth flow once per Gmail account:

```bash
node auth.js
```

This opens a browser window and saves a `token.json` file. For multiple accounts, the token files are comma-separated in `.env`.

## Usage

**Start the agent** (polls every 15 minutes):

```bash
node agent.js
```

**Full refresh** — clears the sheet and reprocesses all emails from scratch:

```bash
node agent.js --refresh
```

## Project Structure

```
agent.js          — main polling and processing logic
auth.js           — Google OAuth2 setup
.env.example      — environment variable template
```

## Notes

- All timestamps are stored and processed in **UTC (ISO 8601)**. Display times in the sheet are converted to Hawaii Standard Time (HST = UTC−10, no DST).
- Duplicate entries are prevented by confirmation number.
- Processed email IDs are tracked in `.agent-state.json` so emails are never processed twice.
