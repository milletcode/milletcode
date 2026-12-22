# Changelog

Milletcode® multi-agent scheduling platform — every step forward, written down here. The Chinese edition lives in [CHANGELOG.zh-CN.md](CHANGELOG.zh-CN.md).

## Unreleased

- **Port forwarding (alpha) removed**: this experimental feature has been retired — the port forwarding button in the message box and the "Port Open Mode" setting are gone. To reach a remote service port from your machine, use SSH's built-in forwarding (`ssh -L`)
- **More project home types**: besides mobile, a directory can now be marked for desktop, game or math projects, and creating a project there offers a matching recommended stack (macOS, cross-platform desktop, major game engines, math typesetting libraries) — plus a Free type with no preset stack
- **Version query API**: `GET /api/version` reports the running version number and edition (Community / Enterprise), handy for scripts and ops checks; it requires a logged-in session, or the changelog password as a bearer token
- **Health check no longer exposes the version**: `/api/health` now returns only the running status, so an instance's version can't be probed without logging in

## v0.12.3

- **Session lists ordered by recent use**: on the project page, the session overview and the session switcher menu, sessions are now sorted by how recently you used them, for a smoother experience.

## v0.12.2

- **Scroll further back in long conversations**: a new Conversation history section in Settings lets you raise how many messages and how much memory each session keeps, so a conversation with tens of thousands of messages can be read back to its very start (larger values mean long conversations use more memory); scrolling up now loads more at a time, which makes long conversations smoother to read.
- **Compact view is made for reviewing a conversation**: each turn keeps only your question and the agent's final answer, leaving out the thinking and the steps in between, so a long conversation reads at a glance.
- **Answer question cards without switching to the detailed view**: when the agent asks you something, pick your answer and submit right there in the compact and outline views; once answered, the card folds back and marks what you chose.
- **Long sessions stay fast**: a conversation with thousands of messages opens as quickly as a fresh one — the page shows the most recent part and picks up earlier messages only as you scroll up; what the page holds onto is now bounded, so it no longer piles up the longer it stays open.
- **Scrolling back through older messages is smoother**: reaching the top loads earlier messages on its own and keeps your reading place steady; a new "Back to bottom" button in the corner of the chat area takes you straight to the newest message.
- **Reading older messages while the agent works is steadier**: scroll up during a reply and messages no longer jump, duplicate, or go missing. Leaving a session while the agent is replying and coming back to it keeps everything the page had already received, and a message sent from the page is never listed twice. After a brief network drop and reconnect, no "replying" marker is left behind either.
- **A more accurate replying marker**: only the last message carries it while the agent is replying, and it clears once the reply ends instead of lingering on every message.
- **Very long content is shortened for display**: a single overly long message is cut for display with a note of its original length, keeping the page light.
- **Resource use you can tune**: the configuration file gains a resource section, where you set how much each session keeps and how long an idle one is held.

## v0.12.1

- **No agents left running after a restart**: when Milletcode stops or restarts, every running agent now shuts down cleanly; and anything left behind by an unexpected exit is cleaned up automatically the next time it starts — remote environments included.
- **Stops that really stop on remote environments**: stopping a session on a remote machine now ends the whole agent process tree, so nothing keeps running quietly in the background.
- **Session limit now counts sessions that are actually running**: the limit now means how many sessions may run at the same time — starting or resuming a session takes a slot, stopping it frees the slot; stopped and finished sessions take none, so to start one more, stop one first, and the number of pages you have open no longer matters. When the limit really is reached, creating, resuming, or sending a message tells you exactly why instead of a cryptic connection error, and the sidebar's "Sessions" indicator now shows the running count against the limit.

## v0.12.0

- **Browser notifications**: with the page in the background nothing slips by — approvals, agent questions, and finished replies pop up as browser notifications, and one click takes you to the right page; they arrive on every page, and you can enable them in Settings.
- **Tab reminders clear together**: handle a pending item anywhere and the flashing reminder fades on every tab at once — no per-tab refresh needed.
- **Flashing reminders, your call**: a new "Flash all tabs" switch in Settings, on by default — every open tab flashes while something is pending; turn it off and only the tab of the session in question flashes, with unopened sessions left to browser notifications.
- **Lighter tab icon**: the little icon in the browser tab now comes in a lightweight version — a few megabytes less to load when the page opens or the reminder flashes, and easier on resources; on some mobile browsers where the tab icon used to be missing, it now shows up.

