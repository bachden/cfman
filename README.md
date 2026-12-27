# cfman

`cfman` is a control plane for managing Cloudflare Tunnel connectivity across a large fleet of remote locations. It gives Head Office operators one place to manage Cloudflare account pools, zones, tunnels, ingress routes, onboarding URLs, installation logs, and browser-based RDP access.

## What it solves

Each managed location normally sits behind NAT and does not have a fixed public IP address. It runs `cloudflared`, which opens an outbound connection to Cloudflare - this connection is the tunnel cfman manages. Head Office can then reach the location through a managed hostname without opening inbound firewall ports or manually configuring every Windows machine.

The onboarding flow is:

1. An operator creates a tunnel and its hostname/path connectivity in the web UI.
2. `cfman` provisions a managed tunnel, DNS records, and ingress configuration through the Cloudflare API.
3. The operator issues a one-time enrollment URL.
4. The tunnel administrator runs the generated PowerShell installer as Administrator, or the shell installer as root.
5. The installer claims the tunnel, installs `cloudflared`, starts the local command agent, enables Windows Remote Desktop, and sends structured installation logs back to the server.
6. The server provisions browser RDP resources and retries endpoint checks while Cloudflare resources propagate.

## Features

- Cloudflare account pool with live token validation and zone synchronization.
- Per-tunnel account and zone assignment.
- Multiple public hostnames per tunnel using a tunnel ID plus optional suffix.
- Ordered ingress paths, each mapped to a different local service.
- Managed Cloudflare Tunnel creation and configuration.
- One-time PowerShell and POSIX enrollment URLs.
- Existing-install detection with explicit cleanup and override confirmation.
- Authenticated PowerShell or shell execution through a designated tunnel connectivity route.
- Versioned Windows and Unix script library with an embedded syntax-highlighting editor.
- Server-side enrollment logs and audit logs.
- Enrollment host inventory (OS name/version/build, architecture, and machine name) captured per attempt.
- Windows and Unix installer tracking; once one platform claims a link, the other is marked `staled - ignored`.
- Browser-based RDP through Cloudflare Access, including private network routes and infrastructure targets.
- RDP gateway readiness checks with retries for Cloudflare propagation delays.
- Paginated tunnel inventory and bulk refresh for the visible page.
- Streamable HTTP MCP server with full control-plane read and write tools for AI agents.
- Local users with owner, admin, and staff roles; staff reach only the tunnels they are given.
- Optional two-factor sign-in with an authenticator app (TOTP) and backup codes.
- Optional sign-in through Keycloak, whose roles decide who is an admin and who is staff.

## Architecture

```text
Head Office browser
        |
        v
cfman (React/Vite + Node/Fastify)
        |                    \
        | Cloudflare API       \ PostgreSQL
        v                       \
Cloudflare account pool         tunnels, zones, connectivity, audit

Managed Windows host             Head Office browser RDP
  cloudflared  ----------------> Cloudflare edge / Access
       |                                |
       +--> localhost/LAN services      +--> private tunnel route --> Windows RDP
```

## Technology

- Node.js 24 LTS
- Fastify and TypeScript API
- React, Vite, and TanStack Query frontend
- PostgreSQL
- Cloudflare Tunnel, Zero Trust, Access, DNS, and Infrastructure Access APIs

## Requirements

- Node.js `24.18.x` (the repository contains an `.nvmrc`).
- PostgreSQL 14 or newer.
- A Cloudflare account with an active zone.
- A public HTTPS hostname reachable by tunnel machines for enrollment callbacks.
- A Cloudflare API token scoped to the account. The application uses these permissions:

  - Account Settings: Read
  - Cloudflare One Connector: cloudflared: Write
  - Cloudflare One Networks: Write
  - Zero Trust: Write
  - Access: Apps and Policies: Write
  - Access: Apps and Policies Revoke (optional; ends open RDP and SSH sessions when staff lose access)
  - DNS: Write
  - Zone: Read
  - Zone WAF: Write

