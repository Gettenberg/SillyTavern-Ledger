# SillyTavern-Ledger

Long/mid-term roleplay memory for SillyTavern. The model writes short change commands after its reply; Ledger keeps the state **outside the chat text**, injects it into the prompt, and shows it in an editable floating panel.

Thoughts, time, location and other fast-changing flavor are out of scope. Use your own journal prompt for those.

## Install

Extensions (puzzle icon) > **Install extension** > paste the repo URL > Install. Needs `git` on the ST server and SillyTavern 1.12+ (`SillyTavern.getContext()`).

Manual: copy this folder to `data/<user>/extensions/SillyTavern-Ledger` and restart.

## Use

1. Extensions panel > **Ledger** > *Open settings*. Define blocks (`text` = one value, `list` = numbered items), a global prompt, depths. Or import `presets/roleplay-example.json` or `presets/journal-style.json`.
2. Show the panel with the wand menu entry, the drawer button or `/ledger`.
3. Chat. The model answers, then appends:

```
<mem>
@set outfit: black coat, no armor
@add threads: Lord Rain is hunting the key
@set quests 2: Find the key (in progress)
@del threads 1
</mem>
```

Ledger strips that block from the message, stores it on the message, and replays all stored commands to build the state. Swipes, regenerations and deletions are correct by construction.

| Verb | text block | list block |
| --- | --- | --- |
| `set` | rewrite value | `@set block id: text` |
| `add` | same as set | `@add block: text` |
| `del` | clear | `@del block 1 2` or `1,2` |

Parser is tolerant: junk lines, unknown blocks/ids and a missing closing tag never break anything.

## Settings that matter

- **Apply depth** `0`: commands count right after the reply. `1`: they count after you reply (latest reply stays pending).
- **Inject depth / role**: where the memory block lands in the prompt (default depth 4, system).
- **Tag name**: the tag the model writes commands in (default `mem`). **Injected block tag**: the wrapper around the memory in the prompt (default `memory`). They must differ.
- **Prefix**: default `@`. The injected instructions are generated from these, so parser and prompt always agree.
- **Preview prompt** shows the exact injected text.

Chat definitions are copies: editing blocks inside a chat never changes the preset. New chats copy the default preset.

## Overlay

Edit text/list entries inline. `<` `>` walk the last 5 distinct values of a block; **Restore** writes the old value back. Manual edits are stored on the message supplying the current state, so swiping or deleting that message drops them.

## Known limits

- Deleting/editing a message mid-chat re-runs the replay, so later by-id commands can hit shifted ids. Tail deletions are exact.
- The raw tag is briefly visible while streaming.
- Changing a block's type empties it in the replay output. Ids can't be renamed (delete and recreate).
- Renaming/deleting a block hides its data; recreating the same id brings it back.

## Dev notes

Single ES module, no build. Core logic (`parseCommands`, `computeState`, `buildInjection`) is pure and exposed via `__test` for node testing.