## v0.11.1

- **New Codex coding agent (beta)**: one more teammate to pick from when you create a session. You watch it work in real time; when it is unsure it asks you and offers choices; operations that need your sign-off still pop up an approval; after an interruption it picks up right where it left off, and you can switch models mid-run (beta, feedback welcome).
- **One-line install**: no development environment to prepare — copy one command from the website, paste it into a terminal, and Milletcode is installed and running. Future upgrades use the very same command.
- **Refreshed project homepage**: why you need this workbench, what it can do for you, and how to get started quickly — the introduction was rewritten from scratch, so first-time visitors can find their bearings fast.

## v0.11.0

- **Now open source**: the Milletcode source code is publicly available — explore it, give feedback, and build with us.
- **Security hardened across the board**: we ran a complete health check and fixed every important security issue — your workbench, files, and data are safer.
- **User manual published**: a multilingual manual (Chinese / English) that covers installation, remote environments, and multi-agent setup in one place.
- **Terminal direct-connect (alpha)**: open a terminal on the target environment right inside a session — no more switching back and forth (alpha, still being polished).
- **Port forwarding (alpha)**: map a service port from a remote environment into your local browser with one click — debugging a remote service now feels like debugging a local one (alpha, still being polished).

## v0.10.0

- **A new way to sign in**: account-and-password login, with a captcha on the login page that automatically blocks malicious attempts — your workbench is safer.
- **Smoother session history**: opening a session takes you straight to the latest message; scroll up to load earlier records on demand — even very long conversations stay smooth.
- **Interrupt anytime**: while a task is running, the send button turns into "Stop" — stop or revise whenever you like.
- **Idle alerts**: when an agent becomes idle it sends you a message, so a finished task or a request for new instructions never goes unnoticed.
- **Switch models mid-session**: the SmartCode agent supports switching models while running — change your approach without restarting the session.
- **Redesigned approvals**: operations that need your decision are presented clearly; everything else no longer interrupts you so often.
- **Quick-connect from a session**: jump straight to the target environment from the session page — one less round trip.
- **More flexible repository access**: clone private repositories with a username and password, including straight into remote directories.
- **Agent channels at a glance**: the session-creation picker was redesigned, so you can instantly tell stable from experimental (beta / alpha).
- **Crash reasons made visible**: when an agent exits unexpectedly it tells you why — no more guessing; normal stops are no longer misreported as crashes.
- **Cleaner stops**: fixed sessions that "looked stopped but were still quietly running", so resources are no longer wasted.
- **One-click file download**: download a single file straight from the file list — no commands needed.
- **Safer restarts**: a terminal restart now asks first, with a "don't ask again" option, so an accidental click no longer interrupts your work.
- **Configs are respected**: an existing configuration stays exactly as it is after an upgrade — never silently overwritten.
- **More reliable deployments**: upgrades and restarts no longer lose data, and file ownership is more dependable.
- **Skills module (beta)**: install or uninstall official skill packs with one click; third-party packs install after you review them.
- **One-click skill distribution (beta)**: install one skill onto multiple devices and multiple coding agents at once, with live progress and automatic verification when the install finishes.
- **Steadier, clearer skill installs (beta)**: before installing, it says exactly what will be installed and where; install status keeps only the key information, so success or failure is clear at a glance.
- **New official skill "Project Init" (beta)**: initialize your project with the officially recommended tech stack in one go.
- **Better-behaved install records (beta)**: third-party skill install records can be deleted one by one; records that are still installing are protected from accidental deletion.
- **Detail fixes**: fixed the command-generation panel going dead, and links in messages failing to open a new tab on mobile browsers, among other issues.

## Earlier versions

- **Rebrand**: Milletcode® is now positioned as a "multi-agent scheduling platform" — we turn your ideas into software.
- Core features officially launched after months of development and testing.