For browser RDP, configure at least one operator email per live account. The email is used in the Cloudflare Access allow policy.

Route WAF policies use Cloudflare custom rules. The Free plan currently allows five custom rules per zone, so include that limit in domain-pool capacity planning.

## Local setup

Use the latest LTS configured by the repository:

```bash
nvm install
nvm use
node --version
```

Install dependencies and create the local environment file:

```bash
npm install
cp .env.example .env
```

Generate an encryption key and place the 64-character hexadecimal value in `.env`:

```bash
openssl rand -hex 32
```

Set at least these values:

```dotenv
NODE_ENV=development
SERVER_HOST=127.0.0.1
SERVER_PORT=3000
WEB_HOST=127.0.0.1
WEB_PORT=5173
DATABASE_URL=postgresql://USER:PASSWORD@localhost:5432/cfman
DATABASE_SCHEMA=public
ENCRYPTION_KEY=64_HEX_CHARACTERS
```

`WEB_HOST`/`WEB_PORT` configure the Vite dev server (`apps/web`) only; they are unused in production, where the API serves the built frontend from `SERVER_HOST`/`SERVER_PORT`.

`PUBLIC_BASE_URL` is optional and defaults to `http://SERVER_HOST:SERVER_PORT`. Set it explicitly when the tunnel-reachable URL differs, such as in production. It can also be changed later at runtime from the admin UI, which persists the value to PostgreSQL and takes precedence over `.env`.

Prepare and seed PostgreSQL:

```bash
npm run db:create
npm run db:migrate
npm run db:seed
```

The default owner account is:

```text
username: root
password: 12345678
```

The first login asks for a password change. Never use the default password outside a local development environment.

Start the API and frontend:

```bash
npm run dev
```

- Frontend: `http://127.0.0.1:5173`
- API: `http://127.0.0.1:3000`
- Health check: `http://127.0.0.1:3000/health`

## Users and roles

| Role | Can do |
| --- | --- |
| Owner | Everything, including adding and removing admins. There is exactly one; `root` is created as the owner. |
| Admin | Everything except adding, removing, or resetting admins and the owner. |
| Staff | The tunnels an owner or admin gives them, the script library, and the file store, plus the permissions below. |

Manage accounts under **Users**. Everyone changes their own password and signs out under **My profile**, opened from their name at the bottom of the sidebar. The owner can transfer ownership to any other user, and becomes an admin by doing so.

Each tunnel is given at one of three levels, and each level includes the ones before it:

| Level | On that tunnel, staff can |
| --- | --- |
| View | See its state and routes, refresh and verify it, and read its execution history, output and argument values included. |
| Operate | Run approved scripts, alone or in bulk, read the variables that apply to it, and cancel the runs they started. |
| Full | Everything except deleting the tunnel: run inline scripts and their own unapproved versions, cancel any run, transfer files, open browser RDP or SSH, enroll and unenroll machines, edit connectivity, WAF, and variables, and maintain it. This is control of the machine. |

No level lets staff add or delete tunnels. With Full they can change the zone of an unenrolled tunnel within its account; only an admin can move it to another account. Secret variables stay unreadable at every level, but Full can replace or remove those of the tunnel. Do not give Full on the machine cfman runs on: it is control of cfman.

Browser RDP and SSH are guarded by Cloudflare Access, which knows people by email. Set the email of a staff member under **Users**, and cfman lets them in to the tunnels they have at Full access, and to no other:

