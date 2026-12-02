# ReliefLink India — Disaster Relief & Resource Coordination

![Node.js](https://img.shields.io/badge/Node.js-22.5%2B-339933?logo=nodedotjs&logoColor=white)
![Express](https://img.shields.io/badge/Express-5.x-000000?logo=express)
![MongoDB](https://img.shields.io/badge/Database-MongoDB-47A248?logo=mongodb&logoColor=white)
![JavaScript](https://img.shields.io/badge/Frontend-Vanilla%20JavaScript-F7DF1E?logo=javascript&logoColor=black)

ReliefLink India is a role-based prototype for coordinating disaster reports, resource requests, donor offers, pledges, and delivery updates between administrators, NGOs, shelter managers, donors, volunteers, and people requesting assistance.

The current repository version uses **HTML, CSS, browser JavaScript, Node.js, Express, and MongoDB**. It does not use React, TypeScript, Vite, or JSX.

## What it includes

- Separate workspaces and role-oriented screens for administrators, NGO partners, shelter managers, donors, volunteers, and beneficiaries.
- Disaster incident submissions with evidence attachments and administrator review.
- Resource requests linked to verified incidents, with separate supporting evidence and review.
- Donor offers, matching against verified open needs, pledges, and delivery-status tracking.
- Individual assistance requests.
- A reference directory linking to official portals such as NDMA, NRSC/ISRO NDEM, IMD, SACHET, NGO Darpan, and data.gov.in.
- Map-based needs visualization using Leaflet and OpenStreetMap tiles; Google Maps search links are also provided for locations.
- JSON workspace backup import/export and CSV exports for analysis in tools such as Excel or Power BI.
- Shared MongoDB persistence and periodic workspace refresh while sessions are open.
- Empty initial workspace data: dashboard records are created from application submissions, not fabricated emergency examples.

## Technology

| Layer | Technology |
| --- | --- |
| Frontend | HTML, CSS, vanilla JavaScript |
| Backend | Node.js, Express 5 |
| Database | MongoDB |
| Mapping | Leaflet, OpenStreetMap |
| Hosting adapters/configuration | Vercel and Netlify configuration files are included |

## Architecture

```mermaid
flowchart TD
    U[Role-based browser workspace] --> JS[public/app.js]
    JS --> API[Express API in server.js]
    API --> DB[(MongoDB)]
    JS --> MAP[Leaflet map and OpenStreetMap tiles]
    API --> HEALTH[/api/health]
    API --> SOURCES[/api/sources]
    API --> STATE[/api/state]
```

The browser application is served from `public/`. The Express application handles API requests and persists workspace state in MongoDB. The Netlify function adapter imports the Express app through `serverless-http`; `vercel.json` routes requests to `server.js`.

## Run locally

**Requirements**
- Node.js **22.5 or newer**
- npm
- A MongoDB instance (local MongoDB or MongoDB Atlas)
- Internet access for map tiles and externally hosted fonts

### Windows PowerShell

```powershell
npm install
Copy-Item .env.example .env
```

### macOS / Linux

```bash
npm install
cp .env.example .env
```

Edit `.env` and set the MongoDB connection and database name:

```env
MONGODB_URI=mongodb://localhost:27017/
MONGODB_DB_NAME=relieflink
```

For MongoDB Atlas, use your Atlas connection string and ensure the deployment's network access settings allow the connection. Keep `.env` private.

Start the application:

```bash
npm start
```

For development with automatic restart:

```bash
npm run dev
```

Open **http://localhost:4000**. The same Node.js process serves the frontend and API; do not open the HTML file directly or use a separate Live Server port.

## Useful endpoints

| Method | Endpoint | Purpose |
| --- | --- | --- |
| GET | `/api/health` | Health check and database status |
| GET | `/api/state` | Read current workspace state |
| PATCH | `/api/state` | Synchronize changed records |
| PUT | `/api/state` | Replace workspace state (used for restore) |
| GET | `/api/sources` | Read the official-source reference catalogue |

The frontend refreshes shared workspace data periodically. JSON import replaces the active workspace; export creates a portable backup. CSV exports are intended for analysis and do not restore the workspace.

## Main project files

```text
.
├── server.js                 # Express app, MongoDB connection, and API routes
├── package.json              # Scripts and dependencies
├── .env.example              # Local environment-variable template
├── public/
│   ├── index.html            # Main application structure
│   ├── app.js                # Browser state, API calls, role views, and events
│   ├── styles.css            # Main UI styling
│   └── dashboard.css         # Dashboard styling
├── netlify/functions/api.js  # Netlify serverless adapter
├── vercel.json               # Vercel routing configuration
├── CODE_WALKTHROUGH.md       # Guided reading order for the code
└── ROLE_WORKSPACES.md        # Role workspace notes
```

## Important workflow

1. Sign in using the Administrator demo role.
2. Submit a disaster incident report with evidence; it enters the review queue.
3. Review the incident and record a reason before marking it verified or rejected.
4. Sign in as an NGO partner or shelter manager and submit a resource request linked to a verified incident.
5. Review the resource request separately.
6. Sign in as a donor, publish an offer, and match it only to verified open needs.
7. Record a pledge and update delivery status after the handover is confirmed.

The official portal directory provides reference links only. It does not scrape or query government or NGO systems. An uploaded file does not prove that a disaster occurred; incident and resource claims require independent review.

## Browser screenshot

The image below is an actual Chromium capture of the login screen rendered from the repository's Express-served `public/index.html`. This capture intentionally shows the unauthenticated entry page only. MongoDB-backed user actions were not tested in this screenshot job because no database credentials are supplied to the CI runner.

![ReliefLink India login screen](docs/screenshots/01-relieflink-login-screen.png)

No live demo URL is claimed as verified by this repository README.

## Security and prototype limitations

**This is a prototype, not a production disaster-response system.**

- The role selector is a demo interface, not real authentication. Verification IDs are user-provided and are not checked against NGO Darpan or another registry.
- Role-specific views are front-end filters, not security boundaries. The shared state API is not protected by server-side identity and per-record authorization.
- Do not enter real identity documents, victim information, sensitive contact details, or real relief-distribution records.
- Evidence uploads are limited in the browser and stored as data URLs in MongoDB; avoid sensitive personal information.
- A public deployment needs real authentication, server-side authorization, per-record API filtering, audit logs, secure/private evidence storage, file scanning, rate limiting, backups, input validation, and operational monitoring.
- A source link or NGO identifier is not automatically authenticated. Verify organizations, incidents, and exact resource needs directly with trusted official sources and record the review decision.

## Learning guide

For a guided code-reading order, see [CODE_WALKTHROUGH.md](CODE_WALKTHROUGH.md). Start with `public/index.html`, follow its styles and `public/app.js`, then trace the API flow in `server.js`.

## Repository

[Browse the ReliefLink source code](https://github.com/gauravagarwa1/FFT_Relieflink_Capstone_Project)
