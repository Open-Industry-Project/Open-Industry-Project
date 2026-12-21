# Security Policy

## Reporting a Vulnerability

[Report a vulnerability privately](https://github.com/Open-Industry-Project/Open-Industry-Project/security/advisories/new).
Keep reproduction details out of public issues. Remove credentials, room links, customer
code and other private data from examples and logs.

It helps to include what an attacker could gain, the steps to reproduce it, your browser
and GPU backend if it's related to rendering or the simulation worker, and whether you found
it on the live site, the desktop app or a local build.

We'll try to respond within about a week. This is a small project, so if a fix takes
longer we'll keep you updated in the advisory. Please give us a chance to release a fix
before disclosing it publicly.

## Supported Versions

We support the live site at `www.openindustryproject.org` and the latest desktop release.
Include the build shown in **Settings > About**. If possible, check whether the issue still occurs
on the latest release.

## In Scope

- The website and editor (`/`, `/app/`, `/plc/`)
- The desktop app, including its local servers, its PLC connections and the links that
  open it from a browser
- The collaboration server and the room access model
- The custom part sandbox
- The PLC engine and its program importers (PLCopen XML)
- The cross-origin isolation headers in `public/_headers`

## Known Limits

The following limits are expected. Please report any way to bypass the permissions
or isolation described here.

### Custom parts and shared code

A shared project includes its parts and their behavior code. Anyone with edit access
can change them. The editor runs OIP Script in its own runtime and isolates JavaScript
in [SES compartments](docs/part-sandbox.md). If the sandbox fails to start, the browser
refuses to join shared rooms but can still run local JavaScript parts without that
isolation. Even sandboxed code can exhaust memory or freeze a tab.

### Collaboration uses links instead of accounts

Anyone with an edit link can change the room. Share a view link with people who only
need to watch. Both links expose the shared project, including its program and parts.
[Live share](docs/live-share.md) can also expose values from a running controller.
If a link leaks, use **Stop sharing** from the original browser or desktop profile.
Check that the server closed the room before sharing again. See [room access](docs/collab.md).

### Desktop connections

The native app starts with **Agent connections** and **Live link** disabled. You can
enable them under **Settings > Connections** for the current session.

- While the [agent server](docs/agent-tools.md) is enabled, any local program can
  read, edit and run the open project. Access also survives project switches made
  through the agent tools.
- [Live link](docs/live-link.md) requires a token. Writes, forces, run control and
  loading programs have separate permissions.
- The [native PLC services](docs/native-services.md) ask for approval to connect
  or listen on a particular address and port, including loopback. The Modbus TCP
  server has no login. Binding it to a network interface lets other machines reach it.

### Your projects are stored on your device

There's no server-side copy of a project you edit alone. It's kept in your browser's
storage, or in a folder on disk in the desktop app, so anyone with access to your browser
profile or that folder can read it.

### Self-hosted servers are your responsibility

[server/DEPLOY.md](server/DEPLOY.md) describes the reference setup. If you host your own
instance, securing it is up to you.

## Out of Scope

- Denial of service or load testing against the live site or the collaboration server
- Misconfiguration of a self-hosted instance that the reference setup doesn't have
- Automated scanner results without a demonstrated impact, and missing hardening headers on
  pages that aren't meant to be cross-origin isolated
- Social engineering, or physical access to someone's computer or browser profile
