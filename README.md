# TeleBots

Let your bots call you over the internet, for free.

A bot sends a short message. This server rings your phone through [Linphone](https://www.linphone.org/), a free app for iPhone and Android, speaks the message, and gives the bot your answer as text. If you don't want to install an app, an open browser page can ring instead.

- **Built for bots with nobody watching.** Bots connect by MCP or plain HTTP, so a scheduled run can call you.
- **Only you can be called.** Bots never choose who to ring.
- **No call charges.** Speech runs on your computer with small open-source models.

> **Before you rely on it:** Linphone has an open bug where many calls to a *locked iPhone* never ring. Calls to a real phone and calls from a real Grok Bot have not been tested yet. See [what is tested](#what-is-tested).

## Start it

You need [Docker](https://docs.docker.com/get-started/get-docker/) with Compose 2.24 or newer.

```bash
git clone https://github.com/sharanreddy799/TeleBots && cd TeleBots
docker compose up --build
```

The first start prints two things once, so save them:

- your **sign-in code** for the browser page
- the **token** for your first bot

Open <http://localhost:8787>, sign in and turn on calls. Then ring yourself:

```bash
curl -s http://localhost:8787/api/calls \
  -H "Authorization: Bearer YOUR_BOT_TOKEN" -H "Content-Type: application/json" \
  -d '{"message": "This is a test call."}'
```

## Ring your phone with Linphone

1. Create **two** free accounts at [subscribe.linphone.org](https://subscribe.linphone.org/register/email), with two different email addresses. One is for the server and one is for you.
2. Copy `.env.example` to `.env` and fill in:

```bash
SIP_ACCOUNT=my-telebots@sip.linphone.org   # the server's account
SIP_PASSWORD=its-password
OWNER_SIP=my-name@sip.linphone.org         # your account
```

3. Install Linphone on your phone. Choose the **Linphone account** sign-in, not the third-party SIP one, and use **your** account.
4. Allow notifications and the microphone. On Android, also turn off battery saving for Linphone.
5. Run `docker compose up --build` again. It should print `Linphone: signed in as …`.

Don't sign in to the server's account on your phone, or calls may go to the wrong place.

When it rings, you hear: "This is Grok. The website update failed. Press 1 for got it, or reply after the beep." Speak your answer and it hangs up by itself.

### Locked and silent phones

| | Unlocked | Locked | Silent or Focus |
| --- | --- | --- | --- |
| Linphone on iPhone | Should ring | Meant to ring like a normal call, but **unreliable today** | Focus applies as it does to calls. Silent mode not tested |
| Linphone on Android | Should ring | Meant to ring; battery saving can block it | Follows your phone's settings. Not tested |
| Browser page | Rings while open | Does not ring | Don't rely on it |

**The iPhone bug:** users report that most calls to a locked iPhone time out ([issue 1045](https://github.com/BelledonneCommunications/linphone-iphone/issues/1045)). One cause appears to be a broken push token that the app sometimes registers ([issue 1048](https://github.com/BelledonneCommunications/linphone-iphone/issues/1048)). Reopening Linphone may fix it for a while. Both were open on December 23, 2026. If a call is missed, the server tells the bot to message you in chat instead.

## Give it a public address

Grok Bot connects from the internet, so it needs an HTTPS address. The server itself listens only on your computer.

| Option | Cost | Good to know |
| --- | --- | --- |
| [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel) | Free | Best for daily use, because the address stays the same. Needs a Tailscale account |
| [Cloudflare quick tunnel](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) | Free | No account, but the address changes each start. For testing only |

```bash
tailscale funnel 8787
# or
cloudflared tunnel --url http://localhost:8787
```

Put the address in `.env` as `PUBLIC_URL` and restart. The computer has to stay on and awake. The server uses about 500 MB of memory. A free cloud server such as [Oracle Always Free](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) also has room for it.

## Connect Grok Bot

1. In the Grok Bot desktop app, open **Connect apps**, scroll to the bottom and choose **Add a custom connector**.
2. **Name:** `TeleBots`
3. **Type:** **Remote HTTPS**
4. **Server URL:** `https://YOUR-ADDRESS/mcp`
5. Under **HTTP headers**, add `Authorization` with the value `Bearer YOUR_BOT_TOKEN`
6. Choose **Add plugin**. The tools are ready from your next message.
7. Say "Call me and say this is a test." When it asks for permission, choose **Always allow**.

The connector is shared by all your Bots. If you are on a team, its policy can block custom connectors.

Then tell the Bot when to call, for example:

> Use `call_owner` only when something needs me today and can't wait. Keep the message to one or two sentences. If I'm not reached, message me here instead.

### Calls from scheduled routines

**What Grok's docs say:** routines run in the cloud and can [call connected tools](https://docs.grok.com/grok-bot/skills-routines-and-automations), and a custom connector is [available to every Bot you run](https://docs.grok.com/grok-bot/mcp).

**What they don't say:** nothing states outright that a *custom* connector works in a routine, and we have not tested it. A routine can also stop to ask permission, and [that request expires after about 30 minutes](https://docs.grok.com/grok-bot/approvals-security-and-privacy). **Always allow** makes this less likely but does not rule it out.

**Test it before you rely on it:**

1. Finish the steps above, including one call from chat with **Always allow**.
2. Create a one-time routine a few minutes ahead: "Use `call_owner` to tell me the routine test worked."
3. Close the Grok Bot app, lock your phone and wait for the call.

The routine's **Test** button is not enough, because you are there when it runs.

## Connect Grok Build

In the editor, add this to `~/.cursor/mcp.json` and set `TELEBOTS_TOKEN` in your environment:

```json
{
  "mcpServers": {
    "telebots": {
      "url": "https://YOUR-ADDRESS/mcp",
      "headers": { "Authorization": "Bearer ${env:TELEBOTS_TOKEN}" }
    }
  }
}
```

Cloud Agents don't read that file. Add the same address and header from the MCP menu at [cursor.com/agents](https://cursor.com/agents).

## Tools and HTTP

| MCP tool | HTTP | What it does |
| --- | --- | --- |
| `call_owner` | `POST /api/calls` | Rings you and returns the outcome |
| `get_call` | `GET /api/calls/CALL_ID?wait_seconds=25` | Reads a call the same bot placed |

Fields for a call:

| Field | |
| --- | --- |
| `message` | Required, up to 200 characters |
| `urgent` | Optional, `true` or `false` |
| `choices` | Optional, 2 or 3 short answers such as `["Run it", "Wait"]` |
| `wait_seconds` | Optional, 0 to 50. How long to wait for the outcome |

A finished call looks like this:

```json
{
  "call_id": "…",
  "status": "replied",
  "reply": "Yes, roll it back.",
  "summary": "The owner answered and replied: Yes, roll it back.",
  "urgent": false,
  "device_reached": true,
  "created_at": "2026-12-23T18:00:00.000Z",
  "answered_at": "2026-12-23T18:00:06.000Z",
  "ended_at": "2026-12-23T18:00:24.000Z"
}
```

`status` is `ringing` or `answered` while the call is going. It ends as `acknowledged`, `replied`, `ended` (you hung up without answering), `declined`, `missed` or `failed`. A refused call returns `quiet_hours`, `rate_limited` or `busy`; the first two include when to try again.

## Call rules

Set these in `.env`:

| Setting | Default | |
| --- | --- | --- |
| `CALLS_PER_DAY` | `2` | All bots together, reset at midnight. Calls that failed to ring don't count |
| `QUIET_HOURS` | `22:00-08:00` | No calls in this window. Leave it empty for none |
| `URGENT_IN_QUIET_HOURS` | `no` | `yes` lets calls marked urgent through at night |
| `TIMEZONE` | `America/Chicago` | Used for quiet hours and the daily limit |
| `MAX_CALL_SECONDS` | `30` | Longest Linphone call. The page stays open for 5 minutes so you can type |
| `RING_SECONDS` | `45` | How long it rings |
| `CALLS_PER_BOT_PER_HOUR` | `6` | |

## Manage bots

```bash
docker compose exec telebots npm run -s add-bot NAME      # prints its token once
docker compose exec telebots npm run -s remove-bot NAME
docker compose exec telebots npm run -s reset-owner-code  # prints a new sign-in code
```

You hear the bot's name when it calls, so give each bot its own.

## Security

- Your phone's address is a server setting. A misbehaving bot can only use up the day's calls.
- Bot tokens and your sign-in code are stored only as hashes. A bot token can't open the page, and the sign-in code can't place calls.
- Linphone calls are encrypted, and the server refuses unencrypted ones.
- Calls are kept for 30 days in a local database, including messages and replies. Recordings are deleted when the call ends.
- Don't send passwords or private data in a message, because someone near you may hear it.

## What is tested

| Tested | Not tested yet |
| --- | --- |
| Both tools, HTTP, tokens and call rules | A real iPhone or Android phone |
| Calls to the Linphone **desktop** app through a local call server, with a spoken reply | The public Linphone service |
| Browser page with typed and spoken replies | Locked phones, silent mode and Focus |
| The Docker image | A real Grok Bot, in chat or in a routine |
| | A public address through a tunnel |

There is no delivery guarantee, so don't use this for emergencies.

## Run it without Docker

On Debian or Ubuntu with Node 22.13 or newer:

```bash
sudo apt-get install cmake g++ make pkg-config patch curl bzip2 espeak-ng libopus-dev libssl-dev zlib1g-dev
npm ci
scripts/build-baresip.sh   # the calling program
scripts/get-models.sh      # the speech models
npm start
```

Run the tests with `npx playwright install chromium && npm test`. The Linphone tests also need `kamailio` and `kamailio-tls-modules`, and are skipped without them.

To ring some other way, add one file next to `src/delivery/linphone.js` with `ring` and `stop`, and list it in `src/main.js`. Bots won't notice the change.

## License

MIT. The programs and models it uses have their own licenses, listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
