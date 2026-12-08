# SillyTavern-Ledger

A small framework for long-term roleplay memory in SillyTavern. The model writes short change commands after its reply; Ledger keeps the state **outside the chat text**, injects it into the prompt, and shows it in an editable floating panel.

Everything is configurable text: header, footer, block descriptions, parser regex, compression hints. Problems are meant to be solved by context engineering, not by extension updates.

## Install

Extensions (puzzle icon) > **Install extension** > paste the repo URL. Needs `git` on the ST server and SillyTavern 1.12+.

## How it works

State is a pure replay of the commands stored on AI messages, so swipes, regenerations and deletions are always correct.

```
<mem>
@add quests: Main: find the key
@set quests 1: Main: find the key (in progress)
@append milestones 1: lovers
@del threads 2
</mem>
```

| Verb | text block | numbered list | named list |
| --- | --- | --- | --- |
| `set` | rewrite value | `@set block 2: text` | `@set block Name: text` |
| `add` | same as set | `@add block: text` (new entry) | same as set |
| `append` | add to the end | `@append block 2: text` | `@append block Name: text` |
| `del` | clear | `@del block 1 2` | `@del block Name` |

**Named lists** use a name as the key (an NPC, a pair `A ↔ B`, a quest title) instead of a number. `set`, `add` and `append` are upserts: an unknown key is created, a known one is updated, so the model never has to check first. Keys match case- and whitespace-insensitively (the first written form is displayed), cannot contain `:` and are limited to 60 characters. The mode is set per block. Switching it later re-reads old commands in the new mode, so decide before you start.

## Prompt = header + blocks + footer

- **Header / footer**: your own text, injected as is. Put the protocol explanation, wrapper tags and global rules here. Keep the header consistent with the parser and prefix.
- **Blocks**: generated from your block definitions (description, syntax line, current items).
- **Syntax** (per block): an example of the command format for the model. Empty = auto-generated line. `{prefix}` and `{block}` are substituted, one line per command. The model never sees its own past commands (they are stripped from the chat), so this line is its only format reference.
- **Soft limit**: per block, in characters. When an entry exceeds it, the block's *compress prompt* is added under the block. `{block}` becomes the block id, `{ids}` the ids of the long entries (empty for text blocks).
- **@append separator**: per block, default `; ` (`\n` for a newline).

## Parser

One regex (flags `gi`). Group 1 = commands; the whole match is removed from the visible message. Without a group, the whole match is the commands. Default:

```
(?:<details>\s*<summary>[^<]*</summary>\s*)?<mem>([\s\S]*?)(?:</mem>|$)(?:\s*</details>)?
```

It strips the tag and an optional `<details><summary>…</summary>` wrapper around it (so the commands stay folded while streaming), and tolerates a missing closing tag. An invalid regex just matches nothing.

**Preview prompt / test parser** shows the exact injected text and lets you paste a model reply: the captured part is highlighted and every command is marked applied or skipped with the reason.

## Overlay

Edit blocks inline. The arrows in the header walk up to 5 previous states (state right after each AI reply, without your manual edits); **Restore** puts all blocks back to the shown state. Manual edits live on the message that supplies the current state, so swiping or deleting it drops them.

## Presets

`presets/ledger-default.json` is the reference default (import it from the preset bar). Selecting a preset applies it to the current chat immediately. Edits are per chat; use **Save** or **Save as new** to keep them in a preset. New chats copy the default preset. Presets from 0.1.x are converted automatically.

## Known limits

- Deleting/editing a message mid-chat re-runs the replay, so later by-id commands can hit shifted ids. Tail deletions are exact.
- Changing a block's type empties it in the replay output. Ids can't be renamed.
- Deleting a block hides its data; recreating the same id brings it back.
