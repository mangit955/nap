# Pull request feedback

The workspace's **Pull requests** tab for a project linked to GitHub: the linked pull request, its
Settings view with the repository's jobs, and the **Feedback** list, where a `/nap` comment from
the connected account waits for the owner to click `Ask nap to address feedback`. That click
queues a follow-up turn on the line and effort the workspace composer has selected, as a typed
message would.

## Sub-features

- `feedback-listed`: the comment's text under `Feedback`, with the button.
- `feedback-accepted`: the click shows `Follow-up accepted. Track the job and stop it from chat.`,
  and the item reads `Follow-up queued`.
- `feedback-turn`: the chat shows the message `Address the GitHub feedback below…`, the turn runs,
  and the sidebar card names the version it ran on (`claude-opus-5.5` after picking Opus).

## How to get to it (user POV)

- A linked project's workspace, thread details (`Toggle thread details panel`), `Git action
  options`, menu item `Pull requests`, then the pull request's `Settings` tab.

## Driving it with verify-nap

Preconditions: a fixture started with `bun run verify-nap:up --github`. It seeds a second
project, **Linked PR app**, linked to a fake GitHub: pull request #10 is open and one comment,
`/nap Rename the notes heading to Fixture notes`, is pending. Nothing reaches GitHub.

```bash
signin                         # a fresh account lands on /welcome: save the fixture's key there
fill  --role textbox --name "API key" --value "sk-or-v1-verify-nap-fixture-key-FAKE"
click --role button --name "Save key"
wait  --role link --name "Linked PR app" --loose
goto  /p/<projectId>           # read it off the row's /url in a snapshot
click --role button --name "Show right panel"
click --role button --name "Toggle thread details panel"
click --role button --name "Git action options"
click --role menuitem --name "Pull requests"
click --role button --name "Toggle thread details panel"
click --role tab --name "Settings"
shot  --label "feedback: listed"
# Pick a line and effort in the workspace composer (see model-picker.md), then:
click --role button --name "Ask nap to address feedback"
wait  --text "Follow-up accepted" --loose
wait  --text "Done. The newest message I read was" --loose --timeout 90000
shot  --label "feedback: turn finished"
```

## Gotchas

- Clicking the row's link from the dashboard can sit on Next's first compile; `goto` its URL.
- The seeded pull request's head is the sha the fake sandbox answers for `rev-parse HEAD`, and its
  branch is what it answers for `symbolic-ref --short HEAD` (`answerLinkedGit`). Change one and
  the follow-up stops with "The workspace has moved" or "The workspace branch changed".