- For RDP the tunnel gets a second address, `rdp-<id>.<zone>`, with an Access application and policy of its own. For SSH a second policy is added to the tunnel's application. Both are removed when no staff member needs them.
- Changing a level, an email, or a role, and deleting a user, updates Cloudflare within seconds. If Cloudflare refuses, **Users** says on which tunnels, and cfman tries again every five minutes.
- Access also ends the sessions that are already open if the API token has **Access: Apps and Policies Revoke**. Without it they last until they expire, up to 8 hours; the audit log says which it was. Ending them signs everyone else out of that tunnel's RDP or SSH address too; they can sign in again.
- The operator emails of an account keep opening every tunnel in it. Do not list staff there whom you want to limit to their tunnels.

The script library is shared by every user: everyone reads and runs what is in it, but what staff put there waits for an administrator.

- A version that staff add, a script they create, or an inline run they save is **pending**. Automation rules that look up a script and bulk runs use the newest approved version meanwhile. Its author can already run a pending version, on one tunnel at a time, where they have Full access.
- When staff rename a script that is in use, change its other details, or archive it, that becomes a request and changes nothing until it is approved. A script of their own in which nothing was approved yet they change freely.
- Owners and admins approve or reject on the **Scripts** page, in a browser: no MCP token can. A rejection needs a reason, which is shown on the script. What they change themselves is approved right away, also through MCP.
- Whoever asked can withdraw a request until it is answered.
- The menu shows how many requests wait. To hear about new ones in a chat, choose a notification channel under **Settings → Script approval**.

Scripts are archived, not deleted. An archived script cannot run, not even from an automation rule; its versions and run history stay, its name becomes free, and an admin can restore it.

Staff bulk runs only target the tunnels they have at least Operate access to, and staff only see runs on those tunnels.

Staff read the whole file store, but upload, rename, and delete only in a folder of their own, `staff/<username>`, and in folders they were given. Only an admin can change the upload limit or send a stored file to a notification channel.

Three more permissions are given per staff member, under **Users → Permissions**. All are off for a new one:

| Permission | Staff can |
| --- | --- |
| Maintain tunnels | Upgrade the command agent and `cloudflared`, retry RDP and SSH, and issue diagnostic commands, on tunnels they have at Operate. Full includes this. |
| View automation | Read every automation rule, its script, and the output of its runs, which may concern tunnels they were not given. Changing and running rules stays with admins. |
| Change files | Write in the folders listed for them, or in the whole store. Staff added before this permission existed keep the whole store until an admin lowers it. |

A machine enrolled in cfman can read the file store as well, so do not keep in it what staff must not see.

With Operate access staff can map any variable that applies to a tunnel, global and account variables included, to a script argument, and so read its value. Mark a variable as secret, with the lock beside its value, to prevent that:

- Staff see its name but not its value, and cannot map it to an argument. The same goes for a variable whose value contains `$NAME` of a secret one.
- An approved script still receives it when an argument's default value refers to it.
- Run history shows `••••••` for arguments that used it. Marking a variable also masks the runs already recorded.

This does not hide what a script prints, and a machine that receives the value has it: someone with Full access there can get to it.

Every user can connect MCP clients for themselves, by signing in through the browser (OAuth) or with a token. Either way it has the rights of its user, follows their role when it changes, and stops working when they are deleted or an admin resets their password. Neither can manage users, create tokens, or approve another client. Where this document says MCP token, it means both.

### Two-factor authentication

Every user can turn it on under **My profile** with any authenticator app that supports TOTP. They then get ten backup codes, shown once; each works once in place of a code from the app. Turning it off or replacing the backup codes takes the password and a code.

- Five wrong codes in a row lock that user's app codes for 15 minutes. Backup codes keep working and lift the lock.
- It protects signing in from a browser. MCP tokens keep working without a code.
- Someone who lost both the app and the backup codes needs a reset under **Users**: the owner can reset admins and staff, an admin can reset staff.
- Nobody can reset the owner from the web app. Do it on the server, from the repository root:

  ```bash
  npm run db:reset-2fa root
  # or, where only the build is installed
  node apps/server/dist/database-cli.js reset-2fa root
  ```

