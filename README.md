# Model Chat

A small, local web app for your GitHub Copilot models, text conversations, voice conversations, dictation, read-aloud, and document questions. Built with Next.js, React, Better Auth, SQLite, and the official Copilot SDK.

## Start

Use **Node.js 24 LTS** (24.13 or later) and npm. In PowerShell:

```powershell
Set-Location "$HOME\Downloads\model-chat"
npm ci
npm run build
npm start
```

Open **http://127.0.0.1:3210** in Edge or Chrome. Create an account with an email and a unique password of at least 12 characters. Gmail addresses work; no OTP, verification email, or display-name step is required. This creates a Model Chat account, **not** a Google or GitHub OAuth login. You do **not** need an OAuth application, API key, or external database.

- For development: `npm run dev`
- For another port: `npm start -- --port 3215` (then use exactly `http://127.0.0.1:3215`)
- Stop a foreground server with **Ctrl+C**. Only one server may use a data directory at a time.
- Optional settings are documented in `.env.example`; copy it to `.env.local` only if needed.
- Do not run `next start` directly: `npm start` includes the loopback and origin checks.

### Temporary Cloudflare link

For temporary remote access without a domain or Cloudflare account, install the official `cloudflared` CLI and stop any local-only app server (`npm start`). Then:

```powershell
npm run build
npm run tunnel          # start the link (or reuse the running one) and the app behind it
npm run tunnel:status   # show the current link, process IDs and whether the public site responds
```

`npm run tunnel` starts a Cloudflare Quick Tunnel and the app as **two separate background processes**, verifies the remote access policy, and prints an `https://....trycloudflare.com` link. You can close the terminal afterwards. Anyone who opens the link can sign up with an email and password or sign in to an existing account. **Public signup is intentionally open, without OTP. Every account's model requests use the host owner's Copilot entitlement and quota.** HTTPS redirects, Secure cookies, HSTS, and exact public Host/Origin checks remain enabled; the backend still binds only to loopback.

This is an internet-facing signup/login page protected by **app passwords**, not Cloudflare Access. Use a strong unique password, not your Gmail password. Sharing the link permits others to create accounts and consume the owner's Copilot quota and local disk space. Signup/login rate limits, transfer/processing concurrency guards, and generation concurrency limits remain, but there is no per-account file-storage quota or guaranteed billing cap. Cloudflare relays and terminates HTTPS traffic. No password recovery service is configured.

While the tunnel runs, a browser on this computer can still open **http://127.0.0.1:3210** directly. That local console is the same app and database with its own sign-in cookie (a session from the link doesn't work there, and vice versa). Owner-only features such as coding mode work only there. Requests that arrive through Cloudflare are never treated as local.

**Keeping the same link across app updates.** After changing code, rebuild and restart only the app; the tunnel keeps running, so the link stays the same:

```powershell
npm run app:update      # waits for streaming replies, stops the app, backs up the database, builds, and starts it behind the same link
npm run app:restart     # the same without rebuilding
```

Both wait for streaming replies to finish (up to 10 minutes); add `-- --force` to interrupt them (partial text is kept). The site is unavailable while the app restarts or builds (typically 1–2 minutes for a build), but the link does not change. Do not run `npm run build` by itself while the app is running: it replaces the files the running server uses. To check a build first without touching the running app, build a candidate (see Verification). If an update's build fails, the app stays stopped and the tunnel keeps the same link; fix the error and run `npm run app:update` again.

`npm run tunnel` also never replaces a running tunnel: it creates a new one only when none is alive. **The link still changes if the tunnel process stops**, for example after a PC restart, sign-out, a cloudflared crash, or Cloudflare dropping the Quick Tunnel; auto-restart (below) then starts a new one, or run `npm run tunnel` again. Quick Tunnels have no uptime guarantee and are for temporary use, not production hosting. Keep the computer awake. The app uses NDJSON rather than SSE for reply streaming; buffering can still depend on the connection.

`npm run tunnel:stop` stops the app and the tunnel (the link becomes invalid) and turns auto-restart off until the next `npm run tunnel`. Run `npm start` afterwards to return to local-only mode. Logs are in `.local/cloudflared.log`, `.local/app.log` and `.local/watchdog.log`.

The launcher uses an app-owned minimal Cloudflare config instead of modifying any existing global tunnel configuration, and disables auto-updates. `.local/tunnel.json` records the active link and its cloudflared process; the app trusts it only while that process is still running, and adopts the link at startup as its exact public origin (`scripts/serve.mjs --tunnel`). Restarts use a graceful stop request (`.local/app-stop.json`) so file processing and streams are checkpointed; a server that does not stop within 45 seconds is ended, and interrupted work is recovered on the next start.

On Windows, cloudflared and the app are started through WMI, so they don't belong to the terminal or app that ran the command. On a Mac they start in their own background session for the same reason. Closing, updating or restarting that terminal or app (for example the Copilot desktop app, which ends every process it started) no longer stops the link. They still stop at sign-out, restart or shutdown. Owner commands and auto-restart take turns using `.local/manager.lock`; a second command waits for the first.

### Auto-restart

```powershell
npm run autorestart:on    # turn on (once); add -- --minutes 10 for a different interval (2-60)
npm run autorestart:off   # turn off; the app and tunnel keep running
```

This registers a per-user Windows scheduled task, **Model Chat auto-restart**. No admin rights are needed. It runs `scripts/tunnel.mjs ensure` hidden (through `wscript` and `scripts/run-hidden.vbs`) when you sign in and every 5 minutes while you're signed in. On a Mac the same command installs a per-user launchd agent, `~/Library/LaunchAgents/com.modelchat.autorestart.plist`, which runs the same check at login and on the same interval. Each check:

- starts the app again if it stopped or stops answering, behind the **same link**;
- starts a new tunnel if cloudflared stopped, moves the app to it, and **publishes the new address to the shareable link**;
- replaces a tunnel whose process is alive but whose link stops answering from the internet, but only after it fails on two checks in a row while this PC can reach the internet. A short blip or an offline PC never changes the link; cloudflared reconnects by itself;
- republishes the shareable link if an earlier publish failed;
- does nothing after `npm run tunnel:stop`, while an owner command such as `app:update` is running, or while a local-only server (`npm start`) uses the data directory.

It logs only changes, to `.local/watchdog.log`. `npm run tunnel:status` shows whether it is on, its last result and next run, and the last event. Measured recovery: an app crash took 22 s after a check; a tunnel crash took 33 s for the new link to answer and 59 s for the shareable page to follow. **Worst case is the check interval plus about a minute.** It runs only while you are signed in to Windows, not before sign-in after a restart. After a PC restart the link comes back after you sign in, with a new address that the shareable page follows. Replies that were streaming when the app stopped are marked interrupted, as after any restart.

### One shareable link (GitHub Pages)

Share **https://shivam098.github.io/model-chat/** instead of the `trycloudflare.com` link. It is a small static page served by GitHub Pages from the `gh-pages` branch of this repository (`main` is not used for it). Each time someone opens it, the page reads the current tunnel link (`link.json`, fetched fresh), checks that Model Chat answers, and forwards them. A plain "open Model Chat" link is shown in case forwarding doesn't happen. If the app can't be reached, the page says so instead of opening a Cloudflare error. It shows the last published link as a fallback and checks again every 15 seconds. After `npm run tunnel:stop` it shows "offline".

- `npm run tunnel` publishes the new link automatically whenever it creates a new tunnel.
- `npm run tunnel:stop` marks the page offline.
- `npm run link:publish` publishes the current state by hand, for example after an automatic publish failed.
- `npm run tunnel:status` shows the shareable address, what it currently opens, and `pointsToCurrent`.

Setup: set `MODEL_CHAT_PAGES_REPO=owner/repository` in `.env.local`; this PC uses `shivam098/model-chat`. Without it, nothing is published.

Publishing uses the GitHub CLI's **stored login of the repository owner** (`gh auth token --user <owner>`, or `MODEL_CHAT_PAGES_ACCOUNT`). The token is held in memory only for the GitHub API calls; it is never passed on a command line or written to disk or output. The active GitHub CLI account is not switched. Commits use the account's noreply address. The first publish creates the `gh-pages` branch and turns on GitHub Pages with HTTPS enforced. A failed automatic publish only prints a warning; the app and tunnel are not affected.

Limitations:

