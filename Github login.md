# Github login

When the user says "Github login", do this. Do not invent another login flow.

Repo that must receive the push: https://github.com/FPL-Masterminds/chatfpl-ai

Account: FPL-Masterminds

## What is broken

- The token in `C:\Users\johnm\.cursor\mcp.json` is a fine-grained personal access token for FPL-Masterminds.
- That token can write to https://github.com/FPL-Masterminds/fpleivercel-ta
- That token cannot write to https://github.com/FPL-Masterminds/chatfpl-ai. GitHub returns 403 and `contents=write`.
- Plain `git push` hangs. Git Credential Manager waits for a sign-in window this session cannot see.
- `gh` is not logged in. `gh auth status` says so.
- Do not use the mcp.json token for this push. It will be refused.

## What to do

1. Never print tokens, passwords, or Authorization headers.
2. Start the GitHub device flow. POST `https://github.com/login/device/code` with JSON:
   - `client_id`: `178c6fc778ccc68e1d6a`
   - `scope`: `repo`
3. As soon as the code arrives, tell the user in one message:
   - Open https://github.com/login/device
   - Enter the `user_code`
   - Approve it as FPL-Masterminds
4. Poll `https://github.com/login/oauth/access_token` with `client_id`, `device_code`, and `grant_type` `urn:ietf:params:oauth:grant-type:device_code` until it returns an access token. Do not start a second code while one is still waiting.
5. Push with that access token only. Turn the credential helper off so the fine-grained token is not sent:
   - `GIT_TERMINAL_PROMPT=0`
   - `GCM_INTERACTIVE=never`
   - `git -c credential.helper= -c http.extraHeader="AUTHORIZATION: Basic BASE64(x-access-token:ACCESS_TOKEN)" push origin HEAD`
6. Confirm `git status -sb` no longer says `ahead`. The success line looks like `171c6a2..744ce18  main -> main` to https://github.com/FPL-Masterminds/chatfpl-ai.git
7. Save the access token for the next session so this dance is not required again:
   - `git credential approve` for `protocol=https`, `host=github.com`, `username=x-access-token`, `password` = the access token
   - `gh auth login --with-token` with the same token on stdin
   - Do not write the token into the repo, into `mcp.json`, or into the chat.

## Do not

- Do not force-push `main`.
- Do not wait 120 seconds before the production chat check. If this push changes production, run `node scripts/chat-production-status.mjs` with no wait env vars.
- Do not call the other repository "the other FPL repo". Use the full URL https://github.com/FPL-Masterminds/fpleivercel-ta