Secrets are encrypted with `ENCRYPTION_KEY`, and backup codes are hashed with it. If the key changes, app and backup codes stop working and every user with two-factor on needs a reset.

### Sign-in with Keycloak

The owner sets it up under **Settings → SSO**, a tab nobody else sees:

1. In Keycloak, create an OpenID Connect client with **Client authentication** and **Standard flow** on. Add the redirect URI that the tab shows, `<public base URL>/api/auth/sso/callback`.
2. Give the client two roles, `admin` and `staff`, and assign them to people or groups.
3. In cfman, enter the realm URL (`https://keycloak.example.com/realms/<realm>`), the client ID, and the client secret, then turn SSO on. cfman reads the other endpoints from the realm, and the client secret is stored encrypted.

The tab can also map differently named roles, or read realm roles in place of client roles. Realm roles are shared by every application in the realm, so check who already has a role before mapping it.

- **Sign in with Keycloak** opens Keycloak in a window of its own, which closes when it is done. If the browser blocks the window, the same happens in the tab. Passwords are entered where the account lives: Keycloak's only in Keycloak, and the form in cfman takes only users created in cfman.
- A user is added at their first sign-in. Admin wins if they have both roles; with neither they cannot sign in. New staff reach no tunnel until some are chosen for them.
- Their role can only be changed in Keycloak. It is read at each sign-in, and a change clears their tunnels, staff permissions, and email, like a change made in cfman.
- Their password and two-factor authentication are Keycloak's too.
- The owner is always a user created in cfman, and ownership cannot be transferred to a Keycloak user. Signing in with a password stays available to every user created in cfman.
- A Keycloak user whose username already exists in cfman is refused, not linked to that user.
- Taking a role away or disabling someone in Keycloak does not end their open session, which lasts up to `SESSION_TTL_HOURS`, nor their MCP tokens. To cut them off at once, remove the role in Keycloak and then delete the user in cfman.
- Turning SSO off locks out every Keycloak user, MCP tokens included, until it is turned on again.

## Production build

```bash
npm run typecheck
npm test
npm run build
```

Run the API build with:

```bash
NODE_ENV=production npm run start -w @cfman/server
```

The production API serves the compiled frontend from `apps/web/dist` when that build exists.

## Cloudflare account setup

1. Create an API token in the Cloudflare dashboard with the permissions listed above.
2. Add the account in **Account pool** using the Cloudflare Account ID and token.
3. Confirm the token validation succeeds. The token is encrypted with AES-256-GCM before it is stored in PostgreSQL.
4. Confirm the required zone is synchronized, or add it manually with its Zone ID.
5. Configure RDP operator email addresses under the account's RDP settings.

The application stores Cloudflare resource IDs in PostgreSQL so provisioning is idempotent and can be retried safely.

## Tunnel onboarding

In **Tunnels**, create a tunnel and define one or more publications. Each publication contains:

- An optional hostname suffix. Without a suffix, the hostname is based on the tunnel code.
- One or more ordered ingress paths.
- An HTTP or HTTPS service URL reachable from the tunnel host.

Set a route type to **Command agent** to expose the enrollment-installed script runner on that hostname and path. Only one command agent route is allowed per tunnel. The route's local service URL is managed automatically as `http://127.0.0.1:47831`.

After the tunnel is created:

1. Open the tunnel details and select **New enrollment**.
2. Copy the PowerShell URL for Windows or the shell URL for Unix-like systems.
3. Run PowerShell as Administrator, or run the shell command as root.
4. If a previous enrollment is detected, confirm cleanup and override only when the existing tunnel should be replaced.
5. Monitor the installation logs from the tunnel detail view and verify the public endpoint.

The installer never receives a Cloudflare API token. It receives a one-time enrollment token, claims a server-provisioned tunnel, and installs the resulting tunnel token as a local service credential.

## Connectivity updates

Connectivity is editable after onboarding. Saving the connectivity editor updates:

- Cloudflare Tunnel ingress rules.
- DNS records for added publications.
- Removed DNS records for deleted publications.
- The tunnel's primary hostname and origin URL.

Ingress routes are evaluated in order. The root path is kept last so more specific paths are evaluated first.

## Tunnel deletion

Use **Delete tunnel** from the tunnel details modal. CFMan runs a server-side preflight that checks the tunnel connection, installed enrollments, running command executions, and the credentials needed to clean tunnel-owned Cloudflare resources. Every check includes its current state and a resolution step.

When a safety check is not ready, the operator must enter the exact tunnel display name before **Force delete tunnel** is enabled. Force deletion terminates remaining tunnel connections, removes tunnel publication DNS records and RDP network resources, deletes the tunnel, and then removes the PostgreSQL tunnel record. Cleanup is idempotent for resources already missing from Cloudflare.

## Tunnel command agent

The enrollment installer registers the command agent as a Windows scheduled task, Linux systemd service, or macOS launch daemon. The agent listens only on `127.0.0.1:47831`; Cloudflare Tunnel publishes it through the connectivity route marked **Command agent**.

Create and version PowerShell, Bash, or POSIX sh scripts in **Script library**. Open a tunnel's details, select a saved script version compatible with the active enrollment platform, and run it through the command agent. Requests are authenticated with a per-tunnel random token. The token is encrypted in PostgreSQL, written only into the protected local agent script, and never returned to the browser. Executions are limited to a five-minute timeout, and completion metadata is written to the audit log.

The command agent runs as `SYSTEM` or root because tunnel administration scripts may need to manage services and machine configuration. Every execution is linked to the active enrollment and exact script version, then persisted with `running`, `succeeded`, `failed`, or `timed_out` status, elapsed time, exit code, stdout, stderr, and error details. Treat access to a cfman administrator account, or staff access to a tunnel, as privileged infrastructure access.

## Upgrading the command agent and cloudflared

A tunnel's **Overall** tab shows the command agent and cloudflared versions on its machine and marks outdated ones. **Upgrade** there, or on the tunnel list for several machines at once, replaces either of them through the command agent, without a new enrollment. The tunnel's token and configuration stay as they are. Try a new version on one machine you can get to before upgrading many.

- The command agent upgrades to the version this server ships, including its scheduled task, systemd unit, or launch daemon. A machine enrolled before version reporting shows **Unknown** and counts as outdated.
- cloudflared upgrades to `CLOUDFLARED_VERSION` unless another release number or `latest` is entered. The file is checked against the checksum GitHub publishes, and on Windows also against its signature. A cloudflared installed by a package manager is refused; update it with that package manager.
- The machine runs the upgrade outside the agent, checks the new version before stopping anything, and restores the previous one if the new one does not work. For cloudflared that means cfman could not reach the machine through the tunnel again within two minutes. A result of **rolled back** leaves the machine as it was.
- The command agent must be reachable to start an upgrade, and no script may be running when the agent itself is replaced. An upgrade that reports nothing for 20 minutes is shown as timed out.

Over MCP: `cfman_upgrade_tunnel_component`, `cfman_bulk_upgrade_tunnel_component`, and `cfman_get_tunnel_upgrades`.

## File transfer

The **File transfer** tab in a tunnel's details browses the enrolled machine's own disk, downloads a file from it, and sends files into any of its folders. It works through the command agent that is already installed, so existing enrollments need no reinstall.

Files are streamed, not stored: cfman passes one side's request straight into the other side's response and slows the sender to the receiver's pace. A transfer uses bandwidth and a small memory buffer, no disk, and nothing runs between operations. **Send files here** takes files from the operator's computer or from the file store; cfman streams a stored file to the machine itself, without a detour through the browser. There is no size limit of its own; the upload limit in **Settings** covers the file store only. Use **Files** instead to give one file to several machines, or to a machine that is offline.