- **A new link takes effect about 20–35 seconds after it is published** (measured 22–33 s), which is how long GitHub Pages takes to deploy. Browser caching does not delay it, because the page fetches `link.json` fresh on every visit.
- **Users must sign in again after the tunnel link changes.** Sign-in cookies belong to each `trycloudflare.com` address.
- **The page doesn't work while the PC, tunnel or app is down.** It only forwards; it can't start anything. If the tunnel stops without `tunnel:stop` (PC restart, sign-out, crash), the page reports "not reachable" until auto-restart publishes a new link (within the check interval plus about a minute while you're signed in), or until someone runs `npm run tunnel`.
- The page and the current tunnel address are public: the `gh-pages` branch of a public repository. The page asks search engines not to index it. Anyone who has it can reach the signup page, the same as with the tunnel link.
- GitHub Pages allows about 10 builds per hour; each new tunnel or stop is one build. The page needs JavaScript.

**Install it on a phone.** The shareable link can be installed as an app (the `trycloudflare.com` address can't, because it changes). Open **https://shivam098.github.io/model-chat/?install** on the phone: on Android, tap **Install app** (or use the browser menu's *Install app*); on iPhone, in Safari, tap **Share** then **Add to Home Screen**. *Menu → How Model Chat works* shows the same steps. The installed app opens the shareable link, which forwards to wherever Model Chat runs now, so it keeps working after the address changes. What to expect:

- It opens in its own window with the Model Chat icon, then forwards. Because Model Chat itself lives at a different address, Android shows a small bar with that address at the top, and iPhone may show it in a browser view with a **Done** button.
- An installed iPhone app keeps its own sign-in, separate from Safari, so sign in once inside it, and again after each address change.
- With no network, it opens the saved page, which says it couldn't load the link and keeps checking.
- The page is installable because it has a web app manifest, icons (`scripts/link-icons.mjs` draws them from the leaf mark) and a small service worker (`link-page/sw.js`). The service worker never caches `link.json`, so the app always looks up the current address; it keeps a copy of the page itself only for when there's no network.
- For the reachability check, the app answers one constant, read-only request (`/api/link-status`) that only the Pages site may read from another origin. It reads no cookies; every other route keeps its existing Host/Origin checks.

### Copilot sign-in

The backend uses **only this app's own Copilot sign-in**, created with `npm run copilot:login` (or the optional token described below). It never uses the GitHub CLI's active account, `gh` tokens, or `GH_TOKEN`/`GITHUB_TOKEN`/`COPILOT_GITHUB_TOKEN` variables, so switching or signing out accounts in `gh` does not affect the app. SDK/runtime configuration and sessions are isolated under this app's data directory.

How it works, with the official SDK:

- `copilot login` stores the sign-in in the Windows credential store (Credential Manager). Generation runs in the SDK's `empty` mode, which cannot read that store. A short-lived SDK client in `copilot-cli` mode therefore reads the app's stored sign-in for the configured account through the SDK account API. It never creates a session.
- Its token is passed to generation clients through the SDK's `gitHubToken` option, with logged-in-user fallback off. The runtime also gets an empty, app-owned GitHub CLI config. The token is held in memory only and re-read every 10 minutes or on **Refresh connection**; the app never logs, prints, or writes it.
- Before each model list or reply, the app checks that the runtime resolved the credential to the configured account. Any mismatch blocks the request.

Choose the account in `.env.local`. Otherwise it is the account last signed in with `npm run copilot:login`:

```dotenv
MODEL_CHAT_COPILOT_LOGIN=your-github-login
```

Check the connection and the account in use, without a model call:

```powershell
npm run check:copilot
```

If sign-in is unavailable, or `check:copilot` reports a missing or different account:

```powershell
npm run copilot:login
```

This launches the installed `copilot login` command with an app-specific `COPILOT_HOME`. Sign in as the configured account through its official browser/device flow, then use **Refresh connection** in the app. If `copilot` is not installed, install the official [GitHub Copilot CLI](https://docs.github.com/copilot/how-tos/copilot-cli) first. The SDK itself bundles the matching runtime for generation. Corporate policy, subscription entitlements, network access, and usage limits still apply.

App users see only a generic "missing or does not match its configured account" message; account names appear only in the owner's `check:copilot` output.

**Token instead of `copilot:login` (optional).** A copy can sign in with a fine-grained personal access token (`github_pat_…`) owned by your account with the **Copilot Requests** account permission, set as `MODEL_CHAT_COPILOT_TOKEN` in `.env.local` (see [Run Model Chat on another computer](#run-model-chat-on-another-computer)). When it's set, it replaces the stored sign-in for chat, web search, deep research and coding mode; when it isn't, nothing changes.
- The token must resolve to `MODEL_CHAT_COPILOT_LOGIN` if that's set; a different account is blocked. Without it, `check:copilot` reports which account the token belongs to.
- It's read into memory when the app starts and removed from the process environment, so shells, tools, the tunnel and other programs never inherit it. It goes only to the Copilot runtime (as `gitHubToken`; coding sessions get it over RPC). `check:copilot` also sends it to GitHub's own `GET /user` to show its expiry date (warning in the last 3 days), and when Copilot refuses it the app asks the same endpoint whether it expired or was revoked, or lacks Copilot Requests. It's never logged or printed; GitHub tokens are redacted from diagnostics.
- Classic tokens (`ghp_…`) don't work with Copilot. After changing the token, restart the app.

Limitations:
- The credential store entry is per Windows user and per account. Signing that account out with `copilot logout`, in any Copilot CLI on this PC, removes it for the app too. Run `npm run copilot:login` again afterwards.
- The account roster API is marked experimental in SDK 1.0.28 and may change with SDK updates.
- `MODEL_CHAT_COPILOT_HOME` moves the app's Copilot runtime folder; the browser tests use it to share this sign-in.

`npm run test:copilot-account` proves the isolation without changing your real `gh` state. It points the GitHub CLI config at a fake one with a different active account and fake tokens, then checks that the app still lists models as the configured account and that a mismatched account fails. It lists models only and makes no model request.

`npm run check:copilot -- --chat` additionally makes **one small, real, billable model request**. The UI and scripts never produce pretend model answers. Model choices come from `client.listModels()`, filtered by policy and a usable advertised context limit; entries reporting only zero/unknown capacity (including the current Auto routing entry) are omitted rather than inventing a context size. Choices can differ from those in the desktop app. A failed connection, model restriction, empty answer, or exhausted allowance is shown explicitly.

## Run Model Chat on another computer

A second copy, for example on another laptop, has its own accounts, chats and files, and its coding mode works on that computer's files. It can sign in to Copilot with a fine-grained token instead of `npm run copilot:login`. This is a work account's token, so your company's rules for tokens may apply.

1. Install the prerequisites. **Windows:** Node.js 24 LTS (24.13 or later, from nodejs.org) and Git. **macOS:** [Homebrew](https://brew.sh), then `brew install node@24 git` (for iOS apps, also follow [Running on a Mac](#running-on-a-mac)). For the [browser](#browser-needs-brave), also install [Brave](https://brave.com/download); everything else works without it.
2. Get the app:
   ```bash
   git clone https://github.com/shivam098/model-chat.git
   cd model-chat
   npm ci
   ```
3. Create the token on GitHub: *Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token*. Owner: your account. Pick an expiry, and under **Account permissions** set **Copilot Requests** (read-only). It needs no repository access.
4. Create `.env.local` in the `model-chat` folder (git ignores it; don't share or commit it):
   ```dotenv
   MODEL_CHAT_COPILOT_LOGIN=your-github-login
   MODEL_CHAT_COPILOT_TOKEN=github_pat_...
   ```
5. `npm run check:copilot`: it must show your account, the token's expiry date and the model list.
6. `npm run build`, then `npm start`, and open **http://127.0.0.1:3210** on that computer. It's local only; no tunnel is needed, and coding mode works there because the browser is on the host itself.
7. Sign up, then make that account the superuser: `npm run admin:role -- --email you@example.com --role superuser`.

**Replacing the token.** `npm run check:copilot` warns in the token's last 3 days. After it expires, chats say the Copilot sign-in is missing and `check:copilot` says GitHub rejected the token. Create a new token the same way, replace the `MODEL_CHAT_COPILOT_TOKEN` line in `.env.local`, restart the app (Ctrl+C, then `npm start`; or `npm run app:restart` when it runs with the tunnel), and run `npm run check:copilot` again.

## Running on a Mac

Model Chat runs on macOS too (Apple silicon or Intel), with the same app, data layout and commands. Differences: auto-restart uses a per-user **launchd** agent instead of Task Scheduler; the WSL **code runner** isn't available (the superuser's coding mode runs code instead, with approvals); and coding mode adds **iOS apps** built with Xcode and the iPhone Simulator. The macOS workflow in `.github/workflows/macos.yml` runs the unit tests, the production build, the restart and tunnel tests, the launchd agent and an iOS template app (Simulator build, screenshot and tests) on GitHub's Mac machines for every push.

**Set up (once):**

1. Install **Xcode** from the App Store (free, but a large download). Open it once to accept the licence, then add an iOS Simulator in *Xcode → Settings → Components*.
2. Install [Homebrew](https://brew.sh), then: `brew install node@24 cloudflared xcodegen gh`.
3. `git clone https://github.com/shivam098/model-chat.git && cd model-chat && npm ci`
4. Copilot: `npm run copilot:login` (the sign-in is stored in the Mac's Keychain; allow access if macOS asks), or instead put a fine-grained token in `.env.local` as `MODEL_CHAT_COPILOT_TOKEN` (see [Run Model Chat on another computer](#run-model-chat-on-another-computer)). Add `MODEL_CHAT_COPILOT_LOGIN=<your login>` to `.env.local`, then `npm run check:copilot`, which must list models.
5. `npm run build`, then `npm start` (this Mac only) or `npm run tunnel` (with the shared link) and `npm run autorestart:on`. `npm run autorestart:off` removes the launchd agent `com.modelchat.autorestart`.
6. Make your account the superuser: sign up at http://127.0.0.1:3210, then `npm run admin:role -- --email you@example.com --role superuser`.
7. Optional media: `python3 -m venv .local/media-venv && .local/media-venv/bin/pip install -r requirements-media.txt`, download a Whisper model once (`.local/media-venv/bin/python -c "from faster_whisper import WhisperModel; WhisperModel('small')"`), then `npm run setup:media -- --python .local/media-venv/bin/python --model small`.
8. Optional voice mode (not yet tried on a Mac): `python3 -m venv .local/voice-venv && .local/voice-venv/bin/pip install -r requirements-voice.txt`, download its Whisper model once (`.local/voice-venv/bin/python -c "from faster_whisper import WhisperModel; WhisperModel('large-v3-turbo')"`), then `npm run setup:voice -- --download`. See [Voice mode](#voice-mode-talk-with-the-model).

**Check it works:**

- [ ] `npm run check:copilot` lists models, and `npm test` passes.
- [ ] If you use a token: `npm run check:copilot` says it signed in with `MODEL_CHAT_COPILOT_TOKEN` and shows the token's expiry date.
- [ ] http://127.0.0.1:3210 opens, and you can sign in.
- [ ] Choose **Code → New project → iOS app (SwiftUI)**, then ask "Run it in the Simulator". Approve `./ios.sh run`: the Simulator opens on the Mac and a screenshot appears on the command's card in the chat.
- [ ] Ask "Run the tests". `./ios.sh test` shows `** TEST SUCCEEDED **`.
- [ ] Ask for a change (for example "make the count button green"), approve the diff, and run it again: the new screenshot shows the change.
- [ ] With the link: `npm run tunnel:status` shows the link and `autoRestart.installed: true`.
- [ ] Remote coding (optional): run `npm run code:remote -- on --yes`, then sign in through the link with your password. Coding works there, and previews say they're host-only.

**iOS apps: how it works and the limits.** The iOS template is an XcodeGen project (`project.yml`, no hand-edited `.xcodeproj`) with a SwiftUI app, unit tests and `ios.sh` (`build`, `run`, `screenshot`, `test`). It picks an available iPhone simulator, and screenshots go to `.modelchat/screenshots/`, which Model Chat shows in the chat. That's how you see the app when you're away from the Mac; tapping the Simulator from the browser isn't supported. Every command still needs your approval.

- Xcode is a large free install, and the Simulator needs no Apple ID.
- Installing on your own iPhone needs an Apple ID signed in to Xcode (*Xcode → Settings → Accounts*), plus first-time setup at the Mac: connect and trust the iPhone, turn on Developer Mode, and choose your team under *Signing & Capabilities*. Model Chat never asks for, stores or handles Apple ID details. Signing and keychain prompts appear on the Mac's own screen.
- With a free Apple account, apps installed on a device expire after **7 days** (run it again to reinstall).
- Publishing to the App Store or TestFlight needs Apple's paid **Developer Program ($99 a year)**.

## Using it

The layout follows Gemini's: a sidebar of recent conversations (collapse it to an icon rail on desktop; it opens as a drawer from **☰** on phones), **Menu** and your account at its foot, and one large message box with nothing permanently written under it. For a new chat the box sits in the middle of the screen with a few starting suggestions; afterwards it stays at the bottom. **+** attaches files, the microphone dictates, and the model button and Send/Stop sit at the right of the box. Your messages appear as bubbles on the right; replies are plain text with the model's name (and its thinking level), and **Read aloud** is the speaker icon under each reply. Message times appear on hover. Privacy and file notes ("Models can make mistakes", what goes to GitHub Copilot) are in **Menu → Account & connection**.

Choose a model, type a message, and press Enter (Shift+Enter inserts a line break). Replies stream into the chat; **Stop reply** keeps any received text as an explicitly partial answer. **A reply keeps going when you leave it:** if the phone puts the browser in the background, the connection drops or you close the tab, the reply carries on and is saved on the host (coding turns, generated images and voice replies too). When you come back, or open the chat on another device, the chat shows the text so far, follows the rest live, then shows the final reply, and **Stop reply** still works. Only Stop, signing out, the model falling silent (see below), losing access or an error end a reply. If the server restarts, unfinished replies are marked interrupted on the next startup.

**Model and thinking level:** the model button opens a menu with every model's full name and, for models with adjustable reasoning, a **Thinking** row listing exactly the levels that model supports, taken from the Copilot catalogue: **Off** (only where the model supports `none`, currently GPT-6 Sol/Luna and GPT-5.6 models), **Low**, **Medium**, **High**, **X-High** and **Max**. Medium is the default. The closed button shows the level after the model name (for example *GPT-6 Luna · Max*), and each reply shows the level it was asked with. The level is saved with the chat, like the model. Switching to a model that doesn't offer the chosen level uses its nearest level (Max becomes High on a model that stops at High) and returns to your choice on a model that has it. Coding chats use the same level. On phones the menu opens as a sheet; tapping a level applies it and closes the sheet in the same tap. (Before this, a phone could close the menu before its tap registered, so Max, or any level, sometimes didn't change.)

**Show thinking:** at Low and above, models are asked for reasoning with detailed summaries. They think when a question needs it, so short or simple questions often have no thinking. When a reply has thinking, a collapsed **Show thinking** control appears above it. It can be opened while the reply streams, updates live, and is saved with the reply, so it remains after reload. Thinking is the model's own summary as returned by Copilot, capped at 32,000 characters, never invented, and never sent back to the model as conversation context. At Off there is no reasoning and no Show thinking. Image-overflow analysis requests don't show thinking. Higher levels make replies slower.

While a reply streams you can keep writing the **next** message: type, attach, drop or paste files, dictate, and change the model. Send (and Enter) stays unavailable in that chat until the reply finishes or you press **Stop reply**; the new draft and files are saved and never join the reply in progress. They are sent together with your next message. Other chats aren't affected: replies in different chats (yours, other accounts', and a superuser's alongside the user they act as) run at the same time.

### Editing messages, long chats and finding your way

**Edit a sent message, like ChatGPT.** Hover one of your messages (on touch screens the actions are always shown) and use the pencil to edit it in place, then **Send** (Enter) or **Cancel** (Esc). Send adds a **new version** of that message and a new reply from that point, with the chat's current model and thinking level. The old version and every turn after it stay saved on their own branch; a **‹ 2 / 3 ›** switcher on the message moves between versions, and the thread below (and the model's context from then on) follows the version shown. The choice is saved, so it survives reloads. The edited message's attachments come along, and you can remove some (to add files, send them in a new message). Edits work for normal, web and deep-research turns (a research turn drafts a new plan). In **coding chats** an edit starts a fresh coding session with that branch's history: **file changes made by later turns stay on disk and are not rolled back**, and background processes from the old session stop. You can't edit while a reply in that chat is running. Acting as a user, a superuser can edit and switch versions like they can send; it's audited (`message.edit`, `message.branch`) with both people.

**Long chats keep working.** Each request is sized to the chosen model's real prompt window: the default pricing tier the Copilot runtime uses (for example 272k tokens for GPT models, 200k for Claude Sonnet/Opus and 100k for Claude Haiku 5.5; the pricier long-context tiers aren't used), estimated conservatively at 3 bytes a token, with 15% plus 12k tokens kept in reserve for instructions and tools. Files get up to 40% of what's left (at least 60,000 bytes). When a chat outgrows that:
- older turns are **summarised** by the cheapest available model by token price (today GPT-6 Luna, with thinking off; set `MODEL_CHAT_SUMMARY_MODEL` to choose another). That's one extra request, or a few for very long chats. The summary is **saved and reused** until the recent turns outgrow their share again, then extended from where it stopped;
- the most recent turns go **verbatim**, starting at a question, and passages of older messages that share the most words with your new message are added back as **excerpts**;
- the reply shows a subtle **Earlier messages summarised** note (with details on hover). Nothing is deleted: the full history stays saved and shown, and the summary is never shown as a message. Deep research does the same before planning.

Only when the **new message alone** can't fit next to its attachments does sending fail, with the number of characters that fit and what to do (shorten or split it, remove attachments, or choose a larger-context model). Messages can be up to 100,000 characters, so long pastes work; long messages fold in the thread with **Show all**.

**Finding your way around a long thread, like GitHub Copilot.** A slim rail along the right edge has a mark for each message you sent; hover for its first line and time, click to jump there (it briefly highlights). The chevrons, or **Alt+↑ / Alt+↓**, step to the previous or next message, and **Latest** appears when you scroll up. On phones the rail becomes a list button that opens a sheet of your messages.

Use the sidebar to start, reopen, rename, or delete conversations. Refreshing, signing out/in, and restarting keep histories in SQLite. Switching models creates a fresh, isolated SDK session (with no tools other than the optional sandboxed code runner below) and sends the same chat's saved context and previously sent file text. No old messages are silently dropped: if the bounded context will not fit, the app asks you to start another chat or choose a larger-context model.

Use the **+** button to upload files. Original bytes are saved in 4 MiB transport parts; after the upload is complete, the server acknowledges it with **202 Accepted** and processes it in a durable background queue. The transport part size is not a total-file limit. Keep chatting, switch conversations/users, or close the browser while accepted files process. File cards show progress, errors, **Cancel processing**, and **Retry processing**. A server restart requeues interrupted processing from the original, not from a partially generated transcript.

Select several mixed supported files at once, add more (even while others upload), drag files onto the composer, or paste images. Up to six files transfer at once per account (twelve app-wide, so another account can still upload); individual progress and removal controls are shown, and more than ten files collapse into one line such as "97 photos · 63 uploaded" that opens into the full list. A passing upload failure (network, link or server) is retried by itself with backoff (1 s doubling to 30 s, eight retries); on an iPhone, uploads pause while Model Chat is in the background and resume when you come back. **Send includes every attached file**, with no four-file holdback, and **doesn't wait for uploads**: the message is saved at once with all its files and the reply waits for the ones still uploading or processing on Model Chat's computer, so it survives a reload and shows on another device. Its progress reads, for example, "Waiting for 63 of 97 photos to upload", and it starts by itself once they're in. Keep the page that is sending them open: a reloaded or closed page can't continue its uploads. **Start without them** (on the waiting reply) leaves the rest out; Stop cancels the reply and keeps the files with the message. A file that fails, is left out or is removed is named on the reply ("Answered without 2 of 97 attached files: …") and to the model, never dropped silently. If nothing arrives for 30 minutes, the reply ends and says so. **Retry** on a failed or stopped reply sends its message again as a new version with the same files. The separate **Send text only** action explicitly leaves all pending files for later. Deep research still needs its files in before its plan is drafted. Upload/extraction itself makes no Copilot requests. Unsent files and drafts survive reloads. Original downloads are streamed; extracted text is paged through the eye icon. Large files are indexed in full, but model requests use **labeled relevant or representative excerpts**, with space allocated after conversation/history overhead. Full text and originals are not truncated.

**Multiple images and extra usage:** the selected model's image limit applies to each request, not the chat's lifetime. Current-message images take priority. If they exceed that limit, overflow images are analyzed in additional real, sequential Copilot requests (batched within the model's allowance), without collages or further thumbnailing. One final reply combines the supplied pixels, saved analyses and all file excerpts. The UI shows the additional-request count and processing stage. Turns within the limit make no extra analysis requests. A batch that fails or comes back incomplete is tried twice more, then photo by photo; a photo that still can't be analysed is skipped and the reply goes ahead, naming it ("Looking at photos 41–45 of 97" shows progress). Three Copilot failures in a row (signed out, unreachable, out of quota) end the reply instead of retrying every photo; analyses already saved are kept. When a reply ends early (an error, Stop or a restart), the next reply in that chat, or **Retry**, first finishes that message's photos without a saved analysis and reuses the saved ones. For 100 photos on a model that takes L images per request, that's ⌈(100 − L) / L⌉ analysis requests plus the reply when nothing fails (L = 5: 20 requests; L = 10: 10; L = 20: 5); each failed batch adds up to two retries plus one request per photo in it. Each completed overflow image/frame analysis is retained privately with its source ID and model, and reused after reload or model changes. Earlier images are represented honestly by saved AI analyses or prior conversation, not silently resent or claimed to be re-viewed. Reattach an original for a fresh pixel inspection. AI descriptions can omit or misread details; they are not lossless substitutes for originals. Video samples count as images. Non-vision models still reject newly attached images.

**Dictate** (the microphone next to **+**) writes out what you say into the message box, for you to review before sending.
- **On this PC:** where voice mode is set up (see **Voice mode** below), Dictate uses the same local speech engine as voice chat. It records with the same microphone capture, sends the audio to this PC while you speak (held in memory only, never saved), and writes it out when you tap **Stop**, after 1.5 s of silence, or after 115 s (one dictation can be just under 2 minutes; tap again to carry on). English and Hindi are written as in voice chat (Hindi in Devanagari, English words in Latin script). The text goes in at the cursor, or replaces the selection. While it listens, a level meter, the time, **Stop** and **×** (cancel) show; if it hears no speech at all for 8 s, it stops and says so without writing anything out (Whisper can invent words from silence). No privacy note is needed: no browser or online speech service is involved. Failures say what to do: a blocked microphone (where to allow it on an iPhone, on Android or on a computer), Model Chat's server not answering, the speech engine stopping, or an expired sign-in (back to the sign-in page). No Copilot request is made.
- **In the browser:** where the engine isn't set up (for example Model Chat on another computer), or while acting as another user, Dictate uses the browser's speech recognition instead: acknowledge the privacy notice, allow microphone access, then review the transcript. Browser support varies (Brave has none, and on an iPhone it needs Siri & Dictation turned on), and the browser's speech service may process audio online.
- Dictate is easily mistaken for **Voice chat** (the waveform beside Send), so when it stops without hearing anything, or fails, the message says so and points to Voice chat. Permission denial, missing microphones, and unsupported browsers leave text input usable.
- How each attempt ended is recorded in the audit as `voice.dictation`: ended or failed, the error's name, how long it ran, whether any words came back, the kind of device and the engine (`local` or `browser`), never what was said. A dictation on this PC also shows as `voice.start` (`opened dictation`) and `voice.stop`.

**Read aloud** speaks a reply with the host computer's own voices when voice mode is set up there (see **Voice mode** below): the voice and speed chosen in voice chat's settings or under **Account & connection**, starting with the first sentence while the rest is still being made. Tap it again to stop. On iPhone it keeps reading in the background and with the phone locked (Safari's audio session is set to `"playback"` while it reads, so it also plays with the ringer switch on silent); the lock screen shows *Read aloud · Model Chat*, and **Pause** or **Stop** there ends it. While acting as another user, or where the speech engine isn't set up (for example on another computer), it uses the browser's voices instead, which may use an online service. For a spoken conversation, see **Voice mode** below.

**Faster first words while you type.** When you start typing in an ordinary chat, Model Chat starts that chat's Copilot session on this computer straight away. Nothing is sent to the model, so it costs nothing. Sending the message uses that session if the chat, model, thinking level and web search setting are still the same; otherwise it starts a new one as before. Measured with GPT-6 Luna at Low thinking, the time from Send to the first words fell from 5.5 s to 1.7 s with web search on, and from 3.4 s to 1.9 s with it off. It isn't used with the **Browser** switch, deep research or coding chats. A session started this way is closed after 4 minutes unused, when you switch chat or model, or when you sign out.

### Code runner: PDFs, charts, animations and Office files

When the host owner has set it up, any signed-in user (and a superuser acting as a user) can ask for things such as "make a PDF report", "chart this CSV", "animate this as a GIF/MP4", or a Word/Excel/PowerPoint file. The model writes a Python program and calls the app's single custom tool, `run_python`. The program runs in a **disposable Linux sandbox on this computer**, and its output files are attached to the reply as owned files. **Images appear in the conversation, like ChatGPT:** large in the reply, full screen when you click or tap them, with a download button for the original file. PNG, JPEG, GIF and WebP are shown as they are. SVG, BMP, TIFF and AVIF are drawn on the server as a PNG for display only (an SVG never runs scripts or loads anything outside itself; the download is the original). Images the app can't draw (for example HEIC or ICO) show a placeholder with a download. MP4/WebM videos play inline and PDFs open in the browser's PDF viewer. Other files, including HTML and Word/Excel/PowerPoint, are downloads. The model can pass this chat's own sent or generated files as inputs, read errors and retry (up to 8 runs per reply).

**What the sandbox cannot do:** it has **no internet or network access** (no sockets or DNS beyond an isolated loopback). It cannot install packages during a chat, see Windows drives or programs, launch `cmd.exe`/`powershell.exe`, reach this app, its database, other chats, other users or earlier runs. Generated code can still be wrong, so check important results. Tool use counts against the host owner's Copilot quota like any message.

Preinstalled: Python 3.12, numpy, pandas, matplotlib, seaborn, scipy, Pillow, reportlab, fpdf2, python-docx, openpyxl, XlsxWriter, python-pptx, pypdf, imageio, lxml and the `ffmpeg` command for GIF/MP4. Limits per run: about 180 seconds of wall time and 300 seconds of CPU time, 2 CPUs, 2 GB memory, 256 processes/threads, 1 GB scratch space, 32 input files/384 MB in, 20 output files/256 MB out (200 MB per file). One run per account/actor and two app-wide run at once; another run waits for a free slot instead of failing.

How it works: a dedicated WSL distribution, `ModelChatSandbox` (Ubuntu 24.04), stored in `.local\wsl-sandbox`. Its `/etc/wsl.conf` disables Windows drive automount, Windows interop and Windows PATH. A root-owned runner creates a fresh size-limited, `noexec` tmpfs workspace and a cgroup (memory, CPU, process limits) for each run. The runner hides WSL host/GPU mounts in a private mount namespace and starts the program as an unprivileged per-slot user inside bubblewrap. Bubblewrap provides new user, PID, IPC, UTS and **network** namespaces, a read-only system and root, dropped capabilities and a cleared environment. Only the chat files the model selects are copied in, read-only. Only regular files with one link are copied out; symlinks, hard links, FIFOs and devices are rejected, and types, counts and sizes are checked. Stored types are derived by the app from file contents, and Windows executables/scripts are rejected. Timeout, cancellation, logout or permission revocation kills the whole process tree, and the workspace is deleted. Outputs count toward the disk reserve. Audit entries record run start/finish/outcome and generated file IDs with actor and subject, never code or file contents.

Owner-only setup (installs or repairs the distro, libraries and runner; uses the network only during setup). It needs WSL 2 but no admin rights when WSL is already enabled:

```powershell
npm run setup:sandbox
npm run setup:sandbox -- --status
# Add libraries later (local command only; never available from the web UI):
npm run setup:sandbox -- --add-apt python3-sympy
npm run setup:sandbox -- --add-pip "tabulate==0.9.0"
```

Setup does not change `.wslconfig` or other distributions. It restarts only `ModelChatSandbox`, and only when its isolation settings change; replacing the runner or adding libraries while the app is running does not interrupt the distro. Because it was the first WSL distribution on this PC, `ModelChatSandbox` became the default for a bare `wsl` command; its default login is the unprivileged `modelchat` user. Install your own distribution and run `wsl --set-default <name>` if you want a different default. To remove the code runner, stop the app, then run `wsl --unregister ModelChatSandbox` and delete `.local\sandbox-config.json`. Without that file the app offers no tool at all. Set `MODEL_CHAT_DISABLE_SANDBOX=1` to switch it off temporarily.

### Coding mode (superuser, on this computer)

Coding mode lets the model work on a project folder on the computer running Model Chat, like GitHub Copilot's agent: it reads and edits files, runs commands with the machine's own tools (PowerShell, node/npm, python, dotnet, git on Windows), fixes errors and starts apps. It is available only to the **superuser account**, never while acting as another user, and only in a **browser on this computer** at http://127.0.0.1:3210. Through the shared link every coding request is refused and the switch is hidden.

**Start:** choose **Code** in the message box, then create a project (new projects go in `%USERPROFILE%\ModelChatProjects`, or set `MODEL_CHAT_PROJECTS_DIR`) or open an existing folder by its full path. Model Chat's own folder, drive roots, your home folder, system folders and folders containing credential folders can't be opened. Each coding chat is tied to one folder and shows it in the sidebar with a code icon. **Chat** returns to an ordinary chat.

**Output:** each command appears as a card with its live output, each changed file as a card with its diff, and the **Workspace** panel (top right) collects **Changes** (diffs), **Terminal** (all commands and output), **Preview** and **Processes**. Cards, diffs (up to 64,000 characters each) and replies are saved with the chat.

**Approvals:** every command, file change, web fetch and read outside the project shows the exact command, diff or address with **Allow once**, **Allow for this session** (when offered: the same command in this project, file changes in this project, or pages on one site) and **Deny**. Reads inside the project need no approval. A denial is passed to the model, which is told not to retry. Session approvals are kept by Model Chat (the runtime only ever receives one-time approvals) and end with the coding session: after 3 idle hours, an app restart, or deleting the chat.

**Always refused, even if you would approve:** Model Chat's folder and data, `.env` files, `~/.ssh`, `.gnupg`, `.aws`, `.azure`, the GitHub CLI and Copilot configuration, git credentials, `.netrc`, `.npmrc`, `.pypirc`, `.kube`, keychains and Windows credential stores; commands that print tokens (`gh auth token`, `cmdkey`); and detached launches (`Start-Process`, `Start-Job`, `nohup`, `setsid`, a trailing `&`, or the shell tool's `detach`), because Model Chat couldn't list or stop them. These checks are a safety net. **Your approval is the real boundary: an approved command runs with your Windows account's full rights.**

**Secrets:** shells get this computer's normal environment minus secret-looking variables and Model Chat's own settings. The Copilot token goes to the runtime for each coding session over its private connection, not through environment variables, so commands can't read it. `gh` inside coding shells sees an empty, isolated configuration.

**Images:** images a command creates or changes anywhere in the project (for example a chart from a script, or a Simulator screenshot from `./ios.sh run` in `.modelchat/screenshots/`) appear on its card, and an image file the model writes appears on that file's card; both also appear in **Workspace → Changes**. Click or tap one for full screen; its download is the original file. Up to six of the newest images per command are shown; dependency, build-cache and hidden folders (except `.modelchat`) are skipped. Only real images inside the project are served (PNG/JPEG/GIF/WebP as they are; SVG, BMP, TIFF and AVIF drawn as a PNG), never blocked locations, and only where coding mode is available.

**Live preview and processes:** ask the model to start a dev server (it runs in the shell's attached background mode on 127.0.0.1). The Preview tab offers the ports it printed, or enter one. The preview opens at a private address such as `http://p-<random>.localhost:3210/`, which proxies the dev server for 12 hours, works only in this computer's browser and can't use Model Chat's sign-in. Hot-reload WebSockets are passed through. The Processes tab lists background commands with **Stop**. They also end when the coding session ends. **Stop reply** cancels the turn, including a command still running in it; background servers keep running until you stop them.

**Audit:** turns, commands, file changes, approvals, refusals, previews and stopped processes are recorded with the actor, with command text and file paths but never file contents.

**Limits:** one turn at a time per chat. A turn has no time limit: it's ended only if the Copilot runtime sends nothing at all for 30 minutes (time spent waiting for your approval doesn't count), and **Stop** ends it at any time. Files can't be attached to coding chats (put them in the project). After an app restart a coding chat continues with a recap of its earlier messages, but earlier background processes have stopped. Coding uses the host owner's Copilot quota like any message.

**Remote coding (off by default).** The owner can allow coding over the shared link. Run this on the host:

```bash
npm run code:remote -- status
npm run code:remote -- on --yes
npm run code:remote -- off
```

When it's on, the superuser can use coding mode through the link with a **normal password sign-in**; two-step verification is optional and not required. That means anyone who learns the superuser's password can run commands and change files on the host from anywhere the link reaches, with the host account's rights, and the per-command approvals don't stop them, because they approve as you. Ordinary accounts and acting as a user stay refused, and every command, file change, approval and remote request is audited as before. Live previews of dev servers stay available only in the host's own browser (the Preview tab says so through the link); ask for test output or screenshots instead. The switch takes effect immediately and is audited.

### Web search (superuser's own chats by default)

The model can search the web for current information (recent releases, news, prices, schedules) and cite its sources. It uses **GitHub-hosted web search**: the Copilot runtime's built-in GitHub MCP server, with only its `web_search` tool enabled. The search runs on GitHub's servers with the app's Copilot account, so nothing is fetched from this computer and no search API key is needed. It depends on your Copilot plan and policy allowing it.

- **Who:** by default only the superuser, in their own chats. It is never available while acting as another user, and it is decided on the server for every turn. A **Web** chip in the message box shows when it is on; *Account & connection* shows the status.
- **Change it** (local command only, audited):

```powershell
npm run web:search -- status
npm run web:search -- owner            # default: the superuser's own chats
npm run web:search -- everyone --yes   # every signed-in account (each search uses the owner's Copilot entitlement)
npm run web:search -- off
```

- **Sources:** while it searches, the reply shows "Searching the web". Up to 8 clickable sources appear under the reply, with the ones the model cited first. They are saved with the message and survive reload. Links open in a new tab without a referrer. Only plain public `http(s)` addresses are shown; IP addresses, local names and links with embedded credentials are dropped.
- **Cost:** each search adds one follow-up model call that the runtime marks as agent-initiated, and the search results (typically a few hundred to a few thousand tokens) count as input. GitHub documents premium requests as counted per user prompt; check your plan's usage page if this matters.
- **Reading sources in full:** chats with web search also have the page reader (the same as deep research's, below) as two tools. `read_page` reads a web page, a PDF, or a research paper by its link, DOI, arXiv ID or PMC ID; `find_paper` looks a paper up by DOI, arXiv ID, PMID/PMCID or title in OpenAlex and lists its details and open-access links. Sources read appear with the reply's sources. Up to 20 reads and 10 lookups per reply. See **Research papers** below.
- **Safety:** every other built-in and GitHub tool stays excluded. If the runtime offers or runs any tool other than `web_search`, `read_page` and `find_paper` (or `run_python` when the code runner is set up), the reply stops with a safety error. Web results and page text are treated as untrusted data. Chats without web search keep the "cannot browse" instruction and say so.
- **Audit:** each reply that searched records `web.search` with the actor, subject, chat and the number of searches, never the query text. Each source read records `web.read` with its domain and kind (page, rendered, PDF, full text, paywalled), and each lookup `web.find` with the number of results, never the address's path, the query or the text.
- Provider-native search (the model vendor's own hosted search) isn't available with this SDK and account, so it isn't used.

### Image generation (with Copilot's image model)

Ask for a picture ("a cow in Paris, watercolor") and the model calls Copilot's own image tool, `image_generation` (GPT Image 2.5 Flare today). The picture appears in the reply at full width, opens full screen on tap or click, and has a download button. To change it, just say what to change ("make the sky orange"): pictures from the previous reply are attached again so the tool can edit them. You can also attach your own PNG, JPEG or WebP photo and ask for an edit. Charts, plots and data diagrams still go to the code runner, which draws them from exact data.

- **Who:** it follows the web search setting above (every account it covers), and it's never available while acting as another user.
- **Cost:** each picture uses your Copilot plan's AI credits for the image model, separately from the chat model. The catalog's rates are 3,000 AI credits per million image-output tokens (800 per million image-input tokens for edits, 500 per million text tokens). The real cost of each picture is recorded in the audit as `image.usage`.
- **Availability:** Copilot image generation is a public preview for Pro, Pro+, Business and Enterprise plans, and organization or enterprise owners can turn it off with model policies. When Copilot's catalog says the image model isn't available to the account, the model says so plainly instead of drawing something with code; errors from the tool itself (policy, safety, quota) are passed on in plain words.
- **Saved once:** pictures arrive in the tool's result and are saved only in the chat's media folder (below), not also in the runtime's session folder, and without a "Made with AI" label.
- **Safety:** `image_generation` is the only Copilot built-in tool Model Chat admits, and only when offered for the turn. Every other built-in stays excluded, the runtime's tool list is checked against the exact allowed names before and during the reply, and permission requests to read files, run commands or open addresses are refused even when they name the image tool.
- **Audit:** `image.generate` per saved picture (new or edited, never the prompt), and `image.usage` with the cost.

### Deep research

Wherever web search is available (never while acting as another user), **Deep research** in the message box turns the next message into a research run:

1. **Plan.** One quick request drafts a short plan (2 to 6 steps). Nothing is searched yet. Review it, **Edit plan** (one step per line) or **Cancel**, then **Start research**.
2. **Research.** On the server, one Copilot session with the selected model and thinking level works in rounds of at most 4 searches and 4 page reads: GitHub-hosted `web_search`, then `read_page` on the most relevant results, then follow-up searches for gaps and cross-checks. The plan request itself uses at most Medium.
3. **Report.** The model writes a structured report (title, summary, sections that follow the plan, and a section on disagreements and open questions). Its `[n]` citations become links numbered in order of first use, and the app appends a matching **Sources** list. Numbers that match no page it read are removed. Pages read but not cited are listed under *Also read*.

The run is a background job, so you can close the tab, reload or open other chats; its progress (plan, searches, pages read, writing) shows when you come back, and the finished report becomes the reply. **Stop research** (the stop button) ends it. A server restart interrupts a run, and it is marked as such. Runs in different chats work at the same time; each chat runs one at a time.

**Limits per run:** 12 searches, 10 full pages (16 attempts), 45 model requests and 15 minutes. Individual model requests (the plan, the research session and the report writer) have no fixed deadline; one is ended only if it goes completely silent for 30 minutes, and **Stop** works at any point. A search or read past a limit is refused before it runs, and the model is told to write the report. If a run hits its time or request limit without a report, one extra request writes it from the pages already read. Measured on this PC with GPT-6 Luna at Medium on a current-events question, two runs took 46 and 50 seconds, with 9 searches, 8 and 10 full pages, and 8 and 14 model requests, of which 2 were user-initiated (the plan and the research session; the rest are the runtime's agent-initiated follow-ups after tool results).

**Reading full pages:** GitHub's runtime has no hosted page reader (its GitHub server offers search, code, repository and issue tools; the built-in `web_fetch` downloads on this computer without our checks), so `lib/page-reader.ts` reads pages **from this computer**. Its one boundary is the address check:
- every host is resolved and **every** address it resolves to must be a public internet address;
- the address is checked again when the connection is made, against the connected socket, and on every redirect (at most 5);
- refused: loopback, private, link-local, CGNAT, multicast, reserved and documentation ranges (IPv4 and IPv6, including IPv4-mapped and NAT64 forms), cloud metadata addresses (169.254.169.254, Azure's 168.63.129.16), `localhost`/`*.localhost`, and this computer's own interface addresses. So it can't reach this PC, Model Chat, the coding preview proxy, the WSL sandbox or the local network;
- **only through the internet route:** the address must also be one this PC reaches through its default internet route (`lib/network-guard.ts`). On Windows it reads the route table (`Get-NetRoute`); on macOS it asks the kernel for each address (`route -n get`) and requires the default route's interface and a gateway, and takes DNS search domains from `scutil --dns`. A corporate VPN can carry public-looking address ranges into an internal network (this PC's split-tunnel VPN sends about 1,800 such routes, for example 207.46.0.0/16), and those are refused even though they look public. The routes are re-read when they are more than a minute old, and the check waits for that read, so a VPN that connects later is noticed by the very next check. If the routes can't be read, nothing is opened. On Linux only the public-address check applies.

It sends no cookies, saved sign-ins, Windows integrated authentication or proxy settings, and reads only `http`/`https`: pages and PDFs up to 50 MB (20 seconds a page, 60 seconds a PDF). Deep research gets up to 20,000 characters of each source and chats up to 40,000; longer documents come as labelled sections (the opening one, those matching what the model is looking for, then evenly spread ones), and the model can ask for others by number, so a long paper is no longer cut off at 14,000 characters. Sites blocked by this computer's network protection show as "refused or blocked".

**Research papers** (`lib/source-reader.ts`, in chats with web search and in deep research):
- **PDFs** are downloaded through the same checks and read with the upload PDF reader (selectable text; scanned PDFs need OCR, which isn't included).
- **arXiv** abstract pages lead to the paper's PDF. **PubMed Central** articles are read from Europe PMC's API, or NCBI's E-utilities when Europe PMC doesn't have the full text (NCBI's article pages refuse automated readers).
- **DOIs** and papers' landing pages: Model Chat looks for a legal open-access copy, in this order: OpenAlex's best open-access location (usually the published version), PubMed Central, arXiv, other open-access PDFs and repository pages; OpenAlex includes Unpaywall's open-access data, and Semantic Scholar is asked too. Unpaywall's own API isn't used, since it requires a real contact email with every request. A landing page that names its PDF (`citation_pdf_url`) is read through that PDF.
- **Pages built with JavaScript** (little text and an app shell) are rendered read-only in a throwaway headless Brave (`lib/browser/render.ts`): a fresh temporary profile with no sign-ins, cookies or history, deleted afterwards; no downloads, popups or service workers; pictures, video and fonts not loaded; every connection through its own filtering proxy with the same hardening as the browser below (sandbox on). At most two renders run at once, each within 30 seconds. This needs Brave; without it such pages are read as they are.
- **Paywalls, sign-ins and bot checks are never got around.** A page that says it needs a subscription (and shows no body sections), or a paper's page that shows only its abstract, is looked up for an open-access copy; if there's none, the model is told it's behind a paywall, gets only what's public (usually the abstract), and suggests uploading the PDF. A check that the visitor is a person ("Just a moment…", "Verifying your browser", "Making sure you're not a bot!", CAPTCHAs) is refused, and such pages are never rendered hoping the check passes. When an open-access copy is listed but sits behind such a check, the model names it and suggests opening it in a browser.
- **Checked** with real papers (`tests/papers.integration.ts`, no Copilot): arXiv 1706.03762 (full PDF), PMC7095418 (full text), DOI 10.1371/journal.pone.0008694 (the PLOS open-access PDF, found through OpenAlex), an IEEE Xplore page built with JavaScript (rendered; abstract only, reported as needing a subscription), a paywalled Nature paper with no open-access copy (reported, with its abstract), and OpenReview's browser check (refused). `tests/browser/papers.spec.ts` (`MODEL_CHAT_PAPERS_E2E=1`, two Copilot replies) asks an ordinary chat about the arXiv paper and the Nature paper. Because the page reader runs on the host, anyone with an account and web search access can make this computer download public web pages; it can't reach anything else. Address checks can't tell when a public site trusts this network's outgoing IP address (an IP allow-list), so such a site would treat these requests like any other from this network.

**Audit:** `research.plan`, `research.start` and `research.finish` (outcome, counts of searches, pages and model requests, duration and chat), never the query text or page contents. Refusals while acting are recorded as `research.plan denied acting`.

### Browser (needs Brave)

**Browser** in the message box lets the model use a real web browser for that account: open sites, read pages (an accessibility snapshot, or a screenshot for canvas-heavy pages such as Figma), click, type, press keys, scroll, drag, switch tabs and wait. It's for every account, never while acting as another user. Turning it on opens the **live view** beside the chat (full screen on a phone): you watch what the model does, and any click, tap, scroll or key in the live view **takes over** from the model, for example to sign in. The model's next browser action is refused until you choose **Hand back**, and sending a new message with Browser on also hands it back. **Stop** ends the reply and any browser action in progress. On a phone, a swipe scrolls the page, **Drag** makes a swipe drag instead (for canvases), **Zoom** enlarges the view (a swipe then moves around it and a tap still clicks), and **Keyboard** opens the phone's keyboard.

- **Needs Brave.** Model Chat drives only [Brave](https://brave.com/download) (found through Windows App Paths or its standard install folder; on a Mac, `/Applications/Brave Browser.app`; or `MODEL_CHAT_BRAVE_PATH`). Without it, the app says "Install Brave to use the browser". It never falls back to Edge or Chrome. Brave runs headless (no windows appear on the host) through Playwright (`playwright-core`, no browser download), **with Brave's sandbox on**: Playwright would otherwise start it with `--no-sandbox`, so Model Chat sets `chromiumSandbox: true`. Brave's own sandbox report shows every page's renderer locked down at Untrusted integrity and the GPU process at Low, as in a normal Brave. Model Chat also leaves out two Playwright defaults: `--disable-client-side-phishing-detection` and `--enable-unsafe-swiftshader`.
- **Clipboard:** the headless browser has its own clipboard. The host's clipboard never reaches a page (paste keys from the live view or the model paste nothing, and `navigator.clipboard.readText()` is refused), and nothing a page copies reaches the host's clipboard. Copy and paste within the browser work. To paste your own text, paste into the live view (Ctrl+V or the phone's paste); that sends the text from your device, as typing.
- **One profile per account,** in `.local\browser\<account>\profile`, so sign-ins and history stay between visits and other accounts can't see them. It never opens, reads or changes the host owner's own Brave profile, sets no machine-wide Brave policies, and stops only the Brave processes it started (by PID, or by its own profile folder after a crash). Welcome pages, the default-browser check, Rewards, Wallet, Leo, News, VPN, password saving and autofill are off; Brave Shields keep their defaults. **Account & connection → Clear browser data** closes the account's browser and deletes its profile.
- **Public internet only.** Every request from every tab and popup goes through a filtering proxy on 127.0.0.1 (`lib/browser/proxy.ts`), which resolves each name itself and connects only to addresses that pass the same checks as the page reader (public, and reached through the internet route, never a VPN). So it never opens this PC, Model Chat, the coding preview, WSL, the local or corporate network, or a name under this PC's DNS search domains. Brave itself resolves no names, WebSockets go through the same proxy, and WebRTC can't send UDP outside it. Only `http`/`https` addresses can be opened; words typed in the address bar become a Brave Search.
- **Downloads** made during a reply are attached to it; others go to `<media folder>\<account>\Browser downloads`. Programs and scripts are refused, and downloads are limited to 200 MB.
- **Resources:** one browser per account, closed after 10 minutes with no viewer, reply or activity. If this PC is short of memory, starting one waits (like replies) instead of failing; Stop cancels the wait.
- **Audit:** `browser.start`, `browser.stop`, `browser.navigate` (domain only), `browser.blocked`, `browser.download` and `browser.clear`, never page contents, typed text or screenshots.

**Limits.** Sites can tell the browser is automated. **Google refuses to sign in** in it ("This browser or app may not be secure"), so "Continue with Google" on Figma and other sites doesn't work; use the site's own email and password (or its single sign-on) in the live view. Passwords you type in the live view travel through Model Chat (and, on the shared link, through Cloudflare's tunnel) to the host. Pages are drawn on the host without a GPU: WebGL uses Windows' own software renderer (Microsoft Basic Render Driver), so heavy canvases are slower than on your own computer. **Phishing warnings weren't seen:** Brave's Safe Browsing test pages opened without a warning in this headless browser, and also in a plain headless Brave with a new profile, whose Safe Browsing lists stayed empty after six minutes; so don't rely on Brave to warn about phishing sites here. Checked on a public view-only Figma file while signed out: the canvas draws, scrolling and dragging pan it, and Ctrl+= / Ctrl+- zoom it; single-key shortcuts (V, H) and Shift+0 / Shift+1 had no effect there although the keys arrive exactly as from a keyboard, and they haven't been tried while signed in. Editing needs a Figma plan and seat that allow it.

### Voice mode (talk with the model)

**Voice chat**, the button beside Send, opens a full-screen voice view on computers and phones (including the home-screen app from the shareable link). You talk; this PC transcribes what you said; the chat's own model answers in text; and this PC speaks the answer, starting with the first sentence while the model is still writing. Copilot's models only read and write text, so this isn't the native speech-to-speech of ChatGPT's voice mode or Gemini Live: expect a pause of about 4 seconds before each answer (measured below).

- **Taking turns:** the browser notices when you start and stop talking. After a short silence (**Pause before I answer**: Short 0.7 s, Normal 1.0 s or Long 1.5 s) the turn is sent; tap the circle to send at once. Talking or tapping while it answers interrupts: the speech stops at once, the reply is cancelled and its partial text is saved, as with Stop. The microphone is opened with echo cancellation and noise suppression, and while an answer plays only clearly louder speech counts as an interruption, so the speaker's own sound doesn't cut it off.
- **Answering during short pauses:** at the first short pause (0.35 s), this PC transcribes what you've said so far and, on turns without a camera or screen picture, starts the answer with it. You don't see or hear that answer, and it isn't saved, unless your turn ends right there with exactly those words; if you start talking again, it's cancelled and the answer starts afresh at your next pause or when you finish. Measured, this saves up to about 0.2 s on short questions and little on longer sentences, whose transcript takes longer than the rest of the pause. It costs an **extra Copilot request** only when you start talking again after the transcript is ready but before your turn ends, a narrow window: 0 extra requests in 32 measured turns.
- **Controls:** the circle (it follows your voice and the answer, and shows listening, thinking and speaking), **Mute**, **Captions** (what you said and the answer as it's spoken), **Camera** (with a front/back switch on phones), **Share screen** (computers only; phone browsers can't share their screen) and **End voice chat** (or Esc). **Voice settings** has the voice (Female 1 and 2, Male 1 and 2), the speed (0.8–1.3×), the pause length and, when web search is on for your account, a **Web search** switch (on by default).
- **The answer** uses the chat's model and thinking level, with an instruction to talk: short sentences, and no markdown, tables or code unless you ask. Hindi is written in Devanagari with English words in Latin script, which the voices pronounce best.
- **Camera and screen:** while either is on, each spoken turn sends the current picture as that turn's image, saved like an uploaded image in the media folder and named after the time it was taken on your device (for example `Camera 2026-12-04 15-23-07.jpg`). If the chat's model can't see images, voice mode says so and sends only your words; choose a vision model to use it. The model's per-request image limit and the saved-analysis behaviour of uploads apply.
- **History:** each spoken turn becomes an ordinary message (what you said) and its reply, marked with a small microphone. Editing, versions and reopening work as for typed messages. Only the transcript is saved, never the audio. One spoken turn can last up to 2 minutes.
- **Who can use it:** every account, the same as other features, in ordinary chats (not coding chats), but never while acting as another user: the button isn't shown then, and the server refuses it. Each account can have three voice views open at once.
- **Phones:** the tap that opens voice mode also unlocks sound on iPhones. Plugging in or connecting a headset (including Bluetooth) restarts the microphone on the new device. If the connection drops, the view shows **Reconnecting** and carries on with the next turn.
- **In the background** (locking the screen or switching apps or tabs), voice chat does what the browser allows:
  - **iPhone** (Safari, Chrome, Edge and the home-screen app all use Safari's engine there): iOS stops a web page's microphone in the background; only native apps may keep recording. So listening pauses, and picks up again by itself when you come back (or shows **Tap to start listening** if iOS keeps sound paused).
    - **The answer keeps speaking** in the background and with the phone locked, until it's finished; it's saved in the chat as usual. This uses Safari's audio session (`navigator.audioSession.type = "play-and-record"`, set in the tap that opens voice chat), which lets the page's sound carry on in the background (WebKit bug 261554, fixed in iOS 17.5). It's the same audio setting an open microphone already uses (loudspeaker by default), so answers sound the same and start no later. While an answer is still going in the background, an inaudible signal (-90 dBFS) keeps the page counting as playing between sentences; it stops as soon as the answer's speech is done.
    - **The lock screen** shows *Voice chat · Model Chat* once speech has started. **Pause** there stops the speaking (the answer still finishes and is saved), and listening comes back when you return.
    - **On return** during the answer, the microphone opens again straight away, so talking over the answer interrupts it as usual; otherwise voice chat listens once the answer is done. An answer that finished while away is shown (*Answered while Model Chat was in the background*).
    - **Without that audio session** (iOS before 17.5, or a browser that doesn't offer it), the answer stops being spoken in the background but is still saved, as before. The voice view says which applies.
  - **Android and computers:** voice chat carries on listening, answering and speaking while the browser keeps sending it microphone audio, and shows as playing media (the lock-screen or notification controls; play and pause on a headset pause and continue it). The browser's own microphone indicator stays on. If the browser stops the microphone anyway (Android may when the screen locks), voice chat pauses and continues when you come back.
  - The voice session stays open meanwhile (this PC closes one after 10 idle minutes; a new one starts on return if it was closed). A camera turns off in the background and back on when you return; screen sharing keeps going.
- **Connecting:** while voice mode starts, it shows what it's waiting for (starting voice chat, the microphone permission, turning on sound, audio processing, sound from the microphone) and the seconds so far. Listening never waits for the speech engine. If the browser keeps sound paused after the microphone opens (iPhones can, when the microphone or a Bluetooth headset changes the audio route), it says **Tap to start listening**, and a tap on the circle turns sound back on. An audio worklet that doesn't load within 4 s, or loads but delivers no sound, is replaced by the browser's older ScriptProcessor. After 20 s without sound it stops and offers **Try again**.
- **When it can't start**, the view stays open and says why, with the next step: an expired sign-in on that phone (**Sign in again**), a blocked microphone (where to allow it on an iPhone, on Android or on a computer), Model Chat's server not answering (restarting, or the link changed: the tunnel's error pages count as this), no answer to starting voice chat within 20 s, or a voice session that ended. A tap on **Voice chat** when it can't open says why instead of doing nothing: the chat is still loading, a reply is still being written, or your models aren't available. While the model list is still loading, voice chat opens anyway.
- **Diagnostics:** each time voice mode opens, the browser reports how connecting went, recorded in the audit as `voice.connect`: the outcome (connected, failed, closed while connecting, or *blocked*: a tap on Voice chat that couldn't open it), the step it reached (including *open*, when the browser wouldn't set up sound), the error's name (the browser's, or `http_401` and the like when Model Chat refused the request), how long it took, the sample rate, the sound and capture state, the number of audio blocks received, whether it ran as the home-screen app, whether it was an iPhone, another phone or a computer, and Safari's audio session (whether it exists, its type and state). Never audio, words or other content. These are sent before a voice session exists too. When the sign-in itself has expired, the report is refused like any request, and only the refused request is recorded: every refused request (`workspace.request`, `denied`) records its method and route without IDs and a coarse kind of client from the User-Agent (`ios-safari`, `ios-home-screen`, `ios-chrome`, `ios-other`, `android`, `desktop` or `other`; never the User-Agent itself), for example `http_401 POST /api/voice/sessions client=ios-safari`, also for someone who isn't signed in.
- **Coming back from the background** (after at least 2 s away, in voice chat or Read aloud) is recorded as `voice.background`: how long the page was hidden, the seconds of speech that played meanwhile against the seconds that were due (from the audio clock, which stops if iOS interrupts the sound), the audio's states while hidden, whether the answer was kept speaking, whether its stream dropped, whether the lock screen's Pause was used, whether the keep-alive ran, the audio session's type and state on hide and on return, whether it was the home-screen app, and the kind of device. It's marked as an error when more than 0.5 s of speech that was due didn't play.

**What stays on this PC and what goes to Copilot.** Your voice is streamed to this PC (on the shared link, through Cloudflare's tunnel), transcribed there in memory and not kept; the spoken answers are made on this PC too. No browser or online speech service is used. **Dictate** uses this engine too, except where it isn't set up or while acting as another user (then it uses the browser's speech recognition). **Copilot receives** the transcript as text, with the same conversation context, files and web search as a typed message (an early answer started at a short pause sends what you'd said up to then), and, while the camera or screen is on, one picture per turn.

**Setup.** Voice mode needs the local speech engine; until it's set up, the **Voice chat** button doesn't appear.

```powershell
py -3.12 -m venv --system-site-packages .local\voice-venv
.local\voice-venv\Scripts\python.exe -m pip install -r requirements-voice.txt   # from your approved package index
npm run setup:voice -- --download   # Kokoro's two model files from the kokoro-onnx release, checked against pinned SHA-256
```

Setup checks the Python packages and models and writes `.local\voice-config.json`. Without `--download` it downloads nothing, and it never downloads Whisper: listening reuses the cached **large-v3-turbo** model that uploads use (see [Local audio/video uploads](#local-audiovideo-uploads)). On a Mac, use `.local/voice-venv/bin/python`. The speech workers load in the background when the server starts (about 8 seconds) and then stay loaded for as long as the app runs (about 2.8 GB of RAM for the two listening and two speaking workers), so voice mode never waits for a cold start. Windows can still move an idle worker's memory out to disk: after about 18 idle hours, the first turn took 2.9 s to its transcript instead of 0.8 s (7.3 s instead of 5.1 s to the first spoken sentence; same 5.9 s English clip, GPT-6 Luna at Low). So every worker idle for 5 minutes runs a short warm-up (listening: 2 s of noise; speaking: two sentences), one worker per pool at a time (so the other stays free for a turn) and only while no turn is waiting. One listening and one speaking warm-up took about 4 s together. A worker that stops (a crash, or a request that hung and was ended) starts again by itself after a few seconds, more slowly if it keeps stopping. They're kept apart from the upload queue.

| Part | Engine and model | Licence |
|---|---|---|
| Listening | faster-whisper 1.2.1 (CTranslate2 4.8.1) with Whisper **large-v3-turbo**, int8, on the CPU (the model uploads already use); English and Hindi only (Urdu counts as Hindi), with a Hinglish prompt so English words stay in Latin script; speech under 2.5 s is written in both languages and the likelier text kept; 2 workers × 8 threads | MIT |
| Speaking | **Kokoro-82M v1.0** (ONNX, fp32) through kokoro-onnx 0.6.1 and onnxruntime 1.29.0; each voice uses a Kokoro English voice for English sentences and a Kokoro Hindi voice for Hindi and Hinglish ones, which speak 1.1× faster than the chosen speed (`tts.hindiRate` in `voice-config.json`) because Kokoro's Hindi voices are slow | Apache-2.0 (weights), MIT |
| Pronunciation | phonemizer 3.6.0 and espeakng-loader 0.2.4 (espeak-ng 1.52.0) | **GPL-3.0-or-later**: installed only in the app's own venv and not committed; check this if Model Chat is ever distributed |
| Test recordings | `tests/fixtures/voice/en.wav` and `hi.wav` from Google's FLEURS (Conneau et al., 2022), trimmed | CC BY 4.0 |

**Measured** on this PC (16-core Xeon, no GPU) through a Cloudflare tunnel, with GPT-6 Luna at Low thinking, web search on and the Normal pause: from the end of speech to the first sound of the answer, 12 turns at desktop and phone size.

| Stage (p50 / p90, seconds) | End of turn | Transcript | Model's first words | First spoken sentence | Total |
|---|---|---|---|---|---|
| All 12 turns | 1.00 / 1.00 | 0.51 / 0.64 | 1.61 / 1.92 | 0.86 / 0.95 | **3.98 / 4.24** |
| English | 1.00 / 1.00 | 0.26 / 0.49 | 1.67 / 1.92 | 0.86 / 1.06 | 3.94 / 4.14 |
| Hindi | 1.00 / 1.00 | 0.59 / 0.70 | 1.58 / 3.18 | 0.86 / 0.91 | 4.05 / 5.60 |

All 12 used the answer started at the pause. The Short pause saves 0.3 s. The first turn after the server starts took 4.1–5.8 s in four restarts (about 9 s before the speech workers loaded at start). Three accounts talking at the same moment took 4.4–4.7 s (English) and 4.9–7.5 s (Hindi); the speech workers used about 157 CPU-seconds for those six turns. A model at a higher thinking level answers later.

**Limits.** Speech recognition can mishear. Hinglish was tested with synthetic speech only, and short phrases (under about 2.5 s of speech) can be heard in the wrong language. This PC writes them in both English and Hindi and keeps the likelier text. On short test phrases, Hindi then came out as Hindi 75 % of the time (41 % without this) and English as English 90 % (100 % without), and those turns took about 0.13 s longer (median; 0.22 s at p90). Longer turns are unchanged. To switch it off, set `"dualDecodeSeconds": 0` under `stt` in `.local\voice-config.json`; the speech workers read it when they next start (when the app restarts). Hindi written in Latin letters ("main kal aaunga") is pronounced poorly, which is why answers use Devanagari. The Hindi voices are less natural than the English ones, and the voice changes between English and Hindi sentences. Checked with Edge's simulated microphone and camera at desktop and phone size, not yet on a real iPhone, in Brave or with a phone speaker's echo. Connecting was checked in Edge with simulated iPhone problems (sound that stays paused until a tap, a worklet that never loads or stays silent, an unanswered or refused microphone prompt, 44.1 and 48 kHz input); WebKit on Windows has no Web Audio, so Safari's engine itself was checked only with simulated sound, up to listening (through the shareable link, as Safari and as the home-screen app). Background behaviour was checked in Edge at phone size with the page's visibility and Safari's audio session simulated (Android and iPhone user agents); real backgrounding on an iPhone or an Android phone wasn't tested, so speaking on with the phone locked rests on WebKit's documented fix (bug 261554) until the `voice.background` rows from a real iPhone confirm it. Speech isn't streamed to an `<audio>` element instead: through the Cloudflare quick tunnel a streamed GET arrives only once it's complete (POST requests stream), and HLS, which avoids that, measured 0.7–1.9 s slower to start speaking in Edge.

### Local audio/video uploads

Uploaded recordings use a separate **local** processing path: faster-whisper transcribes speech on the host CPU, and PyAV decodes media using its bundled FFmpeg libraries. Video also produces up to four timestamped JPEG samples. Copilot receives the transcript and sampled images when you press Send, not raw native audio/video. Use a vision-capable model for videos. Transcription and frame extraction do not themselves make Copilot model requests.

This machine already has Python 3.12, faster-whisper 1.2.1, PyAV 18, and a complete cached `large-v3-turbo` model. Configure the app to reuse them:

```powershell
npm run setup:media
# Alternatively, select an already-cached smaller model or a particular Python:
npm run setup:media -- --model small
npm run setup:media -- --python "C:\path\to\python.exe" --model large-v3-turbo
```

Setup performs an **offline-only** model lookup and writes private `.local\media-config.json`. It does not download models or modify the global Python installation. If the required packages are absent on another machine, install `requirements-media.txt` into an app-local virtual environment using your approved package index, obtain model weights through an approved source, and pass that interpreter/model to setup. No speech API key, extra cloud provider, Torch, or standalone FFmpeg executable is needed.

Use the eye icon on an attachment to inspect its extracted transcript before sending. One media worker and one document worker run at a time; other files wait in the durable queue. **There is no preset total upload-size limit, media-duration limit, or overall processing deadline.** Speech is decoded/transcribed in approximately 30-second windows with a small overlap to keep memory bounded. Long recordings can take a long time, but do not block the chat UI. Actual disk capacity is checked with a 1 GiB safety reserve and write-overhead allowance; codecs, parser memory, and model context are still finite.

Accepted owner uploads may finish after logout. Administrator-created delegated jobs retain their original subject even when the admin returns to their own workspace; they stop if the admin's session/role ends or the subject is deleted/promoted. Cancelled or failed complete uploads retain their original bytes for download/retry. Incomplete transfers cannot be processed: remove the entry and upload again. Normal worker completion/cancellation cleans its private scratch directory. A forced OS/process termination can leave private scratch remnants. Whisper uses cached local weights, several GB of RAM, and substantial CPU.

Machine transcripts can mishear or miss speech. Audio without speech is reported as such, not analyzed for arbitrary sound effects. Video frames are sparse samples, not continuous motion understanding; important events between frames may be missed. Public-link uploads still pass through Cloudflare even though transcription runs locally. Original files, transcripts and frames remain private app data, subject to administrator access and the same ownership/audit rules as other attachments.

### How Model Chat works & Demos

Open **Menu → How Model Chat works & Demos** from the foot of the sidebar (on phones, open the sidebar with **☰** first). The guide is also available before signing in; launching a sample requires an account.

Three examples are provided: **Explore a sample budget** (small synthetic CSV), **Draft a friendly update**, and **Make a concept click**. A single **Load example draft** action creates a new, independent chat, saves a ready-to-edit prompt, and attaches the sample CSV when applicable. It preserves the current conversation and saves its unsent draft before switching, including a draft that did not yet have a chat. The operation is transactional; limits or ownership failures do not partially replace an old chat.

**Loading is not generation.** No model request or canned assistant answer is produced by opening a demo. Review the prompt and press Send to use the real selected model. Drafts are autosaved and flushed before switching. They survive reopening/refresh and are cleared once their prompt is accepted into message history. Samples contain no personal data, and each account gets its own chats and file records.

## Boundaries and limits

| Item | Supported scope |
|---|---|
| Text | `.txt`, `.md`, `.csv`, `.json`; UTF-8 only; syntax is treated as text |
| Additional text | `.log`, `.yaml`, `.yml`, `.xml`; treated as UTF-8 data, never executed |
| Web pages | `.html`, `.htm` (a saved page): the title, readable text and links (up to 1,000; relative links as written unless the page declares a `<base>`), extracted the way the page reader does. Scripts never run and the page is never displayed; styles, images, navigation, forms and comments are dropped. Character set from a byte-order mark or `<meta charset>`, else UTF-8, else Windows-1252. Up to 32 million characters of HTML are read |
| ZIP archives | `.zip`: every supported file inside is read as if it had been uploaded separately (documents, text, web pages, images and recordings), its text under its own `===== path =====` heading; images and video samples go to vision models named after their path in the archive. A contents list (always given to the model first, and shown first in the preview) says what was read and why anything wasn't: programs and scripts, archives inside the archive (never opened), links, encrypted or unsafe-path entries (absolute or with `..`), system files (`__MACOSX`, `.DS_Store`), unsupported types, files that failed to read, and anything over the limits. Limits per ZIP: 20,000 entries listed, 2,000 files read, 50 images, 20 recordings, 50 GB expanded. Each entry's size is checked against free disk space before it's expanded, nothing is written to a path from the archive, and an entry whose data expands past its declared size is stopped there. The ZIP is the one original kept in the media folder, and the code runner gets it as-is |
| Native images | PNG, JPEG, WebP, static GIF up to 268 megapixels and 65,535 pixels per side (covers 200 MP phone photos and wide panoramas); EXIF orientation applied; the model gets a JPEG copy at most 2048 pixels on its longest side, the original is kept; requires a vision model. See "Large images" below |
| Audio | MP3, WAV, M4A, AAC, FLAC, OGG and OPUS; local machine transcript with approximate timestamps |
| Video | MP4, MOV, WEBM, MKV and AVI with decodable streams; speech transcript plus up to 4 sampled JPEG frames; requires a vision model |
| PDF | Selectable text; page markers included; isolated parser memory budget applies |
| Word | `.docx` document text; no formatting, images, comments, macros, or embedded objects |
| Excel | `.xlsx`; sheet/cell markers and cached formula values; isolated archive/parser memory budget applies |
| Files | No preset total byte, duration, extracted-text, or per-message file-count cap; all selected files included via labeled excerpts within a shared file/analysis budget (at least 60,000 bytes, up to 40% of the model's prompt window, at most 480,000) and remaining model context |
| Storage | Actual host disk capacity, with a 1 GiB reserve/write-overhead allowance; at most 100 chats / 100 turns per chat |
| Messages | 100,000 input characters; no app limit on a reply's length, only each model's own output maximum (64,000 tokens for Claude Haiku 4.5, Opus 4.6 and Sonnet 5 and Gemini 4 Carbon, 65,536 for the other Gemini 4 models, 128,000 for the rest, as Copilot's catalogue reported on 2026-12-06). One exception, measured: Copilot's runtime gives Claude Opus 5.5 32,000 output tokens, though its catalogue entry says 128,000; this was the same at every thinking level, with or without the reasoning summary, in the long-context tier, and with the SDK's capability override, while Sonnet 5.5 with the same settings got 128,000; the model's shown thinking is kept up to 32,000 characters; each request fits the chosen model's real prompt window (see "Long chats keep working"), with older turns summarised when a chat outgrows it |
| Processing | One document lane, 512 MB JS worker heap; Office archive preflight (DOCX/XLSX): 2,000 entries, bounded compression ratio, expanded size within available-memory/128 MiB safety budget; no overall deadline. ZIP uploads use the document lane, and recordings inside them wait their turn with other recordings |
| Media processing | One local worker; bounded-memory audio windows, no duration/deadline cutoff; video up to 8K (8,192 pixels on the longest side, 36 megapixels), decoded one frame at a time; up to 4 sampled frames, each at most 512 KB |
| Generation | Any number of chats generate at the same time, one reply per chat; sequential overflow-analysis requests stay inside their reply. A new reply waits to start (never fails) only while starting it would leave less than 1 GB of memory available, allowing 256 MB for each reply starting at that moment; it starts by itself and Stop cancels it. No time limit per model request: a reply is ended only when the Copilot runtime sends no event at all (reasoning, text, tool or progress) for 30 minutes, with a plain message and its partial text saved. Stop works at any time. If Copilot itself limits parallel requests, only the affected reply stops, with a plain message |
| Code runner | Two sandbox runs at a time (one per account); further runs wait for a slot instead of failing |

**What one reply costs.** Each reply runs its own Copilot runtime process. Measured on this PC (Windows, 128 GB RAM): about 95 MB of RAM (working set) and 116–131 MB committed per runtime with its session open, and about 120–130 MB of RAM and 165–180 MB committed per runtime while generating. Three replies streaming at once peaked at about 520 MB committed in total. The memory guard (`lib/capacity.ts`) reserves 256 MB per reply that's just starting (above that measured peak), keeps 1 GB free for the system and the app, and on macOS counts inactive and purgeable memory as available.

**Long replies.** High thinking levels can take many minutes, and Model Chat doesn't cut them off. A reply is ended only if the Copilot runtime sends no event at all for 30 minutes; **Stop** works at any time, and the reply slot is freed as soon as a reply finishes, is stopped or is ended this way. Model Chat's own 15-second keep-alive messages don't count as activity, but they keep the connection open through the shared link and the local server however long the reply takes. Measured at Max on a hard proof:
- Claude models stream their thinking: Claude Opus 5.5 never went more than 5 seconds without an event. GPT models send nothing at all until they answer, so 30 minutes is about three times the longest silence measured.
- Two limits come from Copilot itself, not the app. Claude Opus 5.5 at Max spent its whole 32,000-token output allowance (the runtime's limit for that model, see the table above) thinking (about 4.7 minutes) and ended without an answer. GPT-6 Sol's connection to the model closed after about 10.5 minutes of silent thinking, and Copilot retried from the start. The progress line shows such retries, and if they don't finish the reply explains why. For very hard prompts, Extra high or High often finishes where Max doesn't.

Images use the official SDK's native base64 blob attachments. Original files are kept in the media folder (see [Data, backup, and removal](#data-backup-and-removal)); current images use the existing normalized model-input representation, kept in SQLite. Model-specific MIME, per-request count and byte limits are checked. Prior images use retained evidence instead of consuming the new turn's image allowance. Cancelling or losing delegated access stops all remaining analysis/synthesis requests, keeps accepted chat history, and preserves only completed authorized analyses.

### Large images

Uploads are decoded in the background in an isolated worker, one image at a time. The header is checked before any pixels are decoded:

- **Size:** at most 268 megapixels (16,383 x 16,383, libvips' own default) and 65,535 pixels per side, the most JPEG, PNG and GIF can store. Phones top out at about 200 MP, and panoramas such as 60,000 x 4,000 fit.
- **Memory:** baseline JPEG and ordinary PNG are decoded in strips, and JPEG shrinks while decoding. Progressive JPEG, interlaced PNG, WebP and GIF must be decoded all at once, so their estimated decode memory must stay under 1 GB, or a quarter of free memory if that is lower.
- **Decompression bombs:** above 16 MP, a file that would expand to more than 4,096 times its size is rejected. Photos expand tens of times and flat screenshots rarely reach 1,000 times; crafted files expand far more.
- **Time:** decoding stops after 2 minutes.

Measured on this PC (whole process, including about 125 MB for Node.js):

| Image | Time | Peak memory |
|---|---|---|
| 48 MP baseline JPEG | 1.5 s | 0.23 GB |
| 200 MP baseline JPEG | 1.6 s | 0.22 GB |
| 268 MP PNG | 5 s | 0.57 GB |
| 60,000 x 4,000 PNG panorama | 2.6 s | 0.84 GB |
| 268 MP progressive JPEG | 2.4 s | 1.0 GB |

Rejections say what is wrong and what to do, for example "export a smaller copy" or "export it again as JPEG". Library error text is never shown.

Scanned PDFs need OCR, which is **not** included. Password-protected documents, executable uploads, other archive formats (7z, RAR, TAR, GZIP) and archives inside a ZIP, encrypted ZIP entries, network playlists, legacy `.doc`/`.xls`, charts and animated images are **not** supported. Web pages that build their content with JavaScript have little readable text when uploaded, since scripts never run. Media containers/codecs must be decodable by the installed PyAV. Files are never executed, and decoding disallows network protocols and external media references. The installed Copilot SDK's native input is still images; the app now supplies local transcripts and sampled video frames for audio/video files. Spreadsheet formulas are not executed; missing cached formula results are omitted. Extraction may lose information, so check answers against the original.

## Superuser administration

Public signup always creates an ordinary user. An account role is persisted in the database and revalidated on the server; a signup body, email domain, client header, or future signup cannot grant a role.

A trusted local operator can explicitly change the role of an **existing** account:

```powershell
npm run admin:role -- --email existing@example.com --role superuser
# Revoke that role:
npm run admin:role -- --email existing@example.com --role user
```

The command first makes a consistent SQLite backup under private, ignored `.local\backups`. It changes only the role, records a local-operator audit event, and invalidates affected acting-as sessions. It does not create an account, change a password, reserve an email address, or expose a web bootstrap endpoint.

After signing in as a superuser, open **Menu → Users & audit**. Search users, view their **app chat sessions** (not authentication sessions or unrelated Copilot CLI sessions), and choose **Act as user** or **Open as user**. A persistent banner identifies the effective user and the real signed-in actor. **Return to my workspace** stops impersonation. Stop a running reply before switching. Other superusers and nested impersonation are blocked.

The acting target is scoped to the real browser authentication session. Role revocation, expiry/logout, target deletion/promotion, or a changed acting session invalidates delegated access. Generation captures its actor and owner when accepted, rechecks access before model submission and while streaming, and retains accepted partial text in the original chat when access ends. Account-security actions are blocked while acting.

Drafts are autosaved to their owned chat and flushed before chat/user switches. A previously unsaved draft gets a chat rather than being discarded. Existing prompts/replies are appended to, not cleared. Pending files remain attached to their original chat. Refresh/reopen restores saved drafts; network loss or a forced browser/process termination can still interrupt a save, so observe the draft status before leaving.

The audit view records real actor ID, subject ID, action, object ID, time, outcome and a bounded outcome reason. It does not store prompt text, filenames/file contents, authentication tokens or password hashes. Audit records survive account deletion. Ordinary users cannot read the audit or administration endpoints.

`npm run backup` creates a consistent SQLite snapshot (checked with SQLite's integrity check) and a content-free row-count/hash manifest in `.local\backups`. `npm run app:update` makes one too, as `release-…`, before every update (a new build can change the schema when it starts); it keeps the five newest of those and never removes other backups. If that backup fails, the update stops and the previous build starts again. To verify that an additive migration preserved all original columns, run `node scripts/backup-db.mjs --verify "<path-to-preservation.json>"` before resuming user traffic. Role changes intentionally affect the added role column, not existing password/history fields.

### Two-step verification (superuser)

The superuser can turn on two-step verification in **Account & connection → Two-step verification**. Enter your password, add the shown key to an authenticator app (for example Microsoft Authenticator: *Add account → Other account → Enter code manually*, or **Open in an authenticator app** on a phone), and enter the 6-digit code it shows. Ten one-time **backup codes** are shown once; save them somewhere safe. There is no QR code, to avoid adding a dependency.

From then on, signing in to that account asks for a code after the password (or **Use a backup code**). A password alone creates no session. Wrong codes are rate-limited, and the account locks for 15 minutes after 10 failed codes. It is optional: remote coding no longer requires it. Turning it off needs the password and replaces the current session. Ordinary accounts can't turn it on (the server refuses), and the setting can't be changed while acting as a user. Changes are audited.

## Privacy and security model

**This app is local-only by default, with an optional public shared preview; it is not production hosting.** The explicit temporary-tunnel mode above is the supported remote-access mode. All accounts use the **same host owner's Copilot entitlement and billing allowance**, with separate histories and files. Email addresses are account labels, not verified identities. Email/password signup, login, and logout work locally and through the public link without OTP. The superuser can optionally add two-step verification with an authenticator app. There is no Google OAuth, email verification, password reset, recovery service, or GitHub OAuth flow.

- The server binds only to `127.0.0.1`, verifies the exact Host/Origin, rejects cross-site API requests, and requires a same-origin header for mutations. Normal top-level links to the app's homepage are allowed. **Do not expose it through other tunnels, reverse proxies, or the LAN.** Use the explicit tunnel launcher so the remote-access protections are applied. Browser preview surfaces that proxy requests using a different origin can be refused.
- Better Auth hashes passwords, stores sessions server-side, and issues HttpOnly, SameSite=Strict cookies. Cookies are Secure in HTTPS tunnel mode and not Secure only for local loopback HTTP. No auth tokens go in localStorage. The launcher supplies a fixed, unspoofable loopback identity for auth rate limiting, shared by remote sign-in attempts too.
- Every chat, message, draft, demo, attachment, download, rename, delete, and stop operation checks ownership on the server. Ordinary users are isolated; a superuser may explicitly act as a user with auditing. The administrator can therefore access users' chats/files and operate in their workspaces. Files live as BLOBs in SQLite, not under a public web root. Client MIME and paths are never trusted.
- Document parsers run in bounded-memory worker threads. Office archives are inspected before parsing; external file access, macros, and executable payloads are rejected. Media runs in a cancellable Python child process with offline model loading, fixed decoder formats, bounded audio windows/frame dimensions and periodic authorization checks. Neither mechanism is an OS sandbox or a substitute for patched parser dependencies.
- Copilot uses `mode: "empty"`, explicit `builtin:*`/`mcp:*` exclusions and no MCP servers, custom agents, skills, instructions, host git context, cross-session memory/store or embedding retrieval. On every turn without web search (and in coding mode) the runtime's built-in GitHub MCP server is also named in `disabledMcpServers`, so it isn't even started; that changes no tools (its tools were already excluded) and saves about 3 seconds before the first words. No hooks are loaded from the environment; the app's only in-process hook is deep research's search cap. Without the code runner, `availableTools` is empty and `custom:*` is excluded too. With it, the allow-list is exactly `custom:run_python`. The permission handler approves only that tool and rejects every shell, read, write, URL, MCP and unknown request; `approveAll` is never used. Before sending any prompt, the app checks the runtime's initialized tool list is exactly that set (or empty), and fails closed otherwise. **Web search** is the one MCP exception: for chats where it is enabled, the runtime's built-in GitHub MCP server is started with only its `web_search` toolset, `availableTools` adds exactly `mcp:web_search`, `builtin:*` stays excluded, and the app re-checks the tool list when the server's tools load and stops the reply if any other tool appears or runs. **Copilot's image tool** is the one built-in exception: when offered for a turn, `availableTools` adds exactly `builtin:image_generation` and `builtin:*` is dropped from the exclusions (an exclusion always wins over the allow-list, so it would switch the tool off); the allow-list then admits no other built-in, the initialized tool list must be exactly the allowed names, and any other tool that appears or runs stops the reply. Its permission requests are approved only when they name `image_generation` and aren't a file, shell, URL or MCP request.
- The model sees only the authorized conversation and extracted files as a JSON data payload. A separate system instruction treats file content as untrusted, not permission grants. In ordinary chats it cannot run a shell, open web pages, or access the host filesystem; where web search is enabled it can only search through GitHub's hosted tool, and results are treated as untrusted data. **Deep research** additionally reads public web pages from this computer through the address-checked page reader described under "Deep research". The optional `run_python` tool executes only inside the offline WSL sandbox described above; code induced by uploaded content is contained by that sandbox. **Coding mode** is the one exception: a separate superuser-only session on this computer with the shell and file tools, where every action goes through the approvals described in "Coding mode". Ordinary chats never get those tools.
- Prompts, conversation context, extracted file text, web searches and pages read for deep research, and native image attachments are sent to **GitHub Copilot** when you send a message, subject to your plan's policies. In **voice mode**, your audio is transcribed on this PC and never stored or sent to Copilot; Copilot receives the transcript and, with the camera or screen on, one picture per turn. Local storage is **not encrypted at rest**. Windows account or backup access can expose it; store only data you are allowed to send and retain.

### Data, backup, and removal

**Media folder: the only copy of your files.** Every original, uploaded or generated (code-runner outputs and image-tool pictures), is kept once, in `Downloads\Model Chat Media`, organised as:

```text
Model Chat Media\
  index.html, index.csv            every file: account, chat, date, uploaded or generated, type, size, path, SHA-256
  <account email>\
    <YYYY-MM-DD> <chat title>\     the chat's files under their own names ("name (2).pdf" if a name repeats)
    Deleted chats\
      <YYYY-MM-DD> <chat title>\   files of deleted chats are kept here, and the index marks them
  Recovered files\                files found with no chat or account record, with a README.txt; not in the index
```

- **Folder names follow chat titles.** A chat's folder is renamed when the chat is renamed, and when its first message names it (files added first sit in `<date> New chat` until then). If Windows refuses a rename because a file in the folder is open, the next change tries again.
- **Moving or deleting files there doesn't break the app.** A file that isn't where the app left it shows as **Missing from the media folder** in its chat, with **Rescan media folder**: the rescan looks through the whole folder and relinks files you moved or renamed, by their SHA-256. A deleted file stays missing until you put it back. Answers about a missing file still work from its extracted text and analysis, which stay in the database.
- **Not backed up.** `npm run backup` and the database backups hold accounts, chats, messages, extracted text, image analyses and video frames, but not the original files: by design there's one copy, in the media folder. Back that folder up yourself if you need to. Older database backups (from before the move) still contain copies of the files.
- **Removing files.** Removing an unsent attachment from the message box deletes its file. A code-runner rerun that writes the same name in the same reply replaces the earlier file. Deleting a chat keeps its files under `Deleted chats`; delete them there yourself when you no longer want them. `Recovered files` holds files found with no chat or account record (for example copies left by processing that a restart interrupted); its `README.txt` lists each one's size, SHA-256 and date. Rescans never link anything to them, and they can be deleted if they aren't needed.
- **Location.** Set `MODEL_CHAT_MEDIA_DIR` in `.env.local` to keep the media elsewhere (outside `public/` and build folders); a copy with its own `MODEL_CHAT_DATA_DIR` keeps its media in that data folder's `media\`. Moving the folder needs the setting changed to match. `.incoming\` (hidden) holds uploads in progress.
- **Moving older files out of the database.** Files saved before the media folder existed lived inside `model-chat.db`. After `npm run backup`, `npm run media:migrate -- --verify-against <backup>\model-chat.sqlite` writes each one to the media folder, checks its SHA-256 on disk before clearing the database copy, compares every file against the backup's bytes and every table's rows, compacts the database and writes a report (ids, paths, sizes and hashes, no content) to the data folder. Until then the app reads them from the database.

By default `.local/` contains:

- `model-chat.db` (and SQLite WAL/SHM files): accounts, sessions, chats, messages, each file's record (name, media folder path, SHA-256), durable jobs, indexed full extracted text, normalized images/frames, image analyses and audit records. Legacy BLOBs/tables are preserved by additive migrations.
- `auth-secret`: generated once with cryptographic randomness; keep it with the database when backing up.
- `copilot/`: app-scoped runtime configuration and temporary SDK sessions. Normal completed/cancelled sessions are deleted; a forced OS/process shutdown may leave diagnostic/session remnants here.
- `server.lock`: prevents two app servers from using the same store.
- `media-config.json`: local Python/model paths and detected versions; never committed.
- `processing/`: private temporary work folders (`job-` for file jobs, `media-` and `read-` for direct media and web PDF reads), removed when their work ends. Each records the process that made it; when the server starts, folders left by a process that stopped mid-job (a restart) are removed, and folders another running process is using are kept.

The app now lives in **Downloads**, outside the former OneDrive folder. Private `.local/` data, backups, `.env` files, uploads, runtime state, `node_modules`, build outputs and test artifacts are ignored and must never be pushed to GitHub. The former OneDrive location may retain cloud version-history copies; moving local files cannot erase those.

You may set `MODEL_CHAT_DATA_DIR` to another private nonsynced absolute directory in `.env.local`. Changing that setting selects a different database; it does not itself migrate data. The directory must be outside `public/`, `.next/`, and `.next-candidate/`.

For a consistent backup, stop the server and copy the complete data directory to a private location, and the media folder too if you want the original files. Restore the database **and** its secret together. Deleting a chat removes its app records (its files stay in the media folder under `Deleted chats`) but not backups or data already processed by Copilot. SQLite `secure_delete` is enabled; WAL, filesystem snapshots, and synced copies can still retain older data. If a crash leaves `server.lock`, the launcher automatically recovers a lock whose recorded process no longer exists; do not remove a live server's lock.

## Verification

```powershell
npm run typecheck
npm test
npm run build
npm run test:restart
npm run test:tunnel
npm run test:browser
npm run test:media
npm run test:sandbox
```

To build and validate without replacing an active server's bundles, set `$env:MODEL_CHAT_CANDIDATE_BUILD='1'` before build/test commands. This uses ignored `.next-candidate`; normal startup uses `.next`. Only promote a validated build after stopping the server and making a consistent backup. Use an organization-approved package registry for any dependency/audit network access.

Focused tests cover ownership on guessed IDs, persistence/reopen/model context, restart-interrupted state, file formats and rejection limits, stream success/cancel/error/output caps, origin checks, and voice feature detection. The restart integration test launches and stops a real production server on port 3212, checks server-side cookies and password login across a restart, checks stored passwords are not plaintext, and verifies file/history recovery. It requires a prior build and cleans up its own temporary data directory.

The tunnel integration test uses port 3213 and synthetic accounts to verify new signup without OTP, existing-account login/logout, invalid credentials, two-account demo isolation, Secure cookies, origin rejection, and HTTPS redirects for the public host. It checks that this computer's own browser gets a separate local console (non-Secure cookie on loopback; neither session works on the other origin), and that coding endpoints work there for the superuser but are refused through the tunnel (even with a forged local marker) and for ordinary accounts. With remote coding switched on, a password-only superuser session through the link can list and create projects and open coding chats; ordinary accounts and acting as a user are still refused, and switching remote coding off refuses it again while the local console keeps working. It also checks that two-step verification stays optional: ordinary accounts can't enable it, once on a password alone needs a code, a wrong code fails, and a code-verified or post-turn-off session can still code through the link. `tests/browser/two-factor.spec.ts` covers the same setup, code sign-in, backup code and turn-off in the browser without model calls. It also checks that the app refuses a stale, forged, old-format or other-port tunnel status file, and that only the shareable-link page's origin can read the constant `/api/link-status` reply while every other route still rejects it. It does not create a real external tunnel or send credentials to Cloudflare. The browser suite also serves `link-page/` locally and checks that the shareable-link page forwards only to an exact `https://<name>.trycloudflare.com` origin, shows "offline" or "not reachable" instead of forwarding to an error, re-checks automatically, and never contacts any other address. `tests/stable-link.test.ts` checks that publishing rejects every other URL before using any GitHub login. `tests/watchdog.test.ts` checks the auto-restart decisions: what it restarts, that it leaves a stopped link or a local-only server alone, and that it replaces a live tunnel only after repeated failures while the internet works.

`npm run test:media` uses the configured local Whisper runtime and Windows' installed speech synthesizer to generate and transcribe synthetic WAV/MP3/video fixtures. It checks real words, silent video sampling, limits, cancellation, revoked access, owned storage and reopen behavior. It does not call Copilot or use user uploads. To add real media upload/preview/cancellation checks to the browser flow:

```powershell
$env:MODEL_CHAT_MEDIA_TEST = '1'
npm run test:browser -- --grep "accounts, ownership"
Remove-Item Env:\MODEL_CHAT_MEDIA_TEST
```

Additionally setting `MODEL_CHAT_MEDIA_LIVE_TEST=1` makes one explicit Copilot request in that browser check to verify a response is grounded in both the machine transcript and sampled frames. It consumes the host owner's Copilot quota.

Browser tests use installed **Microsoft Edge**, create test accounts in a unique `.local/browser-test-<id>` directory, and launch their own loopback server on port 3211. They exercise the two-field signup form, real Better Auth, server ownership, uploads/downloads, chat CRUD, logout/login, desktop/mobile demo menus, draft preservation, separate demo chats, no hidden demo generation, and simulated unsupported/denied microphone behavior. Tests do not make model calls by default.

The same browser flow also checks superuser search, acting/return, original-history preservation, per-user drafts, auditing, native image uploads, and role revocation. A separate browser test seeds a streaming reply in the isolated test database (no model call) and checks, on desktop and mobile and while a superuser acts as the user, that typing, picker/paste/drop uploads, removal, dictation and model choice keep working, Enter and Send do not send mid-reply, the draft and files survive a reload, and the next Send contains only the new files. Set `MODEL_CHAT_ADMIN_LIVE_TEST=1` and run `npm run test:browser -- --grep "accounts, ownership"` to additionally make **one real native-image request while acting as a user** and verify the reply stays in that user's chat. Synthetic roles exist only in the isolated test database.

To include **two small real Copilot requests** (file-grounded streaming, reload, and switching models):

```powershell
$env:MODEL_CHAT_LIVE_TEST = '1'
npm run test:browser
Remove-Item Env:\MODEL_CHAT_LIVE_TEST
```

Browser artifacts are written to `test-results/`. Tests of stream failures use injected runners only in test code; there is no production mock-model switch. The SDK's pinned Zod dependency is overridden to the patched compatible 4.x version in `package.json`; run these checks when upgrading.

To capture every screen (sign-in, empty chat, conversation with thinking and sources, generated files, attachments, streaming, menu, demos, account with the light theme, users and audit, acting as a user, the shareable-link page and, when `MODEL_CHAT_PROJECTS_DIR` is set, a coding chat with an approval, a diff and terminal output) at desktop and mobile size for a design review, set a folder and run the opt-in harness. It seeds synthetic data in the isolated test database (the coding project is an empty folder it creates under `MODEL_CHAT_PROJECTS_DIR`), uses a fixed display list of model names, and makes no model calls:

```powershell
$env:UI_SCREENS_DIR = "$HOME\Downloads\model-chat-screens"
$env:MODEL_CHAT_PROJECTS_DIR = "$env:LOCALAPPDATA\model-chat-screens-projects"
npx playwright test tests/browser/ui-screens.spec.ts
Remove-Item Env:\UI_SCREENS_DIR, Env:\MODEL_CHAT_PROJECTS_DIR
```

For an explicit end-to-end check of the **currently running public tunnel**, `npm run test:public` reads the app-owned `.local/tunnel.json`, creates two uniquely named synthetic accounts, checks signup/login/isolation and desktop/mobile demos, and makes **one real Copilot request** using the sample CSV. It deletes only the accounts it created and their data afterwards. It requires the local database and tunnel to belong to this app; it is not a generic test against third-party URLs. This check is opt-in because it uses the owner's Copilot quota.

`npm run test:multifile:public` is a separate opt-in check making **two real model requests**: one overflow-image analysis plus one combined answer using six mixed files and a discovered one-image vision model. It verifies image/text evidence, owned saved analyses, reload/mobile layout and account isolation, then removes its exact synthetic accounts. The ordinary browser suite makes no model calls and covers concurrent transfers, removing queued/pending files, multi-selection, drag/drop, pasted images, explicit text-only sending and the complete file-ID submission. `tests/browser/many-photos.spec.ts` sends a message with 100 generated JPEGs while their uploads are held back (a slow phone): the message box shows one summary line and keeps up with typing, six parts at most are in flight, a passing upload failure is retried, the reply waits on the host ("Waiting for 70 of 100 photos to upload") through a reload, another account can't leave the photos out, and Stop keeps all 100 with the message. Set `MODEL_CHAT_P1_REAL=1` to add one real overflow reply (a few Copilot requests): 12 photos on the vision model with the smallest image limit (or `MODEL_CHAT_P1_MODEL`), one of them refused, sent while uploading; the reply starts by itself, looks at the photos in batches and names the one that never arrived. `MODEL_CHAT_P1_SHOTS` sets where its screenshots go. Unit tests cover subsequent image turns/model changes without reanalysis, video-frame batching, cancellation/revocation and additive migration.

`npm run test:sandbox` runs real jobs in the WSL sandbox and makes no model calls. It runs these escape and abuse tests: TCP/UDP/DNS/curl network access, `/mnt/c` and WSL host mounts, executing `cmd.exe`/`powershell.exe` (inside and outside the jail), other runs' files and processes, symlink/hardlink/FIFO/device outputs, fork bombs, memory exhaustion, CPU and wall-clock loops, oversized files, full scratch space, too many outputs, and pip/apt installs. It also checks cancellation process-tree cleanup and real PDF/PNG/GIF/MP4/DOCX/XLSX/PPTX generation. The browser suite renders real sandbox outputs as previews on desktop/mobile and checks headers, the PDF viewer, SVG drawn as a PNG (never served as SVG), HTML download-only handling, Range requests and privacy. `npm run test:runner:public` is opt-in and makes **two real Copilot turns** through the running HTTPS link. The owner turn generates all seven formats; the second turn is made by a superuser acting as that owner. Set `MODEL_CHAT_RUNNER_PART=acting` to run only the superuser-acting turn (one Copilot turn). It checks previews, cross-account denial and content-free actor/subject audit entries, then deletes only its synthetic accounts.

`npm run test:composer:public` is opt-in and makes **two real Copilot replies** through the running HTTPS link with the lowest-cost listed models. It starts a long reply; while it streams (on a mobile-sized window) it types, presses Enter, attaches a file, changes the model and tries dictation, checks Send is unavailable, then presses **Stop reply**. It then sends the queued draft and checks the reply uses the mid-reply file, which belongs only to the new turn, and that another account cannot read it. It deletes only its synthetic accounts.

## Source map

`lib/reply-watchdog.ts` holds the reply silence window and watchdog used by chat, coding, image analysis and deep research; `tests/reply-watchdog.test.ts` checks that busy requests outlast it, silent ones are ended with their partial text saved, approvals pause it, Stop works and reply slots are freed.

`lib/condense.ts` plans what of a long chat fits a request (verbatim, saved summary, excerpts), writes and saves summaries and picks the summary model; `lib/context.ts` holds the per-model budget and token estimate, and `lib/store.ts` the message branches (`parentId`, the chat's `leafId`), carried attachments (`app_file_link`) and summaries (`app_context_summary`). `components/thread-nav.tsx` is the navigator. `tests/edit-context.test.ts` covers the budget per model, condensing and reuse, excerpts, the too-long message, branches with branch-correct context and attachments, and the migration of existing chats; `tests/browser/edit-navigate.spec.ts` covers editing, versions, navigation, the summary note, mobile, coding chats and acting, without model calls (`$env:EDIT_SCREENS_DIR` saves screenshots). `lib/capacity.ts` is the memory guard; `tests/parallel-replies.test.ts` covers parallel replies (one account, several accounts, a superuser and the user they act as), one reply per chat, waiting to start and Stop while waiting, and code-runner runs waiting for a slot.

`lib/copilot-account.ts` decides which Copilot credential a copy uses (the optional `MODEL_CHAT_COPILOT_TOKEN` or the stored sign-in), checks the account and explains token problems; `lib/secret-env.mjs` keeps the token out of child processes and redacts GitHub tokens. `tests/copilot-account.test.ts` covers precedence, account mismatch, error messages, expiry warnings and redaction without real tokens or model calls.

`components/code-mode.tsx`, `lib/coding/` and `lib/preview-proxy.mjs` implement coding mode (UI cards and panel; access guard, approval policy, blocked paths, the coding session manager, routes and previews). `tests/coding-mode.test.ts` covers the policy, path rules, access guard and shell environment without model calls. `tests/browser/coding.spec.ts` is an opt-in real run from this computer's browser (one Copilot turn; it creates files, starts a server and stops it in a temporary projects folder):

```powershell
$env:MODEL_CHAT_CODING_E2E = '1'; $env:MODEL_CHAT_PROJECTS_DIR = "$env:TEMP\model-chat-e2e"; New-Item -ItemType Directory -Force $env:MODEL_CHAT_PROJECTS_DIR
npx playwright test tests/browser/coding.spec.ts
Remove-Item Env:\MODEL_CHAT_CODING_E2E, Env:\MODEL_CHAT_PROJECTS_DIR
```

`lib/media-store.ts` keeps original files in the media folder (layout, safe names, folder renames, deleted chats, the index, missing files and rescans; uploads arrive in a hidden part file and move into place when complete), and `scripts/migrate-media.ts` moves older originals out of the database (`tests/upload-jobs.test.ts` covers both). `lib/image-tool.ts` holds Copilot's image tool: its instruction, reading pictures from tool results, file names and attaching the previous reply's pictures for edits.

`lib/web-search.ts` decides who gets web search, holds its instruction and turns results into safe, saved sources; `scripts/web-search.mjs` is the owner command. `tests/web-search.test.ts` covers the session config (including the image tool's admission), access rules and sources without model calls. `lib/page-reader.ts` fetches through the network guard, `lib/source-reader.ts` reads pages, PDFs and papers (open-access lookups, paywall and bot-check detection, labelled sections), `lib/reader-tools.ts` gives chats with web search the `read_page` and `find_paper` tools, and `lib/browser/render.ts` renders pages that need JavaScript in a throwaway Brave; `tests/source-reader.test.ts` covers them with a fake internet. `tests/browser/web-search.spec.ts` is an opt-in real run (about four Copilot turns) against a candidate build:

```powershell
$env:MODEL_CHAT_CANDIDATE_BUILD = '1'; npm run build
$env:MODEL_CHAT_WEB_E2E = '1'; npx playwright test tests/browser/web-search.spec.ts
Remove-Item Env:\MODEL_CHAT_WEB_E2E, Env:\MODEL_CHAT_CANDIDATE_BUILD
```

`lib/thinking.ts` holds the thinking levels and the nearest-level rule, and `components/model-picker.tsx` is the model and thinking menu. `tests/browser/mobile-thinking.spec.ts` taps every level (Off to Max, on 6-, 5- and 4-level models) with touch input at 320×568, 375×667, 390×844, 430×932 and two landscape sizes, in WebKit and Chromium, and checks that the level applies, no tap reaches the page behind the menu, the menu fits on screen, Max survives a reload and is sent with the message, without model calls. `lib/research.ts` runs deep research (plan, caps, rounds, report and citations), `lib/page-reader.ts` is the public-only page reader and `components/research-card.tsx` shows plans, progress and details. `tests/research.test.ts` covers levels, the page reader's address boundary (localhost, the app's own port, private, link-local, metadata, IPv6 loopback and mapped forms, DNS names that resolve to them, and redirects to them, with a local server confirming nothing was requested), citations, caps, Stop, acting and the audit, without model calls. `tests/browser/research.spec.ts` is an opt-in real run (about six prompts plus their tool follow-ups): Max thinking on a GPT and a Claude model, a research run whose tab is closed mid-run, a stopped run and the acting refusal. `RESEARCH_REUSE_THINKING=1` and `RESEARCH_SKIP_STOP=1` skip the parts already checked:

```powershell
$env:MODEL_CHAT_CANDIDATE_BUILD = '1'; npm run build
$env:MODEL_CHAT_RESEARCH_E2E = '1'; $env:RESEARCH_SCREENS_DIR = "$HOME\Downloads\model-chat-research-screens"; npx playwright test tests/browser/research.spec.ts
Remove-Item Env:\MODEL_CHAT_RESEARCH_E2E, Env:\RESEARCH_SCREENS_DIR, Env:\MODEL_CHAT_CANDIDATE_BUILD
```

`lib/network-guard.ts` decides which addresses Model Chat's own outbound tools may reach (`tests/research.test.ts` swaps in a VPN route after the one-minute mark and checks that the next check refuses it, fakes macOS's `route` and `scutil`, and on a Mac checks the real routes). The browser is `lib/browser/`: `brave.ts` finds Brave, `session.ts` runs one Brave per account (profile, proxy, live view, take-over, downloads, idle close), `proxy.ts` is the filtering proxy, `tools.ts` the model's `browser_*` tools, `keys.ts` the live view's key mapping and `routes.ts` the `/api/browser` endpoints; `components/browser-panel.tsx` is the live view. `tests/browser-proxy.test.ts` covers the proxy (HTTP, CONNECT and upgrades; refused hosts never contacted), the address bar and the key mapping without Brave. Two opt-in checks need Brave and internet access: `tests/brave-browser.test.ts` drives real Brave through the proxy (this PC by address, name and DNS, private and metadata ranges, a page's fetch, WebSocket, image, new window and redirects to this PC, WebRTC, the sandbox report and launch flags, the clipboard (a canary on the Windows clipboard must never reach a page; the test restores the owner's clipboard), typing, take-over, Stop, live-view frames, a download and a refused program, a popup's size, the empty passkey authenticator, Figma's sign-in page and WebGL without SwiftShader, two accounts' cookies and clipboards, persistence and Clear browser data), and `tests/browser/remote-browser.spec.ts` checks the live view on desktop and an iPhone-sized screen with one real Copilot turn:

```powershell
$env:MODEL_CHAT_BRAVE_E2E = '1'; $env:BROWSER_SCREENS_DIR = "$HOME\Downloads\model-chat-browser-screens"
npx tsx --test tests/brave-browser.test.ts
$env:MODEL_CHAT_CANDIDATE_BUILD = '1'; npm run build; npx playwright test tests/browser/remote-browser.spec.ts
Remove-Item Env:\MODEL_CHAT_BRAVE_E2E, Env:\BROWSER_SCREENS_DIR, Env:\MODEL_CHAT_CANDIDATE_BUILD
```

`lib/voice/` is voice mode's host side: `worker.ts` runs the speech workers (`scripts/voice-worker.py`, set up by `scripts/setup-voice.mjs`), `session.ts` holds each open voice view (the current turn's audio, an early transcript at a pause, the model session started at the first sound and the answer started at the pause), `speculation.ts` holds that early answer unseen until its turn adopts or discards it, `routes.ts` has the `/api/voice` endpoints, `turn.ts` runs one spoken turn (transcript, reply, then spoken sentences in order) `speech-text.ts` decides what is spoken and holds the spoken-style instruction, and `read-aloud.ts` streams a saved reply as speech for Read aloud (`POST /api/chats/:chatId/messages/:messageId/speak`). `lib/prewarm.ts` holds the reply plan shared with text chat and the session started while typing. The turn itself is `POST /api/chats/:chatId/voice` in the API route. `components/voice-mode.tsx` is the voice view, `lib/voice-client.ts` its voice-activity detection, audio helpers and preferences, and `public/voice-capture-worklet.js` taps the microphone. `tests/voice.test.ts` and `tests/voice-client.test.ts` cover them without speech or model calls. `tests/browser/voice-connect.spec.ts` (part of the normal browser suite; no speech engine, model list or Copilot needed) opens voice mode with simulated iPhone sound problems and checks the steps shown, the fallbacks and the `voice.connect` audit; `VOICE_CONNECT_ENGINE=webkit` runs it in WebKit at iPhone size, which needs a Mac (WebKit on Windows has no Web Audio). `tests/browser/voice-background.spec.ts` (also in the normal suite, stubbed the same way) checks the background behaviour (Android keeps listening, iPhone pauses and resumes by itself, a closed session is replaced on return), the reasons shown when voice chat can't start (expired sign-in, the tunnel's 502, no answer in 20 s), an explained tap on a Voice chat button that can't start it, Dictate ending without words, and their audit rows. `tests/browser/dictation.spec.ts` (normal suite; the host's voice endpoints stubbed, Edge's fake microphone playing the FLEURS clips) checks Dictate on this PC: no privacy note, the level meter and Stop, stopping after a pause, Stop writing out at once, silence alone ending without a transcript, the words going in at the cursor, the failure messages, the browser's service where the engine isn't set up, and the `voice.dictation` audit. `tests/browser/voice-dictation.spec.ts` is the same with the real engine (opt-in, `MODEL_CHAT_VOICE_E2E=1`, run on its own): the English, Hindi and Hinglish clips end up in the message box. `tests/browser/voice-speaking-hidden.spec.ts` (normal suite; Safari's `navigator.audioSession` simulated, as Chromium has none) checks at iPhone size that an answer keeps speaking while the page is hidden with only listening stopped, that listening comes back on return, the lock screen's Pause, the old behaviour without the audio session, Read aloud in the background with Stop on the lock screen, and the `voice.background` audit. `tests/browser/voice-tunnel.spec.ts` is opt-in (`VOICE_TUNNEL_URL` set to the shareable link; run it on its own): in WebKit at iPhone size with simulated sound, it signs up through the link, opens voice chat as Safari and as the home-screen app, and checks the voice requests are accepted with the sign-in cookie; `VOICE_TUNNEL_DB` (the server's database) removes its test account afterwards. `tests/browser/voice-mode.spec.ts` is an opt-in real run with Edge's simulated microphone and camera, local speech and real Copilot replies (about nine turns): English and Hinglish turns, a camera picture read by a vision model, interrupting, a dropped connection, and a pause mid-sentence (the early answer is cancelled and only the whole sentence is answered and saved). `VOICE_LATENCY_RUNS=1` adds the latency runs (12 turns), `VOICE_CONCURRENCY=1` three accounts at once (6 turns), and `VOICE_SCREENS_DIR` with `VOICE_SCREEN_RUNS=1` the screenshots; `VOICE_BASE_URL` and `VOICE_SERVER_DATA_DIR` point it at a server behind a tunnel:

```powershell
$env:MODEL_CHAT_CANDIDATE_BUILD = '1'; npm run build
$env:MODEL_CHAT_VOICE_E2E = '1'; npx playwright test tests/browser/voice-mode.spec.ts
Remove-Item Env:\MODEL_CHAT_VOICE_E2E, Env:\MODEL_CHAT_CANDIDATE_BUILD
```

`components/chat-app.tsx` and `app/globals.css` implement the interface; `components/image-view.tsx` shows generated images (inline, full screen, download, placeholder) and `lib/image-render.ts` draws SVG, BMP, TIFF and AVIF as a PNG for display (`tests/image-render.test.ts`, including an SVG that tries to load a local file or web address; `tests/browser/images.spec.ts` covers chat and coding-mode images on desktop and mobile, with `$env:IMAGE_SCREENS_DIR` for screenshots); `components/lamp-light.tsx` is the lamp-light effect, `lib/theme.ts` the per-browser theme choice and `lib/render-tier.ts` the GPU check that slows effects on software rendering. `tests/browser/theme.spec.ts` covers the dark default, the remembered light choice and when the effect stays still. `app/api/[...segments]/route.ts` handles the API. `lib/auth.ts` owns Better Auth; `lib/signup.ts` validates the short signup payload. `lib/demos.ts` contains synthetic samples and `lib/demo-storage.ts` creates owned, transactional demo chats. `lib/store.ts` owns SQLite and ownership, `lib/context.ts` builds bounded context, `lib/copilot.ts` owns runtime isolation, and `lib/stream.ts` handles durable streaming: a reply runs on the host independently of the request that started it, and `POST /api/chats/:chatId/live` lets a page that comes back follow it again (a POST because Cloudflare's tunnel holds back a streamed GET response until it ends). `tests/browser/background-reply.spec.ts` is an opt-in real run (three Copilot replies) in WebKit at iPhone size: the page goes to the background mid-reply, the tab is closed and reopened, and a reloaded page stops the reply; `MODEL_CHAT_BACKGROUND_E2E=1`, with `BACKGROUND_BASE_URL` for a server behind a tunnel. `scripts/extract-file.mjs` is the document/image worker, `lib/html-text.mjs` the HTML reader it shares with the page reader (forward scans only, so unclosed tags can't make it slow), and `lib/zip-upload.ts` reads ZIP uploads (`tests/upload-jobs.test.ts` and `tests/browser/zip-html.spec.ts`; `ZIP_HTML_MODEL=1` adds one Copilot question about them); `lib/media.ts` and `scripts/media-worker.py` handle local recordings. `sandbox/run-job.py` is the root-owned WSL runner, `scripts/setup-sandbox.mjs` the owner-only setup, `lib/sandbox.ts` the framed bridge and `lib/code-tool.ts` the `run_python` tool. `scripts/serve.mjs` is the loopback-bound launcher; `scripts/tunnel.mjs` manages the separate Quick Tunnel and app processes and the auto-restart check (`lib/watchdog.mjs` decides what to repair). `link-page/` is the shareable-link page (not `pages/`, which Next.js would treat as routes), with its manifest, icons and service worker, and `lib/stable-link.mjs` publishes it (every file as a base64 blob, so the icons arrive byte for byte). `tests/browser/stable-link.spec.ts` also checks that Chrome finds the page installable, the icons' sizes, the Install offer and iPhone steps under `?install`, that a new link is followed at once with the service worker active, the offline page, and that the home-screen app forwards even from a saved `?install` address.

Official references used for this implementation:

- [Copilot authentication](https://github.com/github/copilot-sdk/blob/main/docs/auth/authenticate.md)
- [Copilot empty mode and isolation](https://github.com/github/copilot-sdk/blob/main/docs/setup/multi-tenancy.md)
- [Copilot bundled runtime](https://github.com/github/copilot-sdk/blob/main/docs/setup/bundled-cli.md)
- [Copilot native image input and model limits](https://github.com/github/copilot-sdk/blob/main/docs/features/image-input.md)
- [Better Auth installation and SQLite](https://www.better-auth.com/docs/installation)

The implementation is checked against the installed SDK **1.0.28 / runtime 1.0.105** types rather than assuming evolving examples match the installed package.

### Design and fonts

The interface was redesigned following the [unslop](https://github.com/heydamir/unslop) process by Damir Sokolovsky (CC BY 4.0); no files from it are included. It uses a near-grey palette with one green accent, a 4px spacing grid, and model names in monospace on each reply. The layout (sidebar rail, centred message box, right-aligned bubbles, plain replies, "Show thinking") takes its structure from Google's Gemini app while keeping these colours and typefaces. The typefaces are self-hosted in `app/fonts` and loaded with `next/font/local`, so pages make no requests to font services: [Instrument Sans](https://github.com/Instrument/instrument-sans) and [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono), both under the SIL Open Font License (licence texts are next to the files). They are Latin subsets converted to WOFF2 (about 75 KB together).

**Dark by default.** The palette is a writing desk at night under a green banker's lamp. Text meets WCAG AA contrast on every surface (the lowest pair, secondary text on raised surfaces, is 5.0:1), and the browser's `color-scheme` is dark, so form controls and scrollbars match. *Account & connection → Appearance* switches to the original light palette; the choice is stored in that browser only (`localStorage`, not the account), and a small script in `<head>` applies it before the first paint. The shareable link page (`link-page/`) is dark too.

**Effects** (CSS and one canvas; no libraries, no remote assets):
- *Lamp light* on the sign-in and new-chat screens: a soft green light follows the pointer, with faint dust drifting through it. Text areas stay free of dust, and the light sits behind all content.
- While the model works, a thin light runs around the message box.
- Reply text fades in block by block as it streams, with a small lamp-green ember at the end; "Thinking" shimmers and its icon pulses until the answer starts.
- With *reduced motion* requested by the system, on phones and touch screens, and on low-power devices (2 cores or less, 2 GB or less, or Data Saver), the lamp is drawn once and stays still, and CSS animations stop. Nothing animates in a hidden tab.
- On computers that draw without a GPU (virtual machines, Remote Desktop, detected by WebGL refusing a hardware context), the lamp renders at half resolution, follows the pointer at about 20 frames a second, drifts at 8 and settles completely 8 seconds after the pointer stops; the caret stops pulsing and the ring steps 8 times a second.

Measured on the host PC (a 32-core Hyper-V VM without a GPU; Edge renders with SwiftShader), as browser CPU in % of one core, against about 1% for the same screens with reduced motion: lamp in the first seconds after loading 13 to 21%, idle once settled 0.3 to 1.1%, while the pointer moves 58 to 81%; a reply in progress 16% (2% with reduced motion). No long tasks were recorded. Machines with a GPU weren't measured here. To measure on a Windows computer: `$env:MODEL_CHAT_EFFECTS_PERF = '1'; $env:EFFECTS_HEADED = '1'; npx playwright test tests/browser/effects.spec.ts` (no model calls; set `MODEL_CHAT_CANDIDATE_BUILD=1` after a candidate build). It also saves frames of the lamp following a pointer.
