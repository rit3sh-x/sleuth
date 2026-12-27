# Sleuth

Sleuth is a GitHub App that reviews pull requests for bugs. It posts a finding only when it can name the code path that fails. It runs on Cloudflare Workers and uses Workers AI.

A review can miss bugs, so keep your tests and human reviews.

## What it does

- **Review.** Two minutes after the last push, Sleuth reads the diff and the related code. It tries to disprove each suspected bug, and posts the ones that are left.
- **Dependency check.** It checks packages that a pull request adds or changes in `package-lock.json` or `pnpm-lock.yaml` with [Socket](https://socket.dev).
- **Web app.** You can read the evidence for each finding and ask questions about it.

To start a review yourself, comment `@sleuth review` on the pull request. You need write access to the repository.

Sleuth never runs code from a pull request, and it doesn't review pull requests from forks.

## Build it locally

You need Node 22.19 or later and pnpm.

```sh
pnpm dlx sfw@2.0.6 pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
```

The first command installs packages through Socket Firewall, which blocks known malware. Its first run downloads a program of about 140 MB.

Run `pnpm format` before you commit. CI fails if a file isn't formatted.

Run `pnpm dev` to start a local server.