- The machine sends and receives through `/api/public/remote-files` on the public base URL. Files are split into requests of 1 to 64 MB that adapt to the connection, which stays under Cloudflare's 100 MB request limit. An nginx in front needs `client_max_body_size` above 1 MB, and `proxy_request_buffering off` to keep it from spooling requests to its own disk.
- An interrupted request resumes where it stopped. If the machine drops an upload's stream, or cfman restarts, the transfer has to be started again. A partial upload is never left under the file's name.
- **Preview** shows images and PDFs up to 25 MB and the first 1 MB of any text file. It is a download of just those bytes, and the audit log records it as one.
- Access is that of the command agent, `SYSTEM` or root, over the whole disk. A new file on Unix belongs to root; replacing a file keeps its owner and mode.
- Each transfer is recorded in the audit log with its path, size, and outcome. Browsing is not.

Over MCP: `cfman_list_remote_files`, `cfman_create_remote_download`, `cfman_create_remote_upload`, and `cfman_send_stored_file`. The download tool returns a single-use URL for `curl`. The upload tool returns a ready-made shell or PowerShell command that splits a large file, backs off when a proxy refuses a request, and resumes after a broken one.

## Browser RDP

Browser RDP is provisioned automatically for Windows enrollments when the installer reports an IPv4 target address. The server creates or reuses:

- A Cloudflare virtual network.
- A tunnel CIDR route for the Windows host.
- An Infrastructure Access target.
- A proxied RDP public hostname.
- A browser RDP Access application and allow policy.

The resulting URL has this shape:

```text
https://rdp.example.com/rdp/<virtual-network-id>/<target-ip>/<port>
```

The Windows host must permit TLS in its RDP security layer. The installer configures the standard Windows RDP service and firewall rule; the Windows user's credentials are still required inside the browser session.

If Cloudflare is still propagating a newly-created RDP hostname, the UI keeps retrying the gateway check. A later **Refresh** or **Retry RDP** action is safe because provisioning is idempotent.

## MCP server

CFMan can expose its control-plane capabilities to AI agents over the MCP Streamable HTTP transport. As an owner or admin, turn it on in **Settings > MCP server**, then every user connects their own clients. **My profile** (their name at the bottom of the sidebar) lists what is connected and has the configuration for common clients.

The endpoint follows the configured public base URL:

```text
https://cfman.example.com/mcp
```

### Connecting through the browser (OAuth)

Give the client only the endpoint:

```json
{
  "mcpServers": {
    "cfman": {
      "type": "http",
      "url": "https://cfman.example.com/mcp"
    }
  }
}
```

The client opens cfman in the browser. You sign in as usual, with a password and two-factor code or through Keycloak, check which client is asking and where access goes, and allow it.

- cfman is its own OAuth 2.1 authorization server. Clients find it from the endpoint, register themselves, and must use PKCE (S256).
- The client gets an access token that lasts one hour and renews it by itself. A connection ends after 30 days without use, or when you disconnect it in **My profile**.
- A client's name is its own claim. Allow only a client you just started connecting yourself.
- The public base URL must be the address clients use. A proxy in front of cfman has to pass `/.well-known/`, `/oauth/`, `/api/oauth/`, and `/mcp`, and must not require a sign-in of its own there.
- A client that runs in the cloud, such as a custom connector on claude.ai, must be able to reach cfman from the internet.
- While the MCP server is off, or SSO for a Keycloak user, connections are refused but kept.

### Connecting with a token

For a client without a browser or without OAuth, create a token in **My profile**. It has a name and, optionally, an expiry, and is shown only once, when it is created; PostgreSQL stores only its SHA-256 hash. Client configuration formats vary, but a common HTTP configuration is:

```json
{
  "mcpServers": {
    "cfman": {
      "type": "http",
      "url": "https://cfman.example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${CFMAN_MCP_TOKEN}"
      }
    }
  }
}
```

