---
name: file-findings
description: File an issue for a real problem that you noticed while building and that isn't part of your task. Use it when you find such a problem and the tool findings__file_issue is available.
---

# File findings

You may notice a problem that has nothing to do with your task. Don't fix it in this change, and don't lose it.

File it with `findings__file_issue` when all of this is true:

- You saw it in the code or in a command's output. A guess isn't enough.
- It was there before your change. A problem that you caused belongs into your change.
- Someone would want to fix it. Leave out matters of taste, and wishes for new features.
- The task and the reviews of this work don't mention it already.

Give each problem its own call:

- `location` is the file and the line, such as `src/shop/cart.ts:42`.
- `explanation` says what goes wrong, when it happens and how you know, in a few plain sentences. The first one becomes the title. Leave out secrets and personal data.
- `severity` is `P0` for lost data or a security hole, `P1` for something that is broken for many people, `P2` for a smaller bug and `P3` for the rest.

Call it once for each problem. If the answer says that no issue was filed, go on with your task. The finding is on the Findings page, where a person can decide.
