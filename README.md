# Live Meeting Assistant Frontend

Electron + React frontend for the Live Meeting Assistant. It provides the floating meeting overlay, profile switching, transcript view, chat/action controls, and the dedicated settings window used to configure each profile.

## What The Frontend Does

The frontend is the desktop user interface for the backend service running on `127.0.0.1:8765`.

It is responsible for:

- rendering the floating always-on-top overlay
- showing live transcript updates
- streaming AI responses into the chat panel
- exposing action buttons such as `Assist`, `What should I say?`, `Follow-up`, `Explain more`, `Recap`, and `Fact check`
- switching between saved profiles
- opening the settings window to edit profile and meeting context
- toggling stealth mode through Electron

## Frontend Architecture

```text
Electron main process
        |
        +--> creates overlay window
        +--> creates settings window
        +--> handles IPC for close / stealth / settings
        |
        v
preload.js
        |
        v
React renderer
        |
        +--> WebSocket to /ws
        +--> REST calls to backend API
        |
        v
Overlay UI + Settings UI
```

## Main Pieces

### Electron shell

`electron/main.js` creates two windows:

- the transparent floating overlay
- the separate settings window opened with `#settings`

It also handles:

- close window
- minimize window
- always-on-top toggling support
- stealth mode via Electron content protection

### Preload bridge

`electron/preload.js` exposes a narrow `window.electronAPI` surface to the renderer so the React app can trigger desktop-only behavior safely.

### React renderer

`src/App.jsx` contains both UI modes:

- the overlay app for live meeting use
- the full settings page for editing profile content

The renderer opens:

- a WebSocket connection to `ws://127.0.0.1:8765/ws`
- REST calls to `http://127.0.0.1:8765`

The `useBackend()` hook manages connection state, transcript state, streaming responses, profile lists, and backend actions.

## UI Flow

### Overlay flow

1. The renderer connects to the backend WebSocket.
2. Transcript and status events stream into local React state.
3. The user triggers an action or sends a typed chat message.
4. The backend starts generating a response.
5. Tokens stream back over WebSocket and are appended live to the chat bubble.

### Settings flow

1. The settings window loads the active profile from `GET /profile`.
2. It also loads profile metadata from `GET /profiles`.
3. If no profile exists, the page stays in a no-active-profile state until one is created.
4. The user edits profile fields.
5. `POST /profile` saves the changes.
6. The backend rebuilds or clears profile retrieval context in the background depending on the saved content.

## Key User Features

- live transcript with speaker labels
- action-driven chat assistant
- typed manual questions
- transcript reset
- audio pause and resume
- multi-profile support
- separate settings editor
- always-on-top floating overlay
- stealth toggle for screen-sharing-sensitive setups

## Project Structure

```text
Frontend/
├── README.md
├── package.json
├── electron/
│   ├── main.js
│   └── preload.js
└── src/
    ├── App.jsx
    ├── main.jsx
    └── components/
        └── ProfileSelector.jsx
```

## Tech Stack

- Electron
- React 18
- Vite 5
- Tailwind CSS
- `lucide-react`
- `mermaid`

## Installation

```powershell
cd D:\Project\Live_meeting_assistant\Frontend
npm install
```

## Development Commands

### Run the full desktop UI

This is the normal development command:

```powershell
cd D:\Project\Live_meeting_assistant\Frontend
npm run electron:dev
```

That starts:

- the Vite dev server
- the Electron app pointed at the Vite renderer

### Run renderer only

Useful for UI work without Electron:

```powershell
npm run dev
```

### Run packaged renderer build

```powershell
npm run build
npm run electron
```

## How To Use The Frontend

### 1. Start the backend first

The frontend expects the backend to already be running on port `8765`.

### 2. Start Electron

```powershell
cd D:\Project\Live_meeting_assistant\Frontend
npm run electron:dev
```

### 3. Confirm connection

When connected:

- the status indicator turns green
- transcript events begin appearing when audio is captured

When disconnected:

- the indicator turns red
- action requests will fail until the backend is reachable again

### 4. Open the settings window

Use the gear button in the overlay to edit:

- basic information
- resume / background
- real-time prompt
- meeting context / target role
- custom instructions
- preferred tech stack

If there are no profiles yet:

- create one from the profile selector first
- the settings page will stay empty until a profile is active

### 5. Use the overlay during a meeting

- `Assist` lets the backend decide the most useful response
- `What should I say?` requests a direct answer suggestion
- `Follow-up` generates questions to ask back
- `Explain more` deepens the last answer
- `Recap` summarizes the meeting so far
- `Fact check` reviews factual claims from the transcript
- the input box sends a manual question to the backend

## Profile Support

Profiles are visible in both the overlay and the settings window.

You can:

- create a profile
- switch profiles
- delete any existing profile

Each profile maps to separate backend data and separate retrieval memory.

Current behavior:

- the app can run with zero profiles
- deleting the active profile clears frontend state and removes stale local profile selection
- deleting a profile also removes backend data for that profile
- clearing a profile's saved background/instructions and saving causes the backend to clear stale retrieval state for that profile

## Expected Backend Contract

The frontend currently depends on:

- `GET /health`
- `GET /profile`
- `POST /profile`
- `GET /profiles`
- `POST /profiles`
- `POST /profiles/{profile_name}/switch`
- `DELETE /profiles/{profile_name}`
- `POST /action/{action}`
- `POST /chat`
- `POST /action/stop`
- `POST /reset`
- `POST /audio/pause`
- `POST /audio/resume`
- `WS /ws`

## Notes For Development

- `src/App.jsx` currently holds most renderer behavior in a single file
- the overlay and settings page share the same renderer entry point
- backend connectivity is handled directly with `fetch` and `WebSocket`, not a separate client SDK
- profile state is partially mirrored in `localStorage` so the previous profile can be restored when it still exists
- the renderer must handle an empty `active_profile` because the backend no longer auto-creates a default profile

## Troubleshooting

### Electron opens but shows disconnected status

- start the backend first
- confirm the backend is listening on `127.0.0.1:8765`
- check whether another process is blocking that port

### Renderer works in browser but desktop behavior is missing

- use `npm run electron:dev` instead of `npm run dev`
- browser-only mode does not provide Electron window controls

### No transcript or responses appear

- confirm the backend is capturing audio successfully
- confirm the WebSocket connection is healthy
- check whether the active profile or API calls are returning backend errors

### Settings page shows no active profile

- this is expected when no profiles exist yet
- create a profile from the profile selector
- after creation, the frontend can save background, prompt, and meeting context normally