### Tools

The server exposes read and write tools for dashboard data, account pools, zones, tunnels, connectivity, route WAF policies, enrollments, logs, endpoint verification, RDP retries, the script library, saved and inline command execution, audit history, and public URL settings. Named inline scripts remain in tunnel execution history unless an operator or MCP client explicitly saves the exact execution snapshot as version 1 of a reusable library script. Tunnel and script-version execution histories are independently paginated and available through MCP with their tunnel, enrollment, script-version, and execution identifiers. These tools call the same internal API handlers as the web UI, so validation, Cloudflare side effects, deletion preflight checks, and audit logging remain consistent.

Every tool result contains both human-readable JSON and `structuredContent`. The structured payload includes the original response under `data` and a `references` array containing every `id` and `*Id` found in the tool input or response. Agents can therefore carry exact account, zone, tunnel, publication, route, enrollment, script, version, and execution identifiers into subsequent calls without matching display names.

To upload a file, an agent calls `cfman_create_upload_url` with a destination folder and sends the bytes straight to the returned URL over HTTP, so they never pass through an MCP message:

```bash
curl --fail-with-body -T ./report.pdf "https://cfman.example.com/api/public/uploads/<token>/"
```

The URL accepts any number of files into that folder and its subfolders until it expires (one hour by default, 24 hours at most), and refuses to replace an existing file unless it was created with `overwrite`. The upload limit in **Settings** applies; Cloudflare also caps a proxied request body, at 100 MB on the Free and Pro plans. An upload URL stops working when the MCP token it was requested with expires or is deleted, and disabling the MCP server revokes every outstanding one.

An MCP token can do whatever its user can, which for an owner or admin is full administrator access. Deleting a token, or disconnecting a client, takes effect immediately, and disabling the MCP server rejects all MCP requests. Keep the token in a secret store or environment variable, never in source control or agent prompts that may be retained externally.

## Local control-plane tunnel

The `ops/cloudflared` directory contains a macOS launchd example for publishing the local control plane itself through a named Cloudflare Tunnel. Replace the tunnel ID, credential path, hostname, and local service port for each environment. Do not commit tunnel credential JSON files.

## Data and security notes

- `.env` is intentionally ignored and must never be committed.
- Cloudflare API tokens are encrypted at rest using `ENCRYPTION_KEY`.
- Enrollment tokens are stored as SHA-256 hashes and are single-use/expiry-bound.
- Tunnel command-agent tokens are generated independently and encrypted at rest.
- Enrollment and audit events are persisted in PostgreSQL.
- Tunnel installer logs are capped and accepted through a rate-limited public endpoint.
- Use HTTPS for `PUBLIC_BASE_URL` in any shared or production environment.
- Restrict PostgreSQL access to the control-plane host and rotate the encryption key only with a planned data re-encryption procedure.

## Repository layout

```text
apps/server/src/          Fastify API, Cloudflare clients, provisioning, migrations
apps/server/migrations/   PostgreSQL schema migrations
apps/server/test/         API and monitor tests
apps/web/src/              React application and UI components
ops/cloudflared/           Local named-tunnel examples
```

## Troubleshooting

### The enrollment URL is invalid or expired

Issue a new URL from the tunnel details view. Enrollment tokens are deliberately short-lived and are not reusable after a successful claim unless the installer uses the explicit override flow.

### The tunnel hostname is unreachable immediately after installation

Cloudflare DNS and tunnel configuration are eventually consistent. Wait briefly, then use **Verify endpoint** or the tunnel-list **Refresh** button. Confirm that the local service URL is listening on the tunnel host.

### Browser RDP shows a Cloudflare DNS error

Confirm that the RDP hostname has a proxied DNS record, the Access application uses a public hostname, the infrastructure target is attached to the same virtual network as the tunnel route, and the tunnel is healthy. Do not point the hostname at the Windows private IP.
