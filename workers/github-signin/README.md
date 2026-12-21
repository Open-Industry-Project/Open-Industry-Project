# GitHub sign-in Worker

The [Publish dialog](../../src/editor/components/PublishPartDialog.tsx) uses GitHub's
device flow to open a pull request under the publisher's account. The Worker adds CORS
headers to the device code and token responses. It forwards the token to the app without
storing it. The [app](../../src/editor/publish/github.ts) sends subsequent requests
directly to GitHub. See [publisher identity](../../docs/part-libraries.md#publisher-identity).

## Set up once

1. Register a GitHub OAuth app under the Open-Industry-Project organization (Settings > Developer settings > OAuth
   Apps > New): name "Open Industry Project parts", homepage `https://www.openindustryproject.org`, callback URL
   `https://www.openindustryproject.org/app/` (unused by the device flow, but required). Tick **Enable Device Flow**.
2. Set the public `GITHUB_CLIENT_ID` in [wrangler.toml](wrangler.toml). Device flow needs no client secret.
3. `npx wrangler deploy` from this folder. It serves at `https://signin.openindustryproject.org`.

The app reads the Worker's address from `src/editor/publish/github.ts` (`SIGNIN_URL`).
